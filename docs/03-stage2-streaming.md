# 阶段 2 开发文档：流式输出

> 承接 [`02-stage1-dev-guide.md`](02-stage1-dev-guide.md)。
> 这一阶段的改动其实很小（三个文件），但**流式工具调用**是整条链路里最难写对的一段。
> 这份文档重点讲那段。

---

## 0. 这一阶段做了什么

```
阶段 1                          阶段 2
──────────────────────────────  ──────────────────────────────
等模型说完 → 一次性打印          边收边打印，字一个个出来
工具参数一次拿到                参数按碎片收，拼完才解析
没有 delta 概念                 StreamFrame 开始真正产出
```

**用户能感知的差别**：等待时间从"整段生成完"变成"第一个字到达"。

**架构上的差别**：几乎没有。因为协议里 `StreamFrame` 这一层在阶段 0 就定好了，
连类型、判别函数、渲染分支都是现成的。这一阶段只是**开始真的产出它们**。

这就是"先把协议定死"的回报。

---

## 1. 改了哪三处

| 文件 | 改动 |
|---|---|
| `src/llm.ts` | 新增 `stream()`：解析 SSE、累积碎片、最后给一个 `done` |
| `src/loop.ts` | 有流式就用流式、没有就退回非流式；把增量转成 `StreamFrame` 发出去 |
| `src/cli.ts` | 渲染 delta：同一行内刷新，处理"思考行 → 正文行"的换行 |

**数据结构一行没改。** 这是判断这阶段做对了的标准。

---

## 2. 先探针，再实现

写代码之前我先写了 [`scripts/probe-stream.ts`](../scripts/probe-stream.ts)，
把真实帧打出来看了一遍。因为流式工具调用的 delta 结构**光看文档想不明白**。

它打印出来的东西长这样（节选）：

```
[ 1] delta: {"role":"assistant","content":null,"reasoning_content":""}
[ 2] delta: {"tool_calls":[{"index":0,"id":"call_00_ET_...","function":{"name":"readFile","arguments":""}}]}
[ 3] delta: {"tool_calls":[{"index":0,"function":{"arguments":"{\""}}]}
[ 4] delta: {"tool_calls":[{"index":0,"function":{"arguments":"path"}}]}
[ 5] delta: {"tool_calls":[{"index":0,"function":{"arguments":"\""}}]}
...
```

**五个必须记住的事实**：

| 事实 | 为什么重要 |
|---|---|
| `id` 和 `name` **只在第一帧出现一次** | 后面只靠 `index` 分组，你必须记住它 |
| 参数是**字符级**碎片 | `{"`、`path`、`\"`、`: ` 都是独立的帧 |
| 首帧的 `content` 是 `null`，`reasoning_content` 是 `''` | 两者都是"有值但为空"，不能当成有内容 |
| 结束信号有两个 | `finish_reason` 在最后一帧，另外还有 `data: [DONE]` |
| usage 要**单独要** | 加 `stream_options: {include_usage: true}` 才会有 |

最后一帧的 usage 长这样（实测）：

```json
{"prompt_tokens":406,"completion_tokens":71,
 "prompt_cache_hit_tokens":0,"completion_tokens_details":{"reasoning_tokens":0}}
```

---

## 3. 三个真正的难点

### 3.1 SSE 切帧：一个 chunk 可能是半帧，也可能是三帧

这是最容易写错的地方。直觉写法是：

```ts
for await (const chunk of response.body) {
  const text = decoder.decode(chunk)
  const json = JSON.parse(text.slice(6))   // ❌ 假设一个 chunk 正好一帧
}
```

实际不成立。网络分片和 SSE 帧边界**没有任何关系**。正确做法是维护一个缓冲区：

```ts
buffer += decoder.decode(chunk, { stream: true })

let boundary = findFrameBoundary(buffer)
while (boundary !== -1) {
  const rawFrame = buffer.slice(0, boundary.at)
  buffer = buffer.slice(boundary.at + boundary.length)
  boundary = findFrameBoundary(buffer)
  // 处理 rawFrame
}
```

两个细节：

- `decoder.decode(chunk, { stream: true })` 的 `stream: true` 不能少 ——
  否则一个 UTF-8 中文字被切在两个 chunk 里时会解出乱码
- 帧分隔符要同时认 `\n\n` 和 `\r\n\r\n`（不同代理不一样）

### 3.2 碎片化工具参数：只用 index 分组

```ts
const calls = new Map<number, { id: string; name: string; args: string }>()

for (const call of delta.tool_calls ?? []) {
  const index = call.index ?? 0
  let slot = calls.get(index) ?? { id: '', name: '', args: '' }
  calls.set(index, slot)

  if (call.id) slot.id = call.id                    // 只在首帧有值
  if (call.function?.name) slot.name += call.function.name
  if (call.function?.arguments) slot.args += call.function.arguments   // 累积
}
```

**关键点：累积成一个字符串，不要边收边 `JSON.parse`。**
参数收到一半永远不是合法 JSON，边收边解析必然失败。

拼装完再解析——而且要保留原始字符串（`argsRaw`），
因为下一轮请求要把模型自己的 `tool_calls` **原样**还回去。

### 3.3 首帧的空值

```
{"content":null,"reasoning_content":""}
```

两者都是"有值但为空"。如果按"非 null 就是有内容"来判断，
你会立刻发出一条空的 `thinking.done`，然后：

- UI 上多一个空的"思考："标签
- 消息里多一个 `thinking: ''`，下一轮请求带个没用的 `reasoning_content`

所以判断条件要写成 `!== ''`：

```ts
if (typeof delta?.reasoning_content === 'string' && delta.reasoning_content !== '') { ... }
```

---

## 4. 优雅降级：流式是"可选能力"

`LlmClient` 接口里 `stream` 是**可选方法**：

```ts
export interface LlmClient {
  complete(request): Promise<LlmResponse>
  stream?(request): AsyncIterable<LlmStreamItem>
}
```

循环里这样用：

```ts
if (this.llm.stream !== undefined) {
  for await (const item of this.llm.stream(request)) { ... }
} else {
  response = await this.llm.complete(request)
}
```

**为什么这么设计**：

1. 阶段 1 那种简单客户端不用改
2. 测试可以只测非流式路径（有条测试专门验证这个回退）
3. 流式成了"能逐层加上的能力"，不是"必须一步到位"

有一条测试叫「只有 `complete()` 的客户端仍然能跑，且不产生任何帧」——
它保证这个回退路径不会悄悄坏掉。

---

## 5. 一个反直觉的返回值设计

`stream()` 的产出长这样：

```ts
type LlmStreamItem =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'tool_args'; ... }
  | { type: 'done'; message: WireMessage; usage: Usage; finishReason: FinishReason }
```

**为什么把最终结果作为"最后一项"而不是生成器的返回值？**

因为 `for await` 拿不到生成器的 return 值：

```ts
// 这样拿不到「拼装完整的消息」
for await (const delta of stream) { ... }

// 要拿 return 值就得手写 .next()，很啰嗦：
let r = await it.next()
while (!r.done) { ...; r = await it.next() }
// r.value 是返回值
```

把 `done` 当作**最后一项 yield 出来**，消费方一个循环就够了。
代价是多一个联合成员，收益是调用处简单得多。

---

## 6. CLI 渲染：为什么要跟踪"当前行"

流式渲染不是"每个 delta 打印一次"那么简单。三个问题：

| 问题 | 解法 |
|---|---|
| 每个 delta 都换行 → 一个字一行 | 用 `stdout.write`（不换行），记住"停在行中间" |
| 思考结束后正文接在同一行 | 跟踪 `inlineKind`：`'thinking'` 和 `'text'` 交界处换行 |
| `text.done` 又把完整正文打一遍 → 重复 | 用 `streamed` 集合记住"这条消息已经边流边打了"，done 时只补换行 |

```ts
case 'text.delta':
  if (state.inlineKind === 'thinking') endInline(state)   // 思考→正文，换行
  stdout.write(output.delta)                              // 连续正文，不换行
  state.streamed.add(output.messageId)
  state.inlineKind = 'text'
  return

case 'text.done':
  if (state.streamed.has(event.messageId)) { endInline(state); return }  // 已流过，只收尾
  console.log(`${prefix}${event.text}`)                                  // 没流过，整段打印
  return
```

**这个 `RenderState` 就是将来 React 组件 state 的原型**：
那里是 `useState` 记住"正在流式的消息 id"，逻辑一模一样。

---

## 7. 为什么帧不占 `seq`

这是阶段 0 定下的设计，阶段 2 得到了验证：

```
一次普通的回答：
  事件（有 seq）:  turn.start(1), step.start(2), text.done(3), step.end(4), turn.end(5)
  帧  （无 seq）:  text.delta × N
```

`N` 可能是几十上百。如果帧也占号，`seq` 就会出现几百个"缺口"，
而"补发 seq > 42"这句话就变得含糊。

现在的好处是：**加了流式之后，不变量 1 一字没改**（seq 依然稠密）。
有一条测试专门验证这点。

---

## 8. 测试加了什么

| 测试 | 验证什么 |
|---|---|
| `text.delta` 拼接 == `text.done.text` | 不变量 10 |
| `thinking.delta` 拼接 == `thinking.done.text` | 同上，思考路径 |
| 帧不占 `seq`，事件 `seq` 依然稠密 | 不变量 1 在流式下仍成立 |
| 空思考内容不产生 `thinking.done` | §3.3 那个空值坑 |
| `args.delta` 碎片拼接后才等于完整参数 | 协议 §3.4 那条硬约定 |
| 只有 `complete()` 的客户端仍能跑 | 优雅降级 |

**假模型也要实现流式** —— 否则测试只覆盖了回退路径，而流式才是这一阶段要验的东西。
`ScriptedLlm.stream()` 刻意模仿真实帧的怪癖：id/name 只在首帧、参数按 4 个字符一切。

---

## 9. 现在的能力边界

**能做的**：边收边显示、碎片化工具参数、流式下取消、非流式回退。

**还不能做的**：

| 不能 | 阶段 |
|---|---|
| 断线重连（`turn.resume` 补快照） | 4 |
| 服务端对模型请求自动重试（`llm.retry` 类型已定） | 2 的尾巴 / 3 |
| 网页界面（CLI 的 render 就是它的骨架） | 3 之后 |

---

## 10. 下一步（阶段 3）

按计划是**工具集扩展**：加 `grep` / `findSymbol` / `listDir`，并处理
"工具结果太大"的问题（截断、溢出到文件、清理旧结果）。

到那时候你会发现：`readFile` 里那套"路径围栏 + 参数校验 + 输出上限"的写法
可以直接复制到每一个新工具上 —— 这就是先做一个完整工具的价值。
