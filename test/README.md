# `test/` —— 开发历程与测试策略

> 这个目录的设计原则：**测试名就是需求**。
> 读 `describe` 标题就能知道系统承诺了什么，不用读断言。

---

## 职责

把协议文档 [`docs/01-protocol.md`](../docs/01-protocol.md) §10.3 里的
**15 条不变量**变成可执行的断言。

阶段 1 覆盖 1-9（10-15 需要落盘和取消，属于后面的阶段）。

---

## 文件分工

| 文件 | 内容 | 依赖真 API 吗 |
|---|---|---|
| `helpers.ts` | 造会话、收事件、临时工作区、造工具 | 否 |
| `loop.test.ts` | 不变量 1-9 的主体 | 否（用假模型） |
| `read-file.test.ts` | 工具的安全边界与参数校验 | 否 |
| `api.test.ts` | 外部契约（不变量 8 服务端行为、9 的 schema 接受度） | **是** |

---

## 关键决策

### 决策 1：主力用假模型，真 API 只测"外部契约"

`ScriptedLlm`（在 [`../src/llm.ts`](../src/llm.ts)）按剧本一步步返回。好处：

- **确定性**：同样的剧本永远同样结果
- **免费**：不烧 token
- **能造难复现的情况**：模型给坏 JSON、一次调三个工具、直接报错

而真 API 只用来验证**我们自己说不算数**的东西：

| 只有真 API 能证明的 | 在哪 |
|---|---|
| `reasoning_content` 回传后服务端返回 200（不是 400） | `api.test.ts` |
| `strict` 模式接受我们的 schema | `api.test.ts` |
| `usage` 字段的真名与结构 | `api.test.ts` |

### 决策 2：没配 key 时自动跳过，而不是失败

```ts
const skipReason = hasKey ? false : '没有 DEEPSEEK_API_KEY'
test('...', { skip: skipReason }, async () => { ... })
```

**为什么**：如果没 key 就报红，那"测试跑不过"会变成噪音，
人就学会忽略红色了。测试的颜色必须始终有意义。

### 决策 3：`ScriptedLlm` 会记录请求

```ts
readonly requests: LlmRequest[] = []
```

这不只是调试方便 —— **不变量 8（reasoning_content 回传）只能这样测**：
结果对不对看不出来，必须断言"第二次请求里确实带了那个字段"。

### 决策 4：临时工作区隔离

`makeTempWorkspace()` 用 `mkdtemp` 造临时目录，而不是拿项目目录当工作区。

**为什么**：工具测试会涉及"越界访问"。如果拿真实项目当工作区，
一个路径围栏的 bug 就可能读到不该读的文件。临时目录隔离得更彻底。

### 决策 5：测试要"跑得出边界"

这是踩过一次才明白的。

「截断中文不产生乱码」那条测试，第一版数据是 400 行短句 ≈ 7 KB，
而截断阈值是 24 KB —— **根本没触发截断**，测试绿着但什么也没验证。
把每行改成 100 个中文（≈ 120 KB）之后才真正跑到截断路径，立刻暴露了乱码 bug。

**写测试时问自己：我这个数据，真的会走到那条分支吗？**

---

## 不变量 ↔ 测试对照

| # | 不变量 | 测试位置 |
|---|---|---|
| 1 | `seq` 从 1 开始、递增、无空洞 | `loop.test.ts` › 不变量 1 |
| 2 | 每个 `turn.start` 必有 `turn.end` | `loop.test.ts` › 不变量 2 |
| 3 | 每个 `tool.call.start` 必有终态 | `loop.test.ts` › 不变量 3 |
| 4 | `step.index` 连续 + start/end 配对 | `loop.test.ts` › 不变量 4 |
| 5 | `step.end` 在所有工具结果之后 | `loop.test.ts` › 不变量 5 |
| 6 | `role:'tool'` 的 callId 能对上 | `loop.test.ts` › 不变量 6 |
| 7 | `args` 只在 `tool.call.ready` 出现 | `loop.test.ts` › 不变量 7 |
| 8 | `reasoning_content` 回传 | `loop.test.ts`（发送侧）+ `api.test.ts`（服务端） |
| 9 | `args` ↔ `arguments` 往返 | `loop.test.ts` › 不变量 9 |
| — | 投影确定性 | `loop.test.ts` › 投影确定性 |
| — | 请求组装不含草稿 | `loop.test.ts` › 请求组装 |

---

## 演化记录

### 2026-11-29 16:45 · 初版

46 条测试。写的时候刻意让每个 `describe` 标题就是一条不变量，
这样测试文件本身可以作为"系统承诺清单"来读。

### 2026-11-29 16:45 · 加「坏 JSON 回填」测试

来自协议评审的验收要求：
喂一个参数是 `{"path": ` 的假 tool_call，断言**下一次请求**里
`arguments` 仍然是那个原始字符串（不能被重新序列化成 `{}`）。

这条只有 `ScriptedLlm` 能测 —— 真 API 不可能稳定复现"模型输出坏 JSON"。

### 2026-11-29 16:53 · 加 3 条「请求组装」回归测试

起因是那个 400：把空的 assistant 草稿发给了模型。三条断言：

1. 第一次请求里**不能出现任何** assistant 消息
2. 第二次请求里只有上一步那条（带 `reasoning_content` 和 `tool_calls`）
3. 任意一次的 assistant 消息都必须**有正文或有工具调用**

第 3 条是通用形式 —— 将来如果又有人往请求里塞了别的空消息，它会先报警。

### 2026-11-29 16:53 · 真 API 测试首次跑通

配好 key 之后，4 条真 API 测试从"跳过"变成"通过"，总数 66、跳过 0。
这标志着不变量 8 和 9 两条腿都站住了：

- 发送侧：假模型断言"我们确实发了"
- 服务端：真 API 断言"对方确实收了"

### 2026-11-30 · 阶段 2：加流式相关的 5 条

不变量 10（delta 拼接 == done 文本）现在可以测了，因为假模型也实现了 `stream()`。

**假模型必须实现流式**，否则测试只覆盖了非流式回退路径，
而流式才是这一阶段要验的东西。

新增：
- `text.delta` 拼接 == `text.done.text`
- `thinking.delta` 拼接 == `thinking.done.text`
- 帧不占 `seq`，事件的 `seq` 依然稠密
- 空思考内容不产生 `thinking.done`（真实 API 首帧常带空串）
- `args.delta` 碎片拼接后才等于完整参数（替换掉阶段 1 那条"没有 delta"的断言）
- 只有 `complete()` 的客户端仍能跑（优雅降级）

总数 66 → 71。

---

## 运行方式的坑

正常的写法是 `node --test test/`，但在受限环境（比如沙箱）里会报：

```
spawn EPERM
```

因为 Node 的测试运行器默认给**每个测试文件**开一个子进程，而创建子进程被拒绝。

解决办法是让所有测试跑在同一个进程里：

```
--experimental-test-isolation=none
```

**副作用：只能显式列文件，不能给目录**（给目录会被当成模块导入，报
`ERR_UNSUPPORTED_DIR_IMPORT`）。所以 `package.json` 里的 `test` 脚本是：

```
node --experimental-strip-types --test --experimental-test-isolation=none \
  test/loop.test.ts test/read-file.test.ts test/api.test.ts
```

**加了新测试文件要手动加进这行。** 这是这个 workaround 的代价。

---

## 写新测试的套路

1. 先从协议里找一条不变量，或从这次改动里提炼一条"必须永远成立"的性质
2. `describe` 标题就直接写这条性质（读者只看标题就该懂）
3. 用 `makeSession(剧本, {tools})` 造场景，`collect()` 收事件，`pick()` 筛类型
4. 断言尽量具体：不要 `assert.ok(events.length > 0)`，要 `assert.equal(...)`
5. 想清楚"这个数据真的会走到那条分支吗"

---

## 未完成

| 缺什么 | 阶段 |
|---|---|
| 不变量 11-14（日志、重连、边界、投影缓存）| 4 |
| 不变量 15（取消后无新事件）| 6 |
| 工具结果溢出的测试 | 3 |
