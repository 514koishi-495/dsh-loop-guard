import os from 'node:os';
import path from 'node:path';

/**
 * 单轮（一个 turn）硬顶：6000 万计费输入 —— 含这一轮生出来的所有子代理。
 *
 * 兼容版本沿用原有单轮默认上限；任务执行额度由 v2 独立控制。
 *
 * DSH_LOOP_GUARD_MAX_TOKENS 显式给了就以它为准（pickLimit 里的覆盖优先级不变）；
 * 设 0 或负数 = 不设限。
 */
const DEFAULT_MAX_TOKENS = 60_000_000;
const DEFAULT_SESSION_MAX_TOKENS = 1_000_000_000;
/**
 * 纯输出门（E1）的默认阈值：同一轮里**一次非白名单工具调用都没有**、却累计吐了这么多
 * 输出 token。取到病态量级（20 万）是刻意的 —— 正常一轮的输出量级是几千到几万，
 * 所以这道门开着也碰不到，只有「一整轮全在说话、什么都不交账」才可能触顶。
 * 0 / 负数 = 关掉这道门（走 pickThreshold 的语义）。
 */
const DEFAULT_PURE_TALK_TOKENS = 200_000;
/** B2：同错误门「认不出报错工具名」这一分支连续拦几次后受限降级。0 = 从不降级。 */
const DEFAULT_SAME_ERROR_UNKNOWN_LIMIT = 3;
export const LOG_DEFAULT_FILE = path.join(os.homedir(), '.dsh', 'loop-guard.log');

// ────────────────────────────── 配置 ──────────────────────────────

/**
 * 设置面板用的 schema。
 *
 * 通过宿主 ESM 解析器取 schemastery：插件装在 profile 里时
 * `node_modules/@deepseek-ai/schemastery` 就在上层的 node_modules 里，能解析到；
 * 从源码目录（`.dsh/local-plugins/`）直接跑冒烟测试时解析不到，
 * 这时整块退化成 `Config = undefined` —— 插件照常工作，只是没有图形设置界面。
 * 绝不能让「没装 schemastery」把守卫整个弄哑。
 */
let Config;
try {
	const { default: z } = await import('@deepseek-ai/schemastery');
	Config = z.object({
		executionGuard: z.number().default(1).description('自主任务护栏：定时进展、总时限、循环与用量限制；0 为显式旧版模式'),
		operationApproval: z.union(['host', 'strict']).default('host').description('host 沿用 DSH 权限，不增加插件逐次审批；strict 保留旧版插件审批'),
		progressMinutes: z.number().default(10).description('进展检查间隔（分钟），按需汇报，0 关闭定时检查和提前收尾'),
		backgroundHealth: z.number().default(1).description('每分钟采样宿主，Windows 桌面端每五分钟读取关联进程汇总。仅提醒，0 关闭'),
		taskMaxMinutes: z.number().default(30).description('一轮自主工作的总分钟上限，临近上限先收尾答复；0 不设总时限'),
		taskMaxCalls: z.number().default(0).description('可选工具调用总上限，子代理共享；0 不按次数打断正常工作'),
		workspace: z.string().default('').description('工作区绝对路径；仅 strict 模式额外按此路径审批，host 模式沿用 DSH 权限'),
		helperToolsDirectory: z.string().default('').description('辅助工具共享目录；创建前先检索复用，每个工具独占子文件夹。留空时先核对 DSH 安装位置，再使用附近的 DSH-gongju；不改变审批权限'),
		chinesePreset: z.number().default(0).description('个人简短中文预设；默认跟随用户语言'),
		maxTokens: z.number().default(DEFAULT_MAX_TOKENS).description('单次问答（一个 turn）累计计费输入上限，含这一轮生出来的子代理；计费输入 = 未命中输入 + 缓存读 + 缓存写'),
		sessionMaxTokens: z.number().default(DEFAULT_SESSION_MAX_TOKENS).description('整个会话跨轮累计上限，只算本会话自己（不含子代理）。到线后本轮仍可收尾交账，但拒绝再开新一轮'),
		familyMaxTokens: z.number().default(0).description('家族（自己 + 所有后代）累计上限；0 = 不设限。想把会话上限也算上后代就设成和 sessionMaxTokens 一样的值'),
		warnRatio: z.number().default(0.7).description('到线前多少比例时在日志里预警一次'),
		repeatLimit: z.number().default(4).description('同一个调用（同工具同参数）允许执行几次，超过就拦'),
		readRepeatLimit: z.number().default(5).description('read 工具的重复阈值（读文件重读更常见，给宽一点）'),
		skeletonLimit: z.number().default(10).description('同骨架（抹掉数字与字符串后同形）允许几次'),
		cycleLimit: z.number().default(3).description('乒乓循环：同一对调用重复几轮算循环，默认 3 轮'),
		sameErrorLimit: z.number().default(2).description('同一个错误重复出现几次算原地打转'),
		maxDenials: z.number().default(3).description('仅旧版兼容模式：同一处最多拦几次后放行；v2 执行保护忽略此逃生设置'),
		maxFanout: z.number().default(8).description('同时活着的子代理数上限'),
		fanoutTtlMs: z.number().default(1_200_000).description('子代理多久没动静就不再算它活着（毫秒）'),
		maxWorkflowAgents: z.number().default(24).description('一个 workflow 预计扇出的子代理数上限'),
		maxSubagentRequests: z.number().default(150).description('单个子代理模型请求数上限'),
		maxSubagentTools: z.number().default(250).description('单个子代理工具调用数上限'),
		outlierRatio: z.number().default(5).description('超过兄弟「每次请求均值」几倍算异常'),
		outlierMinSiblings: z.number().default(3).description('至少几个兄弟才做横向比较'),
		outlierFloorTokens: z.number().default(5_000_000).description('低于这个花费不判异常'),
		emptyResultTokens: z.number().default(20_000_000).description('烧超过多少算「烧了钱」'),
		emptyResultOutput: z.number().default(500).description('输出低于多少算「吐得少」'),
		maxBatchFailures: z.number().default(3).description('同批几个子代理烧多吐少之后，不再允许开新的'),
		pureTalkTokens: z.number().default(DEFAULT_PURE_TALK_TOKENS).description('同一轮里一次非白名单工具调用都没有、却累计吐了这么多输出 token，才算「纯输出烧钱」；默认 200000（病态量级，正常用碰不到），0 / 负数 = 关掉这道门'),
		pureTalkGuard: z.number().default(1).description('纯输出门命中后是否动作：停止生成 + 提醒交账（1 = 开，0 = 关；关掉只是不再拦，计数与统计照旧）'),
		sameErrorUnknownLimit: z.number().default(DEFAULT_SAME_ERROR_UNKNOWN_LIMIT).description('仅旧版模式：未知报错工具时受限降级的连拦次数；新模式不使用降级逃生'),
		vetoNewTurn: z.number().default(0).description('仅旧版模式的跨轮否决开关；新执行保护独立检查全部预算，不受此开关放宽'),
		softLanding: z.number().default(0).description('仅旧版模式：到线后保留收尾工具；默认新模式持续拒绝，忽略此开关'),
		strictBudget: z.number().default(0).description('旧版兼容模式的严格预算开关；v2 执行保护始终严格，白名单不能绕过'),
		dailyMaxTokens: z.number().default(0).description('每日跨会话计费输入上限，含子代理各自的实际用量；0 = 不设限，可在用量详情中设置'),
		persist: z.number().default(1).description('把计数写进磁盘，重启后接着算（1 = 开，0 = 关）'),
		log: z.number().default(1).description('把执行护栏的诊断日志（逃生门放行 / 预算门到线 / 盲区自检 / FIFO 淘汰）写进日志文件（1 = 开，0 = 关）'),
		logFile: z.string().default('').description('诊断日志路径；留空 = ~/.dsh/loop-guard.log'),
		cost: z.number().default(1).description('估算本会话消耗金额并显示在会话头徽标里（1 = 估，0 = 不算也不报）；价目表可用 DSH_LOOP_GUARD_PRICE_TABLE 覆盖'),
		off: z.number().default(0).description('总开关：1 = 整个插件不装任何钩子；等价于 DSH_LOOP_GUARD_OFF=1（改完要重载插件才生效）')
	});
} catch {
	Config = undefined;
}
export { Config };

/** 环境变量优先（方便临时改），其次设置面板，最后内置默认。 */
function pickNumber(envKey, configValue, fallback) {
	const raw = process.env[envKey];
	if (typeof raw === 'string' && raw.trim() !== '') {
		const fromEnv = Number(raw);
		if (Number.isFinite(fromEnv)) return fromEnv;
	}
	if (typeof configValue === 'number' && Number.isFinite(configValue)) return configValue;
	return fallback;
}

/** 可选上限：没设 / 0 / 负数 / 非法 → Infinity（= 这项限制关掉）。 */
function pickLimit(envKey, configValue, fallback) {
	const value = pickNumber(envKey, configValue, fallback);
	return Number.isFinite(value) && value > 0 ? value : Number.POSITIVE_INFINITY;
}

/** 可选字符串：环境变量优先，其次设置面板，最后内置默认。 */
function pickString(envKey, configValue, fallback) {
	const raw = process.env[envKey];
	if (typeof raw === 'string' && raw.trim() !== '') return raw.trim();
	if (typeof configValue === 'string' && configValue.trim() !== '') return configValue.trim();
	return fallback;
}

/**
 * 计数类阈值：<= 0 一律当成「关掉这道门」（Infinity = 永远不触发）。
 *
 * 为什么必须钳：所有判据都是 `已发生次数 >= 阈值`，阈值 = 0 时 `seen >= 0`
 * 恒真 —— 每走一步都被拦（`DSH_LOOP_GUARD_CYCLE_LIMIT=0` 会让整个会话报废）。
 * 「0 = 关闭」也正是 sessionMaxTokens / familyMaxTokens 早就有的语义，
 * 这里只是把同一套语义补齐到计数类阈值上。
 */
function pickThreshold(envKey, configValue, fallback) {
	const value = pickNumber(envKey, configValue, fallback);
	return Number.isFinite(value) && value > 0 ? value : Number.POSITIVE_INFINITY;
}

export function readConfig(config) {
	const c = config ?? {};
	return {
		executionGuard: pickNumber('DSH_LOOP_GUARD_EXECUTION_GUARD', c.executionGuard, 1) !== 0,
		backgroundHealth: pickNumber('DSH_LOOP_GUARD_BACKGROUND_HEALTH', c.backgroundHealth, 1) !== 0,
		operationApproval: pickString('DSH_LOOP_GUARD_OPERATION_APPROVAL', c.operationApproval, 'host'),
		progressMinutes: Math.min(1440, Math.max(0, pickNumber('DSH_LOOP_GUARD_PROGRESS_MINUTES', c.progressMinutes, 10))),
		taskMaxMinutes: Math.min(1440, Math.max(0, pickNumber('DSH_LOOP_GUARD_TASK_MAX_MINUTES', c.taskMaxMinutes, 30))),
		taskMaxCalls: Math.min(10000, Math.max(0, Math.floor(pickNumber('DSH_LOOP_GUARD_TASK_MAX_CALLS', c.taskMaxCalls, 0)))),
		workspace: pickString('DSH_LOOP_GUARD_WORKSPACE', c.workspace, ''),
		helperToolsDirectory: pickString('DSH_LOOP_GUARD_HELPER_TOOLS_DIRECTORY', c.helperToolsDirectory, ''),
		chinesePreset: pickNumber('DSH_LOOP_GUARD_CHINESE_PRESET', c.chinesePreset, 0) !== 0,
		/** 本轮（含该轮子代理）上限。默认 6000 万（单轮硬顶，与常驻纪律的 60M 天花板对齐）；设 0 或负数 = 不设限，与下面两个上限同义。 */
		maxTokens: pickLimit('DSH_LOOP_GUARD_MAX_TOKENS', c.maxTokens, DEFAULT_MAX_TOKENS),
		/** 会话跨轮累计上限。默认 10 亿；设 0 或负数 = 不设限。 */
		sessionMaxTokens: pickLimit('DSH_LOOP_GUARD_SESSION_MAX_TOKENS', c.sessionMaxTokens, DEFAULT_SESSION_MAX_TOKENS),
		/** 家族（自己 + 所有后代）累计上限。默认 Infinity = 不设限。 */
		familyMaxTokens: pickLimit('DSH_LOOP_GUARD_FAMILY_MAX_TOKENS', c.familyMaxTokens),
		warnRatio: pickNumber('DSH_LOOP_GUARD_WARN_RATIO', c.warnRatio, 0.7),
		repeatLimit: pickThreshold('DSH_LOOP_GUARD_REPEAT_LIMIT', c.repeatLimit, 4),
		readRepeatLimit: pickThreshold('DSH_LOOP_GUARD_READ_REPEAT_LIMIT', c.readRepeatLimit, 5),
		skeletonLimit: pickThreshold('DSH_LOOP_GUARD_SKELETON_LIMIT', c.skeletonLimit, 10),
		cycleLimit: pickThreshold('DSH_LOOP_GUARD_CYCLE_LIMIT', c.cycleLimit, 3),
		sameErrorLimit: pickThreshold('DSH_LOOP_GUARD_SAME_ERROR_LIMIT', c.sameErrorLimit, 2),
		/**
		 * maxDenials 是**逃生门**的门槛，不是闸门：0（或负数）会让门永远打不开，
		 * 也就是把整个会话永久锁死。所以这里钳到最小 1 ——
		 * 语义仍然是「关掉『按次数循环拦』」，但最保守也一定放行一次。
		 */
		maxDenials: Math.max(1, pickNumber('DSH_LOOP_GUARD_MAX_DENIALS', c.maxDenials, 3)),
		maxFanout: pickThreshold('DSH_LOOP_GUARD_MAX_FANOUT', c.maxFanout, 8),
		fanoutTtlMs: pickNumber('DSH_LOOP_GUARD_FANOUT_TTL_MS', c.fanoutTtlMs, 20 * 60 * 1000),
		maxWorkflowAgents: pickThreshold('DSH_LOOP_GUARD_MAX_WORKFLOW_AGENTS', c.maxWorkflowAgents, 24),
		maxSubagentRequests: pickThreshold('DSH_LOOP_GUARD_MAX_SUBAGENT_REQUESTS', c.maxSubagentRequests, 150),
		maxSubagentTools: pickThreshold('DSH_LOOP_GUARD_MAX_SUBAGENT_TOOLS', c.maxSubagentTools, 250),
		outlierRatio: pickNumber('DSH_LOOP_GUARD_OUTLIER_RATIO', c.outlierRatio, 5),
		outlierMinSiblings: pickThreshold('DSH_LOOP_GUARD_OUTLIER_MIN_SIBLINGS', c.outlierMinSiblings, 3),
		outlierFloorTokens: pickNumber('DSH_LOOP_GUARD_OUTLIER_FLOOR_TOKENS', c.outlierFloorTokens, 5_000_000),
		emptyResultTokens: pickNumber('DSH_LOOP_GUARD_EMPTY_RESULT_TOKENS', c.emptyResultTokens, 20_000_000),
		emptyResultOutput: pickNumber('DSH_LOOP_GUARD_EMPTY_RESULT_OUTPUT', c.emptyResultOutput, 500),
		maxBatchFailures: pickThreshold('DSH_LOOP_GUARD_MAX_BATCH_FAILURES', c.maxBatchFailures, 3),
		/** 纯输出门（E1a）：阈值走 pickThreshold —— 0 / 负数 = 关掉这道门。 */
		pureTalkTokens: pickThreshold('DSH_LOOP_GUARD_PURE_TALK_TOKENS', c.pureTalkTokens, DEFAULT_PURE_TALK_TOKENS),
		/** 纯输出门命中后的动作开关（E1b/E1c）。关掉只是不再拦，计数与统计照旧。 */
		pureTalkGuard: pickNumber('DSH_LOOP_GUARD_PURE_TALK_GUARD', c.pureTalkGuard, 1) !== 0,
		/** 同错误门「认不出工具名」分支的受限降级阈值（B2）；Infinity = 从不降级。 */
		sameErrorUnknownLimit: pickThreshold('DSH_LOOP_GUARD_SAME_ERROR_UNKNOWN_LIMIT', c.sameErrorUnknownLimit, DEFAULT_SAME_ERROR_UNKNOWN_LIMIT),
		vetoNewTurn: pickNumber('DSH_LOOP_GUARD_VETO_NEW_TURN', c.vetoNewTurn, 0) !== 0,
		softLanding: pickNumber('DSH_LOOP_GUARD_SOFT_LANDING', c.softLanding, 0) !== 0,
		strictBudget: pickNumber('DSH_LOOP_GUARD_STRICT_BUDGET', c.strictBudget, 0) !== 0,
		dailyMaxTokens: pickNumber('DSH_LOOP_GUARD_DAILY_MAX_TOKENS', c.dailyMaxTokens, 0),
		persist: process.env.DSH_LOOP_GUARD_NO_PERSIST !== '1' && pickNumber('DSH_LOOP_GUARD_PERSIST', c.persist, 1) !== 0,
		/** 诊断日志：路径可由 DSH_LOOP_GUARD_LOG_FILE 覆盖，DSH_LOOP_GUARD_LOG=0 整体关掉。 */
		logFile: pickString('DSH_LOOP_GUARD_LOG_FILE', c.logFile, LOG_DEFAULT_FILE),
		log: process.env.DSH_LOOP_GUARD_LOG !== '0' && pickNumber('DSH_LOOP_GUARD_LOG', c.log, 1) !== 0,
		/** 本会话消耗金额估算（价目表与口径见 PRICE_TABLE_BUILTIN / readPriceTable）。0 = 不算也不报。 */
		cost: pickNumber('DSH_LOOP_GUARD_COST', c.cost, 1) !== 0,
		off: process.env.DSH_LOOP_GUARD_OFF === '1' || pickNumber('DSH_LOOP_GUARD_OFF', c.off, 0) !== 0

	};
}
