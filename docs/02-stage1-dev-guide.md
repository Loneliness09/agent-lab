# 阶段 1 开发文档：从零到一个能跑的 agent

> 读者假设：你会 Python 或 Java，TypeScript 只是"看得懂但写不熟"。
> 目标：读完你能说清楚「这个 agent 是怎么转起来的」，并且能自己改它。

---

## 0. 这一步做出来了什么

一个**真的能用的 agent**，4700 行代码，零运行时依赖（只用了 TypeScript 做类型检查）。

```
你 ──问题──▶ CLI ──▶ agent 循环 ──▶ DeepSeek API
                        │                │
                        │◀── "我想读 a.ts" ┘
                        │
                        ├──▶ readFile 工具 ──▶ 磁盘
                        │◀── 文件内容 ────────┘
                        │
                        └──▶ 再问一次模型 ──▶ 最终答案 ──▶ CLI ──▶ 你
```

它能做的事：

- 多轮对话，历史自动累积
- 自己决定调工具（目前只有一个：读文件）
- 工具结果回填后继续思考，直到给出答案
- 全程记录成一条**可重放的事件流**
- 出错、取消、超步数都有明确的终态

它**还不能**做的事（后面阶段）：流式输出、网页界面、会话存盘、上下文压缩、审批门。

---

## 1. 跑起来

### 1.1 配 key（一次性）

```powershell
cd O:\DSH\Test\agent-lab
Copy-Item .env.example .env
notepad .env          # 把 DEEPSEEK_API_KEY= 后面填上你的 key
```

⚠️ **不要**把 key 贴进聊天窗口或提交进 git。`.env` 已经在 `.gitignore` 里。

### 1.2 常用命令

```powershell
# 单次问答
npm run cli -- "读一下 src/loop.ts 前 60 行，告诉我它在干什么"

# 交互模式（历史连续累积）
npm run cli -- --repl

# 让它读别的目录（比如 DSH 的源码）
npm run cli -- --root ../reference/deepseek-harness "vendor/cordis 里有哪些文件"

# 关掉思考模式：快、省 token、但难题会差一些
npm run cli -- --no-thinking "1+1 等于几"

# 看事件序号（调试用）
npm run cli -- --verbose "你好"

# 类型检查 + 全部测试
npm run check

# 只跑真 API 测试（需要 key）
npm run test:api
```

> **为什么命令里有个 `--`？**
> `npm run cli -- "参数"` 里那个 `--` 是分隔符：它告诉 npm
> 「后面的东西是给我执行的脚本的，不是给你的」。
> 少了它，npm 会把 `"参数"` 当成自己的选项，参数就丢了。

---

## 2. 先看全景：一次对话的完整旅程

以「读一下 a.txt，说说里面写了什么」为例：

```mermaid
sequenceDiagram
    participant 你
    participant CLI
    participant 循环 as agent 循环(loop.ts)
    participant 模型 as DeepSeek
    participant 工具 as readFile

    你->>CLI: "读一下 a.txt"
    CLI->>循环: send("读一下 a.txt")

    循环->>循环: 事件 turn.start
    循环->>循环: 事件 step.start (index 0)
    循环->>模型: 历史 + 工具清单 + thinking=on
    模型-->>循环: 思考"我得先读文件" + tool_call(readFile)
    循环->>循环: 事件 thinking.done
    循环->>循环: 事件 tool.call.start
    循环->>循环: 事件 tool.call.ready（参数解析完）
    循环->>工具: execute({path:"a.txt", offset:0, limit:400})
    工具-->>循环: "1| 你好世界"
    循环->>循环: 事件 tool.result（完整内容）
    循环->>循环: 事件 step.end (reason=tool_calls)

    循环->>循环: 事件 step.start (index 1)
    循环->>模型: 历史（含刚才的工具结果）
    模型-->>循环: "文件里写的是：你好世界"
    循环->>循环: 事件 text.done
    循环->>循环: 事件 step.end (reason=stop)
    循环->>循环: 事件 turn.end (kind=completed)
    循环-->>CLI: 事件流结束
    CLI-->>你: 打印答案
```

**一眼要看出两件事**：

1. **一个 turn 里有多个 step**。上面这个 turn 有 2 个 step —— 因为模型调了一次工具。
2. **所有状态变化都变成了事件**。CLI 只是把这些事件打印出来而已。

---

## 3. 代码地图：按这个顺序读

| 顺序 | 文件 | 行数 | 读它回答什么问题 |
|---|---|---|---|
| 1 | [`src/protocol/events.ts`](../src/protocol/events.ts) | 441 | 系统里"发生过什么"是怎么被定义的 |
| 2 | [`src/protocol/messages.ts`](../src/protocol/messages.ts) | 414 | 模型看到的对话长什么样、怎么转成 API 格式 |
| 3 | [`src/protocol/projection.ts`](../src/protocol/projection.ts) | 309 | 事件怎么变成对话历史 |
| 4 | [`src/llm.ts`](../src/llm.ts) | 421 | 怎么问模型、怎么处理错误 |
| 5 | [`src/tools/read-file.ts`](../src/tools/read-file.ts) | 488 | 一个工具要考虑多少安全边界 |
| 6 | [`src/loop.ts`](../src/loop.ts) | 662 | **核心**：循环怎么转 |
| 7 | [`src/cli.ts`](../src/cli.ts) | 403 | 事件怎么渲染成人能看的东西 |
| 8 | [`test/loop.test.ts`](../test/loop.test.ts) | 524 | 协议里的承诺怎么变成断言 |

`src/config.ts`、`src/store/memory.ts`、`src/tools/types.ts` 是配角，可以最后补。

> **提示**：下面提到某个函数时，用编辑器的搜索（Ctrl+F / Ctrl+Shift+F）定位。
> 我**故意不写行号** —— 代码一改行号就漂，而函数名不会。

---

## 4. 五个必须先理解的概念

### 4.1 agent loop 是什么：一个 while 循环

剥掉所有包装，它就是：

```python
# 伪代码（Python 风格，你会觉得亲切）
messages = [用户的问题]
while True:
    响应 = 问模型(messages, tools)
    messages.append(响应)
    if not 响应.tool_calls:
        break                      # 模型不再要工具了 → 它给了最终答案
    for 调用 in 响应.tool_calls:
        结果 = 执行工具(调用)
        messages.append(结果)
```

**就这些。** 所有 agent 框架、所有"智能体"产品，内核都是这十几行。

那为什么我们的代码有 662 行？因为要处理循环之外的**工程问题**：

| 那些行在处理什么 | 不处理会怎样 |
|---|---|
| 事件记录（每步都发事件） | 前端没法显示进度、断线没法恢复 |
| 工具参数校验 | 模型给个 `{path: 42}` 就崩了 |
| 路径围栏 | 模型能读你整块硬盘 |
| 内容截断 | 一个大文件直接把上下文顶爆 |
| 取消 | 用户点了停止按钮停不下来 |
| 步数上限 | 模型无限调工具，一直烧钱 |
| usage 统计 | 不知道花了多少钱 |
| 错误分类 | 分不清"该重试"和"key 错了" |

**先记住那个 while，再看这些附加处理，代码就读得懂了。**

### 4.2 turn 和 step：两级时间单位

这是最容易搞混的一对概念。

| | turn（轮次） | step（步骤） |
|---|---|---|
| 是什么 | 用户按下回车到 agent 停下来 | 一次模型请求 + 它请求的工具执行 |
| 用户感知 | 一次交互 | 感知不到（顶多看到"正在思考"） |
| 对应计费 | N 次 | **1 次模型调用** |
| 上限 | 没有 | 有（`maxSteps`，默认 20） |

对应到代码：`runTurn()` 里那个 `for (let index = 0; index < config.maxSteps; index++)` 循环，
**每转一圈就是一个 step**。循环正常退出（模型不再要工具）→ 一个 step。转满 20 圈 → `turn.end.kind = 'budget'`。

> **为什么要分两级**：如果不分，你就没法回答"这一轮到底调了几次模型、花了多少钱"。
> 我们的 usage 记在 `step.end` 上，`turn.end` 里只是累加。

### 4.3 为什么数据分三层

这是设计的核心，也是本项目和"玩具 demo"的分水岭。

| 层 | 是什么 | 有 seq 吗 | 存盘 | 谁看得懂 |
|---|---|---|---|---|
| **Message** | 模型的输入输出，一整条 | 无 | 从事件投影出来 | 模型 |
| **SessionEvent** | 会话状态的变化，一条条 | **有** | ✅ 是真相 | CLI / 网页 / 日志 |
| **StreamFrame** | 传输层碎片（正文增量、心跳） | 无 | ❌ 可丢 | 只给当前连接 |

判定标准只有一句话：

> **去掉它之后，重放日志还能不能得到同样的会话？**
> 能 → StreamFrame。不能 → SessionEvent。

举例：
- `text.delta`（流式的几个字）→ 去掉它，`text.done` 里还有完整正文 → **StreamFrame**
- `tool.result`（工具读了文件）→ 去掉它，就不知道文件读没读过 → **SessionEvent**

**为什么不让 delta 也存下来？** 一个 turn 能产生上千条碎片，日志会膨胀几十倍，
而它们的信息量完全被 `text.done` 覆盖。更要命的是：一旦 delta 也占 `seq`，
日志的 seq 就会出现空洞，断线续传的"从 42 之后补"这句话就有歧义了。

### 4.4 工具调用：模型不执行任何东西

初学者最容易错的一点。真实流程是：

```
你/框架                          模型
────────                         ────
给模型：工具清单（名字+schema）
                                 收到问题，输出：
                                 "我想调 readFile，参数是 {"path":"a.txt"}"
                                 ↑ 这只是**文本**，它什么都没做

你收到这段文本
你校验参数
你执行
你把结果转成一条 role:'tool' 的消息
你再问它一次 ────────────────▶ 它现在才知道文件里写了什么
```

**所以"工具"其实是「你提供给模型的一个 JSON 接口」，执行权始终在你手上。**
这既是能力的来源，也是必须做安全防护（路径围栏、审批）的原因。

### 4.5 TypeScript 的类型在运行期不存在

这条对 Python/Java 背景的人打击最大。

```ts
function readFile(args: { path: string }) {
  return args.path.toLowerCase()   // 编译期没问题
}

readFile({ path: 42 })             // 编译期报错，但如果你用 as 骗过编译器……
// 运行期：TypeError: args.path.toLowerCase is not a function
```

编译之后，`{ path: string }` 这段**完全消失**，代码就是普通 JS。

- Java 有反射，可以 `instanceof` 检查
- Python 有 `isinstance`
- **TypeScript 编译完什么都没有**

而模型传来的参数是**外部输入** —— 所以必须手工校验。
看 [`src/tools/read-file.ts`](../src/tools/read-file.ts) 里的 `parseReadFileArgs`：
逐个字段检查 `typeof`、`Number.isInteger`、边界。这就是为什么它需要几十行。

> 很多 TS 项目会用 `zod` 这类库来做这件事。阶段 1 手写一遍，
> 是为了让你看清"库到底在替你做什么"。

---

## 5. 逐文件精读指引

### 5.1 `protocol/events.ts` —— 定义"发生过什么"

**看什么**：

- `SessionEventPayload` 那个大联合类型：**整个系统能发生的所有事，都在这一张表里**
- `SessionEvent` 是怎么用交叉类型把「上下文」和「载荷」组合起来的
- `SeqAllocator`：为什么 seq 必须集中分配

**跳过**：各字段的注释可以第二遍再看。

**关键理解**：`switch (event.type)` 能自动收窄类型，这叫 discriminated union。
相当于 Java 的 `sealed interface` + `switch` 模式匹配。

### 5.2 `protocol/messages.ts` —— 内部格式 ↔ API 格式

**看什么**：

- `toWireMessages()`：一条内部消息可能变成 0~N 条 API 消息（`role:'tool'` 要拆）
- `argumentsToWireString()`：为什么优先用 `argsRaw`
- `toWireMessages` 里 `role === 'assistant'` 分支那个 ⚠️ 注释：
  **`reasoning_content` 必须回传**，这是 DeepSeek 的硬要求

**这里有个真实的坑**，见 §6.1。

### 5.3 `protocol/projection.ts` —— 事件变成历史

**看什么**：

- `Projector.apply()` 的 switch：每种事件怎么改变对话历史
- `step.start` 为什么要**提前**把 assistant 消息插进数组（因为 tool 消息要排在它后面）
- `tool.call.invalid` 里为什么要**同时**产出一条 tool 消息（API 契约要求）

**关键测试**：`test/loop.test.ts` 里「投影确定性」那条 ——
把事件重新投影一遍，必须得到完全相同的消息数组。这条性质是断线重连、崩溃恢复的基础。

### 5.4 `llm.ts` —— 和模型说话

**看什么**：

- `LlmClient` 接口：为什么要抽这一层（→ 为了能塞假模型）
- `DeepSeekClient.complete()`：请求体怎么拼、响应怎么解析
- `mapHttpError()`：401 和 429 的区别（一个重试有用，一个没用）
- `ScriptedLlm`：**测试能跑起来全靠它**

**跳过**：`safeJson` / `safeText` 这种防御性小函数。

### 5.5 `tools/read-file.ts` —— 一个工具要考虑多少事

**看什么**（按重要性）：

1. `resolveInsideWorkspace()` + `isInside()` —— 路径围栏。**这是安全边界**
2. `parseReadFileArgs()` —— 手工校验，因为类型运行期不存在
3. `sliceLines()` —— 行号、翻页、字节截断、中文不乱码
4. `looksBinary()` —— 别把图片当文本喂给模型

**这一组测试最值得读**：`test/read-file.test.ts` 的「路径围栏」那组，
它穷举了 `../`、`..\\`、`/etc/passwd`、`C:\\Windows\\...` 等逃逸写法。

### 5.6 `loop.ts` —— 核心循环

这是唯一需要**完整通读**的文件。建议分三段读：

1. `send()` + `runTurn()` 的开头：事件怎么发（`record()`）
2. `for` 循环体：请求模型 → 收正文 → 判断要不要工具 → 执行 → step.end
3. `executeTools()` / `runOne()`：并发、超时、异常兜底

**特别注意** `record()` 这个函数：

```ts
private record(payload, ids): SessionEvent {
  const event = stampEvent({ sessionId, seq: this.seq.next(), ...ids }, payload)
  this.store.append(event)      // 先落盘（校验 seq）
  this.projector.apply(event)   // 再投影
  return event
}
```

**为什么顺序不能反**：如果先投影、后落盘，落盘一旦失败，内存里就有了一条日志里没有的事件。
顺序对了，"内存状态"和"日志"永远一致。

### 5.7 `cli.ts` —— 事件怎么渲染

**看什么**：`render()` 函数里的 `switch`。

**为什么现在要看它**：这个 switch 就是将来 React 组件的逻辑骨架 ——
这里 `console.log`，那里 `setState`。现在把分类想清楚，写前端时几乎不用改结构。

注意最后那个 `case` 分组里包含一堆阶段 1 不会出现的事件类型：
那是为了让 TypeScript 帮我们做**穷尽性检查**（漏处理一种事件就编译报错）。

---

## 6. 四个真实踩坑记录

### 6.1 `reasoning_content` 不回传 → API 400

**现象**：第一轮工具调用正常，第二轮请求直接 400。

**原因**：DeepSeek 思考模式**默认开启**。官方文档原话：

> 带 `tools` 参数的请求，所有历史轮次的 `reasoning_content` 都必须完整回传，
> 否则 API 返回 400。

**我最初的想法是错的**：我以为"思考内容是模型的内部过程，不该发给模型看"。
实际上它已经是**请求前缀的一部分** —— 回传它反而命中前缀缓存，
不回传既报错又拿不到缓存优惠。

**代码位置**：`protocol/messages.ts` 的 `toWireMessages`，assistant 分支。

**测试**：`不变量 8（发送侧）` —— 断言第二次请求里 assistant 消息带着 `reasoning_content`。

### 6.2 「读了自己还没写的状态」

**现象**：工具执行时参数永远是 `undefined`，工具返回空内容。

**原因**：我最初这样写：

```ts
// ❌ 错的
const part = findToolCallPartInProjection(messageId, call.id)  // 从投影里找参数
plan(args: part?.args)
```

但 `tool.call.ready` 事件**还没发出去**，投影里那条 part 自然还没有 `args`。
等于"读了自己还没写的状态"。

**正确做法**：参数从**模型响应**里解析，不从投影里读。

```ts
// ✅ 对的
const parsed = parseArguments(call.function.arguments)
```

**教训**：投影是**已经发生的事**的只读视图，不能当作当前 step 的数据源。

### 6.3 按字节截断 → 中文变乱码

**现象**：读一个大的中文文件，末尾出现 `�`。

**原因**：UTF-8 里一个中文占 3 字节。按字节数截断很容易切在第 1 或第 2 个字节上，
解码时就产生替换字符 U+FFFD。

**修法**：截断后把末尾不完整的字符去掉（`trimPartialTail`）。

**顺带一提**：这个 bug 是**测试先发现的** —— 而且是我第一版测试数据太小、
根本没触发截断，修大之后才暴露出来。这就是为什么测试要"跑得出边界"。

### 6.4 把「还没写完的草稿」发给了模型 → 400（最隐蔽的一个）

**现象**：配好 key 后第一次跑 CLI 就 400，报

```
The `reasoning_content` in the thinking mode must be passed back to the API.
```

**这个报错极具误导性。** 它听起来像"历史里的思考内容漏传了"，
但界面上显示 `输入 0 / 输出 0 tokens`、没有任何工具调用 —— 说明是**第一次**请求就挂了，
而第一次请求根本没有 assistant 历史，哪来的 reasoning_content 可漏？

**真正的根因**：把实际发出的请求体打出来一看：

```json
"messages": [
  { "role": "system",    "content": "你是一个帮助用户阅读和理解代码的助手。..." },
  { "role": "user",      "content": "读一下 src/loop.ts 前 60 行" },
  { "role": "assistant", "content": "" }        ← 问题在这
]
```

那条**空的 assistant 消息**是哪来的？

因为 `step.start` 事件一到，投影器就**立刻**插入一条 assistant 消息占位 ——
这是必要的，否则后面工具结果会排到它前面，历史顺序就反了（见 §5.3）。

然后 `runTurn` 里紧接着用 `projector.snapshot()` 构造请求，
就把这条**还没填内容的草稿**一起发出去了。

而思考模式下，每条 assistant 消息都必须带 `reasoning_content`。
这条空的既没正文也没 `reasoning_content` → 400。

**修法**：构造请求时用 `projector.historyForRequest()`，它会把「当前正在构建的那条草稿」排除掉。

```ts
// ❌ 错的：把草稿也发出去
const history = toWireMessageList(this.projector.snapshot())

// ✅ 对的：请求历史 = 已完成的历史 + 本次用户输入
const history = toWireMessageList(this.projector.historyForRequest())
```

**这个坑的教训值得记住**：

> **"已发生的事"和"正在发生的事"是两种状态。**
> 投影器为了 UI 顺序，必须提前为正在发生的事占位；
> 但构造请求时只能看已经发生完的事。

顺带一提，API 的报错信息在这件事上**几乎帮不上忙** ——
它说的是"reasoning_content 没传"，实际问题是"你传了一条不该存在的消息"。
所以调试时**必须把实际请求体打出来**（`AGENT_DEBUG_BODY=1`），不要相信报错的字面意思。

---

## 7. 怎么调试

### 7.1 看事件流

```powershell
npm run cli -- --verbose "读一下 package.json"
```

`--verbose` 会打印每条事件的 seq 和类型。你能看到 turn/step 的完整骨架。

### 7.2 直接打印事件

```powershell
# 在测试或脚本里
const events = []
for await (const output of session.send('问题')) {
  if ('seq' in output) events.push(output)
}
console.log(JSON.stringify(events, null, 2))
```

### 7.3 看实际发出的请求体

400 这类错误光看"哪一步失败"不够，必须看"到底发了什么"：

```powershell
$env:AGENT_DEBUG_BODY='1'
npm run cli -- "你的问题"
```

它会把完整的请求 JSON 打到 stderr。**调试 API 问题时，这比读报错信息有用得多** ——
报错说的是"哪条规则被违反"，请求体才能告诉你"为什么违反"。

### 7.4 隔离变量：`scripts/diagnose.ts`

当 400 的错误信息很笼统时，用诊断脚本逐个变量试：

```powershell
node --experimental-strip-types scripts/diagnose.ts
```

它发一组最小请求（只改一个变量），打印每一条的状态码和服务端原话。
哪一条挂，触发点就是它。

### 7.5 加探针

想看某个函数收到的实际参数？在它开头加一行 `console.error(...)` 就行。
不要用 `console.log` —— `console.error` 走 stderr，不会和正常输出混在一起。

### 7.6 用假模型复现

真 API 花钱又不确定。想复现某个行为，用 `ScriptedLlm`：

```ts
const { session } = makeSession(
  [
    { thinking: '我先看看', toolCalls: [{ name: 'readFile', args: { path: 'a.txt', offset: 0, limit: 10 } }] },
    { content: '读完了' },
  ],
  { tools: [readFileTool] },
)
```

剧本里可以故意给坏 JSON（`argsRaw: '{"path": '`）、调不存在的工具、让模型直接报错。

---

## 8. 测试怎么读

测试名字就是它验证的不变量。看 `test/loop.test.ts` 的 describe 标题，就是一份需求清单：

| 不变量 | 一句话 | 在哪测 |
|---|---|---|
| 1 | seq 从 1 开始、递增、无空洞 | loop.test.ts |
| 2 | 每个 turn 必有终态 | loop.test.ts |
| 3 | 每个工具调用必有结果/错误/取消 | loop.test.ts |
| 4 | step.index 连续 + start/end 配对 | loop.test.ts |
| 5 | step.end 在所有工具结果之后 | loop.test.ts |
| 6 | tool 消息能对上 tool_call | loop.test.ts |
| 7 | 参数只在 ready 出现 | loop.test.ts |
| 8 | reasoning_content 回传 | loop.test.ts（发送侧）+ api.test.ts（真 API） |
| 9 | args ↔ arguments 往返 | loop.test.ts |

**为什么叫"不变量"**：它们是**任何时候都必须成立**的性质，
不是"某个函数返回什么"。用不变量来描述需求，比用"步骤 1、2、3"更能抓住本质。

运行：

```powershell
npm run test          # 全部（没 key 时真 API 那几条自动跳过）
npm run test:api      # 只跑真 API
```

> **测试命令里那个奇怪的 `--experimental-test-isolation=none` 是什么？**
> Node 的测试运行器默认给每个测试文件开一个子进程。但在受限环境里
> 创建子进程会被拒绝（报 `spawn EPERM`），所以改成"所有测试跑在同一个进程里"。
> 副作用：只能显式列文件，不能给目录。

---

## 9. 现在的能力边界

**能做的**：

- 单会话多轮对话
- 一个工具（读文件），带完整安全措施
- 完整事件流（可重放）
- 取消、错误兜底、步数上限
- usage 统计

**明确不能做的**（不是 bug，是没做到这个阶段）：

| 不能 | 原因 | 哪个阶段 |
|---|---|---|
| 流式输出 | 阶段 2 | 2 |
| 网页界面 | 阶段 2 之后 | 2-3 |
| 关掉进程后恢复对话 | 只有内存存储 | 4 |
| 长对话不爆上下文 | 没有压缩 | 5 |
| 审批门（写文件前问你） | 没有 | 6 |
| 搜索代码（grep） | 只有 readFile | 阶段 3 / T2 |
| 写学习笔记 | 没有 | 5 |

---

## 10. 阶段 2 会改什么（预告）

只改三处，其它都不动：

1. **`llm.ts`** 加一个 `stream()`：把 `stream: true` 的 SSE 响应解析成增量
2. **`loop.ts`** 在 `text.done` 之前先发一串 `text.delta`
3. **`cli.ts`** 渲染 delta（同一行内刷新，而不是每次换行）

**为什么这么改就够了**：因为协议里已经预留了 `StreamFrame` 这一层 ——
阶段 1 一条都没发，但类型、判别函数、渲染分支全都写好了。
这就是"先把协议定死"的价值：加流式不用动数据结构。

---

## 11. TypeScript 语法速查（对照 Python / Java）

读代码时遇到不认识的写法，查这里：

| TypeScript | Python / Java 对应 | 说明 |
|---|---|---|
| `type A = B \| C` | Java 的 `sealed interface` | 联合类型，一个值可能是几种之一 |
| `A & B` | 无直接对应 | 交叉类型，同时具备两边的字段 |
| `foo?.bar` | Python 的 `getattr(foo, 'bar', None)` | 空值安全访问 |
| `foo ?? 默认值` | Python 的 `x if x is not None else 默认` | **只对 null/undefined 生效**（`\|\|` 还会把 `0`/`''` 当地假） |
| `as const` | 无 | 让字面量保持精确类型（`'stop'` 而不是 `string`） |
| `import type { X }` | 无 | 只在编译期存在的导入，运行期会被删掉 |
| `readonly X[]` | Java 的 `Collections.unmodifiableList` | 只是类型层面的只读，运行期不强制 |
| `private` / `public` | Java 的访问修饰符 | **只在编译期检查**，运行期没有 |
| `#field` | Python 的 `_field`（但真私有） | 运行期真的私有 |
| `interface` | Java 的 interface | 纯类型，不产生代码 |
| `enum` | Java 的 enum | ⚠️ **本项目禁用** —— 它需要生成代码，类型擦除跑不了 |
| `async *` / `yield` | Python 的 `async def` + `yield` | 异步生成器，可以边算边吐 |
| `for await (const x of it)` | 无直接对应 | 消费异步生成器 |
| `Promise<T>` | Java 的 `CompletableFuture<T>` | 未来会有个 T |
| `structuredClone(x)` | Python 的 `copy.deepcopy` | 深拷贝 |

---

## 12. 一句话总结

**这个项目的关键不是那 660 行的循环，而是三条纪律：**

1. **状态变化必须变成事件** —— 这样才可重放、可恢复、可审计
2. **真相只有一份** —— Message 从事件投影出来，不许另存一份
3. **外部输入必须手工校验** —— 因为类型在运行期不存在

后面五个阶段都只是在这三条上继续加东西，不会推翻它们。
