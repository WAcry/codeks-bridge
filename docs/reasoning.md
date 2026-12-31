# Reasoning 与状态复用

bridge 能识别的 reasoning 默认只恢复给产生它的目标，配置可以允许其他来源。是否允许复用和如何解码是两件事：来源策略由 `replay.reasoning_from` 决定，载荷的 `format` 告诉 adapter 如何还原内容。无法识别的历史状态默认原样透传，详见[未识别的历史状态](config.md#未识别的历史状态)。

## 会话中的 effort 调整

`supports_reasoning_effort_updates` 依次读取模型别名、连接、目录条目的设置，都未声明时默认关闭。

从 0.0.43 起，GPT 按各自的订阅快照决定默认值。当前 GPT-6 系列默认开启，GPT-5.6 系列、`gpt-reserve` 和 `codex-auto-review` 默认关闭。使用这些默认关闭的条目时，如果部署支持逐次更新，可以在别名上显式设置 `true` 来保留之前的行为。Claude、Gemini 和 DeepSeek 沿用 GPT-6.2 Sol 模板的 `true`。

开启后，支持该能力的 codeks 在普通回合或 `thread/sample` 中保留请求顶层的 effort，把后续调整写入 `input` 中的 `configuration_update.reasoning.effort`。

- GPT Responses 按模型的 `reasoning.effort_map` 映射每个更新，保留其位置及其他字段。Claude 的 adaptive thinking 默认使用 Messages API 的逐消息 effort，已有输入前缀可继续用于缓存。连接或别名可设置 [`effort_updates: "top_level"`](config.md#adapter-专用行为)，只向上游发送最后一次更新后的强度。[Magpie](backends-anthropic.md#magpie) 默认采用这一模式。
- Gemini、DeepSeek 和使用 `between_tools` 或 `disabled` thinking 的 Claude 将最后一条 effort 更新映射为本次上游请求的顶层强度。Claude 的历史更新映射到 `none` 时也这样处理，因为关闭 thinking 需要修改请求级参数。显式配置的原生 `options` 仍按各适配器的优先级生效。

逐次更新关闭时，bridge 在目录中为该别名声明 `false`。处理带有旧更新的会话时，bridge 忽略历史中的 effort 调整，采用客户端请求顶层的 effort。

与支持自定义目录逐消息更新的 codeks 配套使用时，先升级 bridge。通过 `model_catalog_json` 读取静态目录的安装还需重新导出目录；通过 `model_catalog_url` 的安装由客户端刷新目录。

## 显示与推理分开

目录的 `default_reasoning_summary`、客户端的 `model_reasoning_summary` 和请求的 `reasoning.summary` 控制可见摘要。Claude、DeepSeek 和 Gemini 沿用 GPT-6.2 Sol 的摘要默认值 `none`。在 codeks 配置 `model_reasoning_summary = "auto"` 可打开显示，也可使用 `concise` 或 `detailed`。已核对 Codex `0.163.0` 的 `codex-rs/core/src/client.rs`。`build_reasoning` 在有效配置为 `none` 时省略请求的 summary 字段，第三方 adapter 对缺省和 `none` 均只保存完整原生载荷，并按来源策略回放。GPT 透传原生参数和上游摘要事件，由上游响应显示选择。实际推理与摘要显示独立。

启用显示时，Claude 请求 summarized thinking，DeepSeek 展示上游 reasoning 文本，Gemini 请求原生 thought 摘要，不另外调用模型生成摘要。`auto`、`concise` 和 `detailed` 在这些 adapter 中都表示请求可见内容，不承诺复现 GPT 的摘要长度差异。隐藏摘要也不意味着丢弃签名、密文或明文 reasoning；这些数据仍由 carrier 持久化。

## 保存格式

Responses reasoning item 的 `encrypted_content` 保存：

```text
cxbr1:<base64url(JSON)>
```

JSON 的结构如下，示例指纹为占位值：

```json
{
  "source": {
    "id": "source-fingerprint",
    "connection": "connection-fingerprint",
    "model": "deployment-name",
    "adapter": "gpt-responses"
  },
  "format": "responses.reasoning.v1",
  "data": "original-encrypted-content"
}
```

| adapter | format | data |
| --- | --- | --- |
| `gpt-responses` | `responses.reasoning.v1` | 上游原始 `encrypted_content` 字符串 |
| `claude-messages` | `anthropic.thinking.v1` | 完整 `thinking` 或 `redacted_thinking` block，包含签名或隐藏数据 |
| `deepseek-chat` | `reasoning.text.v1` | 明文 reasoning 字符串 |
| `gemini-native` | `gemini.parts.v1` | 原生 parts 及其可见输出关联，保留每个 `thoughtSignature` 所在 part |

一个 carrier 对应一项 reasoning；格式可以保存字符串或结构化数据，不限于可见文字。外层只是编码，不是加密。GPT 密文本身不变；Claude 可见 thinking 和 DeepSeek 文本仍可解码。

Claude 的外层还可包含 `continuation_before: "Continue."`，记录生成该块前实际补入的 user 续接边界。它只用于响应首块为 thinking/redacted 的情况，原生 `data` 和签名不变，前缀仍为 `cxbr1:`。字段随载荷保存、筛选和恢复，不改变复用策略；具体时序与覆盖范围见 [Claude 故障续接](backends-anthropic.md#失配策略与故障续接)。

Gemini 的 `data.generation` 可选字段记录一次原生生成对应的 Responses response ID，用来恢复历史已保留的 Part 分组；旧载荷没有该字段仍可读取。工具投影按 `call_id` 关联，载荷在可执行项之前交付。只有载荷、没有投影的未提交工具不会被回放；实际签名、来源策略及 `gemini.parts.v1` 格式不变。[Gemini 历史恢复](backends-gemini.md#保留历史与压缩)

codeks 会再次发送 `encrypted_content`，因此载荷可以跨请求、会话恢复、服务重启和子代理 fork 保留。只放在 reasoning 的可见 `content` 中不足以完成这种回放。

## 来源身份

连接指纹是 `SHA256(JSON.stringify([upstream ID, 去除末尾斜杠的 base_url]))`。来源指纹再对 `[连接指纹, adapter, 实际模型]` 做同样的 SHA256。两个指纹用十六进制表示。

载荷保留实际模型名和 adapter，端点和凭据不进入历史。显示别名及 replay 配置不参与身份，所以改显示名称或允许范围不需要重写历史。若同一 URL 背后通过 header/凭据区分不兼容目标，应使用不同 upstream ID。

## 定向允许来源

例如在 B 的配置中设置：

```json
{ "replay": { "reasoning_from": ["a"] } }
```

B 可以接收自身及 A 的 reasoning；A 不会因此接收 B。A 接受 C 也不会让 B 自动接受 C。别名按连接、adapter 和实际部署解析为来源身份。

加载配置检查引用存在且源与目标的格式标识一致。两个 GPT 模型的 reasoning、同一 DeepSeek 模型的不同部署均可配置复用；每次请求恢复实际载荷，上游是否真正接受，交给实际请求验证。失败按上游错误返回，不删掉 reasoning 再发送。

`prepareHistory` 每次复制输入，恢复来源允许且格式匹配的 carrier，其他已识别 carrier 只在本次请求中过滤。普通消息、工具调用、结果和图片继续保留。无法解码为 bridge carrier 的 reasoning 由 `replay.unrecognized` 决定透传、过滤或报错，不猜测来源，也不归属到当前目标。

例如默认 A → B → A 时，B 不接收 A 的 reasoning，切回 A 后仍可恢复。若后来配置 B 接受 A，无需重写历史，后续请求即可使用其中 A 的载荷。被新的压缩检查点取代的旧历史则不再可恢复。

## 消息与工具历史

codeks 的明文 `agent_message` 在 GPT Responses 中保持原格式；Claude/DeepSeek 将其转成 user 消息，在内容开头标明 author、recipient，后面保留文本和图片。它不是 reasoning，不受 reasoning 来源列表控制。

GPT 出站请求使用 `store: false`，除原样透传的未识别状态项外，移除 item 顶层 `id`，保留工具配对的 `call_id`。这样普通消息不会继续通过服务器 item ID 引用已过滤的 reasoning；未识别状态的原始字段由上游解释。请求必须包含完整历史，不能只带 `item_reference` 或 `previous_response_id`。

压缩另用 `cxbc1:`，有独立的允许来源，保存文字摘要或按需复述配方。详见[压缩](compaction.md)。
