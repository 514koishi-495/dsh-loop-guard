import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import stableStringify from './vendor/fast-json-stable-stringify.cjs';
import isPathInside from './vendor/is-path-inside.js';

const READ_FILES = new Set(['read']);
const WRITE_FILES = new Set(['write', 'edit']);
const SEARCH_FILES = new Set(['glob', 'grep']);
const LOCAL_STATUS = new Set(['get_goal', 'update_goal', 'todo_write', 'todowrite', 'job_list', 'job_output']);
const CHILDREN = new Set(['subagent', 'subagent_fork']);
// Reviewed against dsh-ops 0.5.7 owning schemas. Never trust an arbitrary ops_* prefix.
const OPS_READ = new Set(['ops_inspect_local_file', 'ops_stat', 'ops_read_table', 'ops_read_docx', 'ops_read_pdf', 'ops_diff']);
const OPS_WRITE = new Set(['ops_write_file', 'ops_edit_file']);
const OPS_RESULTS = new Set([...OPS_READ, ...OPS_WRITE, 'ops_read_files', 'ops_glob', 'ops_grep', 'ops_discover', 'ops_replace', 'ops_copy', 'ops_move', 'ops_remove', 'ops_bash', 'ops_result', 'ops_batch']);
const SECRET_PATH = /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.ssh|\.aws|\.gnupg|\.?credentials(?:\.[^\\/]*)?|\.(?:npmrc|pypirc|netrc)|id_(?:rsa|dsa|ecdsa|ed25519)|[^\\/]*\.(?:pem|key|pfx|p12))(?:$|[\\/])/i;
const SECRET_TEXT = /(?:bearer\s+\S+|(?:api[_-]?key|password|secret|access[_-]?token|authorization)\s*[=:]|sk-[a-z0-9]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;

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
    if (/token|password|secret|authorization|cookie|key|content|old_string|new_string|body|headers/i.test(key)) preview[key] = '内容已隐藏，请核对原生工具卡';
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

export function behaviorPrompt(task, chinese = false) {
  const status = task ? `Task allowance: ${task.maxCalls} calls, ${Math.round(task.maxMs / 60000)} minutes. Used ${task.calls} calls. State: ${task.state}.` : 'No active task.';
  return [
    'Stay within the user request. Complete ordinary authorized workspace work directly; do not add unrelated refactors, dependencies, documents or features.',
    'Use explicit absolute paths for file operations and search roots so the guard can verify the actual scope. Shell, code runners, composite tools and unknown tools require a single-operation approval.',
    'Inspect the existing implementation before editing. For any nontrivial feature, library/framework integration, parser, crawler, algorithm or utility module, search GitHub for maintained implementations BEFORE writing the implementation. Prefer adapting mature suitable code over reinventing it. Inspect the README, license and core usage first; do not read entire repositories without a reason.',
    'State which existing solution you will reuse or why the candidates are unsuitable (too heavy, incompatible, unmaintained, license constraints or genuinely custom requirements). If GitHub/network access is unavailable, report that limitation before proceeding; do not claim that a search happened. Simple local fixes do not require an artificial search. Ask for approval before installing a new dependency.',
    'Use necessary verification. Re-read or re-test when changes or new evidence require it. After repeated identical failures, change the approach or report the blocker.',
    'When delivering an executable, installer, launch script or shortcut, distinguish terminal launch from the actual end-user entry point (double-click or shortcut). Where feasible, verify the final delivered artifact at its delivered location with ordinary user privileges through the normal OS launch path. Report the entry point and privilege level actually tested. If end-user launch was not tested, explicitly say it remains unverified; an elevated or terminal-only run is not proof that double-click launch passed. These checks apply only to the requested deliverables, not unrelated installed programs.',
    'For Windows deliverables, report observed security prompts and the signature status actually checked (unsigned, valid, invalid or unverified). Launch success does not establish signature trust; a valid signature does not guarantee SmartScreen reputation. Do not suppress security prompts, remove download-zone metadata, change system protection, install trusted certificates or obtain/use signing credentials merely to make a test pass without explicit user authorization. Report remaining signing or reputation limitations honestly.',
    'Do not work around a denial, create background work without approval, or reset task allowances. A user follow-up is not an allowance extension.',
    'When the user interrupts ongoing work with a progress question or side question, answer it briefly, then CONTINUE the original unfinished task within the SAME allowance. Preserve the original objective and remaining steps. An interim answer is not task completion. If more tool work remains, continue with the next required tool calls after the short answer rather than ending the turn. Only an explicit stop/replacement instruction, actual completion or a safety/budget boundary changes this. Do not silently drop the original task when replying to an interruption.',
    'Give a concise factual result and unresolved items. Never claim a process stopped or a change succeeded without evidence. Do not expose hidden reasoning.',
    chinese ? '默认使用简短中文；代码、命令、路径与专有名词保持原样。尊重用户明确指定的语言。' : 'Use the user’s language and concise output.',
    status,
  ].join('\n');
}
