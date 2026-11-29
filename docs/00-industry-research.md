# 行业调研：2026 年的 agent 是怎么实现的

> 调研时间：2026-11-28。目的：为"源码学习搭档"项目（纯 TS、浏览器 + CLI、DeepSeek API）定架构。
> **可信度分级**：`[V]` 已验证（读到一手文档/论文），`[S]` 二手（搜索摘要），`[I]` 我的推断。

---

## 0. 一句话结论

**2024-2025 年大家还在讨论「怎么做 agent loop」；2026 年 loop 已经是常识，真正的竞争点在
「上下文工程」和「可靠性」。** 我们原计划里把上下文工程压成一个阶段，这是错的——它其实是
三个独立机制，且其中一个应该提前到很早。

---

## 1. 已经稳定、不需要再讨论的共识

这些是 2026 年的"行业常识"，不必再犹豫：

| 结论 | 说明 |
|---|---|
| **模型不执行工具** | 模型只"请求"调用，执行、校验、结果回填都是客户端的事 |
| **单循环 + 工具** | `while (有 tool_call) { 执行; 回填 }` 是绝对主流，图/多智能体是特例 |
| **流式是默认** | 不流式的 agent 在 2026 年已经算缺陷 |
| **工具 schema 用 JSON Schema** | 三家 API 形态（Chat Completions / Responses / Anthropic）本质相同 |
| **会话必须可持久化** | 否则断线就丢，长任务无法续 |
| **系统提示词 + 历史 + 工具结果是三块独立预算** | 混着算 token 会导致后期完全失控 |

---

## 2. 2026 年的新变化

### 2.1 上下文工程成为独立学科 `[V]`

Anthropic 的官方定位很明确：上下文是**有限且边际收益递减**的资源，
核心纪律是"找到最小的高信号 token 集合"。这不是"压缩一下历史"，而是一套设计方法。

**关键实证：context rot** `[V]`
（[Chroma 研究](https://research.trychroma.com/context-rot)）——
随着上下文 token 数增加，模型**准确召回**信息的能力**下降**。
也就是说：**在撞到硬上限之前，你的 agent 已经在变笨了。**

这条对我们意义重大：压缩不是为了"装得下"，是为了**保持质量**。
所以压缩应该在**远未到上限时**就开始考虑。

### 2.2 三种上下文管理原语，不是一种 `[V]`

这是这次调研最有价值的发现。Anthropic 把它拆成三个正交的机制
（[Cookbook: memory, compaction, and tool clearing](https://platform.claude.com/cookbook/tool-use-context-engineering-context-engineering-tools)）：

| 原语 | 作用范围 | 做什么 | 什么时候用 |
|---|---|---|---|
| **Compaction**（压缩） | **整个 transcript** | 把历史摘要成一份高保真总结，然后"重新开始" | 对话很长、整体在膨胀 |
| **Tool-result clearing**（工具结果清理） | **transcript 的一个子集** | 把旧的 `tool_result` 载荷换成占位符，**保留调用记录** | 上下文被大工具结果占据 |
| **Memory**（记忆/笔记） | **窗口之外** | agent 主动写文件，之后读回来 | 跨会话要保持知识 |

**三者的关键区别**：

- Compaction 是**有损**的，丢什么很难判断（"适度压缩会丢掉重要性稍后才显现的信息"）
- Tool-result clearing 几乎**无损**——因为数据是**可重新获取**的（文件可以再读、API 可以再调），
  而且保留了 `tool_use` 记录，模型知道自己调过。**这是最安全、最轻的省空间手段。**
- Memory 不省空间，它**跨会话**。

> **对我们的修正**：原计划只有一个"compaction（阶段 5）"。实际上
> **tool-result clearing 应该在阶段 3（有工具的那一刻）就做**，
> compaction 留到阶段 5，memory 正好是 T2 的核心功能（沉淀学习笔记）。

Claude Code 在生产里同时用 compaction + 两套记忆系统 `[V]`。

### 2.3 延迟工具加载（deferred tool loading）与它的反例 `[V]` `[S]`

工具很多时，把工具 schema 全部塞进 prompt 会撑爆上下文、干扰选择。
2026 的做法是"**先只给名字，模型搜索后再加载**"（也叫 tool search）。

**但有一个已发表的反例** `[S]`：**cold-start tool blindness**
（[2026-08-03 的论文讨论](https://huggingface.co/datasets/thaki-AI/daily-paper-2026-08-03-deferred-tool-schema-discovery-cost)）——
如果模型只能用**提示词里已有的词汇**去搜工具，而目标工具的名字/描述与提示词毫无词汇重叠，
它就**永远找不到那个工具**。

> **对我们的修正**：我们的"源码学习搭档"大概 6-8 个工具，**完全不需要**延迟加载。
> 但如果以后接入 MCP（工具会爆炸到几十上百个），这就是必须解决的问题，
> 而且要注意 cold-start blindness——搜索工具的 description 里得有一份"工具目录"。

### 2.4 系统提醒：对抗"指令淡出" `[S]`

长会话中，**系统提示词里的行为约束会随轮次增加而"淡出"**——模型越来越不听开头的话。
2026 的做法是**事件驱动的系统提醒**：在对话中间重新注入关键约束
（如 pydantic-ai 的 `SystemReminders`——
[PR #181](https://github.com/pydantic/pydantic-ai-harness/pull/181)）。
OPENDEV 论文也把这一点列为独立设计（[arXiv:2603.05344](https://arxiv.org/abs/2603.05344v2)）。

> **对我们的修正**：这是原计划**完全没有的机制**。至少要在阶段 5 加一个
> "每 N 个 step 或每次压缩后，重新注入核心约束"的机制。

### 2.5 事件溯源会话（event-sourced sessions）`[V]`

DSH 自己的设计文档（**公开在 GitHub 上**）写得很清楚：

> "A `Session` is an append-only log of typed `SessionEvent`s — the single source of truth."
> "Persistence stays a plugin concern."
> "The event vocabulary is merge-extensible (plugins add e.g. compaction events)."
> "Derivation cost grows with log length — **compaction is the intended mitigation, not log mutation**. "
>
> — [`2026-06-11-event-sourced-sessions.md`](https://github.com/deepseek-ai/deepseek-harness/blob/0c708cb10dd7d37bb959b2c25fc583fbf090652e/.agents/notes/implemented/architecture/2026-06-11-event-sourced-sessions.md)

关键洞察：**日志只追加，永不修改**。压缩不是"改写历史"，而是**追加一条压缩事件**。
这样回放永远是确定性的，而且旧日志仍然完整。

> **对我们的修正**：确认原计划的"append-only JSONL"是对的，但要补两点：
> ① 压缩也作为**事件**追加，不改旧事件
> ② 派生（projection）成本随日志增长 → 需要 projection 缓存

### 2.6 PTC（程序化工具调用）：代码即编排 `[V]` `[S]`

让模型**写代码**去调工具，而不是逐个 JSON 调用。一次 `run_code` 里可以串/并多个工具、
做循环、做过滤。好处：

- 大量中间结果**不进上下文**（只在程序内部流转）
- 一次模型往返完成多步编排

2026 年已有专门研究（[I-PTC](https://sinoxiv.napstic.cn/article/26444126)：带状态、可修正 API）。
DSH 也有 `dsh-ptc-runtime` / `dsh-workflow-ptc`。

**代价**：模型生成的代码变成**不可信输入** → **这时才真正需要硬沙箱**。

> **对我们的修正**：PTC 放最后（进阶），但要提前知道：
> **它是"硬沙箱"的唯一正当理由**。在那之前，路径围栏 + 审批就够。

### 2.7 双 agent 与工作负载路由 `[S]`

OPENDEV 论文的架构点（`[S]`，来自摘要）：
- 规划 / 执行分离的双 agent
- 按工作负载路由到不同模型
- 自适应压缩：**逐步减少较旧的观察**（不是一刀切摘要）
- 自动记忆系统：跨会话累积项目知识
- 事件驱动的系统提醒

> **对我们的修正**：双 agent 先不做（复杂度高、收益在后段）。
> 但模型路由是各家都在做的一件事 —— **不过本项目不采纳**：
> 用户决定只用 `deepseek-flash`（1M 上下文、384K 输出、单价低），
> 因此不引入路由层，`TurnConfig` 里 `model` 字段保留但恒为 `deepseek-flash`。
> 这条作废记录留着，是为了说明"行业常见做法"和"本项目选择"不是一回事。

---

## 3. 检索：grep vs embedding —— 直接决定我们不做 RAG `[V]`

这是对我们项目**最关键**的一项证据。

论文 *Embeddings vs. Grep: Rethinking the Dense Advantage in Code Search*
（[arXiv:2611.20455](https://arxiv.org/abs/2611.20455)）的结论 `[S]`：

> "Code-search benchmarks show dense encoders well ahead of BM25,
> **yet coding agents do well with `grep`.**"
> "Expanding the query with **LLM-written identifiers (generate-then-grep)**
> helps BM25 **far more than** dense retrieval."

翻译成工程结论：

1. 在**静态 benchmark** 上，向量检索优于关键词检索
2. 但在**真实 agent 场景**里，grep 表现很好
3. 原因是 agent 会**先猜标识符再搜**（generate-then-grep）——它把 LLM 的语义能力
   用在了「生成更好的查询词」上，而不是用 embedding 做语义匹配
4. 而且这个技巧对关键词检索的增益**远大于**对向量检索的增益

> **决策**：源码学习搭档**不做 RAG / 不做向量库**。
> 工具设计成：`grep`（正则/标识符）+ 按包/文件读取 + 符号定位 + 目录结构。
> 需要语义时，**让模型自己把问题改写成标识符再搜** —— 这才是 2026 的做法。

这也顺便砍掉了项目里最贵的一块（embedding 管道、索引更新、增量重建）。

---

## 4. DeepSeek API 现状（2026-11）`[V]`

来源：[Tool Calls 文档](https://api-docs.deepseek.com/guides/tool_calls/)、
[模型与价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing)。

### 4.1 模型

| 模型 | 上下文 | 最大输出 | 思考模式 | 大致价格（每 1M 输入/输出） |
|---|---|---|---|---|
| `deepseek-flash` | 1M | 384K | 支持 | 约 $0.12 / $0.48 |
| `deepseek-v4-pro` | 1M | 384K | 默认开启，可切 | 约 $0.44–1.74 / $0.87–3.48 |

> ⚠️ 价格来自多个第三方来源，**互相不一致**（有促销价和标准价）。
> 以[官网价格页](https://api-docs.deepseek.com/zh-cn/quick_start/pricing)为准。
> 缓存命中的输入价格低一个数量级（flash 约 ¥0.02/1M）。`[S]`

### 4.2 三种 API 形态

| 能力 | Anthropic 形态 | Responses 形态 | **Chat Completions** |
|---|---|---|---|
| 延迟工具加载 `defer_loading` | ✅ | ✅ | ❌ |
| 会话中途加载工具 | ✅ | ✅ | ❌ |
| 思考模式 + 工具调用 | ✅ | ✅ | ✅（V3.2 起） |
| 中途插入 system 消息 | ✅ | ✅ | ✅ |

> **决策**：我们用 **Chat Completions**（最简单、生态最广）。
> 代价是**没有延迟工具加载** —— 但我们工具少，不需要。

### 4.3 `strict` 模式（beta）—— 强烈建议开 `[V]`

`base_url` 换成 `https://api.deepseek.com/beta`，每个 function 加 `strict: true`，
服务端会**强制**模型输出符合你的 JSON Schema。

约束（必须遵守，否则报错）：
- 每个 `object` 的**所有** properties 都必须列进 `required`
- `additionalProperties` 必须 `false`
- 不支持 `minLength` / `maxLength` / `minItems` / `maxItems`
- 支持：`object`/`string`/`number`/`integer`/`boolean`/`array`/`enum`/`anyOf`/`$ref`/`$def`

> **决策**：从阶段 1 就开 `strict`。
> "模型给的参数 JSON 不合法"是新手最常 debug 半小时的问题，`strict` 直接消掉这一类。

### 4.4 上下文缓存（KV cache）`[V]`

DeepSeek 有**前缀缓存**，命中价格低一个数量级。设计含义：

- **prompt 前缀要稳定**：别每轮改写 system prompt 开头
- 工具 schema 变化会**让前缀失效** → 所以动态增删工具是昂贵的
- 这也解释了为什么"延迟加载工具"要设计成"追加在历史后面"而不是"改写开头"

> **决策**：system prompt 分段、顺序固定；工具集在会话开始时确定，中途不改。

---

## 5. 对标 DSH 自己的实现

我们本地有两套可对照的材料（详见第 5 节末尾的「两套源码的分工」）：

- `reference/dsh-packages/` —— 从本机 `app.asar` 解出的 **283 个包**（编译后 JS，`0.2.0-rc.2`）
- `reference/deepseek-harness/` —— 从 GitHub 克隆的**完整仓库**（真 TS 源码 + 设计文档，`0.2.3-alpha.2`）

后者包含 22949 个文件和 **4207 篇设计文档**（`.agents/notes/`，其中 1402 篇有中文版），
按 `archived / implemented / proposed / rejected` 分类。这是一份罕见的
"工业级实现 + 附完整设计理由"的样本——**学"为什么这么设计"比读实现更有价值**。

| 我们计划里的机制 | DSH 对应包 | 我们抄什么 / 简化什么 |
|---|---|---|
| 事件日志 | `dsh-session`、`dsh-session-projection` | 抄"追加式日志 + 派生投影"；简化掉它那套版本迁移 |
| 工具流水线 | `dsh-tools` | 抄五阶段（pre-execute/guard/execute/post-execute/result）的**分层思想**；我们只实现前三个 |
| 工具结果溢出 | `dsh-spill`、`dsh-spill-policy` | 抄"大结果落盘 + 只给模型摘要+路径" |
| 压缩 | `dsh-compaction`、`dsh-compaction-basic` | 抄"压缩是追加事件而非改写历史" |
| 系统提示词 | `dsh-system-prompt` | 抄"分段 + 固定顺序 + 顺序影响缓存" |
| 循环 | `dsh-agent-loop` | 抄 turn/step 的区分；简化掉多 agent 与 preset |
| 权限 | `dsh-user-approval`、`dsh-sandbox-policy` | 抄 allow/deny/ask 三态；**不抄**它的 OS 级沙箱 |
| PTC | `dsh-ptc-runtime` | 最后再看 |

> 提醒：DSH 的沙箱（这一整轮会话里我们和它的 ACL 故障搏斗过）是为"分发给陌生人"设计的。
> **我们不需要那个复杂度。**

### 两套源码的分工

| 位置 | 来源 | 形态 | 版本 | 用途 |
|---|---|---|---|---|
| `reference/dsh-packages/` | 本机 `app.asar` 解出 | 编译后的 JS，283 包 | `0.2.0-rc.2` | **运行时 import**（项目的 node_modules junction 指向这里） |
| `reference/deepseek-harness/` | GitHub 克隆 | **真 TS 源码 + 设计文档**，22949 文件 | `0.2.3-alpha.2` | **阅读**：源码阅读地图、注释、流程图 |

**读代码用克隆，跑代码用 asar 解出的那份**。两者有两个 alpha 版本的差异，
写文档时要标明引用的是哪一份。

克隆里最有价值的三个位置：

- `vendor/cordis/src/` —— Cordis 框架真 TS 源码（比 asar 里那份新）
- `.agents/notes/` —— **4207 篇设计文档**，按 `archived`/`implemented`/`proposed`/`rejected` 分类
- `packages/core/` —— `agent`、`agent-loop`、`session`、`system-prompt`、`tools`、
  `tool-executor-native`、`tool-executor-ptc`

---

## 6. 修正后的阶段计划

原计划 6 个阶段，按调研修正如下（**加粗是变化**）：

| 阶段 | 内容 | 变化 |
|---|---|---|
| 0 | 协议定义（SSE 事件流） | 不变 |
| 1 | 最小循环 + 1 个工具 | **加：`strict` 模式**（模型路由原计划加，**已作废**，见下方备注） |
| 2 | 流式（含碎片化 tool_call 累积） | 不变 |
| 3 | 工具集 + 并行 + **结果截断** | **加：tool-result clearing（提前！）** |
| 4 | 会话持久化（事件日志） | **明确：压缩也作为事件追加；加 projection 缓存** |
| 5 | 上下文工程 | **拆成三块：compaction / clearing / memory；加系统提醒机制** |
| 6 | 取消 + 审批 + 并发 | **明确：审批三态 allow/deny/ask** |
| 进阶 | PTC / 子代理 / MCP | **明确：PTC 才需要硬沙箱** |

**新增的两条设计约束**（贯穿全程）：

1. **prompt 前缀稳定**：system prompt 分段、工具集固定、别在开头插入变化内容（省缓存钱）
2. **压缩不等于改写**：所有历史管理都是"追加事件"，原始日志永不修改

---

## 7. 我们的 T2 功能设计（据调研收敛）

"源码学习搭档"的工具集（8 个以内，不需要延迟加载）：

| 工具 | 作用 | 为什么这么设计 |
|---|---|---|
| `list_packages` | 列出 283 个包及一句描述 | 给模型"目录感"，避免盲目探索 |
| `package_readme` | 读某包的 `README.zh.md` | **中文官方文档，最高性价比的信息源** |
| `grep` | 在 reference 里正则搜索 | 主检索手段（见第 3 节） |
| `read_file` | 按行范围读文件 | 配 `offset/limit`，避免一次拉爆 |
| `list_dir` | 看某目录结构 | 源码导航 |
| `find_symbol` | 找 `class X` / `function Y` / `export const Z` 的定义位置 | 省掉多次 grep |
| `note_write` / `note_list` | 写/读学习笔记 | **memory 原语，跨会话累积** |
| `diagram_from_ranges` | 把若干 文件:行号 转成 mermaid 骨架 | 直接服务"要流程图"的需求 |

**刻意不做**：向量检索、代码执行、联网。

---

## 8. 参考

**一手文档 / 论文**

- [Effective context engineering for AI agents — Anthropic](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents)
- [Context engineering: memory, compaction, and tool clearing — Claude Cookbook](https://platform.claude.com/cookbook/tool-use-context-engineering-context-engineering-tools)
- [Building Effective AI Coding Agents for the Terminal (OPENDEV) — arXiv:2603.05344](https://arxiv.org/abs/2603.05344v2)
- [Embeddings vs. Grep: Rethinking the Dense Advantage in Code Search — arXiv:2611.20455](https://arxiv.org/abs/2611.20455)
- [Context Rot — Chroma Research](https://research.trychroma.com/context-rot)
- [DeepSeek API — Tool Calls](https://api-docs.deepseek.com/guides/tool_calls/)
- [DeepSeek API — 模型与价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing)
- [MCP 2026-07-28 spec 说明](https://claude.com/resources/articles/bringing-mcp-2026-07-28-to-claude)
- [DSH 事件溯源会话设计文档（公开）](https://github.com/deepseek-ai/deepseek-harness/blob/0c708cb10dd7d37bb959b2c25fc583fbf090652e/.agents/notes/implemented/architecture/2026-06-11-event-sourced-sessions.md)

**二手 / 讨论**

- [pydantic-ai-harness PR #181 — SystemReminders](https://github.com/pydantic/pydantic-ai-harness/pull/181)
- [Cold-Start Tool Blindness（延迟工具加载的失败模式）](https://huggingface.co/datasets/thaki-AI/daily-paper-2026-08-03-deferred-tool-schema-discovery-cost)
- [I-PTC: Interactive Programmatic Tool Calling](https://sinoxiv.napstic.cn/article/26444126)
- [10 Best Open Source AI Agent Frameworks in 2026](https://geekflare.com/open-source/ai-agent-frameworks/)
