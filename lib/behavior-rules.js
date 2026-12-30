// Behavioral guidance is rendered once through the required host context.
import path from 'node:path';
import { goalClosed } from './task-continuity.js';
export const BEHAVIOR_RULES = Object.freeze([
    {
      "id": "scope",
      "title": "任务范围与授权"
    },
    {
      "id": "permission",
      "title": "沿用宿主权限或显式单次审批"
    },
    {
      "id": "allowance",
      "title": "同一任务的进展、时限与收尾"
    },
    {
      "id": "toolbox",
      "title": "共享工具发现与项目归属"
    },
    {
      "id": "reuse",
      "title": "先查已有实现及 GitHub"
    },
    {
      "id": "verification",
      "title": "必要验证与重复失败处理"
    },
    {
      "id": "desktop",
      "title": "Windows 后台隐藏与副屏不抢焦点"
    },
    {
      "id": "delivery",
      "title": "普通用户入口、签名与系统提示核实"
    },
    {
      "id": "followup",
      "title": "用户插话后保留目标并续做"
    },
    {
      "id": "facts",
      "title": "如实报告、可观察证据与未完成事项"
    },
    {
      "id": "language",
      "title": "语言约定"
    },
    {
      "id": "continuity",
      "title": "目标、待办与任务连续性"
    }
]);
export function behaviorPrompt(task, chinese = false, helperToolsDirectory = '', { platform = 'win32', operationApproval = 'host', progressMinutes = 10 } = {}) {
  const helperRoot = typeof helperToolsDirectory === 'string' ? helperToolsDirectory.trim() : '';
  const status = task ? `Task allowance: ${task.maxCalls || 'no fixed call cap'} calls, ${task.maxMs ? Math.round(task.maxMs / 60000) : 'no fixed'} minutes; used ${task.calls}. Remaining ${task.maxCalls ? Math.max(0, task.maxCalls - task.calls) : 'uncapped'} calls and ${task.maxMs ? Math.ceil(Math.max(0, task.maxMs - task.elapsedMs) / 1000) : 'uncapped'} seconds. State: ${task.state}.` : 'No active task.';
  return [
    'First identify the actual user request. Full tool permission is not an instruction to invent work. For vague feedback, discussion, ideas or an unfinished description, briefly reply or ask what the user wants before broad investigation, edits or a long task. Once an actionable task is clear, complete only that authorized scope; do not add unrelated changes, dependencies or features. Inspect existing implementation first. Keep the original request and explicit completion criteria; the newest user correction takes priority. Generated goals and todos do not grant new authority. Deliver and stop when the requested result is ready. Use explicit absolute file paths and search roots.',
    operationApproval === 'strict' ? 'Shells, code runners, composite and unknown tools require single-operation plugin approval. The shared directory grants no additional permissions.' : 'Use the existing DSH permission setting. Do not add LoopGuard per-tool approvals or ask for confirmation again for actions already authorized by the user. The guard does not grant permissions denied by DSH or the operating system.',
    `This task is one bounded autonomous work window. ${progressMinutes > 0 ? `Give concise visible progress about every ${progressMinutes} minutes, then continue the original unfinished task without asking for another approval.` : 'Periodic progress replies are disabled; continue authorized work and answer user follow-ups normally.'} Before the total time allowance ends, stop expanding work and give results, blockers and unfinished items. Do not start another window automatically. A progress report is not permission for new scope.`,
    task?.replyWatch?.checkpoint?.kind === 'final' ? 'The work window is ending now. Use existing evidence only, make no tool calls, give the closing reply and stop.' : '',
    helperRoot
    ? `Shared toolbox: ${JSON.stringify(helperRoot)}; entry: ${JSON.stringify(path.join(helperRoot, 'shared-toolbox', 'toolbox.ps1'))}. Use search <keywords>, show <id>, then run <id> <arguments>; reuse confirmed usage within this task. If the entry is unavailable, report it and continue authorized work in the project workspace.`
    : 'No shared toolbox is configured. Continue authorized work in the project workspace; configure an existing toolbox when needed.',
    'New helpers and task outputs stay in the project workspace. Reuse suitable existing tools and configured dependencies. For shared admission only, use toolbox check <candidate>, then admit <candidate> --apply; ownership rules live in the toolbox.',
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
export function createBehaviorModule(execution, config = {}) {
  return { id:'behavior', rules:BEHAVIOR_RULES, render:agent => behaviorPrompt(
      execution?.current(agent?.session?.id), execution?.chinese ?? config.chinesePreset,
      execution?.helperToolsDirectory ?? config.helperToolsDirectory,
      {platform:process.platform,operationApproval:execution?.operationApproval ?? config.operationApproval ?? 'host',progressMinutes:execution ? execution.progressWatch.limitMs/60000 : config.progressMinutes ?? 10}) };
}

export function continuityPrompt(t) {
  if (!t) return '';
  const s = t.continuity ?? {};
  return [
    s.total ? 'Root checklist: ' + s.done + ' of ' + s.total + ' marked done. Verify against the user requirements before closing.' : '',
    goalClosed(t) ? 'The native goal is ' + s.phase + '. Give the outcome or blocker and do not independently restart it.' : '',
    s.stalled ? 'Several searches or status checks yielded no new observable result. Avoid tight polling. Wait appropriately, change approach within scope, or explain the blocker.' : '',
    t.recovered ? 'User elected to resume this interrupted task. Recheck the last successful step and uncertain actions before any retry. Never duplicate a side effect without verifying its result.' : ''
  ].filter(Boolean).join('\n');
}
export function progressMessageText(t,kind) { const c=t.replyWatch.checkpoint;return kind === 'report'
  ? 'The user requested periodic progress replies within one bounded autonomous task. Give a short visible reply in the user’s language: what is known to be done, what remains or is blocked, and the immediate next step. Use only existing conversation and tool evidence. Do not use tools, research, delegate, or claim unverified results. If the user never specified an actionable task, say what needs clarification rather than inventing work. ' + (c.kind === 'final' ? 'This task window is ending: explain the result or unfinished items, then stop. Do not promise automatic continuation.' : 'Finish this brief reply now; the guard will continue the original task automatically, without another approval.')
  : c.fallback ? 'The progress report had no usable response. Continue only the original unfinished authorized work. Do not repeat completed actions. New user instructions take priority.'
  : 'The required progress reply has finished. Continue only the original explicitly authorized unfinished task, without asking for another approval already granted by DSH. Do not invent a task or expand its scope. If it is already complete, give the result and stop. New user instructions take priority.'; }
