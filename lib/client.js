/**
 * dsh-loop-guard — browser half.
 *
 * Hand-written `__ModuleLoader__` bundle (no build step): one compact badge in
 * the session header's action row showing this session's billed input tokens
 * (session total · current turn, subagents included). Data comes from the
 * server half's same-origin `GET /api/loop-guard/usage` endpoint, polled every
 * 1.5s with a simple backoff. Any failure renders nothing: a guard's badge must
 * never be the thing that breaks a session header.
 */
window.__ModuleLoader__.load({
	id: "dsh-loop-guard",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		let react = require("react");
		let reactDom = require("react-dom");
		let react_jsx_runtime = require("react/jsx-runtime");

		//#region constants
		const NS = "loop-guard";
        const PLUGIN_VERSION = '2.0.0-rc.13';
		const USAGE_PATH = "/api/loop-guard/usage";
		/** Poll cadence while the endpoint answers, and the backoff ceiling after failures. */
		const POLL_MS = 1500;
		const POLL_MAX_MS = 10000;
		/** A poll that neither answers nor fails must not wedge the badge: give up on it after this. */
		const FETCH_TIMEOUT_MS = 10000;
		/** Flip to true to trace poll failures in the console; off by default. */
		const DEBUG = false;
		//#endregion

        // One request at a time; hidden surfaces stop polling until visible again.
        function pollJson(url, { interval = 3000, onData, onError }) {
          let closed = false, inFlight = false, timer, controller, failures = 0, latest, revision = 0, refreshPending = false;
          const visible = () => typeof document === 'undefined' || !document.hidden;
          const delay = () => failures ? Math.min(60000, 3000 * 2 ** Math.min(5, failures)) : (typeof interval === 'function' ? interval(latest) : interval);
          const load = async () => {
            if (closed || inFlight || !visible()) return;
            const generation = revision;
            inFlight = true; controller = new AbortController();
            const guard = window.setTimeout(() => controller.abort(), 10000);
            try {
              const response = await fetch(url, { cache: 'no-store', headers: { accept: 'application/json' }, signal: controller.signal });
              if (!response.ok) throw new Error('HTTP ' + response.status);
              const value = await response.json();
              if (!closed && generation === revision) { latest = value; failures = 0; onData(value); }
            } catch (error) {
              if (!closed && visible() && generation === revision) { failures++; onError?.(error); }
            } finally {
              window.clearTimeout(guard); inFlight = false; controller = null;
              if (!closed && visible()) {
                if (refreshPending) { refreshPending = false; void load(); }
                else timer = window.setTimeout(load, delay());
              }
            }
          };
          const visibility = () => {
            window.clearTimeout(timer);
            if (visible()) { failures = 0; void load(); } else controller?.abort();
          };
          if (typeof document !== 'undefined') document.addEventListener('visibilitychange', visibility);
          void load();
          const stop = () => { closed = true; window.clearTimeout(timer); controller?.abort(); window.removeEventListener?.('loopguard:changed', stop.refresh); if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', visibility); };
          stop.refresh = () => { revision++; window.clearTimeout(timer); if (inFlight) refreshPending = true; else if (!closed) void load(); };
          window.addEventListener?.('loopguard:changed', stop.refresh);
          return stop;
        }


		//#region formatting
		/** Group thousands for the hover title. */
		function groupThousands(value) {
			return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
		}

		/** Compact form: `999` → "999", `12345` → "12.3K", `1.6e6` → "1.6M", `2.5e9` → "2.5B". */
		function formatTokens(value) {
			const n = typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
			if (n < 1000) return String(n);
			if (n < 1000000) return `${(n / 1000).toFixed(1)}K`;
			if (n < 1000000000) return `${(n / 1000000).toFixed(1)}M`;
			return `${(n / 1000000000).toFixed(1)}B`;
		}

		/** Estimated spend: two decimals behind a yuan sign — `0.02` → "¥0.02", `12.34` → "¥12.34". */
		function formatCny(value) {
			const n = typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
			return `¥${n.toFixed(2)}`;
		}

		/** Locale-safe template interpolation: `translate("key", {a})` replaces `{a}`. */
		function interpolate(template, params) {
			if (typeof template !== "string" || params === void 0) return template;
			return template.replace(/\{(\w+)\}/g, (match, key) => (Object.hasOwn(params, key) ? String(params[key]) : match));
		}
		//#endregion

		//#region dictionaries
		const zh = {
			"badge.session": "会话",
			"badge.turn": "本轮",
			"badge.cost": "消耗",
			"badge.costTitle": "估算 {cny}",
			"badge.round": "第 {n} 轮",
			"badge.aria": "预算用量",
			"badge.title": "会话累计输入 {sessionInput} token · 本轮（含子代理）{turnInput} token",
			"badge.tripped.turn": "本轮预算已到线",
			"badge.tripped.session": "会话预算已到线",
			"badge.tripped.family": "子代理家族预算已到线"
		};
		const en = {
			"badge.session": "Session",
			"badge.turn": "Turn",
			"badge.cost": "Cost",
			"badge.costTitle": "estimate {cny}",
			"badge.round": "round {n}",
			"badge.aria": "Budget usage",
			"badge.title": "Session input {sessionInput} tokens · this turn, subagents included {turnInput} tokens",
			"badge.tripped.turn": "turn budget reached",
			"badge.tripped.session": "session budget reached",
			"badge.tripped.family": "subagent-family budget reached"
		};
		//#endregion

		//#region usage payload
		/** Tolerant number read: a missing or non-numeric counter reads as 0. */
		function numberOr0(value) {
			return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
		}

		/**
		 * Estimated spend out of a payload's `cost` block, or null when there is
		 * none — an older server, or `DSH_LOOP_GUARD_COST` turned off. Absent
		 * means "render no cost at all", never a zero.
		 */
		function readCost(raw) {
			if (raw === null || typeof raw !== "object") return null;
			if (typeof raw.cny !== "number" || !Number.isFinite(raw.cny)) return null;
			return {
				cny: Math.max(0, raw.cny),
				model: typeof raw.model === "string" ? raw.model : "",
				pricesAsOf: typeof raw.pricesAsOf === "string" ? raw.pricesAsOf : ""
			};
		}

		/**
		 * Pick the headline counters out of a usage payload, or null when the
		 * payload is not a usable one. The server half owns the shape; the
		 * fields may all be absent while it is not mounted yet.
		 */
		function readUsage(payload) {
			if (payload === null || typeof payload !== "object" || payload.ok !== true) return null;
			const session = payload.session !== null && typeof payload.session === "object" ? payload.session : {};
			const turn = payload.turn !== null && typeof payload.turn === "object" ? payload.turn : {};
			const tripped = payload.tripped !== null && typeof payload.tripped === "object" ? payload.tripped : {};
			return {
				sessionInput: numberOr0(session.totalInput),
				turnInput: numberOr0(turn.total),
				// The turn number the host stamped on the request — the same counter the
				// context window itself advances by. 0 means "no turn charged yet".
				turnNo: numberOr0(session.turn),
				cost: readCost(payload.cost),
				trippedTurn: tripped.turn === true,
				trippedSession: tripped.session === true,
				trippedFamily: tripped.family === true,
				execution: payload.execution || null,
				coverage: payload.coverage || null,
				updatedAt: payload.updatedAt || 0,
				backgroundWarning: payload.backgroundWarning === true
			};
		}
		//#endregion

		//#region badge component
		function createTaskControls(react) {
  const h = react.createElement;
  const states = { running: '运行中', 'waiting-approval': '等待审批', stopping: '正在停止', stopped: '已停止', completed: '运行结束' };
  const elapsed = ms => Math.floor(Math.max(0, ms) / 60000) + ':' + String(Math.floor(Math.max(0, ms) / 1000) % 60).padStart(2, '0');
  function TaskControlPanel({ sessionId }) {
    const [data, setData] = react.useState(null), [error, setError] = react.useState(''), [busy, setBusy] = react.useState(false);
    const [loadError, setLoadError] = react.useState('');
    const [form, setForm] = react.useState({ minutes: '', maxCalls: '', workspace: '' });
    const [receipt, setReceipt] = react.useState(null);
    const fieldsFor = next => {
      const task = next.task, current = task && ['running', 'waiting-approval', 'stopping'].includes(task.state);
      return { id: task?.id ?? null, revision: task?.revision ?? 0, current: !!current,
        minutes: String(current ? task.maxMs / 60000 : next.defaults.minutes),
        maxCalls: String(current ? task.maxCalls : next.defaults.maxCalls),
        workspace: current ? task.workspace : next.defaults.workspace };
    };
    react.useEffect(() => {
      setData(null); setError(''); setLoadError(''); setReceipt(null);
      const stop = pollJson('/api/loop-guard/execution?sessionId=' + encodeURIComponent(sessionId), {
        interval: next => ['running', 'waiting-approval', 'stopping'].includes(next?.task?.state) ? 1500 : 15000,
        onData(next) {
          setData(next); setLoadError('');
          const fresh = fieldsFor(next);
          setForm(old => old.id === fresh.id && old.current === fresh.current && old.dirty ? old : fresh);
          setReceipt(old => {
            if (!old || old.id !== fresh.id || old.revision !== fresh.revision || !fresh.current) return null;
            return { ...old, verified: old.minutes === fresh.minutes && old.maxCalls === fresh.maxCalls && old.workspace === fresh.workspace };
          });
        },
        onError() { setLoadError('数据暂未更新，保留上次结果，稍后重试。'); }
      });
      return stop;
    }, [sessionId]);
    const action = async (kind, fields = {}) => {
      if (!data?.csrf || busy) return; setBusy(true); setError(''); setReceipt(null);
      const controller = new AbortController(), timeout = window.setTimeout(() => controller.abort(), 10000);
      try {
        const settings = kind === 'start' || kind === 'extend';
        const response = await fetch('/api/loop-guard/task-action', { method: 'POST', headers: { 'content-type': 'application/json', 'x-loop-guard-token': data.csrf }, signal: controller.signal, body: JSON.stringify({ action: kind, sessionId, taskId: settings ? form.id : data.task?.id ?? null, revision: form.revision, minutes: Number(form.minutes), maxCalls: Number(form.maxCalls), workspace: form.workspace, ...fields }) });
        const result = await response.json(); if (!response.ok || !result.ok) throw new Error(result.error || '操作失败。');
        if (settings) {
          const accepted = fieldsFor(result);
          setForm(accepted); setReceipt(accepted);
        }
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
    const outline = task?.outline, recovery = task?.recovery;
    const phase = { active: '进行中', complete: '已完成', blocked: '受阻', paused: '已暂停' }[outline?.phase];
    const notice = watch?.local || watch?.checkpoint;
    const strict = data?.defaults?.operationApproval === 'strict';
    const conflict = data && (form.revision !== (task?.revision ?? 0) || form.id !== (task?.id ?? null));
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
      watch?.enabled ? h('p', null, '每 ' + Math.round(watch.intervalMs / 60000) + ' 分钟检查进展，近期回复计入本期，无新记录时显示本地状态。' + ((task ? task.maxMs : data?.defaults?.minutes) ? '本轮最多 ' + (task ? task.maxMs / 60000 : data.defaults.minutes) + ' 分钟，临近上限收尾后停止。' : '')) : null,
      notice && !['cancelled', 'superseded'].includes(notice.phase) ? h('p', { role: 'status', style: { borderLeft: '3px solid #b65b00', paddingLeft: 10 } }, notice.notice) : null,
      task?.budgetSource ? h('p', null, '触发预算限制的成员 · ' + (task.budgetSource === task.root ? '主任务' : '子代理 ' + task.budgetSource.slice(-8))) : null,
      loadError || error ? h('button', { type: 'button', style: button, disabled: busy, onClick: () => { setError(''); window.dispatchEvent(new Event('loopguard:changed')); } }, '刷新审批状态') : null,
      task?.pending.length ? h('div', { 'aria-live': 'polite' }, h('strong', null, '等待你审批 · ' + task.pending.length + ' 项'), h('p', null, task.state === 'waiting-approval' ? '当前正在等你确认，任务计时已暂停。' : '以下操作等待确认；其他任务成员可能仍在运行。'), ...approvals) : null,
      outline ? h('details', { open: !!recovery || outline.stalled, style: { ...section, overflowWrap: 'anywhere' } },
        h('summary', { style: { cursor: 'pointer', minHeight: 32 } }, recovery ? '中断恢复' : '任务目标与进展'),
        recovery ? h('p', null, task.reason || '原任务已停止。') : null,
        h('p', null, '原始要求 · ' + (outline.original || '请查看原会话')),
        outline.latest ? h('p', null, '最近补充 · ' + outline.latest) : null,
        h('p', null, '完成条件 · ' + (outline.criteria || '以用户在会话中的交付要求为准')),
        outline.remaining ? h('p', null, '用户标注的剩余工作 · ' + outline.remaining) : null,
        phase ? h('p', null, 'DSH 目标（' + phase + '）' + (outline.goal || '详见原会话')) : null,
        outline.total ? h('p', null, '模型待办已勾选 ' + outline.done + '/' + outline.total + ' 项，须按用户要求验收。') : null,
        outline.completed?.length ? h('p', null, '已勾选 · ' + outline.completed.join('、')) : null,
        outline.next?.length ? h('strong', null, '待核对的工作') : null,
        outline.next?.length ? h('ul', null, ...outline.next.map((item, i) => h('li', { key: i }, item))) : null,
        outline.lastSuccess ? h('p', null, '最近成功的工具 · ' + outline.lastSuccess.tool) : null,
        outline.stalled ? h('p', { role: 'status' }, '近期 ' + outline.unchanged + ' 次查询未见新结果。请核对等待条件，此提醒不会自动停止任务。') : null,
        recovery ? h('div', null,
          h('p', null, '记录中结果未知 ' + outline.unknown + ' 项，未确认结束的作业 ' + task.jobs.filter(j => !j.manuallyConfirmed && ['running','stopping','unknown'].includes(j.status)).length + ' 项。重试前请核对实际结果。'),
          h('p', null, (task.maxMs ? '可用时间 ' + elapsed(task.remaining.ms) : '时间不限') + (task.maxCalls ? ' · 可用调用 ' + task.remaining.calls + ' 次' : ' · 调用次数不限')),
          h('p', null, recovery.blocked || (recovery.armed ? '等待你在本会话发送下一条指令，沿用剩余额度。' : '选定后需在本会话发消息才继续。沿用剩余额度，原审批失效。')),
          recovery.armed || !recovery.blocked ? h('button', { type: 'button', style: button, disabled: busy || !!loadError, onClick: () => action(recovery.armed ? 'cancel-recovery' : 'recover') }, recovery.armed ? '取消恢复' : '下条消息恢复原任务') : null) : null) : null,
      h('button', { type: 'button', disabled: !data, style: button, onClick: exportDiagnostic }, '导出诊断摘要'),
      health?.enabled ? h('details', { style: section }, h('summary', { style: { cursor: 'pointer', minHeight: 32 } }, '后台健康 · ' + (health.level === 'warning' ? '资源或采样异常' : health.level === 'partial' ? '部分采样不可用' : health.level === 'maintenance' ? '维护建议' : latest ? '采样正常' : '等待采样')),
        h('p', { role: 'status' }, [health.error, ...health.warnings.map(w => w.text)].filter(Boolean).join(' ') || '当前宿主采样未触发异常阈值。'),
        latest ? h('p', { style: { fontVariantNumeric: 'tabular-nums' } }, '宿主连续运行 ' + Math.floor(latest.uptime / 3600) + ' 小时 · 常驻内存 ' + mb(latest.rss) + ' · 堆内存 ' + mb(latest.heapUsed) + ' · 外部内存 ' + mb(latest.external) + ' · 活动资源 ' + latest.resources) : null,
        latest ? h('p', { style: { fontSize: 12 } }, '最近采样：' + new Date(latest.at).toLocaleTimeString() + '；每分钟一次，最多保留 60 次。活动资源是事件循环资源计数，不是系统句柄数。') : null,
        health.maintenance?.length ? h('p', null, '维护建议 · ' + health.maintenance.join(' ')) : null,
        health.processes?.enabled ? h('div', null,
          h('strong', null, '关联进程'),
          health.processes.latest ? h('div', null,
            ...[['desktop', '桌面界面组'], ['children', '宿主子进程']].map(([key, label]) => {
              const group = health.processes.latest[key];
              return h('p', { key }, label + (group ? ' · ' + group.count + ' 个 · 工作集 ' + mb(group.rss) + ' · 句柄 ' + group.handles : ' · 未识别到桌面父进程'));
            }),
            h('p', { style: { fontSize: 12 } }, '最近采样 ' + new Date(health.processes.latest.at).toLocaleTimeString() + '，每五分钟一次。界面组包含渲染与 GPU 进程。子进程包含工具和辅助服务。工作集可能重复计算共享内存。')) :
            h('p', null, health.processes.error || '正在读取关联进程…')) : h('p', null, '当前运行环境仅监测宿主。'),
        health.trend?.length > 1 ? h('figure', { style: { margin: '12px 0' } }, h('figcaption', null, '最近常驻内存趋势 · ' + mb(health.trend[0].rss) + ' → ' + mb(health.trend.at(-1).rss)), h('svg', { viewBox: '0 0 300 64', role: 'img', 'aria-label': '最近最多六十次常驻内存采样趋势', style: { width: '100%', height: 64 } }, h('polyline', { fill: 'none', stroke: 'currentColor', strokeWidth: 2, points: health.trend.map((sample, i, all) => (i * 296 / (all.length - 1) + 2) + ',' + (60 - 56 * sample.rss / Math.max(...all.map(s => s.rss), 1))).join(' ') }))) : null,
        h('p', null, '接入请求 ' + health.requests.registered + ' 项 · 进行中 ' + health.requests.inflight + ' · 冷却中 ' + health.requests.cooling),
        health.previous ? h('p', { style: { fontSize: 12 } }, '上次运行末条记录：' + new Date(health.previous.at).toLocaleString() + '，常驻内存 ' + mb(health.previous.rss)) : null,
        h('p', { style: { fontSize: 12 } }, '仅提醒，不自动重启。尚未接入的语音和模型刷新请求不会被代管；采样不能保证提前发现崩溃。')) : null,
      task ? h('div', null,
        h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', fontVariantNumeric: 'tabular-nums' } }, h('strong', null, states[task.state] || task.state), h('span', null, elapsed(task.elapsedMs) + (task.maxMs ? ' / ' + elapsed(task.maxMs) : '') + ' · ' + task.calls + (task.maxCalls ? '/' + task.maxCalls : '') + ' 次调用')),
        h('p', { 'aria-live': 'polite' }, (task.maxMs ? '本轮剩余 ' + elapsed(task.remaining?.ms ?? Math.max(0, task.maxMs - task.elapsedMs)) : '未设置总时长上限') + (task.maxCalls ? ' · 剩余 ' + (task.remaining?.calls ?? Math.max(0, task.maxCalls - task.calls)) + ' 次调用' : ' · 不按工具次数打断') + '。'),
        live && watch?.enabled ? h('p', null, '距下次进展检查约 ' + elapsed(watch.nextReportMs || 0) + '，不会刷新本轮总时限。') : null,
        task.warnings?.length ? h('p', { role: 'status' }, task.warnings.join(' ')) : null,
        task.members.length > 1 ? h('details', null, h('summary', null, '任务成员与调用 · ' + task.members.length + ' 项'), ...((task.memberUsage || task.members.map(id => ({ id, calls: task.memberCalls?.[id] || 0 }))).map(row => h('p', { key: row.id }, (row.id === task.root ? '主任务 ' : '子代理 ') + row.id.slice(-8) + (row.parent ? ' ← ' + row.parent.slice(-8) : '') + ' · 本任务 ' + row.calls + ' 次调用 · 会话累计输入 ' + (row.input || 0).toLocaleString() + ' / 输出 ' + (row.output || 0).toLocaleString() + ' token'))) ) : null,
        task.maxMs ? h('progress', { value: Math.min(task.elapsedMs, task.maxMs), max: task.maxMs, 'aria-label': '任务运行时间', style: { width: '100%', height: 8, marginTop: 12 } }) : null,
        h('p', null, task.current.length ? '当前：' + task.current.map(r => r.tool + (r.target ? ' · ' + r.target : '')).join('；') : task.reason || (task.state === 'waiting-approval' ? '等待你批准或拒绝下方操作，当前暂停计时。' : '暂时没有正在执行的工具。')),
        task.progress.length ? h('p', { 'aria-live': 'polite' }, task.progress.at(-1).text) : null,
        live ? h('button', { type: 'button', style: button, disabled: busy || task.state === 'stopping' && !task.preservingJobs, onClick: () => action('stop') }, task.preservingJobs ? '停止保留的后台作业' : task.state === 'stopping' ? '正在等待执行收束' : '停止当前任务') : null,
        task.jobs.length ? h('section', { style: { overflowWrap: 'anywhere' } }, h('strong', null, '后台作业'),
          recovery && task.jobs.some(j => !j.manuallyConfirmed && ['running','stopping','unknown'].includes(j.status))
            ? h('button', { type: 'button', disabled: busy, style: { ...button, marginLeft: 8 }, onClick: () => action('refresh-jobs') }, '重新核对作业') : null,
          ...task.jobs.map(j => h('div', { key: j.id },
          h('p', null, j.id + ' · ' + (j.manuallyConfirmed ? '用户已核对结束' : j.status === 'unknown' ? '正在复核，尚未确认结束' : j.status === 'running' ? '运行中' : j.status === 'stopping' ? '已请求停止，等待确认' : j.status)),
          j.canStop ? h('button', { type: 'button', disabled: busy || !!loadError, style: button, onClick: () => {
            if (window.confirm('确认停止原任务的后台作业 ' + j.id + '？未保存的工作可能丢失。')) void action('stop-job', { jobId: j.id, owner: j.owner, confirmed: true });
          } }, '停止该作业') : null,
          j.canConfirm ? h('button', { type: 'button', disabled: busy || !!loadError, style: button, onClick: () => {
            if (window.confirm('请先在宿主或系统中核对作业 ' + j.id + ' 已结束。确认后将解除该作业对新任务的阻塞，护栏不会代为终止进程。')) void action('confirm-job', { jobId: j.id, owner: j.owner, confirmed: true });
          } }, '我已核对该作业已结束') : null))) : null) : null,
      data ? h('p', null, '新任务默认上限 · ' + (data.defaults.minutes ? data.defaults.minutes + ' 分钟' : '不限时间') + ' · ' + (data.defaults.maxCalls ? data.defaults.maxCalls + ' 次' : '不限次数')) : null,
      receipt ? h('p', { role: 'status' }, receipt.verified ? '已回读确认，本任务设置已生效。' : '已提交，正在回读当前额度。') : null,
      conflict ? h('p', { role: 'alert' }, '其他窗口已修改额度。当前草稿尚未提交。', h('button', { type: 'button', style: button, onClick: () => { setForm(fieldsFor(data)); setError(''); } }, '重新读取当前设置')) : null,
      h('details', { style: section }, h('summary', { style: { minHeight: 36, cursor: 'pointer' } }, '高级：调整本轮上限与工作区'), h('form', { onSubmit: e => { e.preventDefault(); void action(live ? 'extend' : 'start'); } }, h('p', null, '日常直接发送任务即可。运行中的普通追问和自动汇报不刷新总时限；结束后新的用户消息可开始新一轮。0 表示不设该项上限。'),
        h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 } }, ...[['minutes', '本轮分钟上限', 1440], ['maxCalls', '工具调用上限', 10000]].map(([key, label, max]) => h('label', { key }, label, h('input', { type: 'number', min: 0, max, step: key === 'minutes' ? 'any' : 1, required: true, disabled: busy, value: form[key], onChange: e => setForm(old => ({ ...old, dirty: true, [key]: e.target.value })), style: field })))),
        h('label', { style: { display: 'block', marginTop: 12 } }, '工作区绝对路径', h('input', { type: 'text', disabled: busy, value: form.workspace, onChange: e => setForm(old => ({ ...old, dirty: true, workspace: e.target.value })), style: field })), h('p', { style: { fontSize: 12 } }, strict ? '当前 strict 模式根据工作区额外逐次审批。' : '工作区设置不改变 DSH 自身的权限。'),
        h('button', { type: 'submit', disabled: busy || conflict || !!loadError || !data?.ready || task?.state === 'stopping', style: button }, busy ? '处理中…' : live ? '确认调整本任务额度' : '确认开始新任务'))),
      task ? h('section', { style: section }, h('strong', null, '本任务操作记录'), h('p', null, task.reason || '任务仍在运行。'), h('p', null, '实际进入执行 ' + task.executed + ' 次；保留最近 200 条。'), ...task.records.map((r, i) => h('div', { key: r.session + ':' + r.callId + ':' + i, style: { padding: '8px 0', borderBottom: '1px solid var(--lg-border)', overflowWrap: 'anywhere' } }, h('div', null, r.tool + ' · ' + ({ running: '运行中', succeeded: '成功', failed: '失败', unknown: '状态未确认' }[r.status] || r.status) + ' · ' + elapsed(r.durationMs)), r.target ? h('div', { style: { fontSize: 12 } }, r.target) : null)), h('p', { style: { fontSize: 12 } }, task.unverified)) : null);
  }
  return { TaskControlPanel, states, elapsed };
}

const { TaskControlPanel, states: taskStates, elapsed: elapsedText } = createTaskControls(react);
		// Body portals avoid header clipping, inherited transparency and click handlers.
		function showGuardSurface(node) {
			if (!node) return;
			for (const [key, value] of Object.entries({ 'background-color': 'Canvas', 'background-image': 'none', color: 'CanvasText', opacity: '1', 'pointer-events': 'auto' })) node.style.setProperty(key, value, 'important');
			if (!node.matches(':popover-open')) node.showPopover?.();
		}
		const stopSurfaceEvent = event => event.stopPropagation();
		function GuardDetails({ sessionId, usage, onClose }) {
			const h = react.createElement;
			const [data, setData] = react.useState(null), [error, setError] = react.useState(""), [limit, setLimit] = react.useState(null), [saving, setSaving] = react.useState(false);
			const [tab, setTab] = react.useState("execution");
			react.useEffect(() => { if (usage?.execution?.task?.pending) setTab('execution'); }, [sessionId, usage?.execution?.task?.approvalKey]);
			react.useEffect(() => {
                return pollJson('/api/loop-guard/details?sessionId=' + encodeURIComponent(sessionId), {
                  interval: 5000,
                  onData(next) {
                    setData(next);
                    setLimit(old => old?.dirty ? old : { value: String(next.daily.limit), revision: next.daily.revision });
                    setError(old => old === '数据暂未更新，保留上次结果，稍后重试。' ? '' : old);
                  },
                  onError() { setError('数据暂未更新，保留上次结果，稍后重试。'); }
                });
			}, [sessionId]);
			const save = async event => {
				event.preventDefault(); if (!limit || saving) return; setSaving(true);
				const controller = new AbortController(), timer = window.setTimeout(() => controller.abort(), 10000);
				try {
					const response = await fetch('/api/loop-guard/daily-limit', { method: 'POST', headers: { 'content-type': 'application/json', 'x-loop-guard-token': data.csrf }, body: JSON.stringify({ limit: Number(limit.value), revision: limit.revision }), signal: controller.signal });
					const result = await response.json();
					if (!response.ok || !result.ok || result.daily?.error) throw new Error(result.error || result.daily?.error || '保存失败。');
					const check = await fetch('/api/loop-guard/details?sessionId=' + encodeURIComponent(sessionId), { cache: 'no-store', signal: controller.signal });
					const fresh = await check.json();
					if (!check.ok || fresh.daily?.error || fresh.daily?.limit !== Number(limit.value) || fresh.daily?.revision !== result.daily.revision) throw new Error('每日额度回读不一致，请刷新核对。');
					setData(fresh); setLimit({ value: String(fresh.daily.limit), revision: fresh.daily.revision }); setError('已保存每日预算。');
				} catch (failure) { setError(controller.signal.aborted ? '保存或回读超时，请核对当前额度。' : String(failure.message || failure)); }
				finally { window.clearTimeout(timer); setSaving(false); window.dispatchEvent(new Event('loopguard:changed')); }
			};
			const section = { margin: "12px 0 0", paddingTop: 10, borderTop: "1px solid #8884" };
			const day = data?.daily, latest = data?.notices?.slice(-1)[0];
			return h("div", { className: 'dsh-loop-guard-panel', role: "region", "aria-label": "预算与拦截详情", popover: "manual", ref: showGuardSurface, onClick: stopSurfaceEvent, onPointerDown: stopSurfaceEvent, onKeyDown: event => { event.stopPropagation(); if (event.key === 'Escape') onClose(); }, style: { position: "fixed", left: "auto", bottom: "auto", margin: 0, right: 12, top: 64, boxSizing: "border-box", colorScheme: 'light dark', "--lg-border": "#8886", "--lg-ink": "CanvasText", "--lg-paper": "Canvas", width: "min(480px, calc(100vw - 24px))", maxHeight: "calc(100dvh - 88px)", overflowY: "auto", overscrollBehavior: 'contain', zIndex: 1000, padding: 16, borderRadius: 10, border: "1px solid #8886", boxShadow: '0 12px 40px #0006', background: "Canvas", color: "CanvasText", fontSize: 14, lineHeight: 1.6, whiteSpace: "normal", textAlign: 'left' } },
				h("strong", { style: { fontSize: 16 } }, "DSH 执行护栏 " + PLUGIN_VERSION), h('button', { type: 'button', 'aria-label': '关闭执行护栏', style: { float: 'right', minHeight: 32, color: 'inherit', background: 'transparent', border: 0, cursor: 'pointer' }, onClick: onClose }, '关闭'),
                usage?.coverage ? h('p', { style: { fontSize: 12 } }, '已结束请求 ' + usage.coverage.settled + ' · 有用量 ' + usage.coverage.withUsage + ' · 用量缺失 ' + usage.coverage.missingUsage + '。生成中的请求尚未结算；费用为估算。') : null,
 h('nav', { 'aria-label': '执行护栏模块', style: { display: 'flex', gap: 8, margin: '12px 0' } }, ...[['execution', '执行边界'], ['budget', '循环与预算'], ['records', '统计记录']].map(([key, label]) => h('button', { key, type: 'button', 'aria-pressed': tab === key, onClick: () => setTab(key), style: { minHeight: 44, padding: '6px 10px', font: 'inherit', cursor: 'pointer', color: 'inherit', background: 'transparent', border: 'none', borderBottom: tab === key ? '2px solid currentColor' : '2px solid transparent' } }, label))),
 tab === 'execution' ? h(TaskControlPanel, { sessionId }) : null,
				h("div", { "aria-live": "polite" }, error || (!data ? "正在读取…" : "")),
				tab === "budget" && day ? h("section", { style: section }, h("strong", null, "今日全部会话"), h("div", null, day.day + "　" + formatTokens(day.totalInput) + " token"), day.limit > 0 ? h("progress", { value: day.totalInput, max: day.limit, "aria-label": "每日预算已用比例", style: { width: "100%", accentColor: day.tripped ? "#BA4141" : "#316FC4" } }) : null,
					h("form", { onSubmit: save, style: { display: "flex", gap: 7, alignItems: "center", marginTop: 8 } }, h("label", null, "每日上限 ", h("input", { type: "number", min: 0, step: 1, required: true, value: limit?.value ?? "", disabled: day.limitLocked || saving, onChange: event => setLimit({ value: event.target.value, dirty: true, revision: limit?.revision ?? day.revision }), "aria-label": "每日 token 上限，零表示不限", style: { width: 120, font: "inherit", color: "inherit", background: "transparent", border: "1px solid #8886", borderRadius: 5, padding: 4 } })), h("button", { type: "submit", disabled: day.limitLocked || saving || limit?.revision !== day.revision, style: { font: "inherit", padding: "4px 9px" } }, saving ? "保存中…" : "保存")),
                    limit?.dirty && limit.revision !== day.revision ? h('button', { type: 'button', onClick: () => setLimit({ value: String(day.limit), revision: day.revision }) }, '每日额度已变化，重新读取') : null,
					h("p", { style: { opacity: .72, margin: "6px 0 0" } }, day.limitLocked ? "上限由插件设置或环境变量指定。" : "零表示不限。仅统计此功能启用后收到的实时用量。"),
					day.error ? h("p", { role: "status" }, day.error) : null) : null,
				tab === "records" && day ? h("section", { style: section }, h("strong", null, "消耗构成"), h("div", null, "缓存输入 " + formatTokens(day.cached) + "　其他输入 " + formatTokens(day.uncached)), h("div", null, "输出 " + formatTokens(day.output) + (typeof day.estimatedCostCny === "number" ? "　估算 " + formatCny(day.estimatedCostCny) : "")), h("ol", { style: { paddingLeft: 20, marginBottom: 0 } }, ...day.ranking.map(row => h("li", { key: row.id }, row.label + "：" + formatTokens(row.input) + " token")))) : null,
				tab !== "execution" ? h("section", { style: section }, h("strong", null, "当前会话的拦截原因"), h("p", { style: { margin: "6px 0" } }, latest ? latest.message + (latest.evidence ? " 已观察 " + latest.evidence.observed + "，规则阈值 " + latest.evidence.limit + "。" : "") + "　累计拦截 " + latest.count + " 次。" : "暂时没有拦截记录。"), data?.recentTools?.length ? h("div", { style: { opacity: .72 } }, "最近工具：" + data.recentTools.map(item => item.tool || "文本输出").join(" → ")) : null) : null);
		}
		/**
		 * Header badge: this session's billed input tokens, re-fetched every
		 * 1.5s, plus the estimated spend when the payload carries a cost. The
		 * cost segment is absent — not blank — while the endpoint sends none.
		 * `sessionId` is supplied by the slot host, `t` by the `locale`
		 * dictionary registered below. Failures render nothing at all, and the
		 * poll backs off to 10s while the endpoint stays unhappy.
		 */
		function LoopGuardUsageBadge({ sessionId, t }) {
			const translate = (key, params) => interpolate(typeof t === "function" ? t(key) : zh[key] ?? key, params);
			/** `{ sessionId, data }` — the session a payload belongs to travels with it. */
			const [state, setState] = react.useState(null);
			const [detailsOpen, setDetailsOpen] = react.useState(false);

			react.useEffect(() => {
				if (typeof sessionId !== "string" || sessionId === "") {
					setState(null);
					return void 0;
				}
                return pollJson(USAGE_PATH + '?sessionId=' + encodeURIComponent(sessionId), {
                  interval: payload => ['running', 'waiting-approval', 'stopping'].includes(payload?.execution?.task?.state) ? POLL_MS : 15000,
                  onData(payload) { const next = readUsage(payload); if (!next) throw new Error('unusable payload'); setState({ sessionId, data: next, stale: false }); },
                  onError() { setState(old => old?.sessionId === sessionId ? { ...old, stale: true } : null); }
                });
			}, [sessionId]);

			// A payload stamped with another session is stale: render nothing instead
			// of the previous session's numbers while the new poll is still in flight.
			const usage = state !== null && state.sessionId === sessionId ? state.data : null;
			if (usage === null) return null;
			const tripped = usage.trippedTurn || usage.trippedSession || usage.trippedFamily;
			const reasons = [
                state?.stale ? "数据暂未更新，当前显示上次成功结果" : null,
				usage.trippedTurn ? translate("badge.tripped.turn") : null,
				usage.trippedSession ? translate("badge.tripped.session") : null,
				usage.trippedFamily ? translate("badge.tripped.family") : null
			].filter((entry) => entry !== null);
			const cost = usage.cost;
			// The turn the context is currently on. Absent until the host charges a
			// first request, so 0 renders nothing rather than "第 0 轮".
			const round = usage.turnNo >= 1 ? usage.turnNo : null;
			const title = [
				translate("badge.title", {
					sessionInput: groupThousands(usage.sessionInput),
					turnInput: groupThousands(usage.turnInput)
				}),
				round !== null ? translate("badge.round", { n: round }) : null,
				reasons.length > 0 ? reasons.join(" · ") : null,
				cost !== null ? translate("badge.costTitle", { cny: formatCny(cost.cny) }) : null
			].filter((entry) => entry !== null).join(" · ");
			const cells = [
				react_jsx_runtime.jsxs("span", { children: [translate("badge.session"), " ", formatTokens(usage.sessionInput)] }, "session"),
				react_jsx_runtime.jsx("span", { children: "·" }, "separator"),
				react_jsx_runtime.jsxs("span", { children: [translate("badge.turn"), " ", formatTokens(usage.turnInput)] }, "turn")
			];
			// Two optional segments, each carrying its own separator: a segment that
			// does not render must not leave a dangling dot behind it. The round comes
			// before the spend — the badge reads scale first, then what it cost.
			if (round !== null) {
				cells.push(react_jsx_runtime.jsx("span", { children: "·" }, "round-separator"));
				cells.push(react_jsx_runtime.jsx("span", { children: translate("badge.round", { n: round }) }, "round"));
			}
			if (cost !== null) {
				cells.push(react_jsx_runtime.jsx("span", { children: "·" }, "cost-separator"));
				cells.push(react_jsx_runtime.jsxs("span", { children: [translate("badge.cost"), " ", formatCny(cost.cny)] }, "cost"));
			}
			const task = usage.execution?.task;
 if (usage.execution) cells.push(react_jsx_runtime.jsx('span', { children: ' · ' + (usage.execution.ready ? task ? (taskStates[task.state] || task.state) + ' ' + elapsedText(task.elapsedMs) + (task.maxMs ? '/' + elapsedText(task.maxMs) : '') + ' · ' + task.calls + (task.maxCalls ? '/' + task.maxCalls : '') + ' 次' + (task.currentTool ? ' · ' + task.currentTool : '') + (task.pending ? ' · 待审批 ' + task.pending : '') : '等待新任务' : '执行保护不可用') }, 'execution'));
 if (usage.execution?.replyWatch?.enabled && task && task.state === 'running') cells.push(react_jsx_runtime.jsx('span', { children: ' · 下次汇报 ' + elapsedText(usage.execution.replyWatch.nextReportMs || 0) }, 'progress-reply'));
 if (usage.backgroundWarning) cells.push(react_jsx_runtime.jsx('span', { children: ' · 后台健康提醒' }, 'background-health'));
 const badge = react_jsx_runtime.jsx("span", {
				className: "dsh-loop-guard-badge",
				title,
				"data-tripped": tripped ? "true" : "false",
				"aria-label": `${translate("badge.aria")} ${title}`,
				style: {
					display: "inline-flex",
					alignItems: "center",
					gap: "4px",
					height: "20px",
					padding: "0 6px",
					borderRadius: "6px",
					fontSize: "11px",
					lineHeight: "20px",
					fontVariantNumeric: "tabular-nums",
					whiteSpace: "nowrap",
					color: tripped ? "var(--dsw-alias-state-error-primary)" : "var(--dsw-alias-label-tertiary)"
				},
				children: cells
			});
			const pending = task?.pending || 0;
			const checkpoint = usage.execution?.replyWatch?.local || usage.execution?.replyWatch?.checkpoint;
			const progressNotice = checkpoint && ['local', 'waiting-tool', 'settling', 'queued', 'replying', 'failed'].includes(checkpoint.phase);
			const portal = content => reactDom.createPortal(content, document.body);
			return react.createElement("details", { className: "dsh-loop-guard-details", open: detailsOpen, "data-loop-guard-session": sessionId, style: { position: "relative", display: "inline-block" }, onToggle: event => { if (event.target === event.currentTarget) setDetailsOpen(event.currentTarget.open); }, onKeyDown: event => { if (event.key === "Escape") { event.currentTarget.open = false; setDetailsOpen(false); } } }, react.createElement("summary", { style: { cursor: "pointer", listStyle: "none" }, "aria-label": "展开预算与拦截详情" }, badge),
				pending && !detailsOpen ? portal(react.createElement('aside', { key: sessionId, className: 'dsh-loop-guard-approval-notice', role: 'alert', popover: 'manual', ref: showGuardSurface, onClick: stopSurfaceEvent, onPointerDown: stopSurfaceEvent, style: { position: 'fixed', inset: 'auto 12px 96px auto', margin: 0, width: 'min(380px, calc(100vw - 24px))', boxSizing: 'border-box', padding: 16, border: '2px solid #b65b00', borderRadius: 10, colorScheme: 'light dark', boxShadow: '0 8px 32px #0006', fontSize: 14, lineHeight: 1.6, whiteSpace: 'normal' } },
					react.createElement('strong', null, '等待你审批 · ' + pending + ' 项'),
					react.createElement('p', { style: { margin: '6px 0 12px' } }, state?.stale ? '连接暂未更新，请打开面板核对审批状态。' : '有操作正在等你确认，尚未执行。'),
					react.createElement('button', { type: 'button', onClick: () => setDetailsOpen(true), style: { minHeight: 44, padding: '8px 16px', border: 0, borderRadius: 6, background: '#a64b00', color: '#fff', font: 'inherit', cursor: 'pointer' } }, '查看并审批')) ) : null,
				progressNotice && !pending && !detailsOpen ? portal(react.createElement('aside', { key: 'progress-' + sessionId, className: 'dsh-loop-guard-progress-notice', role: 'status', popover: 'manual', ref: showGuardSurface, onClick: stopSurfaceEvent, onPointerDown: stopSurfaceEvent, style: { position: 'fixed', inset: 'auto 12px 96px auto', margin: 0, width: 'min(380px, calc(100vw - 24px))', boxSizing: 'border-box', padding: 16, border: '1px solid #8886', borderRadius: 10, colorScheme: 'light dark', boxShadow: '0 8px 32px #0006', fontSize: 14, lineHeight: 1.6, whiteSpace: 'normal' } },
					react.createElement('strong', null, checkpoint.kind === 'final' ? '本轮正在收尾' : checkpoint.phase === 'local' ? '本地进展记录' : '任务进展回复'), react.createElement('p', null, checkpoint.notice),
					react.createElement('button', { type: 'button', onClick: () => setDetailsOpen(true), style: { minHeight: 40, padding: '6px 12px', font: 'inherit', cursor: 'pointer' } }, '查看任务状态'))) : null,
				detailsOpen ? portal(react.createElement(GuardDetails, { key: sessionId, sessionId, usage, onClose: () => setDetailsOpen(false) })) : null);
		}
		//#endregion

		//#region plugin body
		/** Services required by the client plugin body. */
		const inject = ["slots", "locale"];

		/**
		 * Client plugin body: register the dictionaries and the header badge.
		 * @param ctx - client root context.
		 */
		function apply(ctx) {
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "loop-guard: dictionaries");
			ctx.effect(() => ctx.slots.inject("conversation.session.header.actions", () => ctx.slots.register({
				name: "conversation.session.header.actions",
				id: "loop-guard",
				order: 60,
				locale: NS
			}, LoopGuardUsageBadge)), "loop-guard: usage badge");
		}
		//#endregion

		exports.apply = apply;
		exports.inject = inject;
		exports.LoopGuardUsageBadge = LoopGuardUsageBadge;
		exports.formatTokens = formatTokens;
		exports.formatCny = formatCny;
		exports.readUsage = readUsage;
		exports.readCost = readCost;
 exports.TaskControlPanel = TaskControlPanel;
		return module.exports;
	}
});
