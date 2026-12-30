function createUsageModel() {
function groupThousands(value) {
			return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
		}
function formatTokens(value) {
			const n = typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
			if (n < 1000) return String(n);
			if (n < 1000000) return `${(n / 1000).toFixed(1)}K`;
			if (n < 1000000000) return `${(n / 1000000).toFixed(1)}M`;
			return `${(n / 1000000000).toFixed(1)}B`;
		}
function formatCny(value) {
			const n = typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
			return `¥${n.toFixed(2)}`;
		}
function interpolate(template, params) {
			if (typeof template !== "string" || params === void 0) return template;
			return template.replace(/\{(\w+)\}/g, (match, key) => (Object.hasOwn(params, key) ? String(params[key]) : match));
		}
function numberOr0(value) {
			return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
		}
function readCost(raw) {
			if (raw === null || typeof raw !== "object") return null;
			if (typeof raw.cny !== "number" || !Number.isFinite(raw.cny)) return null;
			return {
				cny: Math.max(0, raw.cny),
				model: typeof raw.model === "string" ? raw.model : "",
				pricesAsOf: typeof raw.pricesAsOf === "string" ? raw.pricesAsOf : ""
			};
		}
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
return {groupThousands,formatTokens,formatCny,interpolate,numberOr0,readCost,readUsage,zh,en};
}
