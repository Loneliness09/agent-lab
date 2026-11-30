# agent-lab —— 从零搭一个自己的 agent 前端

## 目标

从零实现一个能用的 agent：Node 后端（agent loop + 工具执行 + 会话日志）
+ React 前端（纯展示）+ CLI。

**差异化功能**：源码学习搭档 —— 在 DSH 的源码和设计文档里检索，
回答"这个机制怎么实现的"，并把答案沉淀成带 mermaid 图的笔记。

## 当前状态

**阶段 2 完成：流式输出的最小 agent。** 约 5300 行 TypeScript，零运行时依赖
（TypeScript 只用于类型检查）。

```powershell
cd agent-lab
Copy-Item .env.example .env      # 然后填 DEEPSEEK_API_KEY
npm install                      # 只装 TypeScript

npm run cli -- "读一下 src/loop.ts 前 60 行，说明它在干什么"
npm run check                    # 类型检查 + 71 条测试
```

已经能做的：

- **agent 循环**：多轮对话、工具调用、结果回填、步数上限、取消、错误兜底
- **流式输出**：思考与正文边收边显示；工具参数按碎片接收、拼装后才解析
- **一个工具** `readFile`：路径围栏、参数校验、行号翻页、字节截断、二进制拒绝
- **完整事件流**：可重放（投影确定性有测试保证），为断线续传打底

下一个里程碑是阶段 3：工具集扩展 + 工具结果截断/溢出。

## 文档

| 文档 | 内容 |
|---|---|
| [`docs/00-industry-research.md`](docs/00-industry-research.md) | 2026 年 agent 实现方式调研，以及它如何修正了原计划 |
| [`docs/01-protocol.md`](docs/01-protocol.md) | **协议契约**：三层数据模型、事件全表、15 条不变量 |
| [`docs/01-protocol-review.md`](docs/01-protocol-review.md) | 另一个会话对协议 v1 的评审（6 条 P0 + 9 条 P1） |
| [`docs/02-stage1-dev-guide.md`](docs/02-stage1-dev-guide.md) | **阶段 1 开发文档**：五个核心概念、逐文件精读、四个真实踩坑 |
| [`docs/03-stage2-streaming.md`](docs/03-stage2-streaming.md) | **阶段 2 开发文档**：SSE 切帧、碎片化工具参数、优雅降级 |

每个代码目录下还有一份 `README.md`，记录**这个目录的设计决策和演化历程**
（为什么长成这样、改过什么、踩过什么坑、还没做什么）：

| 目录 | 记了什么 |
|---|---|
| [`src/`](src/README.md) | 四层结构、三个贯穿全局的决定、演化时间线 |
| [`src/protocol/`](src/protocol/README.md) | 为什么数据分三层、`seq` 的域之争、投影的边界 |
| [`src/store/`](src/store/README.md) | 为什么先定接口、不可变日志、阶段 4 怎么换实现 |
| [`src/tools/`](src/tools/README.md) | 手工校验、路径围栏、strict schema 取舍 |
| [`test/`](test/README.md) | 假模型 vs 真 API、不变量对照、运行方式的坑 |
| [`scripts/`](scripts/README.md) | 诊断脚本、SSE 探针、排查流程 |

## 参考源码

本项目要检索的源码在**工作区根目录**（不进任何仓库，184 MB，可再生）。
路径相对本文件（`agent-lab/README.md`）：

```
../reference/deepseek-harness/   GitHub 克隆：真 TS 源码 + 4207 篇设计文档
../reference/dsh-packages/       本机 app.asar 解出：编译后 JS
```

准备它们（复用项目一的脚本，它就是为这件事写的）：

```powershell
cd ../dsh-cordis-starter/dsh-starter
npm run fetch-source
# GitHub 直连不通时加代理：
# node scripts/fetch-source.mjs --proxy http://127.0.0.1:7897
```

## 技术选型（已定）

| 项 | 选择 | 理由 |
|---|---|---|
| 语言 | **纯 TypeScript** | 一份数据模型，不用前后端各写一遍 |
| 模型 | **只用 `deepseek-flash`** | 1M 上下文、384K 输出、价格低；不引入模型路由 |
| 前端 | **React + Vite** | 直接上，不折腾原生 HTML 过渡 |
| 后端 HTTP | 原生 `node:http` | SSE 就是几个 header + `res.write`，用框架反而看不清 |
| 存储 | JSONL 文件 | 先不上数据库 |
| 框架 | **不用 Cordis** | 先手写裸循环看清机制，撞墙后再考虑引入 |

## 六个阶段（计划）

| 阶段 | 内容 |
|---|---|
| 0 | 协议定义（SSE 事件流 + 数据结构） |
| 1 | 最小循环 + 1 个工具（`strict` 模式） |
| 2 | 流式（含碎片化 tool_call 累积） |
| 3 | 工具集 + 并行 + 结果截断 + tool-result clearing |
| 4 | 事件日志持久化（压缩作为事件追加） |
| 5 | 上下文工程（compaction / clearing / memory + 系统提醒） |
| 6 | 取消 + 审批 + 并发 |

详见调研文档第 6 节。
