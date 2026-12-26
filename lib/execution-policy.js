import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { continuityPrompt } from './task-continuity.js';
import stableStringify from './vendor/fast-json-stable-stringify.cjs';
import isPathInside from './vendor/is-path-inside.js';

const READ_FILES = new Set(['read', 'read_image']);
const WRITE_FILES = new Set(['write', 'edit']);
const SEARCH_FILES = new Set(['glob', 'grep']);
const LOCAL_STATUS = new Set(['get_goal', 'update_goal', 'todo_write', 'todowrite', 'job_list', 'job_output']);
const CHILDREN = new Set(['subagent', 'subagent_fork']);
// Reviewed against dsh-ops 0.5.7 and 0.5.8 owning schemas. Never trust an arbitrary ops_* prefix.
const OPS_READ = new Set(['ops_inspect_local_file', 'ops_stat', 'ops_read_table', 'ops_read_docx', 'ops_read_pdf', 'ops_diff']);
const OPS_WRITE = new Set(['ops_write_file', 'ops_edit_file']);
const OPS_RESULTS = new Set([...OPS_READ, ...OPS_WRITE, 'ops_read_files', 'ops_glob', 'ops_grep', 'ops_discover', 'ops_replace', 'ops_copy', 'ops_move', 'ops_remove', 'ops_bash', 'ops_result', 'ops_batch']);
const SECRET_PATH = /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.ssh|\.aws|\.gnupg|\.?credentials(?:\.[^\\/]*)?|\.(?:npmrc|pypirc|netrc)|id_(?:rsa|dsa|ecdsa|ed25519)|[^\\/]*\.(?:pem|key|pfx|p12))(?:$|[\\/])/i;
const SECRET_TEXT = /(?:bearer\s+\S+|(?:api[_-]?key|password|secret|access[_-]?token|authorization)\s*[=:]|sk-[a-z0-9]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;

let parsePatch;
try { ({ parsePatch } = await import('@deepseek-ai/dsh-fs-patch')); } catch { /* Use the host ESM resolver; a missing parser requires approval. */ }

export function classifyPatch(exec, workspace, parser = parsePatch) {
  const ask = (reason, changes = []) => ({ approval: true, reason, target: JSON.stringify(changes), category: 'patch', changes });
  if (typeof parser !== 'function') return ask('宿主补丁解析器不可用，请核对原生工具卡后批准。');
  if (typeof exec.arguments?.input !== 'string' || exec.arguments.input.length > 1024 * 1024) return ask('补丁缺失或过大，需要确认。');
  try {
    const operations = parser(exec.arguments.input);
    if (!Array.isArray(operations) || !operations.length || operations.length > 100) return ask('补丁操作数无法可靠确认。');
    const cwd = exec.agent?.session?.header?.cwd;
    const changes = [];
    let review = false;
    for (const op of operations) {
      if (!['add', 'update', 'delete'].includes(op.kind)) return ask('补丁包含未知操作。');
      for (const [raw, kind] of [[op.path, op.kind], ...(op.moveTo !== undefined ? [[op.moveTo, 'move-to']] : [])]) {
        if (!path.isAbsolute(raw || '') && !path.isAbsolute(cwd || '')) return ask('相对补丁路径缺少可确认的会话工作目录。');
        const target = canonicalPath(raw, cwd);
        changes.push({ kind, path: target });
        if (!isInside(target, workspace) || SECRET_PATH.test(target) || kind === 'delete' || kind === 'move-to') review = true;
      }
    }
    return { approval: review, reason: review ? '补丁包含删除、移动、敏感文件或工作区外目标，请核对全部变更。' : '', target: JSON.stringify(changes), category: 'patch', changes };
  } catch { return ask('补丁语法或目标路径无法可靠解析，请核对原生工具卡。'); }
}

export function fingerprint(exec) {
  return createHash('sha256').update(stableStringify([exec.agent?.session?.id, exec.callId, exec.name, exec.arguments ?? {}])).digest('hex');
}

export function canonicalPath(raw, root) {
  if (typeof raw !== 'string' || !raw || raw.includes('\0')) throw new Error('缺少有效路径。');
  // Do not contact a UNC server (including implicit Windows authentication)
  // just to decide whether a tool call needs approval.
  if (raw.startsWith('\\\\') || raw.startsWith('//')) throw new Error('网络共享路径需要单次确认。');
  // Reject Windows alternate data streams, device paths, ambiguous drive-relative paths and trailing-dot aliases.
  if (process.platform === 'win32' && (/^\\\\[?.]\\/.test(raw) || /^[a-z]:[^\\/]/i.test(raw) || raw.replace(/^[a-z]:/i, '').includes(':') || raw.split(/[\\/]/).some(p => /[. ]$/.test(p) && p !== '.' && p !== '..'))) throw new Error('路径存在不明确的 Windows 别名。');
  if (!path.isAbsolute(raw) && !root) throw new Error('相对路径缺少已确认的工作区。');
  const absolute = path.resolve(root || '', raw);
  const tail = []; let current = absolute;
  while (!fs.existsSync(current)) {
    // A dangling symlink must not be treated as an ordinary not-yet-created directory.
    try { if (fs.lstatSync(current).isSymbolicLink()) throw new Error('路径包含失效链接。'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const parent = path.dirname(current); if (parent === current) throw new Error('无法解析路径。');
    tail.unshift(path.basename(current)); current = parent;
  }
  return path.join(fs.realpathSync.native(current), ...tail);
}

export function workspacePath(raw) {
  if (!path.isAbsolute(raw || '')) throw new Error('工作区必须使用绝对路径。');
  const result = canonicalPath(raw); if (!fs.statSync(result).isDirectory()) throw new Error('工作区不是现有目录。'); return result;
}

export function isInside(target, root) {
  if (!root) return false;
  return path.relative(root, target) === '' || isPathInside(target, root);
}

function publicUrl(raw) {
  try {
    const url = new URL(raw), host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (url.protocol !== 'https:' || url.username || url.password || url.port && url.port !== '443') return false;
    if (isIP(host) || !host.includes('.') || /(?:^|\.)(?:localhost|local|internal|test|invalid)$/.test(host)) return false;
    return !SECRET_TEXT.test(decodeURIComponent(url.href));
  } catch { return false; }
}

// Only owning first-party names/schemas are treated as known. Shells, code runners,
// composite workflows and third-party tools always require an explicit decision.
export function classify(exec, workspace = '') {
  const name = exec.name, args = exec.arguments ?? {};
  const ask = (reason, target = '', category = 'unknown') => ({ approval: true, reason, target, category });
  if (args.run_in_background === true || args.background === true) return ask('后台运行需要单次批准。', '', 'background');
  if (args.sandbox_permissions === 'require_escalated') return ask('提权运行需要单次批准。', '', 'escalation');
  if (exec.host !== undefined) return ask('非本机执行主机需要单次确认，不能按本机路径自动放行。', '', 'remote-host');
  if (name === 'apply_patch') return classifyPatch(exec, workspace);
  if (OPS_READ.has(name) || OPS_WRITE.has(name)) return classify({ ...exec, name: OPS_WRITE.has(name) ? 'write' : 'read', arguments: { file_path: args.path } }, workspace);
  if (name === 'ops_read_files') {
    if (!Array.isArray(args.files) || args.files.length === 0 || args.files.length > 32) return ask('批量读取缺少明确的文件列表。', '', 'read');
    const targets = args.files.map(file => classify({ ...exec, name: 'read', arguments: { file_path: file?.path } }, workspace));
    const blocked = targets.find(target => target.approval); if (blocked) return blocked;
    return { approval: false, target: targets.map(t => t.target).join(' ; '), category: 'read' };
  }
  if (name === 'ops_glob' || name === 'ops_grep') return classify({ ...exec, name: name.slice(4), arguments: args }, workspace);
  if (name === 'ops_discover') return { approval: false, target: '', category: 'status' };
  if (READ_FILES.has(name) || WRITE_FILES.has(name)) {
    if (!path.isAbsolute(args.file_path || '')) return ask('相对路径的宿主基准无法确认，请使用绝对路径或批准本次调用。', '', 'file');
    let target;
    try { target = canonicalPath(args.file_path, workspace); } catch { return ask('文件路径无法可靠解析。', '', 'file'); }
    if (SECRET_PATH.test(target)) return ask('该路径可能包含凭据或私钥。', target, 'sensitive');
    if (WRITE_FILES.has(name)) return isInside(target, workspace) ? { approval: false, target, category: 'write' } : ask('写入目标不在已确认的工作区内。', target, 'write');
    return { approval: false, target, category: 'read' };
  }
  if (SEARCH_FILES.has(name)) {
    // Search implementations differ; ambiguous roots or secret targets are never automatically trusted.
    const raw = args.path;
    if (!path.isAbsolute(raw || '')) return ask('搜索需要明确的绝对路径范围。', '', 'read');
    try {
      const target = canonicalPath(raw, workspace);
      if (SECRET_PATH.test(target) || !isInside(target, workspace) || SECRET_TEXT.test(JSON.stringify(args))) return ask('搜索范围或查询内容需要确认。', target, 'read');
      return { approval: false, target, category: 'read' };
    } catch { return ask('尚未确认搜索的工作区。', '', 'read'); }
  }
  if (name === 'web_search') {
    if (Array.isArray(args.queries) && args.queries.length > 0 && args.queries.length <= 10 && args.queries.every(q => typeof q === 'string' && q.trim() && !SECRET_TEXT.test(q)) && Object.keys(args).every(k => k === 'queries')) return { approval: false, target: '', category: 'network' };
    return ask('查询内容或参数需要确认，防止发送本机敏感信息。', '', 'network');
  }
  if (name === 'web_fetch') {
    if (typeof args.url === 'string' && publicUrl(args.url) && Object.keys(args).every(k => ['url', 'format', 'max_length'].includes(k))) return { approval: false, target: new URL(args.url).origin, category: 'network' };
    return ask('该请求不属于可确认的公开只读网页查询。', '', 'network');
  }
  if (LOCAL_STATUS.has(name) || CHILDREN.has(name)) return { approval: false, target: '', category: CHILDREN.has(name) ? 'subagent' : 'status' };
  return ask('命令、删除、安装、对外发送或未知工具不能自动判断安全范围。');
}

export function approvalPreview(args) {
  const preview = {};
  for (const [key, value] of Object.entries(args || {}).slice(0, 40)) {
    if (/token|password|secret|authorization|cookie|key|content|old_string|new_string|body|headers|^input$|^code$|^command$/i.test(key)) preview[key] = '内容已隐藏，请核对原生工具卡';
    else {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      preview[key] = SECRET_TEXT.test(text || '') ? '包含疑似敏感信息，请核对原生工具卡' : String(text ?? '').slice(0, 4000);
    }
  }
  return preview;
}

export function safeTarget(value) {
  if (!value || SECRET_TEXT.test(value)) return '';
  // Query strings, fragments and userinfo never belong in the durable action ledger.
  if (/^https?:/i.test(value)) { try { return new URL(value).origin; } catch { return ''; } }
  return String(value).replace(/[\r\n\t]/g, ' ').slice(0, 500);
}

export function resultStatus(name, result) {
  if (result?.isError === true) return 'failed';
  if (result?.isError !== false) return 'unknown';
  // OPS reports operation failures inside value even when the host wrapper succeeded.
  // This only interprets receipts; it never grants permission to an OPS tool.
  if (OPS_RESULTS.has(name)) {
    const facts = [result.meta?.opsOutcome, result.value, result.value?.data].filter(value => value && typeof value === 'object' && !Array.isArray(value));
    if (!facts.length) return 'unknown';
    if (facts.some(value => ['error', 'rejected', 'conflict', 'failed'].includes(value.status) || value.failed > 0)) return 'failed';
    if (facts.some(value => value.unknown > 0 || value.status !== undefined && !['completed', 'ok'].includes(value.status))) return 'unknown';
    return facts.some(value => value.error) ? 'failed' : 'succeeded';
  }
  return 'succeeded';
}

export function behaviorPrompt(task, chinese = false, helperToolsDirectory = '', { platform = 'win32', operationApproval = 'host', progressMinutes = 10 } = {}) {
  const helperRoot = typeof helperToolsDirectory === 'string' ? helperToolsDirectory.trim() : '';
  const status = task ? `Task allowance: ${task.maxCalls || 'no fixed call cap'} calls, ${task.maxMs ? Math.round(task.maxMs / 60000) : 'no fixed'} minutes; used ${task.calls}. Remaining ${task.maxCalls ? Math.max(0, task.maxCalls - task.calls) : 'uncapped'} calls and ${task.maxMs ? Math.ceil(Math.max(0, task.maxMs - task.elapsedMs) / 1000) : 'uncapped'} seconds. State: ${task.state}.` : 'No active task.';
  return [
    'First identify the actual user request. Full tool permission is not an instruction to invent work. For vague feedback, discussion, ideas or an unfinished description, briefly reply or ask what the user wants before broad investigation, edits or a long task. Once an actionable task is clear, complete only that authorized scope; do not add unrelated changes, dependencies or features. Inspect existing implementation first. Use explicit absolute file paths and search roots.',
    operationApproval === 'strict' ? 'Shells, code runners, composite and unknown tools require single-operation plugin approval. The shared directory grants no additional permissions.' : 'Use the existing DSH permission setting. Do not add LoopGuard per-tool approvals or ask for confirmation again for actions already authorized by the user. The guard does not grant permissions denied by DSH or the operating system.',
    `This task is one bounded autonomous work window. Give concise visible progress about every ${progressMinutes || 'configured'} minutes, then continue the original unfinished task without asking for another approval. Before the total time allowance ends, stop expanding work and give results, blockers and unfinished items. Do not start another window automatically. A progress report is not permission for new scope.`,
    task?.replyWatch?.checkpoint?.kind === 'final' ? 'The work window is ending now. Use existing evidence only, make no tool calls, give the closing reply and stop.' : '',
    helperRoot ? `Shared auxiliary-tool directory: ${JSON.stringify(helperRoot)}. If missing and its drive is available, create it at this exact location. Use the fallback only if the drive is unavailable.` : 'No shared auxiliary-tool directory is configured; use the installation fallback.',
    'Before creating an auxiliary script or utility, search the shared auxiliary-tool directory and existing nested collections and usage notes; check purpose, arguments and runtime, then reuse a suitable tool. New tools belong in <shared-directory>/<tool-name>/ with code, README, logs and outputs together. Do not scatter helper files or reorganize existing collections. Project source code, formal project tests and requested deliverables keep their normal structure.',
    'Installation fallback: verify the actual DSH application installation directory and use a nearby sibling DSH-gongju. Never infer installation from the workspace, shell cwd, node.exe or plugin dependencies. If verification, creation or writing fails, explain the blocker; never silently fall back to the project workspace.',
    'For nontrivial features, integrations, parsers, crawlers, algorithms or utilities without a suitable local implementation, search GitHub BEFORE implementing. Check README, license and core usage; prefer suitable maintained code. State the chosen solution or why candidates do not fit. If offline, say so; do not invent search results. Simple local fixes need no artificial search. New dependencies require approval.',
    'Run necessary verification; repeat reads or tests when evidence changes. After repeated identical failures, change approach or report the blocker.',
    ...(platform === 'win32' ? [
      'On Windows, run noninteractive debugging hidden/headless (windowsHide, CreateNoWindow or Start-Process -WindowStyle Hidden), collecting bounded output through pipes or logs.',
      'For necessary visible test windows, inspect monitors first. Place only task-created windows completely inside a secondary working area, accounting for negative coordinates and DPI. Clear maximization while hidden, cap size, verify actual outer bounds before showing without activation. If containment is uncertain keep hidden or close only your test window. No foreground/focus/raise, topmost or Alt-Tab; never move or change existing game/player windows or display settings. Without a secondary screen, ask before a necessary visible primary-screen test.',
      'For delivered EXE/installers/scripts/shortcuts, distinguish terminal startup from double-click or shortcut with ordinary user privileges at the final location. Verify the real entry point where feasible; otherwise report that it remains unverified. Report only observed security prompts and signature status actually checked; launch success is not signing trust. A valid signature does not guarantee SmartScreen reputation. Do not perform these bypasses without explicit user authorization: remove download marks, suppress protection/prompts, install certificates or obtain signing credentials to pass acceptance.'
    ] : []),
    'When the user interrupts with a side/progress question, briefly reply then CONTINUE the original unfinished task within the SAME allowance. Preserve its objective and next steps. An interim answer is not completion. Only explicit stop/replacement, actual completion or a protection boundary changes this; follow-ups do not reset allowances. Do not bypass denials or start unapproved background work.',
    'Report concise factual results and unresolved items. Verify success and cancellation before claiming them; do not expose hidden reasoning. These behavior instructions are not proof of model compliance or OS-level enforcement.',
    chinese ? '默认使用简短中文；代码、命令、路径与专有名词保持原样。尊重用户明确指定的语言。' : 'Use the user’s language and concise output.',
    continuityPrompt(task), status,
  ].join('\n');
}
