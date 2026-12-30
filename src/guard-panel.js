function createGuardPanel({react,reactDom,react_jsx_runtime,TaskControlPanel,pollJson,formatTokens,formatCny,PLUGIN_VERSION}) {
function showGuardSurface(node) {
			if (!node) return;
			for (const [key, value] of Object.entries({ 'background-color': 'Canvas', 'background-image': 'none', color: 'CanvasText', opacity: '1', 'pointer-events': 'auto' })) node.style.setProperty(key, value, 'important');
			if (!node.matches(':popover-open')) node.showPopover?.();
		}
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
return {GuardDetails,showGuardSurface};
}
