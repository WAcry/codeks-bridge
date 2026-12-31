# Claude Messages

Claude [目录条目](../catalog/README.md)使用 `claude-messages` adapter，请求转换为 `POST <base_url>/messages`。官方端点的 `base_url` 为 `https://api.anthropic.com/v1`；默认使用 `x-api-key` 和 `anthropic-version: 2023-06-01`，可通过连接配置覆盖。通过该端点接入 Fable 5.2 时，将模型的 `catalog` 和 `model` 都设为 `claude-fable-5-2`。Claude API 要求工作区具备该模型所需的 30 天数据保留权限，Anthropic 明确授权的例外除外。[Fable 5.2 迁移指南](https://platform.claude.com/docs/en/models/fable-5-2/migration-guide)

## Magpie

[`gateway: "magpie"`](config.md#magpie) 复用同一个 Messages adapter，保留流式工具调用、结果回放和文字压缩。codeks 仍向 bridge 发送 Responses。bridge 直接向 Magpie 发送 Messages，只转换一次。

- **推理强度**。Magpie [优先读取顶层 effort](https://github.com/yetone/magpie/blob/abbe69d7ee5dcd922328745d8811a90b88544da0/internal/gateway/anthropic.go#L681-L719)。例如会话从 High 调到 Low 时，同时发顶层 High 和消息级 Low 会选中 High。启用逐次更新的别名将最后一次更新写到本次请求的顶层，历史记录保持原样。
- **缓存**。bridge 照常发送下文的断点，默认让 Magpie 管理 Claude Code 的缓存。Magpie 0.1.7762 在混合 TTL 中优先选择 `1h`，所以压缩时的 `5m` 尾块不保证单独生效。连接的 `headers` 可以显式设置 `"X-Magpie-Cache-Marks": "client"`。该模式在打印模式下接管 Claude Code 的缓存位置，工具标记及已运行会话的历史标记可能丢弃，交互模式也有不同限制。可查看响应头 `X-Magpie-Cache-Marks-Dropped`。[Magpie 的客户端标记规则](https://github.com/yetone/magpie/blob/abbe69d7ee5dcd922328745d8811a90b88544da0/docs/subsystems/claude-subscription-bridge.md#client-placed-cache-marks-1717)
- **搜索**。bridge 不向 Messages 声明托管 WebSearch，Magpie 默认不提供这项工具。示例关闭独立搜索。如果已经配置了 [codeks 的独立搜索](web-search.md)，`web.run` 仍使用单独的搜索连接。

## 历史与 thinking

开头的 `instructions`、system 和 developer 消息组成顶层 `system`。会话中途的 system/developer 消息默认转换成 user 文本中的 `<system-reminder>`。端点支持时，可用 [`system_updates: "native"`](config.md#adapter-专用行为) 保留原生 system 优先级。带内容的 system 消息在该轮 user 输入和工具结果齐备之后、下一条 assistant 消息之前发送。没有工具结果时不会为该调用虚构结果。

相邻同角色消息合并；reasoning、文本和工具调用成为 assistant 内容块，工具输出成为下一条 user 消息中的 `tool_result`。原历史不变。

Opus 5.6 和 Sonnet 5.6 都使用 adaptive thinking，默认 effort 为 `medium`。需要少量推理时选择 `low`。这两款模型拒绝 `disabled` 和 `between_tools`，也不支持强制调用工具的 `any` 或 `tool`。显式原生参数仍交给端点处理。Opus 5.6 另有工作区数据保留要求。见 [Opus 5.6 迁移指南](https://platform.claude.com/docs/en/models/opus-5-6/migration-guide) 和 [Sonnet 5.6 迁移指南](https://platform.claude.com/docs/en/models/sonnet-5-6/migration-guide)。

Fable 5.2 默认 effort 为 `high`，其余 Claude 条目为 `medium`。普通映射提供 `low`、`medium`、`high`、`xhigh`、`max` 并保留同名值，使用 adaptive thinking 并写入 `output_config.effort`。codeks 的 `ultra` 注入多代理提示词，并将 Fable 与 Opus 的原生 effort 设为 `xhigh`，Sonnet 与 Haiku 设为 `max`。

允许逐次更新且使用 adaptive thinking 时，`effort_updates: "per_message"` 将 `configuration_update.reasoning.effort` 转成原位置的空内容 system 消息，在该消息的 `output_config.effort` 中写入映射后的档位，并为本次请求添加 `mid-conversation-output-config-2026-07-01` beta。请求顶层的 effort 保留原值。更新紧接含新输入的 user 消息时对这次回答生效。在其他位置，从下一条含新输入的 user 消息起生效，并持续到下次调整。仅含 `tool_result` 的消息不算新输入。选择 `top_level` 时只发送最新顶层强度。[Anthropic 逐消息 effort 文档](https://platform.claude.com/docs/en/build-with-claude/effort-per-message)

Fable 5.2 与 Opus 5.5 始终启用 adaptive thinking。Sonnet 5.5 的最低模式是 `between_tools`，关闭回复前的思考，但仍在工具之间返回带签名的进度说明。这些模型都拒绝 `thinking.type: "disabled"`，因此目录不把 `none` 作为可选档位。连接或模型的原生 `options.thinking.type` 设置为 `between_tools` 或 `disabled` 时，bridge 将最后一条 effort 更新映射到当前请求顶层的 `output_config.effort`，显式的原生 options 仍然优先。Sonnet 的 `between_tools` 只接受 `high` 或以下 effort，且 `thinking` 对象中不能附带 `display`、`budget_tokens` 等字段。[官方 thinking 规则](https://platform.claude.com/docs/en/build-with-claude/thinking)、[Sonnet 5.5 变更说明](https://platform.claude.com/docs/en/models/sonnet-5-5/whats-new-sonnet-5-5)

`reasoning.summary` 缺省或为 `none` 时选择 `display: "omitted"`。`auto`、`concise`、`detailed` 选择 `summarized`，摘要长度由上游决定。目录沿用 GPT-6.2 Sol 的默认值 `none`。要显示摘要，在 codeks 配置中设置 `model_reasoning_summary = "auto"`。thinking 和载荷回放独立于显示开关。

`reasoning.effort_map` 可以替换映射，`options.thinking` 和 `options.output_config` 可以覆盖完整原生对象。例如以下 Sonnet 模型条目固定使用 `between_tools` 与 `low` effort；options 优先于客户端请求中推导的模式、effort 和 display，无需新增转换接口：

```json
{
  "catalog": "claude-sonnet-5-5",
  "upstream": "anthropic",
  "model": "claude-sonnet-5-5",
  "options": {
    "thinking": { "type": "between_tools" },
    "output_config": { "effort": "low" }
  }
}
```

未映射的显式 effort 仍交给上游判断。显式请求 `none` 时，adapter 发送 `thinking.type: "disabled"`，由上游决定是否接受。目录精调不构成运行时能力预检。

Claude 目录使用默认工作窗口 `400000` 和最大窗口 `1000000`。Messages API 要求提供 `max_tokens`，因此目录设置默认输出预算 `128000`，对应官方标准最大输出。输出预算依次取请求 `max_output_tokens`、模型配置、目录默认值，再接受上游和模型 options 的覆盖。[Claude 模型规格](https://platform.claude.com/docs/en/models/overview)、[配置优先级](config.md)

完整 `thinking`/`redacted_thinking` block，包括签名或隐藏数据，存入 `anthropic.thinking.v1` carrier。请求按 `replay.reasoning_from` 恢复允许来源，签名完整保留；其他来源只在当前请求过滤。允许配对不意味着上游一定接受其签名。[Reasoning 策略](reasoning.md)

Claude API 上 Fable 5.2 可读取兼容账号下 Opus、Sonnet 和 Haiku 5.5 的 thinking，反向切换时旧模型无法读取 Fable 5.2 的 thinking。需要从这些模型向 Fable 续接时，只在 Fable 的 `replay.reasoning_from` 添加已确认的来源。Fable 5.2 的签名前缀还会检查工具列表，变更可能触发现有的 `drop_block` 策略。[原生签名兼容表](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking#which-model-switches-keep-the-reasoning-on-the-claude-api)

## 失配策略与故障续接

默认 `adapters.claude-messages.thinking_mismatch: "drop_block"`，在 `adaptive`、`enabled` 模式的 `thinking.block_binding.prefix_mismatch_behavior` 中声明。服务端可以丢弃前缀失配的块，继续使用其余可接受的 thinking；bridge 不自行验签或删除已保存的载荷。可配置 `error` 或 `upstream_default`，原生 options 中明确的绑定策略仍优先，完整配置与优先级见 [Adapter 专用行为](config.md#adapter-专用行为)。

所有 Messages 请求都附带 `thinking-binding-controls-2026-08-01` beta，与现有 beta header 合并，以取得 `input_transformations` 诊断；声明诊断 beta 本身不等于选择某种失配策略。服务端报告与实际支持取决于端点，未知能力或请求错误直接返回，不自动更换策略。[官方 preserved thinking 规则](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking)

流式响应可能已交付完整 thinking 或文字项，随后才过载或断流。codeks 保存这些已完成项并负责重试，因此重试历史可能以 assistant 结束。若最后的 assistant 不含 `tool_use`，bridge 在出站请求追加 user `Continue.`，提供合法续接边界；含工具调用时不补这一句，以免掩盖缺失工具结果。

对于补入的尾部 `Continue.`，若本次响应的第一个原生内容块是 `thinking` 或 `redacted_thinking`，bridge 在该块的 `cxbr1:` 外层记录可选字段 `continuation_before`，值为实际补入的文本。原生 thinking、签名和隐藏数据保持不变；字段随原 reasoning item 的 `output_item.done` 进入 codeks 历史，不产生独立的控制项或用户消息。

以后恢复这块 reasoning 时，先在同一位置补回记录的 user 文本。假设失败前已保存 T1，重试的首块为 T2：

```text
重试请求：H → assistant[T1] → user[Continue.]
重试输出：T2{continuation_before: "Continue."} → 正文
下轮请求：H → assistant[T1] → user[Continue.] → assistant[T2, 正文] → user[新问题]
```

这样 T2 不会仅因续接边界消失而失配。同一响应只标记首块，后续 thinking、正文和工具继续保持原顺序；如果 T2 完整交付后又发生故障，这个边界已随 T2 保存，下一次重试可恢复它并记录新的续接边界。首块尚未完整交付时没有新载荷，下次仍按已有历史重试。字段跟随 reasoning 的来源与格式筛选：本次不恢复该载荷时，也不恢复其中的边界；以后允许恢复时，两者一起生效。

覆盖范围按实际输出顺序决定。Adaptive thinking 不保证第一个内容块就是 thinking；若先输出正文或工具，再输出 thinking，bridge 不给后来的块添加这个字段，否则会把 `Continue.` 恢复到错误的位置。这类响应及没有字段的既有历史仍沿用当前失配策略；没有 thinking 的响应则没有新签名需要通过这个字段保护。[官方 thinking 规则](https://platform.claude.com/docs/en/build-with-claude/thinking)

用户选择保留正常 thinking、正文的流式显示，并用少量自包含状态恢复边界。因此只记录位置确定的首块，不缓存整轮正文，也不引入会话索引、独立控制载荷或向前查找历史位置的规则。工具调用仍按现有规则等完整成功后交付。`continuation_before` 记录已发生的请求事实，不改变来源复用配置，也不替代 `thinking_mismatch`。

工具定义等其他前缀变化仍可能导致失配，未覆盖的续接次序也可能丢失 thinking。默认 `drop_block` 让服务端报告并丢弃失配块及可能依赖其前缀的后续 thinking；`error` 或 `upstream_default` 下，服务端仍可能拒绝请求。丢失推理上下文可能影响质量或增加重新推理成本，不能把边界恢复视为所有签名和输入均可接受的保证。具体发生了什么以[检查器中的服务端报告](inspect.md#claude-服务端输入处理)为准。

一次失配不会令今后生成的 thinking 永久失效。后续请求保持前缀稳定时，新生成的块仍可正常复用；原始历史里的旧失配块可能在多轮请求中被重复报告，重复报告不代表每轮都丢弃新的 thinking。实际保留与丢弃以各次上游报告为准。

## 输出格式、工具与图片

Responses `text.format: {type: "json_schema", schema: ...}` 转为 `output_config.format: {type: "json_schema", schema: ...}`。name/strict 不转发。JSON 输出和严格工具中的 OpenAPI 布尔 `nullable` 转为 JSON Schema 的可空类型或 `anyOf`，保留同名属性及示例中的原始数据。其他约束由上游校验。显式原生 `options.output_config` 仍会整体覆盖生成的格式和 effort。

对 JSON 输出或含严格工具的请求，bridge 等待终止事件后再交付输出项，期间保留心跳。工具调用须以 `tool_use` 结束。JSON 最终答复须以 `end_turn` 结束，最后一个文本块须能独立解析为 JSON。之前的文本块可能包含未完成的片段，不能拼入最终答案。缺失或非法 JSON、`schema_enforcement_failed` 或截断时丢弃受约束的整轮输出，并保留终止诊断。普通文本仍流式交付，可使用 `stop_sequence`。

收到 `message_delta.delta.stop_reason: "schema_enforcement_failed"` 时立即终止。对 codeks 使用其已有的不可重试分类 `invalid_prompt`，流内返回 `response.failed`，未建流时返回 HTTP 400。这个分类用于阻止自动重放。原请求仍可能合法，错误消息和 `error.upstream.body` 保留原生终止原因。手动重试前先核对服务端工具是否已经运行，避免重复操作。若反复出现，检查指令和 schema 的要求是否一致。详见 [Anthropic 结构化输出故障排查](https://platform.claude.com/docs/en/build-with-claude/structured-outputs/troubleshooting)。

namespace 和 custom tool 使用共享映射。自由文本工具转换成 `{input: string}`，Lark/regex 放入描述，返回时恢复原始字符串；不添加工具专属提示词。指定工具必须能在当前工具表中解析，`tool_choice: "required"` 转为原生 `any`，不会改成 `auto`。显式 `temperature`、`top_p` 也继续发送；这些参数与具体模型、thinking 的组合是否受支持由上游判断。静默删除参数或关闭 thinking 会改变用户请求，bridge 不做这类修正。

Fable 5.2 使用 `auto` 或 `none` 工具选择，并省略采样参数。Claude API 支持通过模型的 `options.speed: "fast"` 显式选择 Fast 模式。[Fable 5.2 请求限制](https://platform.claude.com/docs/en/models/fable-5-2/whats-new-fable-5-2)

工具定义默认按历史顺序合并到顶层 `tools`，同身份的新定义覆盖旧定义，其他成员保留。选择 `tool_updates: "inline"` 后，后续修改作为原生 system 消息中的工具定义发出。见 [Lite 工具声明](tools.md#lite-工具声明) 与 [Anthropic 工具变更协议](https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages)。

有工具且未选择 `none` 时，显式 `parallel_tool_calls: false` 转为 `tool_choice.disable_parallel_tool_use: true`，显式 `true` 则转为 `false`；未指定 choice 时采用 `auto`，原生 options 仍可覆盖。这保留 Codex Lite 的外层工具调用限制，不限制一次 `exec` 内 JavaScript 的并发执行。[Claude 并行工具调用](https://platform.claude.com/docs/en/agents-and-tools/tool-use/parallel-tool-use)

用户与工具结果都可带图片。HTTP(S) URL 和 JPEG、PNG、GIF、WebP 的 base64 data URL 转为原生 image block，bridge 不下载图片。图片能力、尺寸和 schema 限制交给上游，不能转换的内容类型明确报错。空工具结果仍发送 `tool_result` 及原调用 ID，只省略空的 `content` 数组，不添加占位文字。

工具参数分片先拼接、解析，在对应 `content_block_stop` 按原顺序交给 writer 缓存，完整 `message_stop` 后才交付客户端。工具之后的 thinking 和文字一起缓冲，保留签名所依赖的块顺序。`tool_use`、`pause_turn` 返回 `end_turn: false`；输出截断或 refusal 返回失败，不交付部分工具调用。`model_context_window_exceeded` 转为 `context_length_exceeded`，同样不交付工具调用；后续是否压缩或重试由 codeks 决定。

同一响应中重复的工具调用 ID、覆盖尚未结束的内容块或终止后继续生成内容都视为协议错误，丢弃待交付的调用。

## 缓存与压缩

最多四个显式缓存断点：最后一个顶层工具、最后一段顶层 system、最近两条 user 消息的末块。普通请求 TTL 为 `1h`。压缩保留公共前缀的 `1h`，只将最后的摘要请求末块设为 `5m`，使长 TTL 位于短 TTL 之前。thinking 块不直接设置缓存断点。工具定义改变时，顶部 `tools` 会随之更新，可能导致缓存未命中及 thinking 前缀失配，实际结果由上游判断。

压缩只生成文字摘要，保留工具定义及普通请求的工具选择，移除 `output_config.format`，其他参数保留。摘要封装为客户端 V2 compaction item，可供其他模型恢复。保留工具选择的缓存依据及意外工具调用的处理见 [压缩](compaction.md#工具选择与缓存)。

## Usage 与错误

input 为 `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`，output 使用最终累计值，不累加流事件；可得的 thinking 用量记录到 reasoning 分项。缺失或无效的计数返回错误，不伪造零值。

HTTP 与流内错误经共享层分类，同时保留上游原始错误体；未完整结束的流返回错误。bridge 不改参数重试，容量与限流退避由 codeks 决定。[错误结构](responses-stream.md)

`stop_reason: "refusal"` 保持不可重试的 `invalid_prompt`。若上游提供 `stop_details.category` 或 `explanation`，错误消息附上这些原文，便于直接在 codeks 看到拒绝原因；未提供时保留通用提示，不猜测分类。完整的终止 `message_delta` 放入 `error.upstream.body`，包含未知字段及上游 usage，便于诊断，不计入普通成功响应的 usage。工具后缀仍整体丢弃，不因保留详情而交付工具或自动重试。

实现与测试：[`src/backends/anthropic.ts`](https://github.com/WAcry/codeks-bridge/blob/main/src/backends/anthropic.ts)、[`test/anthropic.test.ts`](https://github.com/WAcry/codeks-bridge/blob/main/test/anthropic.test.ts)。协议参考：[thinking](https://platform.claude.com/docs/en/build-with-claude/thinking)、[结构化输出](https://platform.claude.com/docs/en/build-with-claude/structured-outputs)、[缓存](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)。
