# 阶段 0：协议定义

> **v2**（2026-11-29）。v1 见 git 历史。
> v2 吸收了 [`01-protocol-review.md`](01-protocol-review.md) 的 6 条 P0 与 9 条 P1。
> **唯一没有采纳的是 D1 的方向**（评审推荐 D1-B，我选 D1-A），理由见[附录 A](#附录-a为什么-seq-只属于-sessionevent)。
>
> 状态：设计稿。这一阶段不写实现代码。

---

## 0. 这份文档是什么

它是**契约**，不是教程。三条判据：

- 阶段 1-2 写完代码后，本文每一条都应当能被验证（见 §10.3）
- 新增能力只能**扩展**类型，不能改变已有字段含义（见 §13）
- 与 DSH 的对照放在 §12 —— 借它的判断，不复刻它的结构

---

## 1. 五个决定

### 1.1 三层数据，不是一层

v1 把数据分成"消息"和"事件"两层。那是不够的 —— 因为**不是所有在流上跑的东西都是事件**。

| 层 | 是什么 | 有没有 `seq` | 存不存 | 给谁 |
|---|---|---|---|---|
| **Message** | 模型的输入输出，一整条 | 无 | ✅ 投影出来的 | 模型 |
| **SessionEvent** | 会话状态的变化，一条条 | **有** | ✅ 真相 | 客户端 / 日志 / CLI |
| **StreamFrame** | 传输层的瞬时产物（正文增量、心跳、续传快照） | **无** | ❌ | 只给当前连接 |

判据很简单：**去掉它之后，重放日志还能不能得到同样的会话？**

- 去掉 `text.delta` → 可以（有 `text.done`）→ 它是 StreamFrame
- 去掉 `tool.result` → 不行（工具确实读过那个文件）→ 它是 SessionEvent

这条判据直接解决了 v1 里"`seq` 无空洞"和"delta 不入日志"的矛盾：**delta 根本不占号**。

### 1.2 SessionEvent 是真相，Message 是它的投影

v1 声明"事件是真相"，却又说"完整工具结果进 Message，不经过事件" —— 这是自相矛盾的。
v2 改成单向派生：

```
SessionEvent 日志 ──投影──▶ Message[] ──线格式转换──▶ DeepSeek 请求
      │
      └── 也是 UI 状态、断线续传、审计的唯一来源
```

投影规则见 §3.3。**没有第二份真相**：`Message` 永远可以丢弃并从事件重建。

代价：`tool.result` 必须携带**完整内容**（可能是 100 KB 的文件）。这是对的 ——
日志在磁盘上，几百 KB 不算什么；而丢掉它就真的丢了。

### 1.3 传输是适配器

```
             ┌──────────────────────────────┐
             │  agent 循环                  │
             │  产出 AsyncIterable<Event | Frame> │
             └───────────────┬──────────────┘
                             │
        ┌────────────────────┼────────────────────┐
        ▼                    ▼                    ▼
   SSE 适配器           JSONL 写入             CLI 渲染
   （浏览器）        （只写 SessionEvent）    （终端）
```

三个消费者吃同一条流，所以 CLI 和浏览器不会各自演化出方言。

### 1.4 发送与接收解耦

`POST /turns` 只投递并返回 `202`；结果全部从 `GET /stream` 拿。

理由：一个会话只有一条流 → 重连、多窗口、CLI 与浏览器同时看都成立；
发送失败可以单独重试；关掉页面不等于取消。

### 1.5 `seq` 只属于 SessionEvent

见 §1.1 的判据。由此得到几个好处：

- 日志的 `seq` **稠密无空洞**，`after=N` 含义无歧义
- SSE 的 `id:` 只出现在持久化帧上 → 浏览器自动重连带的 `Last-Event-ID` 一定是一个合法 `seq`
- 不变量 1 变成一句能直接断言的话

---

## 2. 数据结构

### 2.1 Message（给模型看）

```ts
type Role = 'system' | 'user' | 'assistant' | 'tool'

type Part =
  | { type: 'text'; text: string }
  | {
      type: 'tool_call'
      id: string          // 等于线格式里的 tool_call.id
      name: string
      args?: unknown      // 解析成功时存在
      argsRaw?: string    // 解析失败时保存原始字符串（见 §2.4 规则 4）
    }
  | {
      type: 'tool_result'
      callId: string
      name: string
      ok: boolean
      content: string     // 模型实际看到的那份文本
      error?: { code: string; message: string }
    }

interface Message {
  id: string
  role: Role
  parts: Part[]
  createdAt: string

  // 仅 assistant：思考正文。
  // ⚠️ 带 tools 的请求必须作为 reasoning_content 原样回传，否则 API 返回 400（§2.4 规则 1）
  thinking?: string
}
```

**与 v1 的差别**：

- 删掉 `Message.usage` —— 它和 `step.end.usage` / `turn.end.usage` 重复，会双重计数（§10.1）
- `tool_call` 增加 `argsRaw`，让非法 JSON 也能原样回传给模型（§2.4 规则 4）
- `tool_result` 增加 `error`，工具失败只有这一种表示（§10.1）
- `thinking` 的注释从"不发给模型"改成"必须回传" —— v1 这里是**错的**

### 2.2 SessionEvent

```ts
interface BaseSessionEvent {
  v: 2                  // 协议版本（v1 -> v2 有破坏性改动）
  seq: number           // 会话内严格递增，从 1 开始，稠密无空洞
  at: string            // ISO 8601
  sessionId: string
  type: string
  turnId?: string
  stepId?: string
}
```

`seq` 由会话状态机**统一分配**。产出者不能自己编。

### 2.3 StreamFrame

```ts
interface BaseStreamFrame {
  v: 2
  type: string
  // ⚠️ 没有 seq —— 它不参与排序、不落盘、不被重放
}

type StreamFrame =
  | { type: 'text.delta';     messageId: string; delta: string }
  | { type: 'thinking.delta'; messageId: string; delta: string }
  | { type: 'args.delta';     callId: string; delta: string }   // 原始 JSON 字符串碎片
  | { type: 'turn.resume';    turnId: string; partial: ResumeSnapshot }
  | { type: 'ping' }                                            // 心跳，SSE 注释帧

interface ResumeSnapshot {
  messageId?: string
  text?: string
  thinking?: string
  inFlight: Array<{ callId: string; name: string; argsRaw?: string }>
}
```

注意 `args.delta` 从 v1 的 `tool.call.args.delta` 改名为 `args.delta` ——
去掉 `tool.call.` 前缀，因为它不是 SessionEvent（前缀是持久化事件的命名空间）。

### 2.4 线格式映射（内部 → DeepSeek Chat Completions）

| 内部 | 线格式 |
|---|---|
| `role:'system'` | `{role:'system', content}` |
| `role:'user'`，parts 只有一个 text | `{role:'user', content}` |
| `role:'assistant'` | `{role:'assistant', content, tool_calls?, reasoning_content?}` |
| `role:'tool'` | 见规则 3 |

**五条规则，每条都踩过坑：**

1. **`thinking` 必须作为 `reasoning_content` 回传。**
   带 `tools` 参数的请求，**所有历史轮次**的 `reasoning_content` 都必须完整回传，
   缺了就是 400。官方原文：[Thinking Mode · Tool Calls](https://api-docs.deepseek.com/guides/thinking_mode#tool-calls)。
   而且思考模式**默认开启**，所以这不是"以后再说"的问题 —— 阶段 1 第一轮工具调用后的
   第二次请求就会撞上。不回传 `reasoning_content` 也就失去了"前缀稳定"的缓存收益。

2. **assistant 只有 tool_call 没有正文时，`content` 传空字符串**（不是 `null`）。

3. **`role:'tool'` 的一条 Message 如果有多个 `tool_result` part，拆成多条线格式消息**，
   每条一个 `tool_call_id`、一个 `content`。

4. **`arguments = argsRaw ?? JSON.stringify(args)`。**
   模型自己输出过非法 JSON 时，我们必须把它**原样**还回去，否则线格式对不上，
   模型也无法从自己的错误里恢复。

5. **`ok:false` 时 `content` 的约定**：

   ```
   [tool error] {code}: {message}
   {content}
   ```

   定死字符串形状，否则模型看到的内容不可预测，调试时无从下手。

**其它事实**（来自官方文档，写下来省得以后重新查）：

- 思考模式**忽略** `temperature` / `presence_penalty` / `frequency_penalty`（不报错，静默无效），
  所以它们不该出现在"可调参数"里
- `deepseek-flash` 的 `top_p` 只在思考模式生效，有效范围 `0.95`–`1.0`
- `reasoning_content` 与 `content` 同级返回

---

## 3. 事件与帧全表

### 3.1 SessionEvent（持久化，有 seq）

**turn 生命周期**

| type | 载荷 | 说明 |
|---|---|---|
| `turn.start` | `{ input: {messageId, text}, config: TurnConfig }` | `config` 见下 |
| `turn.end` | `{ kind, usage?, error? }` | **统一的终止方式**（v1 有三套，已收敛） |

```ts
type TurnEndKind = 'completed' | 'length' | 'budget' | 'aborted' | 'error'

interface TurnConfig {
  model: string                     // 'deepseek-flash'
  thinking: { enabled: boolean; effort?: 'low'|'high'|'max' }
  maxSteps: number
  maxParallelToolCalls: number
  toolsetVersion: string            // 工具集指纹，工具变了能看出来
  // ⚠️ 不记 temperature —— 思考模式下它无效
}
```

> v1 的 `turn.aborted` 已删除。取消 = `turn.end { kind:'aborted' }`。
> 客户端只需 switch 一处 `kind`，不变量也只写一个分支。

**step 生命周期**

| type | 载荷 | 说明 |
|---|---|---|
| `step.start` | `{ index, messageId }` | `index` 从 0 递增；`messageId` 是这一步要产出的 assistant 消息 |
| `step.end` | `{ index, reason, usage, attempt? }` | `reason`: `tool_calls` / `stop` / `length` / `aborted` / `error` |

**文本收口**

| type | 载荷 | 说明 |
|---|---|---|
| `text.done` | `{ messageId, text }` | 完整正文 |
| `thinking.done` | `{ messageId, text }` | 完整思考 |

**工具调用**

| type | 载荷 | 说明 |
|---|---|---|
| `tool.call.start` | `{ messageId, callId, name }` | 挂到哪条 assistant 消息 |
| `tool.call.ready` | `{ messageId, callId, name, args }` | 参数解析成功 |
| `tool.call.invalid` | `{ messageId, callId, name, raw, error }` | 解析失败，`raw` 是原始字符串 |
| `tool.result` | `{ stepId, callId, name, ok, content, preview, bytes, truncated, durationMs, error? }` | **`content` 是完整文本**，`preview` 是从它派生的 UI 便利字段 |
| `tool.call.cancelled` | `{ stepId, callId, name, reason }` | 取消/超时/崩溃时补终态（v1 缺，导致不变量 3 必假） |

**其它**

| type | 载荷 | 说明 |
|---|---|---|
| `session.created` | `{ title }` | 建会话 |
| `error` | `{ scope, code, message, retryable }` | `scope`: `model` / `turn` / `session`。**没有 `tool`** —— 工具错误走 `tool.result.error` |
| `llm.retry` | `{ stepId, attempt, delayMs, code }` | 重试（阶段 1 只定义类型，不实现） |
| `context.compacted` | `{ droppedSeqs, summary }` | 阶段 5 |
| `context.cleared` | `{ callIds, savedBytes }` | 阶段 3 |
| `note.written` | `{ path, title }` | 阶段 5（T2 功能） |
| `title.updated` | `{ title }` | 阶段 4 |

> v1 预留的 `message.committed` **删掉了**：它的语义和 `step.end` 重复，
> 消息在 `step.end` 时落定就够了。

### 3.2 StreamFrame（不持久化，无 seq）

| type | 载荷 |
|---|---|
| `text.delta` | `{ messageId, delta }` |
| `thinking.delta` | `{ messageId, delta }` |
| `args.delta` | `{ callId, delta }` |
| `turn.resume` | `{ turnId, partial }` |
| `ping` | `{}` |

### 3.3 消息投影规则（事件 → Message）

| 事件 | 投影出 |
|---|---|
| `turn.start` | `{role:'user', id: input.messageId, parts:[text]}` |
| `step.start` | 新建一条 `{role:'assistant', id: messageId}` 的草稿 |
| `thinking.done` | 该 assistant 的 `thinking` |
| `text.done` | 该 assistant 的 `text` part |
| `tool.call.start` + `ready`/`invalid` | 该 assistant 的 `tool_call` part（`id = callId`） |
| `tool.result` | 新建 `{role:'tool', id: callId, parts:[tool_result]}` |
| `tool.call.cancelled` | 同上，`ok:false`、`error.code='cancelled'` |
| `turn.end` | 冻结该 turn 内所有 draft 消息 |

**关键点**：消息在 `step.end` 或 turn 终止时**冻结**（此后不可变）。
这让"投影是确定性的"成为可断言性质。

> tool 消息的 id 直接用 `callId` —— 它是确定性派生的，不需要额外分配。

---

## 4. 一次 turn 的完整时序

```mermaid
sequenceDiagram
    participant C as 客户端
    participant S as 服务端
    participant L as LLM
    participant T as 工具

    C->>S: POST /turns {text}
    S-->>C: 202 {turnId}

    S-->>C: turn.start (seq 1, config)
    S-->>C: step.start (seq 2, index 0, messageId)

    S->>L: messages + tools (stream)
    L-->>S: reasoning / text / tool_call 碎片
    S-->>C: thinking.delta* / text.delta* / args.delta*   （StreamFrame，无 seq）
    S-->>C: thinking.done (seq 3)
    S-->>C: text.done (seq 4)
    S-->>C: tool.call.start (seq 5, callId, name)
    S-->>C: tool.call.ready (seq 6, args)

    par 并行执行（受 maxParallelToolCalls 限制）
        S->>T: 执行 readFile
        T-->>S: 内容
        S-->>C: tool.result (seq 7, stepId, content 完整)
    end

    S-->>C: step.end (seq 8, index 0, reason tool_calls)

    S-->>C: step.start (seq 9, index 1, messageId)
    S->>L: messages（含 reasoning_content + tool 结果）
    L-->>S: text.delta*
    S-->>C: text.done (seq 10)
    S-->>C: step.end (seq 11, index 1, reason stop)
    S-->>C: turn.end (seq 12, kind completed, usage)
```

**v1 的错误已修**：v1 的图里 `step.end` 在 `tool.result` **之前**，与它自己
"step = 一次模型请求 + 工具执行"的定义矛盾。v2 里 `step.end` 在工具全部结束之后。

> v1 想保留的 UI 效果（先知道模型想调什么、再知道调成了什么）不受影响 ——
> `tool.call.ready` 仍然在前，只是关 step 的时机后移。
>
> 这与 DSH 一致：它的压缩实现明确依赖"durable tool result 在 step end 之前"。

---

## 5. 状态机

### 5.1 会话

```mermaid
stateDiagram-v2
    [*] --> idle: session.created
    idle --> running: POST /turns
    running --> idle: turn.end (任意 kind)
    running --> running: step 循环
    idle --> [*]
```

一个会话同时最多一个 turn。`running` 时再 `POST /turns` → `409`。

### 5.2 step

```mermaid
stateDiagram-v2
    [*] --> waiting: step.start
    waiting --> streaming: 首个 delta
    streaming --> tool_wait: 累积到完整 tool_call
    tool_wait --> executing: tool.call.ready
    executing --> streaming: 工具结果回填，模型在同一 step 内继续
    executing --> closing: 没有更多 tool_call
    streaming --> closing: finish_reason stop/length
    closing --> [*]: step.end
    waiting --> closing: 取消/错误
    streaming --> closing: 取消/错误
    tool_wait --> closing: 取消
    executing --> closing: 取消（先取消工具）
```

---

## 6. HTTP 接口

```
POST   /api/sessions                                → 201 { sessionId, title }
GET    /api/sessions?cursor=<c>&limit=<n>           → 200 { items[], nextCursor? }
GET    /api/sessions/:id?afterMessage=<id>&limit=<n>→ 200 { id, title, messages[], usage, hasMore }
GET    /api/sessions/:id/stream[?after=<seq>]       → 200 text/event-stream
POST   /api/sessions/:id/turns                      → 202 { turnId }
POST   /api/sessions/:id/turns/:turnId/cancel       → 204
GET    /api/tools                                   → 200 [{ name, description, schema }]
```

### 边界语义（v1 缺，现在定死）

| 情况 | 行为 |
|---|---|
| `cancel` 一个已结束的 turn | `204`（幂等） |
| `cancel` 一个不存在的 turnId | `204`（幂等，不泄漏存在性） |
| `cancel` 一个不存在的会话 | `404` |
| `POST /turns` 时会话正在 running | `409 { error: { code:'turn.running' } }` |
| `POST /turns` 网络重试导致重复 | 客户端带 `Idempotency-Key`；服务端在 24h 内相同 key 返回同一 `turnId` |
| `GET /sessions/:id` 消息过多 | `?afterMessage=&limit=` 分页，默认 200 条，`hasMore` 标记 |

**为什么现在就加 `Idempotency-Key`**：`409` 只在 turn 运行期间生效，turn 结束后拦不住重发。
而网络重试是常态 —— 不加就会静默产生重复 turn，且重复消耗 token。

错误响应统一 `{ error: { code, message } }`。

---

## 7. SSE 细节

### 7.1 帧格式

```
id: 42
event: tool.result
data: {"v":2,"seq":42,...}

```

- **`id:` 只出现在 SessionEvent 帧上**。StreamFrame 不带 `id:` ——
  这样浏览器的 `Last-Event-ID` 永远是一个合法的、稠密的 `seq`
- `event:` 与 `data.type` 重复是故意的：前者给浏览器/代理路由，后者给应用逻辑
- `ping` 用 SSE 注释帧 `: ping`，不占 `id:`

### 7.2 `after` / `Last-Event-ID` 的优先级

1. 有 `Last-Event-ID` → 用它（浏览器自动重连只会带它）
2. 否则有 query `after` → 用它
3. 都没有 → **live-only**（只接实时流，历史走 `GET /sessions/:id`）

**为什么默认 live-only**：新开页面是"先 REST 拉历史、再连流"，如果流又从 0 重放一遍，
客户端会收到重复历史，还得自己按 `seq` 去重。默认 live-only 让职责清晰。

### 7.3 replay 与实时订阅的竞态（必须写死）

```
边界 B = 订阅这一刻已分配的最大 seq
1. 补发 seq ∈ (after, B] 的持久化事件
2. 把 seq > B 的实时事件先缓冲
3. 补发完毕后，按序 flush 缓冲区，转入实时
```

不这么写，边界附近会重复或遗漏，不变量 9 无法证明。

### 7.4 心跳

每 15 秒一行 `: ping`，防止中间层超时断连。

---

## 8. 日志

### 8.1 只存 SessionEvent

| 内容 | 入日志 |
|---|---|
| 全部 SessionEvent | ✅ |
| `text.delta` / `thinking.delta` / `args.delta` | ❌（StreamFrame） |
| `turn.resume` / `ping` | ❌（StreamFrame） |

**`seq` 稠密**：因为只有 SessionEvent 占号，日志里 `seq` 从 1 连续递增，无空洞。

### 8.2 布局

```
<dataDir>/sessions/<sessionId>/events.jsonl   # 一行一个 SessionEvent，追加写
<dataDir>/sessions/<sessionId>/meta.json      # id / title / createdAt / turnConfig 摘要
```

- **只追加，永不改写**
- 压缩（阶段 5）不是删旧事件，而是追加一条 `context.compacted`
- 启动时从 `events.jsonl` 重放得到 `Message[]`

### 8.3 投影成本

随日志增长，重放成本线性上升 —— 阶段 4 加投影缓存（`projection.json` + `lastSeq`）。
这与调研文档引用的 DSH 结论一致：**压缩是缓解手段，不是改写日志**。

---

## 9. 取消与崩溃恢复

### 9.1 取消顺序（定死，不留含糊）

```
1. 置取消标志，停止消费模型流
2. 宽限期（默认 2s）等正在跑的工具：
     完成的     → tool.result
     没完成的   → tool.call.cancelled { reason:'cancelled' }
3. 若已流出正文 → text.done（带已有内容）
4. 若 step 已开始 → step.end { reason:'aborted' }
   若 step 未开始 → 跳过
5. turn.end { kind:'aborted' }
```

第 3 步是"取消保留已流出文本"的落地：**先收口、再终止**。

### 9.2 崩溃恢复

进程启动、对外服务之前，扫描未闭合的 turn / step / tool，补齐终态：

| 未闭合的东西 | 补什么 |
|---|---|
| 有 `turn.start` 无 `turn.end` | `turn.end { kind:'error', error:{code:'turn.interrupted'} }` |
| 有 `step.start` 无 `step.end` | `step.end { reason:'aborted' }` |
| 有 `tool.call.start` 无终态 | `tool.call.cancelled { reason:'interrupted' }` |

不补的话，不变量 2、3 只在"进程不崩"时成立 —— 那就不叫不变量。

### 9.3 协作式取消

框架无法强杀一个正在 `await` 的 LLM 请求。做法是 `AbortSignal` 传到 fetch，
然后**丢弃**它的返回值。工具同理：给它一个宽限期，超时就丢弃结果、补 `cancelled`。

---

## 10. 错误、重试、usage

### 10.1 两个去重决定

**usage 唯一权威 = `step.end.usage`**（一次模型请求 = 一次 usage）。
`turn.end.usage` 是各 step 之和，作为冗余字段存在，但测试里必须校验相等。
`Message.usage` 已删除。

**工具错误唯一表示 = `tool.result.error`**。
`error` 事件**没有 `scope:'tool'`** —— 否则会和"每个 tool.call 必有 result"打架。

### 10.2 错误码

| code | scope | retryable | 含义 |
|---|---|---|---|
| `model.http` | model | ✅ | 429 / 5xx |
| `model.auth` | model | ❌ | key 无效 |
| `model.format` | model | ✅ | 返回体无法解析 |
| `turn.budget` | turn | ❌ | 超 step 上限或 token 预算 |
| `turn.interrupted` | turn | ❌ | 崩溃恢复补的 |
| `session.storage` | session | ❌ | 磁盘写入失败 |
| `tool.args` | — | — | 只出现在 `tool.result.error` |
| `tool.execute` | — | — | 同上 |
| `tool.timeout` | — | — | 同上 |
| `cancelled` | — | — | 同上 |

### 10.3 不变量（每条标注可测阶段）

| # | 不变量 | 阶段 |
|---|---|---|
| 1 | 同一会话的 SessionEvent `seq` 严格递增、从 1 开始、**稠密无空洞** | 1 |
| 2 | 每个 `turn.start` 最终必有 `turn.end`（含崩溃恢复补的），不悬挂 | 1 |
| 3 | 每个 `tool.call.start` 最终必有 `tool.result` / `tool.call.invalid` / `tool.call.cancelled` 之一；有 `tool.result` 则之前必有 `tool.call.ready` | 1 |
| 4 | `step.index` 在一次 turn 内从 0 连续递增；每个 `step.start` 必有 `step.end` | 1 |
| 5 | 每个 `step.end` 的 `seq` 大于该 step 内所有 `tool.result` / `tool.call.cancelled` 的 `seq` | 1 |
| 6 | `role:'tool'` 消息的 `tool_call_id` 能对上前面某个 `tool_call.id` | 1 |
| 7 | `args` 只出现在 `tool.call.ready`；非法参数只出现在 `tool.call.invalid.raw` 与 `Message.parts.argsRaw` | 1 |
| 8 | **带 `tools` 的请求，每条历史 assistant 消息都带 `reasoning_content`**（缺则 400） | 1 |
| 9 | 内部 `args`（对象）→ 线格式 `arguments`（字符串）→ 解析回来，**深相等**；`argsRaw` **原样**往返 | 1 |
| 10 | `text.delta` 按序拼接 == 对应 `text.done.text` | 2 |
| 11 | 日志里不含任何 StreamFrame | 4 |
| 12 | 任意 `after` 重连后，turn 结束时的**最终状态**与不断线一致；流中瞬时状态由 `turn.resume` 近似 | 4 |
| 13 | replay 与实时订阅的边界不重复、不遗漏 | 4 |
| 14 | `Message[]` 可由事件日志完整投影（投影确定性：同日志同结果） | 4 |
| 15 | 取消后不再有新的 SessionEvent；`turn.end{kind:'aborted'}` 是该 turn 的最后一条 | 6 |

> v1 的不变量 1、2、3、11 是错的或不完整的，v2 已重写：
> 1（空洞矛盾）、2/3（取消与崩溃路径）、11（缺 reasoning_content 与 argsRaw）。

**阶段 1 的验收子集：1–9。** 其中 8 和 9 需要真实 API 才能测（见 §10.4）。

### 10.4 阶段 1 必须用真 API 验证的两条

这两条**不能用假模型验证**，因为它们是外部契约：

1. 不变量 8 —— 两轮工具循环，第二轮请求带 `reasoning_content`，断言 200 且请求体里有该字段
2. 不变量 9 —— 线格式往返，包括一次非法 JSON

假模型可以覆盖 1-7（循环、时序、终态、投影）。

---

## 11. 明确不做

| 不做 | 什么时候再说 |
|---|---|
| 多 agent / 子代理 | 进阶 |
| 工具结果富 UI | 阶段 3 后，先纯文本 |
| 消息编辑重发 / 分支 | 阶段 4（有日志后几乎是免费的） |
| 多模态 | 不在计划内 |
| 工具延迟加载 | 只有 8 个工具，不需要 |
| WebSocket | SSE 单向够用；客户端动作都是独立 REST |
| 服务端自动重试 turn | **永远不做** —— 失败由用户显式重试 |
| 服务端对模型请求的重试 | 阶段 2 起做（类型已定：`llm.retry`） |

---

## 12. 与 DSH 的对照（已核实，不再是推断）

| 我们的设计 | DSH 对应 | 状态 |
|---|---|---|
| delta 不入日志 | 持久化事件表里只有 `assistant/message`、`step/end`、`tool/result`，**没有任何 delta**；流 chunk 在适配器里 | ✅ 已核实（`packages/core/session/src/known-event-types.ts`，93 行） |
| `step.end` 在工具结果之后 | 压缩实现明确依赖"durable tool result 在 step end 之前" | ✅ 评审指出，已采纳 |
| turn / step 词汇 | `dsh-agent-loop` | ✅ 一致 |
| 压缩是追加事件而非改写 | `dsh-compaction` | ✅ |
| 取消保留已流出文本 | `dsh-agent-loop` README | ✅ |
| reasoning_content 必须回传 | DSH 有 compat 开关 `requiresReasoningContentOnAssistantMessages` | ✅ 已核实官方文档 |
| 重试 | DSH 有 `assistant/attempt`、`llm/retry` | ✅ 我们只定义类型，阶段 2 实现 |
| `seq` 只属于持久化事件 | 我们比 DSH 更严格：把 delta 明确移出事件模型 | 我们的选择（见 §4.1） |

---

## 13. 变更流程

- **加 SessionEvent 类型**：允许，客户端必须 `default: ignore`
- **加字段**：允许，必须可选
- **改字段含义 / 删字段**：不允许。要改就 `v: 3` 并存
- **把 SessionEvent 降级为 StreamFrame（或反向）**：属于破坏性改动，走版本号
- 每次变更同步更新 §3 全表、§10.3 不变量

---

## 14. 下一步

阶段 1 交付清单（**不碰前端**）：

1. `package.json` + `tsconfig.json`（Node 22，`--experimental-strip-types` 兼容）
2. `src/protocol/events.ts` —— SessionEvent / StreamFrame 类型 + 构造函数 + `seq` 分配器
3. `src/protocol/messages.ts` —— Message 模型 + 事件投影 + 线格式双向转换
4. `src/llm.ts` —— DeepSeek 客户端（非流式，`strict` 模式，**必传 reasoning_content**）
5. `src/tools/read-file.ts` —— 一个工具，带路径围栏 + 结果截断
6. `src/loop.ts` —— 最小循环（step 边界按 §5.2）
7. `src/store/memory.ts` —— 内存事件存储（阶段 4 换成 JSONL，接口不变）
8. `src/cli.ts` —— **阶段 1 的验收界面**
9. `test/` —— 不变量 1–7 用假模型；8–9 用真 API（需 key）

被评审否掉或我主动砍掉的，记在这里免得以后又想起来：

- `Message.usage`（重复）
- `error(scope:'tool')`（和 tool.result 打架）
- `turn.aborted`（并入 `turn.end.kind`）
- `message.committed`（和 step.end 语义重复）

---

<a id="附录-a为什么-seq-只属于-sessionevent"></a>
## 附录 A：为什么 `seq` 只属于 SessionEvent

评审推荐 D1-B：所有事件（含 delta）都分配 `seq`，日志允许空洞。
我选了 D1-A：只有 SessionEvent 占号，delta 是 StreamFrame，日志稠密。

**理由一：不变量变强，而不是变弱。**
D1-B 要把不变量 1 从"无空洞"放宽成"允许空洞"，还要在文档里反复提醒
"客户端不得假设日志连续、不得用 seq 做下标"。这是**把一个真问题转化成一堆注意事项**。
D1-A 让不变量 1 保持成一句可以直接断言的话。

**理由二：`Last-Event-ID` 的行为更干净。**
SSE 里 `id:` 只出现在持久化帧上，浏览器自动重连带回来的就一定是稠密 `seq`，
服务端不需要判断"这个 id 指向一条没落盘的 delta"。

**理由三：语义更诚实。**
delta 不是会话状态，是传输产物。把它叫"事件"会让人以为它该被存、被重放、被审计。
D1-A 在类型层面就把这件事说清楚了。

**代价**：要区分 `SessionEvent` 和 `StreamFrame` 两套基座类型。但这只是两个 interface
加一个联合类型 —— 比"到处提醒 seq 可能不连续"便宜得多。

**如果将来发现需要给 delta 排序**：它们本来就按传输顺序到达，不需要额外 `seq`。

---

## 附：与评审文档的对应

| 评审条目 | 处理 |
|---|---|
| P0-1 thinking 回传 | ✅ 采纳，且升级为不变量 8 |
| P0-2 step.end 位置 | ✅ 采纳 D3-A |
| P0-3 seq 空洞 | ✅ 采纳，但走 D1-A（不是推荐的 D1-B），见 §4.1 |
| P0-4 真相归属 | ✅ 采纳 D2-A，补 §2.2 / §3.3 / §8 |
| P0-5 取消/崩溃 | ✅ 采纳，加 `tool.call.cancelled` + §9.2 崩溃恢复 |
| P0-6 坏 JSON | ✅ 采纳 `argsRaw` |
| P1-1 usage 重复 | ✅ `step.end` 唯一权威 |
| P1-2 工具错误两套 | ✅ 只留 `tool.result.error` |
| P1-3 重试无归属 | ✅ 定义 `llm.retry`，阶段 2 实现 |
| P1-4 SSE 三空白 | ✅ §7.2 / §7.3 |
| P1-5 turn.resume 身份 | ✅ 归为 StreamFrame，补 thinking 与 argsRaw |
| P1-6 turn.start 缺配置 | ✅ 加 `TurnConfig` |
| P1-7 线格式缺规则 | ✅ §2.4 五条规则 |
| P1-8 终止三套 | ✅ 收敛成 `turn.end.kind` |
| P1-9 HTTP 边界 | ✅ §6 边界语义表 |
| §3.1 不变量错位 | ✅ 每条标注阶段 |
| §3.2 模型路由冲突 | ✅ 只用 flash；调研文档的 "flash/pro 路由" 是早先的建议，已作废（见 §14 备注） |
| §3.3 核实升级 | ✅ §12 改为"已核实" |
