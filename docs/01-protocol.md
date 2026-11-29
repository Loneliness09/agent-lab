# 阶段 0：协议定义

> 状态：**设计稿，待确认**。这一阶段不写实现代码。
> 本文定死"后端说什么、前端听什么、日志存什么"。后面所有阶段只是往里填实现。

---

## 0. 这份文档是什么

它是**契约**，不是教程。三条判据：

- 阶段 1-2 写完代码后，本文的每一条都应当能被验证（见 §10「不变量」）
- 任何新增能力只能**扩展**事件类型，不能改变已有字段的含义（见 §13）
- 与 DSH 的对照放在 §12，但**我们不复刻它**，只借它的判断

---

## 1. 三个决定（后面全依赖它们）

### 1.1 「消息」和「事件」是两套数据，不是一套

这是本协议最重要的一条。混在一起会立刻出问题。

| | 消息（Message） | 事件（Event） |
|---|---|---|
| 给谁看 | **模型** | **客户端 / 日志** |
| 形态 | 一整条，`role` + `parts` | 一条条，带时序和 `seq` |
| 粒度 | 完整（一条 assistant 消息就是一个对象） | 增量（`text.delta` 一次几个字） |
| 可变性 | 追加后不变 | 大量、瞬时、可丢弃 |
| 谁产出 | 会话状态机 | agent 循环（含流式解析） |
| 存不存 | 存（推导历史要用） | **部分存**（见 1.2） |

**反例**：把 `text.delta` 直接塞进 `messages[]` 里当成消息的更新。
那样日志会变成几万条碎片，重放要重新拼，而且断线重连就丢。

### 1.2 事件是真相，SSE 只是它的一个投影

```
             ┌──────────────────────────────┐
             │  agent 循环                  │
             │  产出 AsyncIterable<Event>   │
             └───────────────┬──────────────┘
                             │
        ┌────────────────────┼────────────────────┐
        ▼                    ▼                    ▼
   SSE 适配器           JSONL 日志写入         CLI 渲染
   （浏览器）           （持久化）             （终端）
```

三个消费者吃**同一条流**。所以：

- 协议是核心，传输是适配器 —— 浏览器和 CLI 不会各自演化出方言
- 断线重连 = 从日志重放 + 接上实时流
- 测试可以直接消费事件流，不需要起 HTTP

**但持久化要有选择**：`text.delta` 这类瞬时事件**不入日志**（一个 turn 能产生上千条）。
日志里只存"可重放得到相同状态"的事件。规则见 §8。

### 1.3 发送和接收解耦

`POST /turns` 只负责**投递**用户输入并返回 `202`；结果全部从 `GET /stream` 拿。

```
POST /api/sessions/:id/turns     → 202 { turnId }      （不等结果）
GET  /api/sessions/:id/stream    → text/event-stream   （一直挂着）
```

为什么不用"POST 直接返回流"？

- 一个会话只有一条流 → 重连、多窗口、CLI 和浏览器同时看，都不需要各自开新流
- 发送失败可以重试，与流无关
- 关掉页面不等于取消 turn（取消是显式动作，见 §9）

---

## 2. 数据结构

### 2.1 Message（给模型看）

内部用 `parts`，因为多段内容已经是常态；转成 API 线格式由适配器负责（见 §2.3）。

```ts
type Role = 'system' | 'user' | 'assistant' | 'tool'

type Part =
  | { type: 'text';        text: string }
  | { type: 'tool_call';   id: string; name: string; args: unknown }
  | { type: 'tool_result'; callId: string; name: string; ok: boolean; content: string }

interface Message {
  id: string                  // 稳定 id，事件里引用它
  role: Role
  parts: Part[]
  createdAt: string           // ISO 8601

  // 仅 assistant 可能带：
  thinking?: string           // 思考模式的内容（不发给模型，只在 UI 显示）
  usage?: Usage
}

interface Usage {
  inputTokens: number
  outputTokens: number
  cachedInputTokens?: number  // DeepSeek 的前缀缓存命中
}
```

**关键约定**：

- `tool_result.content` 是**给模型看的完整文本**。UI 只需要预览，预览由 `tool.result` 事件的 `preview` 字段给（见 §3），不从这里读
- `thinking` **不回填进上下文**，只展示。回填会让缓存失效、且模型不需要看自己的思考过程
- `args` 是**已解析**的对象，不是 JSON 字符串

### 2.2 Event（给客户端看）

所有事件共享一个基座：

```ts
interface BaseEvent {
  v: 1                 // 协议版本
  seq: number          // 会话内严格递增，从 1 开始，无空洞
  at: string           // ISO 8601
  sessionId: string
  type: string         // 见 §3 全表
  turnId?: string
  stepId?: string
}
```

`seq` 是**断线续传的唯一依据**（§7）。它由会话状态机统一分配，不由各个产出者自己编。

### 2.3 线格式映射（内部 parts → DeepSeek Chat Completions）

| 内部 | 线格式 |
|---|---|
| `role: 'system'` | `{role:'system', content}` |
| `role: 'user'`, parts 只有一个 text | `{role:'user', content}` |
| `role: 'assistant'`, 有 tool_call | `{role:'assistant', content, tool_calls:[{id,type:'function',function:{name,arguments}}]}` |
| `role: 'tool'` | `{role:'tool', tool_call_id, content}` |
| `thinking` | **丢弃**，不回填 |

注意：线格式里 `arguments` 是 **JSON 字符串**，内部 `args` 是对象。这个来回转换是 bug 高发区，
所以在 §10 里有一条不变量专门测它。

---

## 3. 事件类型全表

### 3.1 turn 生命周期

| type | 载荷 | 说明 | 入日志 |
|---|---|---|---|
| `turn.start` | `{ input: { messageId, text } }` | 用户输入已接受 | ✅ |
| `turn.end` | `{ reason, usage? }` | `reason`: `stop` / `length` / `budget` | ✅ |
| `turn.aborted` | `{ reason }` | 取消或超时。**已流出的文本保留** | ✅ |

### 3.2 step 生命周期

一个 turn 由 1..N 个 step 组成。**step = 一次模型请求 + 它请求的工具执行。**

| type | 载荷 | 说明 | 入日志 |
|---|---|---|---|
| `step.start` | `{ index }` | `index` 从 0 递增 | ✅ |
| `step.end` | `{ index, reason, usage? }` | `reason`: `tool_calls` / `stop` / `length` | ✅ |

### 3.3 文本流

| type | 载荷 | 说明 | 入日志 |
|---|---|---|---|
| `text.delta` | `{ messageId, delta }` | 追加到该消息 | ❌ 瞬时 |
| `text.done` | `{ messageId, text }` | 收口，`text` 是完整正文 | ✅ |
| `thinking.delta` | `{ messageId, delta }` | 思考模式增量 | ❌ 瞬时 |
| `thinking.done` | `{ messageId, text }` | 收口 | ✅ |

### 3.4 工具调用

这里要解决流式工具调用最脏的部分：**参数的 JSON 是碎片传来的**。

| type | 载荷 | 说明 | 入日志 |
|---|---|---|---|
| `tool.call.start` | `{ callId, name }` | 模型开始请求某个工具 | ✅ |
| `tool.call.args.delta` | `{ callId, delta }` | **原始 JSON 字符串碎片** | ❌ 瞬时 |
| `tool.call.ready` | `{ callId, name, args }` | 累积完成、解析成功 | ✅ |
| `tool.call.invalid` | `{ callId, raw, error }` | 解析失败（模型给了坏 JSON） | ✅ |
| `tool.result` | `{ callId, name, ok, preview, bytes, truncated, durationMs }` | 执行结束 | ✅ |

**三条硬约定**：

1. `args` 只在 `tool.call.ready` 出现，**绝不会在 delta 阶段出现** —— 客户端不需要自己拼 JSON
2. `preview` 是给 UI 的截断文本（比如前 2 KB）；完整内容进 `Message.parts`，不经过事件
3. `tool.call.invalid` 不中断 turn：把错误当成工具结果回填给模型，让它自己修正

### 3.5 错误

| type | 载荷 | 说明 |
|---|---|---|
| `error` | `{ scope, code, message, retryable }` | `scope`: `model` / `tool` / `turn` / `session` |

`code` 见 §10。**`error` 不一定终止 turn** —— `scope: 'tool'` 通常是 recoverable 的。

### 3.6 为后续阶段预留（现在不实现，但类型表里占位）

| type | 哪个阶段 | 用途 |
|---|---|---|
| `message.committed` | 4 | 一条消息落定，可安全裁剪 |
| `context.compacted` | 5 | 压缩发生，附带摘要与丢弃范围 |
| `context.cleared` | 3 | 工具结果被清理（tool-result clearing） |
| `note.written` | 5 | 学习笔记落盘（T2 功能） |
| `title.updated` | 4 | 会话标题自动更新 |

> 预留的意义：客户端从阶段 1 就写成 `switch (event.type)` 加 `default: ignore`，
> 后面加事件不需要改客户端骨架。

---

## 4. 一次 turn 的完整时序

以"用户问一个问题，模型读两个文件后回答"为例：

```mermaid
sequenceDiagram
    participant C as 客户端
    participant S as 服务端
    participant L as LLM
    participant T as 工具

    C->>S: POST /turns {text}
    S-->>C: 202 {turnId}

    Note over S: turn.start (seq 1)
    S-->>C: turn.start

    Note over S: ── step 0 ──
    S-->>C: step.start {index:0}
    S->>L: messages + tools (stream)
    L-->>S: text.delta* / tool_call 碎片
    S-->>C: text.delta*
    S-->>C: tool.call.start {callId, name}
    S-->>C: tool.call.args.delta*
    S-->>C: tool.call.ready {args}
    L-->>S: [finish_reason=tool_calls]
    S-->>C: step.end {index:0, reason:tool_calls}

    par 并行执行（若工具声明可并行）
        S->>T: 执行 read_file
        T-->>S: 内容
        S-->>C: tool.result {preview}
    end

    Note over S: ── step 1 ──
    S-->>C: step.start {index:1}
    S->>L: messages（含工具结果）
    L-->>S: text.delta*
    S-->>C: text.delta*
    S-->>C: text.done {text}
    L-->>S: [finish_reason=stop]
    S-->>C: step.end {index:1, reason:stop}

    S-->>C: turn.end {reason:stop, usage}
```

**注意 step 0 里有一处刻意的细节**：`tool.call.ready` 在 `step.end` **之前**发出，
而 `tool.result` 在 `step.end` **之后**。这样客户端能区分"模型想调什么"和"实际调成了什么"，
UI 上就能先渲染"准备读 xxx"再显示"读到了 N 字节"。

---

## 5. 状态机

### 5.1 会话

```mermaid
stateDiagram-v2
    [*] --> idle: session.created
    idle --> running: POST /turns
    running --> idle: turn.end
    running --> idle: turn.aborted
    running --> idle: error(scope=turn)
    running --> running: step 循环
    idle --> [*]
```

**不变量**：一个会话同时最多一个 turn。`running` 状态下再 `POST /turns` → `409`。

### 5.2 step

```mermaid
stateDiagram-v2
    [*] --> waiting: step.start
    waiting --> streaming: 首个 delta 到达
    streaming --> tool_wait: 累积到完整 tool_call
    tool_wait --> executing: tool.call.ready
    executing --> streaming: 工具结果回填，模型继续
    executing --> done: 没有更多 tool_call
    streaming --> done: finish_reason=stop
    streaming --> done: finish_reason=length
    done --> [*]: step.end
```

---

## 6. HTTP 接口

```
POST   /api/sessions                              → 201 { sessionId, title }
GET    /api/sessions                              → 200 [{ id, title, updatedAt, turnCount }]
GET    /api/sessions/:id                          → 200 { id, title, messages[], usage }
GET    /api/sessions/:id/stream?after=<seq>       → 200 text/event-stream
POST   /api/sessions/:id/turns                    → 202 { turnId }
POST   /api/sessions/:id/turns/:turnId/cancel     → 204
GET    /api/tools                                 → 200 [{ name, description, schema }]
```

约定：

- 所有请求/响应 `Content-Type: application/json`，除 `stream` 是 `text/event-stream`
- 错误响应统一 `{ error: { code, message } }`，HTTP 状态码表达大类
- 不提供 `DELETE /sessions/:id`（阶段 4 再说，避免误删学习记录）

**为什么 `GET /sessions/:id` 返回完整 messages？**
新开页面要立刻渲染历史，而事件流只负责"之后的变化"。这两者分工明确：
**历史走 REST，增量走 SSE。**

---

## 7. SSE 细节

### 7.1 帧格式

```
id: 42
event: tool.result
data: {"v":1,"seq":42,"at":"...","sessionId":"s1","type":"tool.result",...}

```

- `id:` = `seq`，客户端重连时浏览器会自动带上 `Last-Event-ID`
- `event:` 与 `data.type` 重复是**故意的**：前者给浏览器/代理做路由，后者给应用逻辑
- 每帧以空行结束

### 7.2 断线续传

```
GET /api/sessions/s1/stream?after=42
```

服务端行为：

1. 从日志重放 `seq > 42` 的全部**持久化事件**
2. 如果有 turn 正在运行，补发一条 `turn.resume`：

```json
{ "type": "turn.resume", "turnId": "t1",
  "partial": { "text": "已经流出的部分", "inFlightToolCalls": [...] } }
```

3. 接上实时流

`turn.resume` 是解决"delta 不入日志"带来的缺口的：重连时用一次快照补上已流出但没落盘的部分。

### 7.3 心跳

每 15 秒发一行注释帧 `: ping`（SSE 规范允许，客户端会忽略），防止中间层超时断连。

---

## 8. 什么进日志，什么不进

**判据：能否从"只重放日志"恢复到相同的客户端状态？**

| 事件 | 入日志 | 理由 |
|---|---|---|
| `turn.start` / `step.start` / `step.end` / `turn.end` | ✅ | 时序骨架 |
| `text.delta` / `thinking.delta` | ❌ | 量大且可由 `text.done` 完全替代 |
| `text.done` / `thinking.done` | ✅ | 收口值，重放即可还原正文 |
| `tool.call.start` / `tool.call.ready` / `tool.result` | ✅ | 工具调用是重要历史 |
| `tool.call.args.delta` | ❌ | 可由 `ready` 的 `args` 完全替代 |
| `error` | ✅ | 排障必需 |
| `turn.aborted` | ✅ | 否则重放会以为 turn 还在跑 |

**压缩也要入日志**（阶段 5）：不是改写历史，而是追加一条 `context.compacted` 事件。
原始消息永不删除 —— 这是 DSH 的判断，我们照抄。

---

## 9. 并发与取消

### 并发

- 会话级：同时最多一个 turn（§5.1）
- step 内：工具可并行，但**受 `maxParallelToolCalls` 限制**（默认 4，可配）
- 并行时，`tool.result` 的到达顺序**不保证**与 `tool.call.ready` 一致 —— 客户端必须按 `callId` 关联，不能按顺序配对

### 取消

```
POST /api/sessions/s1/turns/t1/cancel
```

- 服务端置取消标志 → agent 循环在每个检查点观测 `AbortSignal`
- **已流出的文本保留**：先发 `text.done`（带已有内容），再发 `turn.aborted`
- 正在进行中的工具：给它一个短暂的宽限期（默认 2 秒）优雅收尾，超时直接丢弃结果
- 取消后不再产生任何新事件（除 `turn.aborted` 本身）

**协作式取消**，不是强杀：框架无法打断一个正在 `await` 的 LLM 请求，只能让 HTTP 请求 abort，
然后**丢弃**它的返回值。

---

## 10. 错误码与不变量

### 错误码

| code | scope | retryable | 含义 |
|---|---|---|---|
| `model.http` | model | 通常 ✅ | 429 / 5xx |
| `model.auth` | model | ❌ | key 无效 |
| `model.format` | model | ✅ | 返回体无法解析 |
| `tool.args` | tool | ✅ | 参数 JSON 非法（回填给模型自纠） |
| `tool.execute` | tool | 视情况 | 工具内部抛错 |
| `tool.timeout` | tool | ✅ | 单工具超时 |
| `turn.aborted` | turn | — | 用户取消 |
| `turn.budget` | turn | ❌ | 超 step 上限或 token 预算 |

### 不变量（阶段 1-2 的验收标准）

写成断言，每条都能测：

1. 同一会话的 `seq` **严格递增、无空洞、从 1 开始**
2. 每个 `turn.start` 最终必有 `turn.end` / `turn.aborted` / `error(scope=turn)`，**不会悬挂**
3. 每个 `tool.call.start` 最终必有对应的 `tool.result` 或 `tool.call.invalid`
4. `text.delta` 按序拼接 == 对应 `text.done.text`
5. `step.index` 在一次 turn 内从 0 连续递增
6. `conversation` 里 `role:'tool'` 消息的 `tool_call_id` 必须能对上前面某个 `tool_call.id`
7. **`args` 只出现在 `tool.call.ready`**，任何 delta 都不含半解析参数
8. 取消后不再有新事件（`turn.aborted` 之后无 `seq`）
9. 断线重连（任意 `after`）后重建的状态 == 从不断线的状态
10. 日志里不含 `text.delta` / `tool.call.args.delta`
11. 内部 `args`（对象）→ 线格式 `arguments`（字符串）→ 再解析回来，**深相等**

第 11 条是专门为 §2.3 那个转换设的：它是整条链路里最容易静默出错的地方。

---

## 11. 明确不做（给后续阶段留白）

| 不做 | 什么时候再说 |
|---|---|
| 多 agent / 子代理 | 进阶（真正需要上下文隔离时） |
| 工具结果的富 UI（表格、图片） | 阶段 3 之后，先纯文本 |
| 消息编辑重发 / 分支 | 阶段 4（有了事件日志，这个几乎是免费的） |
| 多模态（图片输入） | 不在计划内 |
| 工具延迟加载 | 我们只有 8 个工具，不需要 |
| WebSocket | SSE 单向够用；客户端→服务端的动作都是独立的 REST 调用 |

---

## 12. 与 DSH 的对照

我们借它的**判断**，不复刻它的**结构**：

| 我们的设计 | DSH 对应 | 借鉴了什么 / 简化了什么 |
|---|---|---|
| 事件是真相，传输是投影 | `dsh-session` append-only 日志 + `dsh-session-projection` | 借"日志唯一真相"；简化掉 surface/replacement 那套版本机制 |
| turn / step 两级 | `dsh-agent-loop` 的 turn/step | 直接照抄这个词汇，它是对的 |
| `seq` 续传 | 事件日志天然可续 | 我们额外把它暴露到 SSE 的 `id:` |
| 压缩也入日志 | `dsh-compaction` | 借"压缩是追加事件而非改写历史" |
| delta 不入日志 | 未逐条核实，属我们的推断 | 理由是量和可替代性，见 §8 |
| 取消保留已流出文本 | `dsh-agent-loop` README 明确提到 | 直接照抄 |

**刻意不同的地方**：DSH 的日志格式有版本迁移、surface 投影、replacement 校验 ——
那是为"多客户端长期演进"付的代价。我们第一版不需要，需要时再加。

---

## 13. 变更流程

- **加事件类型**：允许，客户端必须 `default: ignore`
- **加字段**：允许，必须可选（老客户端忽略）
- **改字段含义 / 删字段**：不允许。要改就 `v: 2` 并存
- 每次变更在本文更新 §3 全表和 §10 不变量

---

## 14. 下一步

本文确认后，阶段 1 会交付：

1. `package.json` + `tsconfig.json`（Node 22，纯 TS，`--experimental-strip-types` 兼容）
2. `src/events.ts` —— 上面所有事件的类型定义 + 构造函数 + 不变量断言
3. `src/messages.ts` —— Message 模型 + 线格式双向转换
4. `src/llm.ts` —— DeepSeek 客户端（先非流式，`strict` 模式）
5. `src/tools/` —— 一个工具（`readFile`，带路径围栏）
6. `src/loop.ts` —— 最小循环
7. `src/cli.ts` —— 一个能跑通的 CLI（**这就是阶段 1 的验收界面**）
8. `test/` —— §10 的 11 条不变量，逐条断言

**阶段 1 不碰前端。** CLI 先跑通，前端在阶段 2 流式就绪后再接 —— 否则你会同时 debug
服务端状态机和 React 渲染，那是自找麻烦。
