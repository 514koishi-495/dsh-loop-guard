/** 人类可读的 token 数量。 */
export function human(n) {
	if (!Number.isFinite(n)) return '不设限';
	if (n <= 0) return '0';
	if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(2)} 亿`;
	// 千万量级及以上写成整数「万」：默认硬顶 60_000_000 要读作「6000 万」，不是「6000.0 万」。
	// 不把「亿」的门槛降到 6000 万 —— 中文里这个量级说的就是「六千万」，「0.60 亿」更难读。
	if (n >= 10_000_000) return `${Math.round(n / 10_000)} 万`;
	if (n >= 10_000) return `${(n / 10_000).toFixed(1)} 万`;
	return String(Math.round(n));
}

/**
 * E2 短版文案的统一形状：门类别 + 关键数值 + 要它做什么。
 * 短版只省掉「为什么」，绝不省掉模型接下来该做什么。
 */
export function shortLine(label, numbers, action) {
	return `【执行护栏 · ${label}】${numbers}。${action}`;
}

// ────────────────────────────── 拦下时说的话 ──────────────────────────────

/** 本轮消耗的拆解说明 —— 只有真的带了子代理才多这一句。 */
export function turnSpendNote(ledger) {
	return ledger.familyTurnInput > 0
		? `（自己 ${human(ledger.turnInput)} + 子代理 ${human(ledger.familyTurnInput)}）`
		: '';
}

export function turnBudgetText(ledger, cfg) {
	return [
		'【执行护栏 · 预算用尽，已硬停手】',
		`这一轮问答累计计费输入 ${human(ledger.turnInput + ledger.familyTurnInput)} token${turnSpendNote(ledger)}，到达上限 ${human(cfg.maxTokens)}（会话累计 ${human(ledger.totalInput)}，模型请求 ${ledger.requests} 次，工具调用 ${ledger.toolCalls} 次）。`,
		'除交账白名单（todo_write / update_goal / get_goal / job_kill / job_list / job_output / ask_user_question / acp_status / acp_cache / search_context 等）以外，所有工具调用都会被拦住。不要重试、不要换工具绕、不要重新规划、不要道歉铺垫。',
		'立刻直接输出一份交账报告，必须包含三部分：',
		'1) 已经做完什么 —— 具体到文件路径、命令、拿到的结论；',
		'2) 还剩什么没做 —— 具体到下一步该做什么；',
		'3) 建议用户怎么继续 —— 最多三句话。'
	].join('\n');
}

/** E2 短版：门类别 + 关键数值 + 要它做什么。 */
export function turnBudgetShortText(ledger, cfg) {
	return shortLine(
		'本轮预算用尽',
		`本轮计费输入 ${human(ledger.turnInput + ledger.familyTurnInput)} / ${human(cfg.maxTokens)} token${turnSpendNote(ledger)}`,
		'除交账白名单外工具调用一律被拦；立刻直接输出交账报告（做完什么 / 还剩什么 / 建议用户怎么继续）。'
	);
}

export function softLandingText(ledger, cfg, toolName) {
	return [
		'【执行护栏 · 预算用尽，软着陆中】',
		`这一轮累计计费输入 ${human(ledger.turnInput + ledger.familyTurnInput)} token${turnSpendNote(ledger)}，已到上限 ${human(cfg.maxTokens)}。`,
		`「${toolName}」属于继续探索/继续花钱的工具，被拦下了；但 read / write / edit / todo_write 这类收尾工具还能用。`,
		'现在不要再开新战线。用还能用的工具把手上这件事写完、把结论落进文件或回复里，然后交账：做了多少 / 还剩什么。'
	].join('\n');
}

/** E2 短版。 */
export function softLandingShortText(ledger, cfg, toolName) {
	return shortLine(
		'预算用尽，软着陆中',
		`本轮 ${human(ledger.turnInput + ledger.familyTurnInput)} / ${human(cfg.maxTokens)} token，「${toolName}」属探索类被拦`,
		'用 read / write / edit / todo_write 这类收尾工具把这件事写完，然后交账：做了多少 / 还剩什么。'
	);
}

/** 整个会话的预算也用光了——这时候要劝人开新对话。 */
export function sessionBudgetText(ledger, cfg) {
	return [
		'【执行护栏 · 整个会话的预算也用尽，已硬停手】',
		`这个会话累计计费输入 ${human(ledger.totalInput)} token，到达会话上限 ${human(cfg.sessionMaxTokens)}（本轮 ${human(ledger.turnInput)}，模型请求 ${ledger.requests} 次）。`,
		'除交账白名单外，所有工具调用都会被拦住。别再试了，直接输出交账报告：',
		'1) 已经做完什么；2) 还剩什么没做；3) 明确告诉用户：这个会话该开新的了，把上面的结论带过去。'
	].join('\n');
}

/** E2 短版。 */
export function sessionBudgetShortText(ledger, cfg) {
	return shortLine(
		'整个会话的预算用尽',
		`会话累计 ${human(ledger.totalInput)} / ${human(cfg.sessionMaxTokens)} token`,
		'除交账白名单外工具调用一律被拦；直接输出交账报告，并告诉用户这个会话该开新的了。'
	);
}

export function familyBudgetText(ledger, cfg) {
	const total = ledger.totalInput + ledger.familyInput;
	return [
		'【执行护栏 · 家族总预算用尽，已硬停手】',
		`这个会话连同它生出来的所有子代理，累计计费输入 ${human(total)} token（自己 ${human(ledger.totalInput)} + 后代 ${human(ledger.familyInput)}），到达家族上限 ${human(cfg.familyMaxTokens)}。`,
		'除交账白名单外，所有成员的工具调用都会拦住。直接输出交账报告：1) 已经做完什么；2) 还剩什么没做；3) 如果还要继续，请让用户把上限调高或开新会话。'
	].join('\n');
}

/** E2 短版。 */
export function familyBudgetShortText(ledger, cfg) {
	return shortLine(
		'家族总预算用尽',
		`自己 + 所有后代 ${human(ledger.totalInput + ledger.familyInput)} / ${human(cfg.familyMaxTokens)} token`,
		'除交账白名单外，所有成员的工具调用一律被拦；直接输出交账报告。'
	);
}

export function requestBudgetText(ledger, cfg) {
	return [
		'【执行护栏 · 子代理请求数到顶】',
		`这个子代理已经发出 ${ledger.modelCalls} 次模型请求，超过子代理上限 ${cfg.maxSubagentRequests}（累计计费输入 ${human(ledger.totalInput)}）。`,
		'停下来，别再加轮次。用最少的动作把手上已经拿到的结论整理出来并返回，明确说清「做到哪一步、什么没验证过」。',
		'这是硬上限：重发不会被放行（首次超限那一次已经豁免掉了）。要真继续，请调高 DSH_LOOP_GUARD_MAX_SUBAGENT_REQUESTS，或开新会话。'
	].join('\n');
}

/**
 * E2 短版。配额类门的文案**不写**「原样再发一次会被放行」——那是重复签名类门的承诺，
 * 配额门只有一次性豁免，写上去就是把两种语义混成一句。
 */
export function requestBudgetShortText(ledger, cfg) {
	return shortLine(
		'子代理请求数到顶',
		`已发 ${ledger.modelCalls} 次模型请求 / 上限 ${cfg.maxSubagentRequests}`,
		'重发不会被放行（一次性豁免已经用掉）；用最少的动作把结论整理出来返回。'
	);
}

export function toolBudgetText(ledger, cfg) {
	return [
		'【执行护栏 · 子代理工具调用数到顶】',
		`这个子代理已经调用工具 ${ledger.toolCalls} 次，超过上限 ${cfg.maxSubagentTools}。`,
		'这通常意味着它在原地打转。停止探索，立刻把现有结果整理成最终回复返回。'
	].join('\n');
}

/** E2 短版（配额类：不写「原样再发会被放行」）。 */
export function toolBudgetShortText(ledger, cfg) {
	return shortLine(
		'子代理工具调用数到顶',
		`已调用 ${ledger.toolCalls} 次 / 上限 ${cfg.maxSubagentTools}`,
		'停止探索，立刻把现有结果整理成最终回复返回。'
	);
}

export function outlierText(ledger, cfg, info) {
	return [
		'【执行护栏 · 这个子代理单次请求花得明显离谱】',
		`它已经花了 ${human(info.totalInput)} token（${info.requests} 次模型请求），每次请求平均 ${human(info.own)}；而同一个父下面 ${info.siblings} 个兄弟每次请求的中位数只有 ${human(info.median)} —— 它是兄弟的 ${info.ratio.toFixed(1)} 倍。`,
		'判定为异常消耗，本次调用被拦。二选一：',
		'1) 立刻收敛，把已有结果返回，不要再开新的探索；',
		'2) 如果确实需要这么多，先用一句话说明为什么它和别的子代理不一样 —— 同一处累计连拦到上限（默认 3 次）后会自动放行一次，放行那一次紧接着再原样发一次也放行。'
	].join('\n');
}

/** E2 短版（重复类门：保留「放行那一次紧接着原样再发也放行」这个承诺）。 */
export function outlierShortText(ledger, cfg, info) {
	return shortLine(
		'这个子代理单次请求花得离谱',
		`每次请求 ${human(info.own)} vs 兄弟中位数 ${human(info.median)}（${info.ratio.toFixed(1)} 倍）`,
		'收敛返回，或先说清为什么它和别的子代理不一样 —— 同一处连拦到上限（默认 3 次）后放行一次，放行那一次紧接着原样再发也放行。'
	);
}

/**
 * 拆开内部错误指纹（`工具名\u0000错误正文`）：U+0000 只是分隔符，
 * 展示给人看之前必须拆开，别把前缀糊在正文里、更别把 NUL 原样写进日志。
 * 指纹里没有分隔符时，整串都算正文，tool 为空串。
 */
export function fingerprintParts(raw) {
	const text = String(raw === undefined || raw === null ? '' : raw);
	const cut = text.indexOf('\u0000');
	if (cut === -1) return { tool: '', body: text };
	return { tool: text.slice(0, cut), body: text.slice(cut + 1) };
}

export function sameErrorText(ledger, cfg) {
	const body = fingerprintParts(ledger.lastError).body;
	const who = ledger.lastErrorTool === '' ? '某个工具' : ledger.lastErrorTool;
	return [
		'【执行护栏 · 同一个错误反复出现，判定原地打转】',
		`${who} 报的同一个错误已经出现 ${ledger.lastErrorCount} 次（阈值 ${cfg.sameErrorLimit}）：`,
		`  ${body.slice(0, 160)}`,
		'同一个错误重复出现，意味着前面每一次尝试都白花了钱。现在请：',
		'1) 停下来，用一句话说出你认为的根因是什么；',
		'2) 换一个**假设**再动手（不是换一个写法）；',
		'3) 连续两次同一个错误之后，就不要再自己猜了 —— 把错误原文和已经试过的方法列出来，交给用户或换一个方向。',
		`注意：这道闸门只拦 ${who} —— 别的工具照常能用，`,
		'诊断这个坑所需要的读文件、查日志、看代码，都不受影响。'
	].join('\n');
}

/** E2 短版。 */
export function sameErrorShortText(ledger, cfg) {
	const who = ledger.lastErrorTool === '' ? '某个工具' : ledger.lastErrorTool;
	return shortLine(
		'同一个错误反复出现',
		`${who} 的同一错误已出现 ${ledger.lastErrorCount} 次（阈值 ${cfg.sameErrorLimit}）`,
		'停下来说出根因，换一个假设再动手；这道门只拦它自己，读文件/查日志/看代码照常。'
	);
}

export function cycleText(cfg, left, right) {
	return [
		'【执行护栏 · 乒乓循环，本次调用被拦】',
		`最近的操作在两种写法之间来回打转 ${cfg.cycleLimit} 轮以上：`,
		`  A: ${left.slice(0, 120)}`,
		`  B: ${right.slice(0, 120)}`,
		'每一步看起来都是「新的」，但整体在原地转，继续下去只是重复烧钱。',
		'停下来，先说清「A 和 B 各自证明了什么」，再决定下一步 —— 如果两个方向都已经排除了，那正确答案大概率在第三个方向上。'
	].join('\n');
}

/** E2 短版。 */
export function cycleShortText(cfg, left, right) {
	return shortLine(
		'乒乓循环',
		`最近在两种写法之间来回 ${cfg.cycleLimit} 轮以上（A: ${left.slice(0, 60)} / B: ${right.slice(0, 60)}）`,
		'先说清 A 和 B 各自证明了什么，再决定下一步；答案大概率在第三个方向上。'
	);
}

export function skeletonText(toolName, count, limit, skeleton) {
	return [
		'【执行护栏 · 换个写法做同一件事，本次调用被拦】',
		`把路径、数字、引号抹平之后，「${skeleton}」这个骨架已经出现过 ${count} 次（阈值 ${limit}），这次是 ${toolName}。`,
		'换一个路径、换一个数字再跑一遍，和原样重跑没有区别。',
		'二选一：1) 换成真正不同的做法（不同的工具、不同的假设）；2) 说明为什么前面那些结果都不能用 —— 同一处累计连拦到上限（默认 3 次）后会自动放行一次，放行那一次紧接着再原样发一次也放行。'
	].join('\n');
}

/** E2 短版（重复类门：保留那句承诺）。 */
export function skeletonShortText(toolName, count, limit, skeleton) {
	return shortLine(
		'换个写法做同一件事',
		`骨架「${skeleton.slice(0, 60)}」已出现 ${count} 次（阈值 ${limit}），这次是 ${toolName}`,
		'换真正不同的做法；同一处连拦到上限（默认 3 次）后放行一次，放行那一次紧接着原样再发也放行。'
	);
}

export function breakerText(info, cfg) {
	return [
		'【执行护栏 · 熔断】',
		`这个会话下面已经有 ${info.failures} 个子代理属于「烧了一大笔、只吐回一丁点」，达到熔断线 ${info.need}。`,
		'现在不再允许开新的子代理。请改用两种办法之一：',
		'1) 自己直接做（父代理已经带着全部上下文，通常比再派一个更省）；',
		'2) 换一个更小、更明确的任务再派，并且先把任务拆到足够具体。'
	].join('\n');
}

/** E2 短版（配额类）。 */
export function breakerShortText(info, cfg) {
	return shortLine(
		'熔断',
		`已有 ${info.failures} / ${info.need} 个子代理「烧多吐少」`,
		'不再允许开新子代理：自己直接做，或把任务拆得更小、更明确再派。'
	);
}

export function fanoutText(alive, cfg) {
	return [
		'【执行护栏 · 扇出到顶】',
		`现在同时活着的子代理已经有 ${alive} 个，到达上限 ${cfg.maxFanout}。`,
		'子代理是乘数，同时跑太多会让总消耗失控。请：',
		'1) 先等现有子代理返回，收完结果再派新的；',
		'2) 或者把几个小任务合并成一个子代理去做。'
	].join('\n');
}

/** E2 短版（配额类）。 */
export function fanoutShortText(alive, cfg) {
	return shortLine(
		'扇出到顶',
		`同时活着 ${alive} / ${cfg.maxFanout} 个子代理`,
		'先等现有子代理返回，或把几个小任务合并成一个子代理。'
	);
}

export function workflowText(info, cfg) {
	return [
		'【执行护栏 · workflow 扇出过大】',
		`这个 workflow 脚本里有 ${info.calls} 处 agent() 调用，再乘上条目数 ${info.multiplier}，预计会扇出约 ${info.estimated} 个子代理，超过允许的 ${cfg.maxWorkflowAgents}。`,
		'一个脚本就能一次性扇出几十个子代理，是总消耗失控最隐蔽的入口。',
		'请先把规模降下来（分批跑、或减少条目数），确认单批消耗之后再放大。确实需要这么大，就调高 DSH_LOOP_GUARD_MAX_WORKFLOW_AGENTS。'
	].join('\n');
}

/** E2 短版（配额类）。 */
export function workflowShortText(info, cfg) {
	return shortLine(
		'workflow 扇出过大',
		`预计扇出约 ${info.estimated} / 上限 ${cfg.maxWorkflowAgents} 个子代理`,
		'分批跑或减少条目数，确认单批消耗之后再放大。'
	);
}

export function repeatText(toolName, record, limit, signature) {
	return [
		'【执行护栏 · 疑似死循环，本次调用被拦】',
		`同一个调用（${toolName}）已经执行过 ${record.count} 次，阈值是 ${limit}，这一次被拦下。`,
		`签名：${signature.slice(0, 200)}`,
		'停一下，二选一：',
		'1) 换打法 —— 不同的命令、不同的路径、不同的思路；',
		'2) 如果确实必须重跑，先用一句话说明为什么前面的结果不能用 —— 同一处累计连拦到上限（默认 3 次）后会自动放行一次，放行那一次紧接着再原样发一次也放行。',
		'不要装作没被拦过、原样再发一遍。'
	].join('\n');
}

/** E2 短版（重复签名类门：保留那句承诺）。 */
export function repeatShortText(toolName, record, limit, signature) {
	return shortLine(
		'疑似死循环',
		`同一个调用（${toolName}）已执行 ${record.count} 次 / 阈值 ${limit}，签名 ${signature.slice(0, 80)}`,
		'换打法（不同命令 / 路径 / 思路）；同一处连拦到上限（默认 3 次）后放行一次，放行那一次紧接着原样再发也放行。'
	);
}
