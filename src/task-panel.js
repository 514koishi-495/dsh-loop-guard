function createTaskControls(react) {
  const h = react.createElement;
  const states = { running: '运行中', 'waiting-approval': '等待审批', stopping: '正在停止', stopped: '已停止', completed: '运行结束' };
  const elapsed = ms => Math.floor(Math.max(0, ms) / 60000) + ':' + String(Math.floor(Math.max(0, ms) / 1000) % 60).padStart(2, '0');
  function TaskControlPanel({ sessionId }) {
    const [data, setData] = react.useState(null), [error, setError] = react.useState(''), [busy, setBusy] = react.useState(false);
    const [loadError, setLoadError] = react.useState('');
    const [form, setForm] = react.useState({ minutes: '30', maxCalls: '0', workspace: '' });
    react.useEffect(() => {
      let lastTask;
      setData(null); setError(''); setLoadError('');
      const stop = pollJson('/api/loop-guard/execution?sessionId=' + encodeURIComponent(sessionId), {
        interval: next => ['running', 'waiting-approval', 'stopping'].includes(next?.task?.state) ? 1500 : 15000,
        onData(next) {
          setData(next); setLoadError('');
          if (lastTask !== (next.task?.id || null)) { lastTask = next.task?.id || null; setForm({ minutes: String(next.task ? next.task.maxMs / 60000 : next.defaults.minutes), maxCalls: String(next.task?.maxCalls || next.defaults.maxCalls), workspace: next.task?.workspace || next.defaults.workspace || '' }); }
        },
        onError() { setLoadError('数据暂未更新，保留上次结果，稍后重试。'); }
      });
      return stop;
    }, [sessionId]);
    const action = async (kind, fields = {}) => {
      if (!data?.csrf || busy) return; setBusy(true); setError('');
      const controller = new AbortController(), timeout = window.setTimeout(() => controller.abort(), 10000);
      try {
        const response = await fetch('/api/loop-guard/task-action', { method: 'POST', headers: { 'content-type': 'application/json', 'x-loop-guard-token': data.csrf }, signal: controller.signal, body: JSON.stringify({ action: kind, sessionId, taskId: data.task?.id || null, minutes: Number(form.minutes), maxCalls: Number(form.maxCalls), workspace: form.workspace, ...fields }) });
        const result = await response.json(); if (!response.ok) throw new Error(result.error || '操作失败。');
        if ('task' in result) setData(old => ({ ...old, ...result }));
      } catch (failure) { setError(controller.signal.aborted ? '提交响应超时，请以刷新后的审批状态和操作记录为准。' : String(failure.message || failure)); }
      finally { window.clearTimeout(timeout); setBusy(false); window.dispatchEvent(new Event('loopguard:changed')); }
    };
    const exportDiagnostic = () => {
      const summary = { format: 1, plugin: 'dsh-loop-guard', pluginVersion: PLUGIN_VERSION, capturedAt: new Date().toISOString(), ready: data?.ready, task: data?.task ? { state: data.task.state, elapsedMs: data.task.elapsedMs, maxMs: data.task.maxMs, calls: data.task.calls, maxCalls: data.task.maxCalls, members: data.task.members.length, actions: data.task.records.map(r => ({ tool: r.tool, status: r.status, durationMs: r.durationMs })) } : null, background: data?.background };
      const url = URL.createObjectURL(new Blob([JSON.stringify(summary, null, 2)], { type: 'application/json' }));
      const anchor = document.createElement('a'); anchor.href = url; anchor.download = 'dsh-loop-guard-diagnostic.json'; anchor.click(); window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
    const task = data?.task, live = task && ['running', 'waiting-approval', 'stopping'].includes(task.state), health = data?.background, latest = health?.latest, watch = data?.replyWatch;
    const strict = data?.defaults?.operationApproval === 'strict';
    const mb = value => Math.round((value || 0) / 1048576) + ' MB';
    const button = { minHeight: 44, padding: '8px 12px', border: '1px solid var(--lg-border)', borderRadius: 6, color: 'inherit', background: 'transparent', font: 'inherit', cursor: 'pointer' };
    const field = { width: '100%', minWidth: 0, boxSizing: 'border-box', minHeight: 40, padding: 8, border: '1px solid var(--lg-border)', borderRadius: 6, background: 'transparent', color: 'inherit', font: 'inherit' };
    const section = { marginTop: 20, borderTop: '1px solid var(--lg-border)', paddingTop: 16 };
    const approvals = task?.pending.map(p => h('section', { key: p.id, 'aria-label': '待批准 · ' + p.tool, style: { border: '2px solid #b65b00', padding: 12, margin: '12px 0', borderRadius: 6 } }, h('strong', null, '待批准 · ' + p.tool),
      h('p', null, '已等待 ' + elapsed(Date.now() - p.at) + '；此操作尚未执行。'), h('p', null, p.reason), p.target ? h('p', { style: { overflowWrap: 'anywhere' } }, p.target) : null,
      p.changes?.length ? h('ul', null, ...p.changes.map((c, i) => h('li', { key: i, style: { overflowWrap: 'anywhere' } }, ({ add: '新增', update: '修改', delete: '删除', 'move-to': '移至' }[c.kind] || c.kind) + ' · ' + c.path))) : null,
      h('pre', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 180, overflowY: 'auto', fontSize: 12 } }, JSON.stringify(p.preview, null, 2)), h('p', { style: { fontSize: 12 } }, '仅批准这一次。隐藏或截断的参数请先核对原生工具卡。'),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } }, h('button', { type: 'button', style: { ...button, background: '#a64b00', color: '#fff' }, disabled: busy || !!loadError, onClick: () => action('approve', { requestId: p.id, fingerprint: p.hash }) }, busy ? '正在提交…' : '批准这一次'), h('button', { type: 'button', style: button, disabled: busy || !!loadError, onClick: () => action('reject', { requestId: p.id, fingerprint: p.hash }) }, '拒绝'))));
    return h('section', { 'aria-label': '执行边界' },
      h('p', { role: 'status' }, error || loadError || data?.error || (!data ? '正在读取执行保护…' : data.ready ? '执行保护已就绪' : '执行保护不可用，工具调用将被拒绝。')),
      data ? h('p', null, strict ? '当前启用插件逐次审批。' : '自主执行 · 沿用 DSH 权限，无需逐个工具审批。') : null,
      watch?.enabled ? h('p', null, '每 ' + Math.round(watch.intervalMs / 60000) + ' 分钟先回复进展，再继续原任务。' + (task?.maxMs || data?.defaults?.minutes ? '本轮最多 ' + (task ? task.maxMs / 60000 : data.defaults.minutes) + ' 分钟，临近上限收尾后停止。' : '')) : null,
      watch?.checkpoint ? h('p', { role: 'status', style: { borderLeft: '3px solid #b65b00', paddingLeft: 10 } }, watch.checkpoint.notice) : null,
      loadError || error ? h('button', { type: 'button', style: button, disabled: busy, onClick: () => { setError(''); window.dispatchEvent(new Event('loopguard:changed')); } }, '刷新审批状态') : null,
      task?.pending.length ? h('div', { 'aria-live': 'polite' }, h('strong', null, '等待你审批 · ' + task.pending.length + ' 项'), h('p', null, task.state === 'waiting-approval' ? '当前正在等你确认，任务计时已暂停。' : '以下操作等待确认；其他任务成员可能仍在运行。'), ...approvals) : null,
      h('button', { type: 'button', disabled: !data, style: button, onClick: exportDiagnostic }, '导出诊断摘要'),
      health?.enabled ? h('details', { style: section }, h('summary', { style: { cursor: 'pointer', minHeight: 32 } }, '后台健康 · ' + (health.error || health.warnings.length ? '有提醒' : latest ? '采样正常' : '等待采样')),
        h('p', { role: 'status' }, health.error || (health.warnings.length ? health.warnings.map(w => w.text).join(' ') : '当前采样未发现预设阈值异常。')),
        latest ? h('p', { style: { fontVariantNumeric: 'tabular-nums' } }, '连续运行 ' + Math.floor(latest.uptime / 3600) + ' 小时 · 常驻内存 ' + mb(latest.rss) + ' · 堆内存 ' + mb(latest.heapUsed) + ' · 外部内存 ' + mb(latest.external) + ' · 活动资源 ' + latest.resources) : null,
        latest ? h('p', { style: { fontSize: 12 } }, '最近采样：' + new Date(latest.at).toLocaleTimeString() + '；每分钟一次，最多保留 60 次。活动资源是事件循环资源计数，不是系统句柄数。') : null,
        health.trend?.length > 1 ? h('figure', { style: { margin: '12px 0' } }, h('figcaption', null, '最近常驻内存趋势 · ' + mb(health.trend[0].rss) + ' → ' + mb(health.trend.at(-1).rss)), h('svg', { viewBox: '0 0 300 64', role: 'img', 'aria-label': '最近最多六十次常驻内存采样趋势', style: { width: '100%', height: 64 } }, h('polyline', { fill: 'none', stroke: 'currentColor', strokeWidth: 2, points: health.trend.map((sample, i, all) => (i * 296 / (all.length - 1) + 2) + ',' + (60 - 56 * sample.rss / Math.max(...all.map(s => s.rss), 1))).join(' ') }))) : null,
        h('p', null, '接入请求 ' + health.requests.registered + ' 项 · 进行中 ' + health.requests.inflight + ' · 冷却中 ' + health.requests.cooling),
        health.previous ? h('p', { style: { fontSize: 12 } }, '上次运行末条记录：' + new Date(health.previous.at).toLocaleString() + '，常驻内存 ' + mb(health.previous.rss)) : null,
        h('p', { style: { fontSize: 12 } }, '仅提醒，不自动重启。尚未接入的语音和模型刷新请求不会被代管；采样不能保证提前发现崩溃。')) : null,
      task ? h('div', null,
        h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', fontVariantNumeric: 'tabular-nums' } }, h('strong', null, states[task.state] || task.state), h('span', null, elapsed(task.elapsedMs) + (task.maxMs ? ' / ' + elapsed(task.maxMs) : '') + ' · ' + task.calls + (task.maxCalls ? '/' + task.maxCalls : '') + ' 次调用')),
        h('p', { 'aria-live': 'polite' }, (task.maxMs ? '本轮剩余 ' + elapsed(task.remaining?.ms ?? Math.max(0, task.maxMs - task.elapsedMs)) : '未设置总时长上限') + (task.maxCalls ? ' · 剩余 ' + (task.remaining?.calls ?? Math.max(0, task.maxCalls - task.calls)) + ' 次调用' : ' · 不按工具次数打断') + '。'),
        live && watch?.enabled ? h('p', null, '距下次进展回复约 ' + elapsed(watch.nextReportMs || 0) + '；汇报后自动继续，不刷新本轮总时限。') : null,
        task.warnings?.length ? h('p', { role: 'status' }, task.warnings.join(' ')) : null,
        task.members.length > 1 ? h('details', null, h('summary', null, '任务成员与调用 · ' + task.members.length + ' 项'), ...((task.memberUsage || task.members.map(id => ({ id, calls: task.memberCalls?.[id] || 0 }))).map(row => h('p', { key: row.id }, (row.id === task.root ? '主任务 ' : '子代理 ') + row.id.slice(-8) + (row.parent ? ' ← ' + row.parent.slice(-8) : '') + ' · 本任务 ' + row.calls + ' 次调用 · 会话累计输入 ' + (row.input || 0).toLocaleString() + ' / 输出 ' + (row.output || 0).toLocaleString() + ' token'))) ) : null,
        task.maxMs ? h('progress', { value: Math.min(task.elapsedMs, task.maxMs), max: task.maxMs, 'aria-label': '任务运行时间', style: { width: '100%', height: 8, marginTop: 12 } }) : null,
        h('p', null, task.current.length ? '当前：' + task.current.map(r => r.tool + (r.target ? ' · ' + r.target : '')).join('；') : task.reason || (task.state === 'waiting-approval' ? '等待你批准或拒绝下方操作，当前暂停计时。' : '暂时没有正在执行的工具。')),
        task.progress.length ? h('p', { 'aria-live': 'polite' }, task.progress.at(-1).text) : null,
        live ? h('button', { type: 'button', style: button, disabled: busy || task.state === 'stopping', onClick: () => action('stop') }, task.state === 'stopping' ? '正在等待执行收束' : '停止当前任务') : null,
        task.jobs.length ? h('section', null, h('strong', null, '后台作业'), ...task.jobs.map(j => h('p', { key: j.id }, j.id + ' · ' + j.status))) : null) : null,
      h('details', { style: section }, h('summary', { style: { minHeight: 36, cursor: 'pointer' } }, '高级：调整本轮上限与工作区'), h('form', { onSubmit: e => { e.preventDefault(); void action(task && task.state !== 'completed' ? 'extend' : 'start'); } }, h('p', null, '日常直接发送任务即可。运行中的普通追问和自动汇报不刷新总时限；结束后新的用户消息可开始新一轮。0 表示不设该项上限。'),
        h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 } }, ...[['minutes', '本轮分钟上限', 1440], ['maxCalls', '工具调用上限', 10000]].map(([key, label, max]) => h('label', { key }, label, h('input', { type: 'number', min: 0, max, step: 1, required: true, value: form[key], onChange: e => setForm(old => ({ ...old, [key]: e.target.value })), style: field })))),
        h('label', { style: { display: 'block', marginTop: 12 } }, '工作区绝对路径', h('input', { type: 'text', value: form.workspace, onChange: e => setForm(old => ({ ...old, workspace: e.target.value })), style: field })), h('p', { style: { fontSize: 12 } }, strict ? '当前 strict 模式根据工作区额外逐次审批。' : '工作区设置不改变 DSH 自身的权限。'),
        h('button', { type: 'submit', disabled: busy || !data?.ready || task?.state === 'stopping', style: button }, busy ? '处理中…' : task && task.state !== 'completed' ? '确认调整本任务额度' : '确认开始新任务'))),
      task ? h('section', { style: section }, h('strong', null, '本任务操作记录'), h('p', null, task.reason || '任务仍在运行。'), h('p', null, '实际进入执行 ' + task.executed + ' 次；保留最近 200 条。'), ...task.records.map((r, i) => h('div', { key: r.session + ':' + r.callId + ':' + i, style: { padding: '8px 0', borderBottom: '1px solid var(--lg-border)', overflowWrap: 'anywhere' } }, h('div', null, r.tool + ' · ' + ({ running: '运行中', succeeded: '成功', failed: '失败', unknown: '状态未确认' }[r.status] || r.status) + ' · ' + elapsed(r.durationMs)), r.target ? h('div', { style: { fontSize: 12 } }, r.target) : null)), h('p', { style: { fontSize: 12 } }, task.unverified)) : null);
  }
  return { TaskControlPanel, states, elapsed };
}
