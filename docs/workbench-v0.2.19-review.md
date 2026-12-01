# 工作台 v0.2.19：简短批次回执与 gproxy 缓存断点

日期：2026-12-02。基线：`main / 975b2782eee9aa5cabb7c5b6f561513770f1763b`（v0.2.18），开始时工作树干净。本轮状态为 `implemented_unverified`：实现及 Node／fake 宿主验证完成，真实 TT、用户网关及手机体验尚未现场验证。

实际范围为 16 个文件：运行代码及版本字段新增 129 行、删除 41 行；测试新增 258 行、删除 14 行；另更新 3 份说明文档。测试增量高于开工估计，主要用于冻结旧默认提示词的迁移反例及审查后补充的短 TTL／跨版本顺序回归。

## 改动与结果

每批业务完成后，只要求列出本轮修改条目（编号或名称）、key 处理结果，以及一两句话简要说明；备注和注意事项可选。共同职责、归档／自由职责、批次任务、执行／修订／修补／仅补回执提示与工具描述保持一致，删除逐项解释依据、增改删数量及重复的长篇交付约束。计划登记仍使用已有的简短登记回执。

仅补回执时，传入已保存的条目名称、动作、必要原因和 key 报告，不再计算增改删数量、前后字数及属性差异字段。回执仍须成功保存，并标明草案待审核；版本封存、修补与用户审核后实际写入的流程保持原行为。

归档模式在宿主完成提示词组装与完整性校验后，只修饰发往模型的 `promptSnapshot`：

| 自动断点 | 目的 | 不满足时 |
| --- | --- | --- |
| 完整工作台职责消息末尾 | 复用相同阶段的固定职责和流程提示 | 没有完整后缀，或混有当前任务时跳过 |
| 固定正文最后一条楼层消息末尾 | 复用该断点之前未变化的设定、前情与正文 | 没有正文、混有当前任务或消息末尾非文本时跳过 |

自动添加用户指定的一小时魔法标记，不拆分或重排预设消息。正文主 API 与独立 API 均使用装饰后的快照；原始正文、设定、职责、冻结输入与保存的任务环境不改写。正常工具续轮沿用请求前缀。

最多新增两处，已识别的手动魔法标记和显式缓存设置计入四处预算；只余一处时优先正文。已有标记原样保留，重复装饰不重复添加。前方已有五分钟／默认 TTL 时跳过后方新增一小时断点，兼容旧 gproxy；同时按原消息顺序和系统消息前置顺序保守判断。OpenAI 显式 `12h` 按其转换后的 Claude `1h` 识别，`30m`／默认则视为短 TTL。

## 设置迁移与数据影响

设置 schema 升至 7，精确匹配 v0.2.18 的共同、归档、自由职责与归档批次提示，升级为简短文案。更早版本保留现有版本门控迁移。只容忍 CRLF／LF 差异，自定义修改原样保留；schema 7 中用户重新填回的旧文案不重复覆盖。运行时继续按阶段追加当前收尾协议。

没有新的持久任务字段、数据库迁移或源材料写入。现有任务、草案、审核记录和 v0.2.18 的首批自动衔接继续使用原结构。

## 性能审查

- 缓存装饰仅在实际组装请求时扫描内存中的消息；不增加源材料读取、网络请求、轮询、DOM 更新或页面刷新。
- 只浅复制变化的快照、消息数组及至多两条消息／末尾文本块，其他节点复用；不再深拷贝一份正文或整个任务。
- 仅补回执继续使用保存的简要事实，不重读剧情；删除字数、动作数量和属性差异统计，减少无用处理及提示文本。
- 运行集成覆盖双通道、重复组装的前缀一致、native 首轮与独立 API 后续工具轮的标记保留；既有定向测试继续验证固定范围读取次数、去重与慢存储边界。

## 验证

全部使用合成数据，没有调用付费模型或写入真实故事资料。

| 命令 | 本轮结果 |
| --- | --- |
| `node --test tests/workbench-model.test.js tests/workbench-prompts.test.js` | 39/39 通过 |
| `node --test tests/workbench-runtime.test.js tests/workbench-controller.test.js tests/workbench-agent.test.js` | 90/90 通过 |
| `node --test tests/workbench-prompt-cache.test.js` | 12/12 通过，含旧版网关短 TTL 反例 |
| `npm test` | 425/425 通过，0 失败，约 9.09 秒；最终稳定候选只执行一次全量 |
| 修改文件语法检查、`git diff --check` | 11 个修改的 JavaScript 文件语法检查及 diff 检查通过 |

测试覆盖旧默认精确迁移、自定义保留、重复迁移幂等，以及简短执行／修订／修补／补回执提示。缓存覆盖完整消息边界、源不可变、结构共享、已有断点预算、短 TTL 顺序、动态内容混合、multipart 转换、尾部图片与自由模式不添加等边界。保留全部已有回归用例。

## 上游取证及真实边界

取证版本固定为 gproxy v4.3.2 `ab55064911aab05f1ee9c059ec79eb7ebf629f52`、v4.1.1 `5fe280334db71b5c37218d8073c0a8345f32b031`，以及 TauriTavern `9e19cdfae3044ec95ca99b84e220abb5d3ca37d7`。这些是源码证据，不代表用户已安装对应版本。

- [gproxy 缓存标记处理](https://github.com/LeenHawk/gproxy/blob/ab55064911aab05f1ee9c059ec79eb7ebf629f52/crates/gproxy-channel/src/channels/shared/cache.rs)：给含标记的整个文本块设置缓存，四断点预算，标记发送上游前去除。新版会调整非法 TTL 顺序，旧版没有该修复，故插件主动避开短 TTL 后的自动一小时点。
- [gproxy 跨协议缓存字段转换](https://github.com/LeenHawk/gproxy/blob/ab55064911aab05f1ee9c059ec79eb7ebf629f52/crates/gproxy-protocol/src/transform/generate/prompt_cache.rs)：OpenAI `12h`／`30m` 分别映射 Claude `1h`／`5m`。
- [gproxy Claude 请求转换](https://github.com/LeenHawk/gproxy/blob/ab55064911aab05f1ee9c059ec79eb7ebf629f52/crates/gproxy-protocol/src/transform/generate/claude_chat/request.rs)：当前版保留开头系统块边界，旧版可能合并系统文本，头部断点的实际范围因此可能不同。
- [TT 原生运行准备](https://github.com/Darkatse/TauriTavern/blob/9e19cdfae3044ec95ca99b84e220abb5d3ca37d7/src-tauri/crates/tt-application/src/services/agent_runtime_service/lifecycle.rs)及[工具循环](https://github.com/Darkatse/TauriTavern/blob/9e19cdfae3044ec95ca99b84e220abb5d3ca37d7/src-tauri/crates/tt-application/src/services/agent_runtime_service/loop_runner.rs)：接收已组装快照，普通续轮追加工具对话，不从未装饰的 frozen 输入每轮重建前缀。

缓存命中仍取决于断点之前的完整前缀和工具定义。跨阶段、批次保存导致前置世界书变化、预设动态宏变化或网关合并方式不同都可能失配，不宣称所有批次必定命中，也未测量真实费用下降。自定义预设把动态文本并入固定消息时宁可不加该点；其他独立消息发生变化仍可能使后续缓存失效。

## 回退

回退本次代码提交即可恢复旧回执与无自动标记路径，无需回滚正文或任务数据。已经升级并保存的职责文本会保留，必要时通过设置页恢复对应版本的内置提示词；不批量改写用户自定义设置。
