export const ACTIVE = new Set(['running', 'waiting-approval']);
export const TERMINAL_JOBS = new Set(['completed', 'failed', 'killed', 'finished', 'succeeded']);
export const isFinished = j => TERMINAL_JOBS.has(j.status) || j.manuallyConfirmed === true;
export const TASK_EVENTS = new Set(['job/registered', 'job/settled', 'turn/start', 'turn/end']);
export const deny = (reason, code = 'LOOP_GUARD_EXECUTION') => ({ kind: 'deny', reason, info: { name: 'LoopGuard', code, reason } });
export const errorResult = reason => ({ isError: true, content: [{ type: 'text', text: reason }], error: { message: reason, info: { name: 'LoopGuard', code: 'LOOP_GUARD_EXECUTION' } } });
export const boundedInteger = (value, minimum, maximum) => Number.isSafeInteger(value) && value >= minimum && value <= maximum;

export const NEVER_BLOCK = new Set([
    'todo_write',
    'todo_read',
    'job_list',
    'job_output',
    'job_kill',
    'ask_user_question',
    'update_goal',
    'get_goal',
    'acp_status',
    'acp_cache',
    'search_context'
]);
