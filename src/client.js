// Browser entry: compose the usage model, guard panel and task controls.
window.__ModuleLoader__.load({
	id: "dsh-loop-guard",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		let react = require("react");
		let reactDom = require("react-dom");
		let react_jsx_runtime = require("react/jsx-runtime");

		const NS = "loop-guard";
        const PLUGIN_VERSION = '__LOOP_GUARD_VERSION__';
		const USAGE_PATH = "/api/loop-guard/usage";

		const POLL_MS = 1500;
		const POLL_MAX_MS = 10000;

		const FETCH_TIMEOUT_MS = 10000;

		const DEBUG = false;

        /* POLLING */

		/* USAGE_MODEL */
        /* TASK_CONTROLS */
        /* GUARD_PANEL */

		const stopSurfaceEvent = event => event.stopPropagation();

		function LoopGuardUsageBadge({ sessionId, t }) {
			const translate = (key, params) => interpolate(typeof t === "function" ? t(key) : zh[key] ?? key, params);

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

		const inject = ["slots", "locale"];

		function apply(ctx) {
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "loop-guard: dictionaries");
			ctx.effect(() => ctx.slots.inject("conversation.session.header.actions", () => ctx.slots.register({
				name: "conversation.session.header.actions",
				id: "loop-guard",
				order: 60,
				locale: NS
			}, LoopGuardUsageBadge)), "loop-guard: usage badge");
		}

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
