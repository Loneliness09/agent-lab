# `src/protocol/` —— 开发历程与设计决策

> 协议层的完整契约在 [`docs/01-protocol.md`](../../docs/01-protocol.md)。
> 这里记的是**这份代码为什么长成这样**。

---

## 职责

定义「系统里发生过什么」以及「怎么从中还原出对话历史」。

三个文件，职责严格分开：

| 文件 | 职责 | 有没有 IO | 是不是纯函数 |
|---|---|---|---|
| `events.ts` | 事件/帧的类型定义、构造、seq 分配 | 无 | 是 |
| `messages.ts` | 内部消息模型 ↔ 线格式双向转换 | 无 | 是 |
| `projection.ts` | 事件流 → 消息数组 | 无 | 是（同一个 Projector 实例内部有状态，但 `project()` 是纯的） |

**没有 `fetch`、没有 `fs`、没有 `process`。** 这不是偶然：
协议层不依赖任何具体实现，所以它能被几毫秒测完，也能被任何传输层复用（CLI、SSE、将来的 MCP）。

---

## 关键决策

### 决策 1：数据分三层，不是两层

```
Message        模型的输入输出（一整条，无 seq，投影出来）
SessionEvent   会话状态变化（有 seq，落盘，是真相）
StreamFrame    传输层碎片（无 seq，不落盘，可丢）
```

**为什么多这一层**：v1 只有两层（Message / Event），结果自相矛盾 ——
`text.delta` 既被当成事件（要占 `seq`），又不能落盘（量太大），
于是"`seq` 无空洞"和"delta 不入日志"两条不可能同时成立。

把 delta 明确划到第三层之后：

- `seq` 只属于 SessionEvent → 保持稠密无空洞（更强的性质）
- SSE 的 `id:` 只出现在持久化帧上 → 浏览器重连带的 `Last-Event-ID` 一定是合法 seq
- 语义更诚实：delta 不是状态，是传输产物

**判据只有一句**：去掉它之后，重放日志还能不能得到同样的会话？
能 → StreamFrame；不能 → SessionEvent。

### 决策 2：`seq` 只给 SessionEvent（与评审推荐相反）

协议评审（[`docs/01-protocol-review.md`](../../docs/01-protocol-review.md)）推荐的方案是
"所有事件都占 `seq`，日志允许空洞"。我选了相反方向。

理由写在协议文档的附录 A，核心是：
**那个方案把一个真问题转化成一堆注意事项** —— 不变量要放宽、文档要反复提醒
"客户端不得假设日志连续"，而收益几乎为零（delta 的顺序由传输层保证）。

### 决策 3：`step.start` 一到就插入 assistant 占位

见 `Projector.apply()` 的 `case 'step.start'`。

**为什么提前占位**：工具结果要排在 assistant 消息**之后**。如果不预留位置，
`tool.result` 会先被追加进数组，历史顺序变成 `[user, tool, assistant]`，模型看不懂。

**这个决定带来了一个 bug**（见下方演化记录 2026-11-29 16:53）。
修法是新增 `historyForRequest()`，构造请求时排除正在构建的那条草稿。

### 决策 4：`tool.call.invalid` 也要产出一条 tool 消息

直觉上"参数非法 = 没执行 = 没结果"。但线格式有硬性要求：

> assistant 消息里每个 `tool_calls` 条目，后面都必须跟一条对应的 `{role:'tool'}` 消息。

少任何一条，下一次请求就是 400。所以非法参数也作为一次"失败的调用结果"回给模型 ——
这既满足 API 契约，也正好是"回填错误让模型自纠"这个设计的落地点。

### 决策 5：`thinking` 必须回传，注释里写死

`messages.ts` 的 `toWireMessages` 里那段 ⚠️ 注释不是啰嗦，是因为这里错过一次。

DeepSeek 思考模式**默认开启**。带 `tools` 的请求，所有历史轮次的
`reasoning_content` 都必须完整回传，否则 400。

我最初的想法（"思考内容是模型的内部过程，不该发给模型看"）是错的。
它已经是请求前缀的一部分 —— 回传反而命中缓存。

---

## 演化记录

### v1（2026-11-29 15:06）

只有 `events.ts` 和 `messages.ts` 的雏形，数据两层。
`seq` 的定义是"严格递增、从 1 开始、无空洞"，同时又把 delta 排除在日志外 —— 埋了矛盾。

### v2（2026-11-29 16:30）

评审之后的大改：

- **新增 `StreamFrame` 类型族**，`isSessionEvent()` / `isStreamFrame()` 用
  `'seq' in item` 判别（`seq` 正是"是不是真相"的标志）
- 事件表里 `turn.aborted` 删除，并入 `turn.end.kind`
- `error` 事件去掉 `scope: 'tool'`（工具错误只走 `tool.result.error`）
- `Message.usage` 删除（`step.end.usage` 是唯一权威）
- `ToolCallPart` 增加 `argsRaw`（坏 JSON 原样回传）
- 新增 `tool.call.cancelled`（否则取消时工具调用没有终态，不变量 3 必假）

### 阶段 1 实现（2026-11-29 16:45）

实现时发现协议有两处没写清，直接在代码里补上了语义，并写进注释：

1. `tool.call.invalid` 也产出 tool 消息（决策 4）
2. 终止类错误只体现在 `turn.end`，不再额外发 `error` 事件 ——
   避免"同一个事实两套表示"

### 修 400（2026-11-29 16:53）

**现象**：第一次请求就 400，报 `reasoning_content ... must be passed back`。
但 `输入 0 / 输出 0 tokens`、没有工具调用 —— 第一次请求根本没有 assistant 历史，
不可能"漏传"。

**真凶**：请求体里多了一条 `{ role: 'assistant', content: '' }`。

`step.start` 一到，投影器立刻插入 assistant 占位（决策 3 的必要代价）。
而 `runTurn` 紧接着用 `projector.snapshot()` 构造请求，把这条**还没填内容的草稿**
一起发了出去。思考模式下 assistant 消息必须带 `reasoning_content`，空的自然 400。

**修法**：新增 `historyForRequest()`，排除当前正在构建的草稿。

**为什么这个 bug 难查**：API 的报错说的是"reasoning_content 没传"，
实际问题是"你传了一条不该存在的消息"。**报错说的规则和真实原因不是一回事。**
所以调试时必须把实际请求体打出来（`AGENT_DEBUG_BODY=1`），
而不是相信报错的字面意思。

### 2026-11-30 · 阶段 2：`StreamFrame` 开始真正产出

阶段 1 定义了 `StreamFrame` 却一条都没发。阶段 2 接上流式之后，
`thinking.delta` / `text.delta` / `args.delta` 才开始真的出现在流里。

**验证了"帧不占 seq"这个决定是对的**：一次普通回答能产生几十个 delta，
如果它们也占号，`seq` 会立刻出现几十个缺口，而"补发 seq > 42"这句话就没法用了。
现在不变量 1（seq 稠密）一字没改 —— 有一条测试专门守它。

新增的纯函数都放在 `llm.ts` 里而不是这里，因为 SSE 切帧是**传输层**的事，
不是协议层的事。协议层只定义"帧长什么样"，不关心"怎么从字节流里切出来"。

---

## 这个目录最容易犯的错

**把"正在发生的事"当成"已发生的事"。**

投影器为了 UI 顺序，必须提前为正在产出的消息占位。
于是 `projector.messages` 里永远混着两种东西：**完整的历史** 和 **正在写的草稿**。

任何"读投影"的代码都要先问自己：**我要的是历史，还是包括草稿？**

| 场景 | 用哪个 |
|---|---|
| 构造模型请求 | `historyForRequest()` —— 要历史，不能带草稿 |
| 渲染 UI | `messages`（`snapshot()`）—— 要包括草稿，用户才能看到正在输出的内容 |
| 断言最终结果 | `snapshot()` —— 此时草稿都已冻结 |

---

## 未完成

| 缺什么 | 说明 | 阶段 |
|---|---|---|
| ~~`StreamFrame` 的实际产出~~ | ✅ 阶段 2 已实现：思考/正文/工具参数三种增量都在发了 | 2 |
| 压缩相关的投影规则 | `context.compacted` 类型已定义，投影器还没处理它的语义 | 5 |
| 投影缓存 | 重放成本随日志线性增长，长会话需要缓存 | 4 |
