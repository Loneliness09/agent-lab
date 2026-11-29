/**
 * ═══════════════════════════════════════════════════════════════════════════
 * 协议层 ②：消息模型与线格式转换
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * 这个文件负责「内部表示」和「DeepSeek API 要的格式」之间的双向翻译。
 *
 * ── 为什么要分两套格式 ────────────────────────────────────────────────────
 *
 * 内部用 `parts`（一段段拼起来），因为它能表达「一条消息里既有文字又有工具调用」，
 * 而且将来加图片、加引用不用改结构。
 *
 * 而 API 用的是扁平的 `{content, tool_calls, reasoning_content}`。
 *
 *   内部 Message              线格式 WireMessage
 *   ┌────────────────┐        ┌──────────────────────────┐
 *   │ role           │        │ role                     │
 *   │ parts: [       │  ──▶   │ content: "合并后的文字"   │
 *   │   text         │        │ reasoning_content: "思考" │
 *   │   tool_call    │        │ tool_calls: [...]        │
 *   │   tool_result  │        │ tool_call_id: ...        │
 *   │ ]              │        └──────────────────────────┘
 *   │ thinking       │
 *   └────────────────┘
 *
 * ── 这里有两个坑，都是「静默出错」级别 ──────────────────────────────────
 *
 * 【坑 1】reasoning_content 必须回传
 *
 *   DeepSeek 思考模式默认开启。官方文档明确说：
 *     带 `tools` 参数的请求，所有历史轮次的 `reasoning_content`
 *     都必须完整回传，否则 API 返回 400。
 *
 *   所以「思考内容只在 UI 显示、不发给模型」这个直觉是错的 ——
 *   第一轮工具调用之后的第二次请求就会挂。见 toWireMessage 里的注释。
 *
 * 【坑 2】arguments 是字符串，args 是对象
 *
 *   线格式里 `arguments` 是**JSON 字符串**，内部 `args` 是**对象**。
 *   来回一转，如果不是「深相等」，就会在某个边界上出问题：
 *   比如数字精度、键顺序、或者模型自己输出了非法 JSON。
 *
 *   处理办法：解析成功就存 `args`；解析失败就把原始字符串存进 `argsRaw`，
 *   回传时优先用 `argsRaw`。这样「模型输出过什么，就原样还回去什么」。
 */

import type { ProtocolError } from './events.ts'

// ═══════════════════════════════════════════════════════════════════════════
// 一、内部消息模型（给模型看的那份，由事件投影出来）
// ═══════════════════════════════════════════════════════════════════════════

/** 角色。和 OpenAI / DeepSeek 的四种角色一一对应。 */
export type Role = 'system' | 'user' | 'assistant' | 'tool'

/** 一段纯文字。 */
export interface TextPart {
  type: 'text'
  text: string
}

/**
 * 模型请求调用某个工具。
 *
 * `args` 和 `argsRaw` 二选一（正常情况下只有 `args`）：
 *   · 解析成功 → args 有值，argsRaw 不存在
 *   · 解析失败 → argsRaw 有值，args 不存在
 *
 * 为什么需要 argsRaw：模型偶尔会输出非法 JSON（比如被截断的 `{"path": `）。
 * 这时候我们既不能执行工具，又必须把它**原样**回传给模型 ——
 * 因为下一轮请求里模型自己的 tool_call 必须和它当初输出的完全一致，
 * 模型才认得出「这是我刚才那次失败的调用」，才能自己修正。
 */
export interface ToolCallPart {
  type: 'tool_call'
  /** 等于线格式里的 tool_call.id，也是消息投影时的关联键 */
  id: string
  name: string
  args?: unknown
  argsRaw?: string
}

/**
 * 工具执行结果。
 *
 * ⚠️ `content` 是**模型实际看到的那份文本**，不是原始返回值。
 * 如果阶段 3 加了截断，要在写入事件之前就截断好 —— 否则
 * 「日志里记的」和「模型当时看到的」会对不上，回放就失去意义。
 */
export interface ToolResultPart {
  type: 'tool_result'
  /** 对应哪个 ToolCallPart.id */
  callId: string
  name: string
  ok: boolean
  content: string
  /** ok === false 时才有 */
  error?: ProtocolError
}

/** 消息内容的一段。 */
export type Part = TextPart | ToolCallPart | ToolResultPart

/**
 * 一条消息。
 *
 * 注意它**没有 id 之外的元数据** —— 没有 usage、没有时间之外的统计。
 * 因为它是「投影出来的」，一切统计都应该回到事件里查（协议 §10.1）。
 */
export interface Message {
  id: string
  role: Role
  parts: Part[]
  createdAt: string
  /**
   * 仅 assistant：思考正文。
   *
   * ⚠️ 它不是「仅供展示」—— 带 tools 的请求必须把它作为 `reasoning_content`
   *   回传，否则 API 400。详见 toWireMessage。
   */
  thinking?: string
}

// ═══════════════════════════════════════════════════════════════════════════
// 二、线格式（DeepSeek Chat Completions）
// ═══════════════════════════════════════════════════════════════════════════

/** 线格式里的一个工具调用。注意 `arguments` 是字符串。 */
export interface WireToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    /** JSON **字符串**，不是对象 */
    arguments: string
  }
}

/** 线格式里的一条消息。 */
export interface WireMessage {
  role: Role
  content: string
  /**
   * 思考正文。带 tools 时**必须**回传，否则 400。
   * 不带 tools 时传了也会被忽略 —— 所以本项目统一优先回传，行为更可预测。
   */
  reasoning_content?: string
  /** 仅 assistant */
  tool_calls?: WireToolCall[]
  /** 仅 tool：对应哪次调用 */
  tool_call_id?: string
}

// ═══════════════════════════════════════════════════════════════════════════
// 三、内部 → 线格式
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 把 `tool_call` 还原成字符串形式的 `arguments`。
 *
 * 规则（协议 §2.4 规则 4）：`argsRaw ?? JSON.stringify(args)`
 *
 * 优先用 argsRaw 是因为它记录了模型**当初真正输出**的那串字符。
 * 重新 stringify 一个对象，理论上应该得到等价的 JSON，但一旦模型输出过
 * 非法 JSON（我们解析失败），就只有 argsRaw 能原样还回去。
 */
export function argumentsToWireString(part: ToolCallPart): string {
  if (part.argsRaw !== undefined) return part.argsRaw
  if (part.args !== undefined) return JSON.stringify(part.args)
  // 两个都没有：理论上不该发生（构造时会保证二选一），
  // 但真发生了也不该崩 —— 给一个空对象，让模型看到「参数是空的」。
  return '{}'
}

/**
 * 工具结果在失败时的文本约定（协议 §2.4 规则 5）。
 *
 * 为什么要定死一个形状：线格式里 `content` 只是一个字符串，
 * 模型只能从文字里判断「这次调用失败了」。如果每次格式不一样，
 * 模型的表现就不可预测，我们调试时也无从下手。
 *
 * 格式：
 *   [tool error] {code}: {message}
 *   {content}
 */
export function formatToolResultContent(part: ToolResultPart): string {
  if (part.ok) return part.content
  const code = part.error?.code ?? 'tool.unknown'
  const message = part.error?.message ?? 'unknown error'
  const body = part.content.length > 0 ? `\n${part.content}` : ''
  return `[tool error] ${code}: ${message}${body}`
}

/** 把一条消息里的所有 text part 拼起来（工具调用/结果不参与）。 */
export function collectText(parts: Part[]): string {
  const texts: string[] = []
  for (const part of parts) {
    if (part.type === 'text') texts.push(part.text)
  }
  return texts.join('')
}

/**
 * 把**一条**内部消息转成**零到多条**线格式消息。
 *
 * 为什么可能变成多条：一条 role='tool' 的消息里可能装了多个 tool_result part
 * （协议 §2.4 规则 3），而线格式要求每条 `{role:'tool'}` 只对应一个
 * `tool_call_id`。所以必须拆开。
 *
 * 返回数组而不是单条，调用方直接 flatMap 即可。
 */
export function toWireMessages(message: Message): WireMessage[] {
  switch (message.role) {
    case 'system':
      return [{ role: 'system', content: collectText(message.parts) }]

    case 'user':
      return [{ role: 'user', content: collectText(message.parts) }]

    case 'assistant': {
      const toolCalls: WireToolCall[] = []
      for (const part of message.parts) {
        if (part.type !== 'tool_call') continue
        toolCalls.push({
          id: part.id,
          type: 'function',
          function: {
            name: part.name,
            arguments: argumentsToWireString(part),
          },
        })
      }

      const content = collectText(message.parts)

      const wire: WireMessage = {
        role: 'assistant',
        // 规则 2：只有 tool_call 没有正文时，传空字符串而不是 null。
        // 传 null 在某些 SDK 上会被当成「字段缺失」，导致下游行为不一致。
        content,
      }

      // ⚠️⚠️ 这个字段是本项目里最容易踩的一个 API 坑 ⚠️⚠️
      //
      // 只要请求带 `tools`，历史里每条 assistant 消息的思考内容都必须回传，
      // 否则 DeepSeek 直接 400。思考模式还是默认开启的，所以这不是可选优化。
      //
      // 为什么用 `!== undefined` 而不是真值判断：
      // 思考内容可能是空字符串（模型没输出思考），空串也是「有值」，
      // 该回传就回传 —— 用真值判断会把空串吞掉。
      if (message.thinking !== undefined) {
        wire.reasoning_content = message.thinking
      }

      if (toolCalls.length > 0) {
        wire.tool_calls = toolCalls
      }

      return [wire]
    }

    case 'tool': {
      // 规则 3：每个 tool_result part 拆成一条独立的 tool 消息
      const result: WireMessage[] = []
      for (const part of message.parts) {
        if (part.type !== 'tool_result') continue
        result.push({
          role: 'tool',
          tool_call_id: part.callId,
          content: formatToolResultContent(part),
        })
      }
      return result
    }
  }
}

/**
 * 把整个消息数组转成线格式。
 *
 * 顺序很重要：`assistant(tool_calls)` 必须紧跟在它对应的
 * `tool(tool_call_id)` 之前，否则 API 会抱怨「找不到对应的调用」。
 * 我们不改顺序，只是原样摊平 —— 顺序由投影器保证。
 */
export function toWireMessageList(messages: Message[]): WireMessage[] {
  const result: WireMessage[] = []
  for (const message of messages) {
    for (const wire of toWireMessages(message)) {
      result.push(wire)
    }
  }
  return result
}

// ═══════════════════════════════════════════════════════════════════════════
// 四、线格式 → 内部
// ═══════════════════════════════════════════════════════════════════════════

/** 解析工具参数的结果：成功给 args，失败给 argsRaw。 */
export interface ParsedArguments {
  args?: unknown
  argsRaw?: string
}

/**
 * 解析模型给的 `arguments` 字符串。
 *
 * 这是「坏 JSON」的唯一入口。注意我们**不抛异常**：
 * 模型输出非法 JSON 是正常会发生的事，应该当成一种可恢复的情况处理，
 * 而不是让整个 turn 崩掉。
 */
export function parseArguments(raw: string): ParsedArguments {
  // 空字符串：有些模型在「无参数工具」上会输出空串，当成空对象处理
  if (raw.trim() === '') return { args: {} }

  try {
    return { args: JSON.parse(raw) as unknown }
  } catch {
    // 解析失败：原样保留字符串，交给上层发 tool.call.invalid
    return { argsRaw: raw }
  }
}

/** 把线格式的 assistant 消息转成内部消息。 */
export function fromWireAssistant(
  wire: WireMessage,
  messageId: string,
  createdAt: string,
): Message {
  const parts: Part[] = []

  // 正文：空字符串不生成 text part，避免消息里出现一个空的文字段
  if (typeof wire.content === 'string' && wire.content.length > 0) {
    parts.push({ type: 'text', text: wire.content })
  }

  for (const call of wire.tool_calls ?? []) {
    const parsed = parseArguments(call.function.arguments)
    const part: ToolCallPart = {
      type: 'tool_call',
      id: call.id,
      name: call.function.name,
    }
    // 只有真的有值时才写字段，保持对象「干净」（序列化后更可读）
    if (parsed.args !== undefined) part.args = parsed.args
    if (parsed.argsRaw !== undefined) part.argsRaw = parsed.argsRaw
    parts.push(part)
  }

  const message: Message = {
    id: messageId,
    role: 'assistant',
    parts,
    createdAt,
  }

  // 同样用 `!== undefined`：空串思考也要保留，因为回传时需要它
  if (wire.reasoning_content !== undefined) {
    message.thinking = wire.reasoning_content
  }

  return message
}

// ═══════════════════════════════════════════════════════════════════════════
// 五、便捷构造
// ═══════════════════════════════════════════════════════════════════════════

/** 造一个用户消息。 */
export function userMessage(id: string, text: string, createdAt = new Date().toISOString()): Message {
  return { id, role: 'user', parts: [{ type: 'text', text }], createdAt }
}

/** 造一个 system 消息。 */
export function systemMessage(id: string, text: string, createdAt = new Date().toISOString()): Message {
  return { id, role: 'system', parts: [{ type: 'text', text }], createdAt }
}

/** 造一条 role='tool' 的消息（一个调用对应一条消息，见投影规则）。 */
export function toolMessage(part: ToolResultPart, createdAt = new Date().toISOString()): Message {
  return {
    // 直接用 callId 当消息 id：确定性派生，不需要额外分配（协议 §3.3）
    id: part.callId,
    role: 'tool',
    parts: [part],
    createdAt,
  }
}

/**
 * 简单的 id 生成器。
 *
 * 用「前缀 + 时间戳 + 计数器」而不是 UUID：日志里更好读，
 * 你翻 events.jsonl 时能一眼看出 `m-...` 是消息、`t-...` 是 turn。
 * （代价：跨进程可能重名 —— 阶段 4 落盘时如果发现不够用，再换 UUID。）
 *
 * ⚠️ 这里刻意写成「字段 + 构造函数里赋值」而不是 `constructor(private prefix: string)`。
 *   后者叫「参数属性」，是 TypeScript 少数**需要生成代码**的语法之一 ——
 *   类型擦除器不认它，运行时会直接报错。`tsconfig` 里的 `erasableSyntaxOnly`
 *   就是为了让编译期提前拦住这种写法。
 */
export class IdGenerator {
  private readonly prefix: string
  private counter = 0

  constructor(prefix: string) {
    this.prefix = prefix
  }

  next(): string {
    this.counter += 1
    return `${this.prefix}-${Date.now().toString(36)}-${this.counter}`
  }
}
