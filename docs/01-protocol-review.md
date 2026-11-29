# 阶段 0 协议评审：开工前必须处理的 6 个问题

> 评审对象：[`01-protocol.md`](01-protocol.md)（commit `e368f1f` 的工作树版本，2026-11-29）
> 评审时间：2026-11-29
> 结论：**骨架可用，但暂不能作为阶段 1 的契约。** 6 条 P0 必须先改（其中 1 条是 API 事实错误、2 条是内部自相矛盾），9 条 P1 建议在阶段 1–2 补齐。
> 本文只给修改建议，不直接改协议原文。小节号稳定；行号对应上述版本，改版后会漂移。

---

## 0. 总评

**成立、不需要再讨论的判断：**

1. Message 与 Event 是两套数据，不能合并（§1.1）
2. 一条事件流三吃：SSE / 日志 / CLI（§1.2）
3. 发送与接收解耦，`POST /turns` 只投递（§1.3）
4. `seq` 作为续传的唯一依据（§2.2）
5. turn / step 两级（§3.2）
6. delta 不入日志（§8）——已用 DSH 源码核实，见 §5
7. 取消保留已流出的文本（§9）

**问题清单（速查）：**

| 编号 | 问题 | 协议位置 | 级别 |
|---|---|---|---|
| P0-1 | `thinking` 不回传，DeepSeek 会返回 400 | §2.1 / §2.3 | P0 |
| P0-2 | `step.end` 在工具执行前，与 step 定义、状态机矛盾 | §3.2 / §4 / §5.2 | P0 |
| P0-3 | `seq` 无空洞与 delta 不落盘不能同时成立 | §2.2 / §8 / §10 | P0 |
| P0-4 | "事件是真相"但完整工具结果不进事件；消息存哪没定义 | §1.2 / §3.4 / §14 | P0 |
| P0-5 | 取消 / 预算 / 错误路径会破不变量 3 | §9 / §10 | P0 |
| P0-6 | 非法参数 JSON 无法存进 Message，也无法回放 | §2.1 / §3.4 | P0 |
| P1-1 | usage 在三个地方重复 | §2.1 / §3.1 / §3.2 | P1 |
| P1-2 | 工具错误有两套表示 | §3.5 / §10 | P1 |
| P1-3 | `retryable` 有标记，但没有重试归属和重试事件 | §10 | P1 |
| P1-4 | SSE 默认行为、`Last-Event-ID` 优先级、replay 竞态未定义 | §7 | P1 |
| P1-5 | `turn.resume` 不是会话事件，`partial` 缺 thinking | §7.2 | P1 |
| P1-6 | `turn.start` 不记运行配置，重放/计费不可复现 | §3.1 | P1 |
| P1-7 | 线格式映射缺三条关键规则 | §2.3 | P1 |
| P1-8 | turn 终止方式有三套并存 | §3.1 / §5.1 / §10 | P1 |
| P1-9 | HTTP 边界语义（取消幂等、重试去重、分页）缺失 | §6 | P1 |

**三个需要先拍板的决定（详见 §4）：**

- **D1** `seq` 的域：所有事件 vs 仅持久化事件 → 推荐前者 + 日志允许空洞。
- **D2** 真相归属：事件派生 messages vs 两套存储 → 推荐事件派生。
- **D3** step 边界：`step.end` 在工具执行前 vs 后 → 推荐之后（对齐 DSH）。

这三个决定左右 P0-2 / P0-3 / P0-4 的具体改法，先定再改，避免返工。

---

## 1. P0：开工前必须改

### P0-1 `thinking` 必须回传，否则 DeepSeek 返回 400

**位置**：§2.1（L96–99、L111）、§2.3（L140）

**现状**：

```ts
// 仅 assistant 可能带：
thinking?: string  // 思考模式的内容（不发给模型，只在 UI 显示）
```

§2.3 映射表写"`thinking` → 丢弃，不回填"，理由是"回填会让缓存失效、且模型不需要看自己的思考过程"。

**为什么错**：[DeepSeek Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode#tool-calls) 原文：

> for requests carrying the `tools` parameter, the `reasoning_content` must be fully passed back to the API in all subsequent requests — even for turns where the model did not perform a tool call. If your code does not correctly pass back `reasoning_content`, the API will return a 400 error.

而且思考模式**默认开启**。我们的 agent 每次请求都带工具，所以这不是阶段 2 流式的问题——**阶段 1 最小循环在第一轮工具调用后的第二次请求就会 400**。

DSH 也把这条当作已知坑，专门加了 compat 开关 [`requiresReasoningContentOnAssistantMessages`](../../reference/deepseek-harness/packages/llm/llm-pi-ai/src/catalog.ts#L415-L416)。

"回填会让缓存失效"同样不成立：`reasoning_content` 是请求前缀的一部分，前缀稳定反而命中缓存；让缓存失效的是每轮改写前缀。

**建议改法**：

```ts
// §2.1
interface Message {
  // ...
  // 仅 assistant：思考正文。带 tools 的请求必须作为 reasoning_content 原样回传。
  thinking?: string
}
```

```md
<!-- §2.3 映射表，替换"丢弃"那一行 -->
| `thinking` | 作为 `reasoning_content` 回传（带 `tools` 时必需；缺失 → 400） |
```

补充两条：

- thinking 会进入上下文和 token 预算，`Usage` 最好能区分 reasoning token（阶段 2 再说）。
- 旧轮次能否用空串满足校验：DSH 的开关暗示部分端点接受空串，但 DeepSeek 文档要求完整回传。默认按"完整回传"实现，阶段 1 用真实请求验证一次。

**验收**：阶段 1 加一条真 API 测试——两轮工具循环（`messages = [user, assistant(reasoning_content + tool_calls), tool]`），断言第二次请求返回 200，且请求体里确实带了 `reasoning_content`。

---

### P0-2 `step.end` 的位置和 step 的定义打架

**位置**：§3.2（L159）、§4（L241–247）、§5.2（L286–297）

**现状**：

- §3.2 定义：**step = 一次模型请求 + 它请求的工具执行**
- §4 时序图：`step.end {index:0, reason:tool_calls}` 在 `tool.result` **之前**发出
- §5.2 状态机：`executing` 又画在 step 内部

三处互相矛盾。§4 还专门写了一段"刻意的细节"来解释这个顺序，说明这是有意设计，但没有解决"step 到底何时结束"。

**DSH 的做法**是 `tool/result` 先、`step/end` 后；其压缩实现和会话构造测试都按这个顺序，并明确要求"durable tool result 在 step end 之前"（[compaction-basic.spec.ts](../../reference/deepseek-harness/packages/compaction/compaction-basic/tests/compaction-basic.spec.ts#L227-L257)）。文档 §12 说"turn/step 直接照抄 DSH 的词汇"，但 step 的边界没照抄。

**建议改法（D3-A）**：`step.end` 移到工具结果之后，`tool.result` 增加 `stepId`。

```mermaid
sequenceDiagram
    participant C as 客户端
    participant S as 服务端
    participant T as 工具

    S-->>C: tool.call.ready {stepId:0, callId, args}
    par 并行执行（若工具声明可并行）
        S->>T: 执行 read_file
        T-->>S: 内容
        S-->>C: tool.result {stepId:0, callId, preview}
    end
    S-->>C: step.end {index:0, reason:tool_calls}
```

§4 想保留的 UI 效果（先知道模型想调什么、再知道调成了什么）不受影响：`tool.call.ready` 仍然在 `step.end` 之前，`tool.result` 之后才关 step。

**备选（D3-B）**：把 step 重新定义为"一次模型请求"，工具执行属于两个 step 之间，新增 `step.tools.start/end`。不推荐：多两个事件类型，而 `step.end` 的语义本来就该包含工具。

**验收**：新增不变量——一个 step 内所有 `tool.result` 的 `seq` 必须小于该 step 的 `step.end`。

---

### P0-3 `seq` 的"无空洞"和 delta 不落盘不能同时成立

**位置**：§2.2（L129–130）、§8（L371–378）、§10（L428、L437）

**现状**：

- §2.2：`seq` 会话内严格递增、从 1 开始、无空洞
- §8：`text.delta` / `tool.call.args.delta` **不入日志**
- §10 不变量 1：`seq` 严格递增、无空洞、从 1 开始
- §10 不变量 10：日志里不含 delta

如果 delta 也分配 `seq` 但不落盘，日志必然有空洞，不变量 1 是假的；如果 delta 不分配 `seq`，它又没有时序依据、不能进入 BaseEvent。

**建议改法（D1-B）**：所有事件都由会话状态机分配 `seq`（含瞬时事件），但**日志允许空洞**。

改动清单：

1. §2.2 补一句：`seq` 由会话状态机统一分配，**瞬时事件也占号**；它们不落盘，所以日志的 `seq` 不连续。
2. §8 补一句：日志只保证"持久化事件的 `seq` 严格递增"，**不保证连续**。
3. §10 不变量 1 改写为：

   > 同一会话的实时事件流 `seq` 严格递增、无重复、从 1 开始；持久化事件在日志内递增，但因瞬时事件不落盘而允许空洞。

4. §7.2 明确：`after=N` 表示"只要 `seq > N` 的事件"；客户端不得假设日志连续，也不得用 `seq` 做数组下标。
5. §7.1 明确：SSE 的 `id:` 对每一帧都等于该帧的 `seq`；重连时服务端按数值比较，不从日志"找位置"。

**备选（D1-A，DSH 路线）**：delta 不作为事件，只是流 chunk；`seq` 只属于持久化事件。这个方案更干净，但要把 `text.delta` 移出 §3 的事件表、BaseEvent 拆成"持久化事件"和"流帧"两套类型，改动比 D1-B 大。

**验收**：

- 测试 A：日志中持久化事件的 `seq` 严格递增，但允许不连续。
- 测试 B：任意 `after` 重连，不重复、不遗漏、无倒退。
- 测试 C：客户端不会因为 `seq` 空洞而报错。

---

### P0-4 "事件是真相"只对了一半

**位置**：§1.2（L36–57）、§3.4（L190）、§1.1（L24–31）、§14（L486–497）

**现状**：

- §1.2 声明"事件是真相，SSE 只是它的一个投影"
- §3.4 又规定 `tool.result` 只带 `preview`，**完整内容进 `Message.parts`，不经过事件**
- §1.1 说 Message "存（推导历史要用）"，但全文没有说存在哪、何时落定
- §14 的交付清单里有 `events.ts`、`messages.ts`，但**没有 session store**

结论：只重放日志无法重建会话；消息事实上是第二套真相，但文档只声明了一套。`text.done` / `thinking.done` 与 `Message.parts` 重复存正文，是同一个问题的症状。

**建议改法（D2-A，推荐）**：完整内容进事件，messages 是事件的投影。

需要的事件调整：

| 事件 | 增加字段 | 原因 |
|---|---|---|
| `tool.result` | `content`（模型可见的那份文本）、`stepId` | 否则日志无法重建 tool 消息；tool 消息的 id 可由 `callId` 确定性派生，不必单独分配 |
| `tool.call.start` / `tool.call.ready` / `tool.call.invalid` | `messageId` | 把 tool_call 挂到正确的 assistant 消息上 |
| `step.start`（可选） | `messageId` | 一个 step 固定对应一条 assistant 消息，最省心的做法 |

消息投影规则：

| 事件 | 投影出的消息 |
|---|---|
| `turn.start.input` | `role:'user'`（id = `input.messageId`，text = `input.text`） |
| `thinking.done` | assistant 消息的 `thinking` |
| `text.done` | assistant 消息的 `text` part |
| `tool.call.start` + `ready` / `invalid` | assistant 消息的 `tool_call` part |
| `tool.result` | `role:'tool'` 消息（`tool_call_id` = `callId`，`content` = 完整文本） |

消息在 `step.end`（或 turn 终止）时冻结；在此之前是 draft。于是阶段 4 预留的 `message.committed` 要么删掉，要么改指"压缩边界"，不要和 step.end 语义重复。

`tool.result.content` 必须是**模型实际看到的那份**（阶段 3 若做截断/溢出，就先截断再落事件），否则 messages 的投影和真实请求会对不上。`preview` 可以保留，但它是从 `content` 派生的 UI 便利字段，不是另一份真相。

投影的派生成本随日志增长，阶段 4 需要投影缓存——这和调研文档引用的 DSH 结论一致。

**备选（D2-B）**：保留两套存储，但必须补一节"存储布局"：

```
sessions/<id>/events.jsonl   # UI / 续传 / 审计
sessions/<id>/messages.jsonl # 模型上下文，唯一权威
```

并明确：不变量 9 只承诺"UI 状态"可重建，不承诺 transcript 可重建。同时说明两套存储的写入顺序（先 messages 还是先 events）与崩溃一致性。

无论选哪条，**都必须补"消息存在哪、何时落定、崩溃后如何恢复"**，否则阶段 1 的 CLI 只能把消息放在内存里，阶段 4 再返工。

---

### P0-5 不变量 3 在取消 / 预算 / 错误路径上必假

**位置**：§10（L430）、§9（L399–402）、§5.1（L271–282）

**现状**：不变量 3 要求"每个 `tool.call.start` 最终必有对应的 `tool.result` 或 `tool.call.invalid`"。但：

- 取消时正在执行的工具被丢弃（§9），既没有 result 也没有 invalid
- turn 因 budget 或 model 错误终止时，可能停在"工具已开始、未结束"
- 进程重启后，日志里可能留下没有终态的 turn / step / tool

此外，被取消的 step 会悬挂（`step.start` 没有 `step.end`），而不变量里没有"step 必须有终止"这一条。

**建议改法**：

1. 新增事件（二选一）：

   | type | 载荷 | 说明 | 入日志 |
   |---|---|---|---|
   | `tool.call.cancelled` | `{ callId, name, reason }` | 取消/超时丢弃时补终态 | ✅ |

   或复用 `tool.result`，加 `ok:false` + `cancelled:true`。推荐前者：语义干净，不用伪造 content。

2. 取消顺序定死（替换 §9 里含糊的描述）：

   ```
   1. 置取消标志，停止消费模型流
   2. 宽限期（默认 2s）等正在跑的工具：
      完成的发 tool.result；没完成的发 tool.call.cancelled
   3. 若已流出正文，发 text.done（带已有内容）
   4. 发 step.end { reason:'aborted' }
   5. 最后发 turn.aborted { reason }
   ```

   若 step 尚未开始，跳过第 4 步。

3. 崩溃恢复：进程启动时扫描未闭合的 turn / step / tool，补 `turn.aborted{reason:'interrupted'}`、`step.end{reason:'aborted'}`、`tool.call.cancelled`，然后才对外提供服务。否则不变量 2 只在"进程不崩"时成立。

4. 不变量 2 / 3 / 8 按 §6 的建议稿改写。

**验收**：三条测试——取消时工具在宽限期内完成、取消时工具超时、服务端 kill 后重启。

---

### P0-6 坏 JSON 的参数存不下来

**位置**：§2.1（L85–88）、§3.4（L181–191）

**现状**：`tool.call.invalid` 带 `raw`（原始非法 JSON），但 `Part.tool_call.args` 是 `unknown`（已解析对象），存不进非法 JSON。而下一轮请求必须把模型自己的 `tool_call` **原样回传**（`arguments` 是字符串），否则线格式对不上，模型也无法从自己的错误里恢复。

**建议改法**：

```ts
| { type: 'tool_call'; id: string; name: string;
    args?: unknown      // 解析成功时才存在
    argsRaw?: string }  // 解析失败时保存原始字符串
```

约定：

- `tool.call.ready` 只在解析成功时发；失败只发 `tool.call.invalid`。
- 消息投影里，失败的 tool_call part 用 `argsRaw`。
- 线格式：`arguments = argsRaw ?? JSON.stringify(args)`。
- 不变量 11 扩展为："`args`（对象）→ `arguments`（字符串）→ 解析回来深相等；`argsRaw` 原样往返不变。"

**验收**：喂一个参数是 `{"path": ` 的假 tool_call，走完 invalid → 回填 → 下一轮请求，断言请求体里的 `arguments` 仍是原始字符串。

---

## 2. P1：规格空洞（阶段 1–2 会反复踩）

### P1-1 usage 在三个地方重复

**位置**：§2.1（L96–105）、§3.1（`turn.end`）、§3.2（`step.end`）

同一个数字同时挂在 `Message.usage`、`step.end.usage`、`turn.end.usage` 上，重放和计费会双重计数。

**建议**：以 `step.end.usage` 为唯一权威（一次模型请求 = 一次 usage）；`turn.end.usage` = 各 step 之和，可作为冗余字段但在测试里校验相等；删掉 `Message.usage`。重试的 attempt usage 单独记（见 P1-3）。

### P1-2 工具错误有两套表示

**位置**：§3.5（`error` scope=tool）、§3.4（`tool.result.ok`）、§10（`tool.args` / `tool.execute` / `tool.timeout`）

`error(scope=tool)` 没有 `callId`，无法关联到具体调用；`tool.result` 的 `ok` 又只说成败不说原因。

**建议**：二选一。

- 推荐：`tool.result` 增加 `error?: { code, message }`，工具错误只走 `tool.result`，删掉 `error(scope=tool)` 这一类。
- 或者：`error` 增加 `callId`，并约定"工具调用失败时只发 error、不发 tool.result"。

不要两套并存——否则不变量 3 的"必有 result"和 error 事件会打架。

### P1-3 重试没有归属

**位置**：§10 错误码表（`retryable`）

`retryable` 只是给客户端的提示，但没有任何重试机制：服务端不重试？客户端重发 turn？没有 `POST /turns` 的重试语义。DSH 的做法是持久化 `llm/retry` + `assistant/attempt`（[事件表](../../reference/deepseek-harness/packages/core/session/src/known-event-types.ts)）。

**建议**：

- 服务端对幂等的模型请求做重试（429/5xx，指数退避 + 抖动，上限可配），每次尝试发 `llm.retry`（或 `step.attempt`）并带 usage。
- `error` 只在重试耗尽后发，`retryable=false`。
- 客户端**不自动重发** turn；turn 失败后由用户显式重试。
- 阶段 1 可以先不实现重试，但事件类型和 usage 归属现在定下来，后面不用改模型。

### P1-4 SSE 的三个空白

**位置**：§7

1. **无 `after` 时的默认行为**没定义。是新页面从 0 重放全部历史，还是只接实时流？建议：**live-only**，若当前有 turn 在跑则附一条 `turn.resume`；历史走 `GET /sessions/:id`。
2. **`Last-Event-ID` 与 `after` 的优先级**没定义。建议：`Last-Event-ID` 优先（浏览器自动重连只会带它），都没有才用 query `after`，都没有则 live-only。
3. **replay 与订阅的竞态**没定义。建议写死：取当前最大 `seq` 作为边界 → 补发 `> after` 且 `≤ 边界` 的持久化事件 → 把 `> 边界` 的实时事件缓冲后按序发出。否则边界附近会重复或遗漏，不变量 9 无法证明。

### P1-5 `turn.resume` 的身份与内容

**位置**：§7.2（L340–358）

示例里 `turn.resume` 只有 `type/turnId/partial`，没有 `v/seq/at/sessionId`——它显然不是会话事件，但 §3 的事件表里也没有它。

**建议**：

- 把 `turn.resume` 和心跳一起归为**控制帧**：不分配 `seq`、不落日志、不参与不变量 1；SSE `id:` 省略或复用最后一条持久化事件的 `seq`。
- `partial` 补上 `thinking`（否则重连后 thinking 区会丢）和进行中工具调用的 `{ callId, name, argsRaw }`（否则参数流到一半重连，UI 只能等 `ready`）。
- 客户端收到 `turn.resume` 时**替换**草稿，而不是追加。
- 不变量 9 改成"最终一致"：turn 结束后，任意 `after` 重连得到的状态与不断线一致；流中的瞬时状态允许由 resume 近似。

### P1-6 `turn.start` 不记运行配置

**位置**：§3.1（L151–155）

只记了 `input`，没记 model、thinking 开关/effort、`maxSteps`、工具集版本。后果：重放不可复现、计费无法归因、`turn.budget` 无法判定（阈值是多少？）。

**建议**：`turn.start` 增加：

```json
{ "input": { "messageId": "m1", "text": "..." },
  "config": { "model": "deepseek-flash", "thinking": { "enabled": true, "effort": "high" },
              "maxSteps": 20, "toolsetVersion": "v1" } }
```

注意 DeepSeek 思考模式下 `temperature` 无效，别把它当成可调参数记进去。

### P1-7 线格式映射缺三条规则

**位置**：§2.3（L132–143）

1. 一条 assistant 消息有多个 `tool_call` 时，`tool_calls` 数组怎么排、`tool_call.id` 从哪来（目前只有内部 `Part.id`，没写它等于线格式的 `id`）。
2. `role:'tool'` 的一条 Message 有多个 `tool_result` part 时，是否拆成多条 `{role:'tool'}` 消息？建议：按 part 拆，每条一个 `tool_call_id`。
3. `ok:false` 时 `content` 是什么约定？线格式只有字符串，建议 `content = "[tool error] {code}: {message}\n{content}"`，并写进文档，否则模型看到的内容不可预测。

另外明确：assistant 只有 tool_call 没有正文时，`content` 传空字符串（不是 `null`）。

### P1-8 turn 的终止方式有三套

**位置**：§3.1（`turn.end` / `turn.aborted`）、§10（`error(scope=turn)`、`turn.budget`）、§5.1

同一个"turn 结束了"有三套表示，客户端要 switch 三处，不变量 2 也要写三个分支。`turn.budget` 同时以 `turn.end.reason` 和 error code 出现。

**建议**：收敛为一种——`turn.end { reason: { kind: 'completed'|'length'|'budget'|'error'|'aborted', ... } }`，删除独立的 `turn.aborted`，`error(scope=turn)` 只作为 `kind:'error'` 的详情。这是破坏性改动，但现在还没有实现，是改的最佳时机。若想保留 `turn.aborted` 方便 UI，就把它定义成 `turn.end.kind='aborted'` 的别名事件，并规定两者只发其一。

### P1-9 HTTP 边界语义

**位置**：§6（L303–321）

- `POST .../cancel`：turn 已结束返回什么？turn 不存在呢？建议幂等：已结束/不存在都 204，只有会话不存在才 404。
- `POST /turns`：网络重试会造成重复 turn（409 只在 running 时生效，turn 结束后就拦不住）。建议支持 `Idempotency-Key`，或让客户端带 `clientTurnId` 去重。
- `GET /sessions/:id`：1M 上下文的会话迟早大到不能一次返回，建议现在就把 `?afterMessage=&limit=` 写进接口，实现可以后置。

---

## 3. 文档级问题

### 3.1 不变量清单与阶段划分错位

§10 标题写"阶段 1–2 的验收标准"，但：

- 不变量 9（断线重连）需要日志 → 阶段 4
- 不变量 10（日志内容）需要日志 → 阶段 4
- 不变量 8（取消后无事件）需要取消 → 阶段 6

而 README 的阶段表里，持久化是阶段 4、取消是阶段 6。两个选择：

- 每条不变量标注"可测阶段"（§6 建议稿已经这么做）；
- 或者把最小 JSONL 日志提前到阶段 2——"断线续传"是这套架构的卖点，拖到阶段 4 意味着阶段 2 的流式演示无法展示它。

### 3.2 README 与调研文档的模型路由冲突

- [README](../README.md)：只用 `deepseek-flash`，"不引入模型路由"
- [00-industry-research.md](00-industry-research.md) §6：阶段 1 "加模型路由（flash/pro）"

协议里没提模型选择，但 P1-6 的 `config` 记什么取决于这个决定。先统一，再写 `config` 字段。

### 3.3 §12 的"未核实"可以升级为已验证

| 文档里的说法 | 核查结果 | 证据 |
|---|---|---|
| "delta 不入日志"属推断 | **成立**。DSH 日志里是 `assistant/message` 全量消息（含 reasoning 块），`text-delta` 只存在于流 chunk，不在持久化事件词汇表里 | [known-event-types.ts](../../reference/deepseek-harness/packages/core/session/src/known-event-types.ts)、[json-stream.ts](../../reference/deepseek-harness/packages/bundle/headless/src/json-stream.ts) |
| "turn/step 两级"照抄 DSH | 词汇一致，但 step 边界不一致（见 P0-2） | [compaction-basic.spec.ts](../../reference/deepseek-harness/packages/compaction/compaction-basic/tests/compaction-basic.spec.ts#L227-L257) |
| 未提重试 | DSH 有 `assistant/attempt`、`llm/retry` | [known-event-types.ts](../../reference/deepseek-harness/packages/core/session/src/known-event-types.ts) |

---

## 4. 三个待拍板的决定

| 决定 | 选项 | 推荐 | 影响 | 不选推荐的后果 |
|---|---|---|---|---|
| **D1** `seq` 的域 | A：只给持久化事件；B：所有事件都占号 | **B** | §2.2 / §8 / §10 / §7 | 选 A 要拆 BaseEvent、改事件表，delta 不再算"事件"；选 B 只需改措辞 |
| **D2** 真相归属 | A：事件派生 messages；B：两套存储 | **A** | §1.2 / §3.4 / §8 / §14 | 选 B 要补存储布局、崩溃一致性，且"事件是真相"要降级为"UI 状态是真相" |
| **D3** step 边界 | A：`step.end` 在工具后；B：step 只含模型请求 | **A** | §3.2 / §4 / §5.2 | 选 B 要多两个事件类型，且"step = 模型请求 + 工具执行"的直觉被破坏 |

按推荐组合（D1-B、D2-A、D3-A）拍板后，P0-2 / P0-3 / P0-4 的改法是确定性的，可以一次性改完。

---

## 5. 核查记录（证据）

1. **DeepSeek 思考模式 + 工具**：带 `tools` 时 `reasoning_content` 必须完整回传，否则 400；且默认开启。
   [Thinking Mode 文档](https://api-docs.deepseek.com/guides/thinking_mode#tool-calls)
2. **DSH 的 thinking 兼容开关**：`requiresReasoningContentOnAssistantMessages` 明确针对"重放的 assistant 消息"。
   [catalog.ts](../../reference/deepseek-harness/packages/llm/llm-pi-ai/src/catalog.ts#L415-L416)
3. **DSH 不持久化 delta**：持久化事件表里只有 `assistant/message`，没有 text delta；流 chunk 在适配器里。
   [known-event-types.ts](../../reference/deepseek-harness/packages/core/session/src/known-event-types.ts)、[json-stream.ts](../../reference/deepseek-harness/packages/bundle/headless/src/json-stream.ts)
4. **DSH 的 step 顺序**：`tool/result` 在 `step/end` 之前，压缩实现明确依赖"durable tool result 在 step end 前"。
   [compaction-basic.spec.ts](../../reference/deepseek-harness/packages/compaction/compaction-basic/tests/compaction-basic.spec.ts#L227-L257)

---

## 6. 改完后 §10 不变量的建议稿

| # | 不变量 | 可测阶段 |
|---|---|---|
| 1 | 实时事件流 `seq` 严格递增、无重复、从 1 开始；持久化事件在日志内递增，但允许因瞬时事件不落盘而出现空洞 | 1 |
| 2 | 每个 `turn.start` 最终必有终止（`turn.end` / `turn.aborted` / `error(scope=turn)`）；进程重启后由修复逻辑补齐，不允许悬挂 | 1 |
| 3 | 每个 `tool.call.start` 最终必有 `tool.result` / `tool.call.invalid` / `tool.call.cancelled` 之一；有 `tool.result` 则之前必有 `tool.call.ready` | 1 |
| 4 | `text.delta` 按序拼接 == 对应 `text.done.text`（该消息有正文时） | 2 |
| 5 | `step.index` 在一次 turn 内从 0 连续递增；每个 `step.start` 必有 `step.end`（含 `aborted`） | 1 |
| 6 | `role:'tool'` 消息的 `tool_call_id` 必须能对上前面某个 `tool_call.id` | 1 |
| 7 | `args` 只出现在 `tool.call.ready`；非法参数只出现在 `tool.call.invalid.raw` 与消息的 `argsRaw` | 1 |
| 8 | 取消后不再有新的会话事件；`turn.aborted` 必须是该 turn 的最后一条 | 6 |
| 9 | 从任意 `after` 重连后的**最终状态**（turn 结束后）== 不断线的状态；流中的瞬时状态由 `turn.resume` 近似（含 thinking） | 4（日志提前则 2） |
| 10 | 日志里不含 `text.delta` / `thinking.delta` / `tool.call.args.delta` | 4 |
| 11 | 内部 `args`（对象）→ 线格式 `arguments`（字符串）→ 解析回来，深相等；`argsRaw` 原样往返；带 `tools` 的请求必带 `reasoning_content` | 1 |
| 12 | messages 可由事件完整投影（若选 D2-A） | 4 |
| 13 | replay 与实时订阅的边界不重复、不遗漏 | 4 |

> 本表沿用现有 `turn.aborted` 词汇。若采纳 P1-8 的统一终止模型，把第 2、8 条里的 `turn.aborted` / `turn.end` 换成 `turn.end.kind`，其余不变。

---

## 7. 下一步

1. **拍板 D1–D3**（建议全选推荐项）。
2. 按 P0 出一版 `01-protocol.md` 的 patch，改动范围：§2.1、§2.3、§3.1、§3.4、§4、§5.1、§5.2、§7、§8、§9、§10、§12。
3. 阶段 1 的验收子集：不变量 1、2、3、5、6、7、11 + thinking 回环测试 + 坏 JSON 回放测试。
4. 阶段 2 之前定下 SSE 默认行为与 `turn.resume`（P1-4 / P1-5），否则流式演示没法演示续传。
5. 若决定把最小 JSONL 提前到阶段 2，同步更新 README 的阶段表和本评审 §3.1。

---

*本文不评审 00-industry-research.md 的技术选型，也不评审实现代码（尚不存在）。*
