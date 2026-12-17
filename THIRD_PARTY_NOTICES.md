# 第三方代码

仅随包携带以下两份小型、无依赖的原始实现，不安装新依赖。相邻 LICENSE 文件随包保留。

| 代码 | 来源与原始文件 SHA | 用途 |
| --- | --- | --- |
| `lib/vendor/is-path-inside.js` | [sindresorhus/is-path-inside](https://github.com/sindresorhus/is-path-inside/blob/main/index.js)，`761916bd01041deb82ab941c2e9a735cc5afac77`，MIT | 对已经解析真实路径的目标检查目录关系；同目录由调用方显式处理 |
| `lib/vendor/fast-json-stable-stringify.cjs` | [epoberezkin/fast-json-stable-stringify](https://github.com/epoberezkin/fast-json-stable-stringify/blob/master/index.js)，`c44e6a4137212cc1c577b8499bf963de2eda00e5`，MIT | 为单次操作审批生成稳定参数指纹，避免对象字段顺序影响结果 |

检索后未采用 `csrf-csrf`：它基于 Express 和 Cookie 中间件，DSH 使用原生 HTTP 路由；引入适配层会扩大依赖。当前使用 Node 内置加密生成的实例令牌、固定自定义请求头、回环同源校验和单次调用绑定。它不是防御恶意本机程序的安全沙箱。

执行管线直接复用 DSH 的最终 `tools.guard`、`tools/execute`、`tools/result`、命名 `systemPrompt.context` 与合作式取消契约；未引入另一套代理框架、额外审查模型或 Shell 解析器。复杂 Shell 一律审批，避免自制不可靠解析器。

rc.7 的补丁分类通过宿主 ESM 解析器调用官方 [`@deepseek-ai/dsh-fs-patch` 的 parsePatch](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/fs/fs-patch/src/parse.ts)，不复制该解析器或其依赖进本插件，也不另装运行时包。沿用宿主的补丁语法，解析器缺失或解析失败时转审批。Native/PTC 验收复用当前宿主 ToolStep 与 PtcToolRegistry；用量按宿主持久尝试的最终累计快照结算。
