// Pure tool signatures and error normalization; no session state.
export function collapse(text) {
  return String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim();
}

export function shortHash(text) {
  let hash = 0x811c9dc5;
  const value = String(text);
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

export function normalizeCommand(command) {
  return collapse(command)
  .replace(/[0-9a-f]{16,}/gi, '<hash>')
  .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<time>')
  .replace(/\b\d{10,13}\b/g, '<epoch>')
  .replace(/\b(?:pid|id)\b\s*[:=#]?\s*\d+\b/gi, '<pid>')
  .replace(/\$\$|\$PID\b|\$env:PID\b/g, '<pid>')
  .replace(/[A-Za-z]:\\[^"'\s|;]*\.mtemp\\[^"'\s\\|;]+/gi, '<tmp>')
  .replace(/\/tmp\/[^\s"']+/g, '<tmp>')

  .replace(/\b\d{4,}\.(?:tmp|log|out|err|bak|dat)\b/gi, '<tmpfile>')
  .replace(/\b\d{4}-\d{2}-\d{2}[T_ -]?\d{0,6}\.(?:tmp|log|out|err|bak|dat)\b/gi, '<tmpfile>');
}

export function skeletonOf(signature) {
  return collapse(String(signature)).replace(/'[^']*'|"[^"]*"/g, '<s>').replace(/\d+/g, '#').slice(0, 200);
}

export function isShell(toolName) {
  return toolName === 'pwsh' || toolName === 'bash' || toolName === 'shell' || toolName === 'ssh_exec' || toolName === 'ssh_cluster';
}

export function skeletonFor(toolName, signature) {
  if (isShell(toolName)) return skeletonOf(signature);
  if (toolName === 'read') {

    const [head, path, window] = String(signature).split('::');
    return collapse(`${head}::${path}::${String(window ?? '').replace(/\d+/g, '#')}`).slice(0, 200);
  }
  return String(signature).slice(0, 200);
}

export function signatureOf(toolName, args) {
  if (args === null || typeof args !== 'object') return `${toolName}::`;
  if (isShell(toolName)) {
    return `${toolName}::${normalizeCommand(args.command ?? args.cmd ?? '').slice(0, 400)}`;
  }
  if (toolName === 'read') {
    return `read::${collapse(args.file_path ?? args.path)}::${args.offset ?? ''}:${args.limit ?? ''}`;
  }
  if (toolName === 'grep') {
    return `grep::${collapse(args.pattern)}::${collapse(args.path)}::${collapse(args.include)}`;
  }
  if (toolName === 'glob') {
    return `glob::${collapse(args.pattern)}::${collapse(args.path)}`;
  }
  try {
    return `${toolName}::${collapse(JSON.stringify(args)).slice(0, 300)}`;
  } catch {
    return `${toolName}::<unserializable>`;
  }
}

export function stripCodeLiterals(script) {
  return String(script)
  .replace(/(^|[^\w$])'(?:\\.|[^'\\])*'/g, "$1''")
  .replace(/"(?:\\.|[^"\\])*"/g, '""')
  .replace(/`(?:\\.|[^`\\])*`/g, '``')
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/\/\/[^\n]*/g, ' ');
}

export function estimateAgents(script, payload) {
  if (typeof script !== 'string') return { estimated: 0, calls: 0, multiplier: 1 };
  const bare = stripCodeLiterals(script);
  const calls = (bare.match(/\bagent\s*\(/g) ?? []).length;
  if (calls === 0) return { estimated: 0, calls: 0, multiplier: 1 };
  let multiplier = 1;

  const iterated =
  /\b(?:pipeline|parallel)\s*\(/.test(bare) ||
  /\bfor\s*\(\s*(?:const|let|var)\s+[\w$]+\s+of\s+/.test(bare) ||
  /\bfor\s*\(\s*(?:const|let|var)\s*\[/.test(bare);
  if (iterated) {
    for (const match of bare.matchAll(/\bargs(?:\.([A-Za-z_$][\w$]*)|\[\s*['"]([^'"]+)['"]\s*\])/g)) {
      const value = payload?.[match[1] ?? match[2]];
      if (Array.isArray(value)) multiplier = Math.max(multiplier, value.length);
    }
    if (Array.isArray(payload)) multiplier = Math.max(multiplier, payload.length);
  }
  const capped = Math.min(multiplier, 1000);
  return { estimated: calls * capped, calls, multiplier: capped };
}

export function messageTextOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (typeof block === 'string') parts.push(block);
      else if (block !== null && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
    }
    return parts.join(' ');
  }
  if (content !== null && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

export function errorKeyOf(text) {
  const flat = collapse(text)
  .replace(/[A-Za-z]:\\[^\s"']+/g, '<path>')
  .replace(/\/[^\s"']{6,}/g, '<path>')
  .replace(/[0-9a-f]{8,}/gi, '<hex>')
  .replace(/\d+/g, '#');
  if (flat.length < 8) return '';
  return flat.slice(0, 180);
}

export function sessionIdOf(exec) {
  const agent = exec?.agent;
  const id = agent?.session?.id ?? agent?.sessionId ?? exec?.sessionId ?? exec?.session?.id;
  return id === undefined || id === null ? 'unknown' : String(id);
}
