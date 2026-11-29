# agent-lab —— 从零搭一个自己的 agent 前端

**独立项目。** 和同一个工作区里的 `dsh-starter`（TypeScript + Cordis + DSH 插件入门）
没有代码依赖关系，只是共用一份参考源码。

## 目标

从零实现一个能用的 agent：Node 后端（agent loop + 工具执行 + 会话日志）
+ React 前端（纯展示）+ CLI。

**差异化功能**：源码学习搭档 —— 在 DSH 的源码和设计文档里检索，
回答"这个机制怎么实现的"，并把答案沉淀成带 mermaid 图的笔记。

## 当前状态

**设计阶段，还没有实现代码。** 已完成：

- [`docs/00-industry-research.md`](docs/00-industry-research.md) ——
  2026 年 agent 实现方式调研（上下文工程三原语、grep vs 向量检索的实证、
  DeepSeek API 现状、对标 DSH 实现、修正后的六阶段计划）
- [`docs/01-protocol.md`](docs/01-protocol.md) —— **阶段 0 的协议定义**：
  Message 与 Event 两套数据模型、事件类型全表、一次 turn 的完整时序、
  状态机、HTTP 接口、SSE 断线续传、11 条可测的不变量
- [`docs/01-protocol-review.md`](docs/01-protocol-review.md) ——
  **协议评审**：6 条必须先修的硬问题（thinking 回传、step 边界、`seq` 域、
  事件真相、取消终态、坏 JSON 回放）、9 条规格补齐、3 个待拍板决定

下一步：先确认评审里的 3 个决定、改完 6 条 P0，再进入阶段 1：
最小循环 + 1 个工具 + CLI（**先不碰前端**）。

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
