/**
 * ═══════════════════════════════════════════════════════════════════════════
 * 工具层 ①：工具的统一契约
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * 一个「工具」对模型来说就是一段 JSON Schema 描述 + 一个名字；
 * 对我们的代码来说就是一个能执行的对象。
 *
 * ── 这里最重要的一个认知 ──────────────────────────────────────────────────
 *
 * **模型不会执行任何东西。** 它只是输出一段「我想调 readFile，参数是 {...}」
 * 的文本。真正的执行是我们做的，结果也是我们塞回对话历史里的。
 *
 * 所以「工具调用」这条链路上，我们负责四件事：
 *   ① 把工具的 schema 告诉模型（让模型知道有哪些工具、参数长什么样）
 *   ② 收到模型请求后**校验参数**（模型可能胡说八道）
 *   ③ 执行，并且**不让它把进程搞坏**（路径围栏、超时、截断）
 *   ④ 把结果包装成模型能读懂的文本塞回去
 *
 * ── 另一个认知：TypeScript 的类型在运行期不存在 ───────────────────────────
 *
 * 你写 `execute(args: ReadFileArgs)`，编译器会帮你检查**你自己**的代码。
 * 但模型传进来的东西是外部输入，运行期它就是一段 JSON ——
 * 类型注解早被擦掉了，没有任何校验作用。
 *
 * 这和 Python/Java 不同：Java 有反射可以做运行时类型检查，
 * Python 有 isinstance。TS 编译完就是 JS，什么都没有。
 *
 * 结论：**外部输入必须手工校验**。见 read-file.ts 里的 parseReadFileArgs。
 */

import type { ProtocolError } from '../protocol/events.ts'

/** JSON Schema 的最小可用类型（够表达工具的 parameters 就行）。 */
export type JsonSchema = Record<string, unknown>

/** 工具执行时能拿到的上下文。 */
export interface ToolContext {
  /**
   * 允许访问的根目录。工具**必须**把路径限制在它下面 ——
   * 这是本项目的第一道安全边界（协议里说的"路径围栏"）。
   */
  workspaceRoot: string
  /** 取消信号。工具应当定期检查它，否则取消后它还会跑完。 */
  signal?: AbortSignal
}

/**
 * 工具执行的结果。
 *
 * ⚠️ `content` 是**模型将看到的文本**。如果要截断，就在这里截断 ——
 * 不要事后再截，否则「日志里记的」和「模型当时看到的」会不一致。
 */
export interface ToolOutcome {
  ok: boolean
  content: string
  /** 内容是否被截断过（事件里会带上，UI 可以提示） */
  truncated?: boolean
  /** ok === false 时说明原因 */
  error?: ProtocolError
}

/** 一个工具的定义。 */
export interface ToolDefinition {
  /** 模型看到的名字。用 camelCase（和官方的 read_file 风格不同，保持一致即可）。 */
  name: string
  /** 给模型看的说明。写得好不好直接决定模型用得对不对。 */
  description: string
  /** 参数的 JSON Schema。开了 strict 模式后必须是"所有字段都 required + 禁止额外字段"。 */
  parameters: JsonSchema
  /**
   * 这个工具能否和同一 step 内的其它工具**并行**执行。
   *
   * 只读工具（读文件、搜索）通常是 true；
   * 有副作用的工具（写文件、执行命令）通常是 false。
   *
   * ⚠️ 保守一点：标错成 true 比标错成 false 危险得多。
   */
  parallelSafe: boolean
  /** 真正执行。抛异常也可以 —— 循环会兜住并转成 tool.result{ok:false}。 */
  execute(args: unknown, ctx: ToolContext): Promise<ToolOutcome>
}

/** 线格式里的工具描述（Chat Completions 的 tools 字段）。 */
export interface WireToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: JsonSchema
    /** 仅 /beta 端点支持。开了之后服务端会强制模型输出符合 schema。 */
    strict?: boolean
  }
}

/**
 * 把内部工具定义转成线格式。
 *
 * `strict` 参数就是那个「用 /beta 端点、让服务端强制校验参数」的开关。
 * 开了之后有一串约束（见 read-file.ts 的 schema 注释），
 * 但换来的是「模型给的参数一定是合法 JSON 且符合 schema」——
 * 省掉一大类排查。
 */
export function toWireTool(tool: ToolDefinition, strict: boolean): WireToolDefinition {
  const wire: WireToolDefinition = {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }
  if (strict) wire.function.strict = true
  return wire
}

/** 用一个简短的指纹标识当前工具集，写进 turn.start.config。 */
export function toolsetVersion(tools: ToolDefinition[]): string {
  // 只取名字并排序：参数的改动很少见，而名字集合变了通常意味着行为变了。
  // 真需要更严格的话可以算 hash，但那是阶段 3 的事。
  return [...tools.map((t) => t.name)].sort().join('+')
}
