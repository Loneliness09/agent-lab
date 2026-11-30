# `src/tools/` —— 开发历程与设计决策

> 一个「工具」对模型来说是一段 JSON Schema，对我们的代码来说是一个能执行的对象。
> 这里记的是**这两者之间的所有防御性工作**。

---

## 职责

| 文件 | 内容 |
|---|---|
| `types.ts` | 工具契约：`ToolDefinition`、`ToolContext`、`ToolOutcome`、线格式转换 |
| `read-file.ts` | 第一个具体工具，也是安全边界的样板 |

---

## 一个必须先建立的认知：模型不执行任何东西

初学者最容易错的地方。真实流程是：

```
你                               模型
──                               ────
给模型：工具清单（名字 + schema）
                                 输出文本："我想调 readFile，参数 {path:'a.txt'}"
                                 ↑ 它什么都没做，这只是**文本**

你收到这段文本
你校验参数                        ← 模型可能给 {path: 42}
你执行                            ← 可能越界读盘、可能读 50MB
你把结果转成 role:'tool' 的消息
你再问它一次 ──────────────────▶ 它现在才知道文件里写了什么
```

**所以"工具"本质是「你提供给模型的一个 JSON 接口」，执行权始终在你手上。**
这既是能力的来源，也是必须做路径围栏、审批门的原因。

---

## 关键决策

### 决策 1：参数必须手工校验（最重要的一条）

`read-file.ts` 里的 `parseReadFileArgs` 有 40 多行，看起来啰嗦。但它不能省：

```ts
function readFile(args: { path: string }) {
  return args.path.toLowerCase()   // 编译期没问题
}
readFile({ path: 42 })             // 编译期报错……但模型传来的东西编译期根本不存在
```

编译之后类型注解**完全消失**，代码就是普通 JS：

- Java 有反射可以 `instanceof`
- Python 有 `isinstance`
- **TypeScript 编译完什么都没有**

而模型传来的参数是**外部输入**。所以只能逐个字段检查 `typeof`、
`Number.isInteger`、边界。

> 很多项目用 `zod` / `valibot` 做这件事。阶段 1 手写一遍，
> 是为了让你看清"库到底在替你做什么"。以后想换库，你知道它替换的是这 40 行。

### 决策 2：路径围栏用 `relative()` 而不是字符串前缀

直觉写法是 `if (!resolved.startsWith(root)) throw`。有两个漏洞：

1. `root = "C:\work"`，路径 `"C:\work-evil\x"` 也能通过前缀检查
2. 更隐蔽的是**符号链接**：`workspace/link -> C:\Windows`，
   路径 `workspace/link/win.ini` 字符串检查全过，实际读到工作区外

所以 `isInside()` 用 `relative()` 判断（逃出去会得到以 `..` 开头的相对路径），
并且在文件存在时再用 `realpath` 解开链接查第二次。

**这一组测试最值得读**：[`test/read-file.test.ts`](../../test/read-file.test.ts) 的
「路径围栏」那组穷举了 `../`、`..\\`、`/etc/passwd`、`C:\Windows\...` 等写法。
安全测试的特点就是：正常路径跑一次，攻击路径要穷举。

### 决策 3：参数错误不报错，而是回填给模型

`parseReadFileArgs` 失败时返回 `code: 'tool.args'` + `retryable: true`，
而不是抛异常或让 turn 失败。

**为什么**：模型参数写错是**正常情况**，不是故障。把错误信息回填给它，
它通常一次就改对了。让整个 turn 因此失败，用户会觉得"这 agent 太脆"。

同理，`limit` 超过 400 不报错，而是**悄悄夹到上限**并在结果里说明
"还剩 N 行，可用 offset 继续读"—— 模型看到这句就知道该翻页了。

### 决策 4：工具抛异常也要变成 `tool.result{ok:false}`

`loop.ts` 的 `runOne()` 兜住了工具的异常。原因：工具坏了不该让整个 turn 崩，
模型知道"这个工具坏了"之后通常会换个办法。

### 决策 5：`strict` 模式的 schema 约束是硬要求

开了 `strict` 之后（`/beta` 端点），服务端会强制模型输出符合 schema 的参数。
代价是四条约束：

- 每个 object 的**所有** properties 都必须进 `required`（不能有可选字段）
- `additionalProperties` 必须 `false`
- 不支持 `minLength` / `maxLength` / `minItems` / `maxItems`
- 支持 `enum` / `anyOf` / `$ref` / `$def`

所以 `readFile` 的 `offset` 和 `limit` 也被标记为必填 ——
模型想读整个文件就传 `offset: 0, limit: 400`。

**这不是设计缺陷，是取舍**：用"参数多一点"换"参数一定合法"。
省掉的是"模型给了个不是整数的 limit"这一整类排查。

### 决策 6：工具描述按官方 `tool-design.md` 精简过

DSH 的 `references/tool-design.md` 给了 10 条写工具定义的规则。拿它对照我们最初的
`readFile`，有两处违规：

| 规则 | 原来的问题 |
|---|---|
| **Say each fact once** | `limit` 的参数描述写"上限 400"，工具描述里**也**写了"一次最多返回 400 行" |
| **Delete obvious constraints** | 工具描述写"文件更大时请用 offset 分多次读"，但调用结果的 footer 本来就说"还剩 N 行，可用 offset=… 继续读" |

改法：工具描述只说"做什么、返回什么"，参数规则只写在参数上。
**实测 827 → 624 字节（−25%）。**

那条文档里还有一句值得记住的话：**"Measure the change"** ——
改工具描述前后要对比首轮 prompt token。这是个很容易漏掉的工程习惯。

### 决策 7：为什么第一个工具是 `readFile`

因为"源码学习搭档"最基础的手就是读文件。
但更重要的是它**同时暴露了四个必须解决的问题**：

1. 路径围栏（安全）
2. 参数校验（健壮）
3. 大小限制（上下文预算）
4. 二进制拒绝（别把乱码喂给模型）

先做它，等于先把工具的"骨架"立起来。后面加 `grep`、`findSymbol` 都是填空。

---

## 演化记录

### 2026-11-29 16:45 · 初版

`types.ts` + `read-file.ts` 一起写。当时的 `parseReadFileArgs` 就写全了，
没有"先跑通再补校验"——因为模型给错参数是**必然发生**的，不是边界情况。

### 2026-11-29 16:45 · 修「读了自己还没写的状态」

**现象**：工具执行时参数永远是 `undefined`，工具返回空内容。

**根因**：最初在 `loop.ts` 里这样取参数：

```ts
// ❌ 错的
const part = findToolCallPartInProjection(messageId, call.id)
plan(args: part?.args)
```

但 `tool.call.ready` 事件**还没发出去**，投影里那条 part 自然还没有 `args`。

**修法**：参数从**模型响应**里解析，不从投影里读：

```ts
// ✅ 对的
const parsed = parseArguments(call.function.arguments)
```

**教训**：投影是"已发生的事"的只读视图，不能当作当前步骤的数据源。
（同一类错误在协议层又犯了一次，见 [`../protocol/README.md`](../protocol/README.md)。）

### 2026-11-29 16:53 · 修「中文变乱码」

**现象**：读大的中文文件，末尾出现 `�`。

**根因**：UTF-8 里一个中文占 3 字节。按字节数截断很容易切在第 1 或第 2 个字节上，
解码时产生替换字符 U+FFFD。

**修法**：`trimPartialTail()` 去掉末尾不完整的字符。

**顺带一提**：这个 bug 是**测试先发现的**。而且第一版测试数据太小（400 行短句只有 7 KB，
没到 24 KB 的上限），根本没触发截断 —— 把每行改成 100 个中文之后才暴露。
这就是为什么测试要"跑得出边界"。

---

## 加一个新工具的清单

按顺序做，每一步都别跳：

1. **写 schema**：确认 strict 兼容（全必填、`additionalProperties: false`、
   不用 `minLength` 一类）。description 是**给模型看的**，写清楚单位、默认值建议
2. **写参数校验**：不要相信类型注解。逐个字段检查，错误用 `code: 'tool.args'`
3. **想清楚安全边界**：它能碰什么？路径要不要围栏？有没有副作用？
4. **标 `parallelSafe`**：保守一点 —— 标错成 `true` 比标错成 `false` 危险得多
5. **限制输出大小**：内容截断 + 告诉模型怎么翻页
6. **写测试**：正常路径 + 参数校验穷举 + 安全边界穷举
7. **加进 `loop.ts` 的工具数组**：`toolsetVersion()` 会自动变，`turn.start` 里能看出来

---

## 未完成

| 缺什么 | 阶段 |
|---|---|
| `grep` / `findSymbol` / `listDir` 等源码导航工具 | 3 |
| 工具结果溢出到文件（大结果不全进上下文） | 3 |
| 危险工具的审批门 | 6 |
| 工具超时的统一控制（现在只有取消信号） | 6 |
