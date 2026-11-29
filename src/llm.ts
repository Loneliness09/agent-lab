/**
 * ═══════════════════════════════════════════════════════════════════════════
 * 模型层：把「一次模型请求」抽象成一个接口
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * 这个文件里有两个实现：
 *   DeepSeekClient   真的调 API
 *   ScriptedLlm      按剧本返回假数据，用来测循环逻辑
 *
 * ── 为什么先抽接口 ────────────────────────────────────────────────────────
 *
 * 因为循环逻辑（loop.ts）和"怎么调模型"是两件独立的事。
 * 抽出 `LlmClient` 之后：
 *   · 测循环不需要网络、不需要 key、不需要花钱，而且确定性强
 *   · 换个模型厂商只改一个文件
 *   · 可以故意造出「模型返回坏 JSON」「模型一次要调三个工具」这类难复现的情况
 *
 * 这叫依赖倒置：上层不依赖具体实现，只依赖接口。
 *
 * ── DeepSeek 的两个特殊行为（都会咬人）─────────────────────────────────────
 *
 * 【1】思考模式默认开启
 *     不显式关掉就会开。开了之后响应里会多一个 `reasoning_content` 字段，
 *     而且**下一轮请求必须把它带回去**（见 messages.ts 里的详细说明）。
 *
 * 【2】strict 模式只在 /beta 端点可用
 *     开了之后服务端会强制模型输出符合 schema 的 JSON，代价是一串 schema 约束
 *     （所有字段必填、禁止额外字段）。这是"用参数啰嗦换可靠性"的取舍。
 */

import type { ProtocolError, Usage } from './protocol/events.ts'
import type { WireMessage } from './protocol/messages.ts'
import type { WireToolDefinition } from './tools/types.ts'

// ═══════════════════════════════════════════════════════════════════════════
// 一、接口
// ═══════════════════════════════════════════════════════════════════════════

/** 模型为什么停下来。 */
export type FinishReason = 'stop' | 'tool_calls' | 'length' | 'other'

/** 一次模型请求。 */
export interface LlmRequest {
  model: string
  messages: WireMessage[]
  tools: WireToolDefinition[]
  thinking: { enabled: boolean; effort?: 'low' | 'high' | 'max' }
  /** 取消信号。取消时应当尽快 abort 掉 HTTP 请求。 */
  signal?: AbortSignal
}

/** 一次模型响应。 */
export interface LlmResponse {
  /** 模型这条消息（可能带 tool_calls） */
  message: WireMessage
  /** token 消耗 */
  usage: Usage
  /**
   * 停止原因。
   *
   * ⚠️ 不要用它来判断"要不要执行工具" —— 应当看 `message.tool_calls` 是否为空。
   *   原因：某些情况下 finish_reason 写 `stop` 但 tool_calls 非空（模型厂商的实现差异），
   *   反之亦然。以数据结构为准，不以状态标签为准。
   */
  finishReason: FinishReason
}

/** 模型客户端。 */
export interface LlmClient {
  /** 便于日志/调试的标识 */
  readonly id: string
  complete(request: LlmRequest): Promise<LlmResponse>
}

/**
 * 模型层抛出的错误。
 *
 * 为什么单独定义一个类：上层需要拿到结构化的 `protocolError`，
 * 才能决定发什么事件、要不要重试。如果只抛一个 `Error`，
 * 上层就得靠正则去解析错误信息，很脆。
 */
export class LlmError extends Error {
  readonly protocolError: ProtocolError

  constructor(protocolError: ProtocolError) {
    super(protocolError.message)
    this.name = 'LlmError'
    this.protocolError = protocolError
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 二、真实实现：DeepSeek
// ═══════════════════════════════════════════════════════════════════════════

export interface DeepSeekConfig {
  apiKey: string
  /** 默认 /beta（strict 模式需要）；关掉 strict 时可以用 https://api.deepseek.com */
  baseUrl: string
  strictTools: boolean
  requestTimeoutMs: number
  /** 便于测试注入，默认用全局 fetch */
  fetchImpl?: typeof fetch
}

/** DeepSeek 响应体的形状（只写我们用到的字段）。 */
interface DeepSeekResponse {
  choices?: Array<{
    message?: {
      role?: string
      content?: string | null
      reasoning_content?: string | null
      tool_calls?: Array<{
        id?: string
        type?: string
        function?: { name?: string; arguments?: string }
      }>
    }
    finish_reason?: string
  }>
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    /** 命中前缀缓存的输入 token —— DeepSeek 特有，价格低一个数量级 */
    prompt_cache_hit_tokens?: number
    completion_tokens_details?: { reasoning_tokens?: number }
  }
  error?: { message?: string; type?: string; code?: string }
}

export class DeepSeekClient implements LlmClient {
  readonly id = 'deepseek'
  private readonly config: DeepSeekConfig

  constructor(config: DeepSeekConfig) {
    this.config = config
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    const url = `${this.config.baseUrl.replace(/\/+$/, '')}/chat/completions`

    // ── 请求体 ───────────────────────────────────────────────────────────
    //
    // `thinking` 和 `reasoning_effort` 是 DeepSeek 的扩展字段。
    // 用官方 Python SDK 时它们要通过 `extra_body` 传进去，本质就是
    // 直接放在请求体顶层 —— 我们手写 HTTP，所以直接放。
    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages,
      // 因为工具可能为空（比如阶段 1 的某些测试），空数组有些端点会报错，
      // 所以只有非空时才带这个字段。
      ...(request.tools.length > 0
        ? { tools: request.tools, tool_choice: 'auto' as const }
        : {}),
      stream: false,
      // 显式关闭/开启，不依赖服务端默认值
      thinking: { type: request.thinking.enabled ? 'enabled' : 'disabled' },
      ...(request.thinking.enabled && request.thinking.effort !== undefined
        ? { reasoning_effort: request.thinking.effort }
        : {}),
    }

    // ── 超时与取消 ───────────────────────────────────────────────────────
    //
    // 两个信号要能同时生效：外部取消（用户按 Ctrl+C）和内部超时。
    // AbortSignal.any 是 Node 20+ 的 API，正好用得上。
    const signals: AbortSignal[] = [AbortSignal.timeout(this.config.requestTimeoutMs)]
    if (request.signal !== undefined) signals.push(request.signal)
    const signal = AbortSignal.any(signals)

    let response: Response
    try {
      // 调试开关：把实际发出去的请求体打到 stderr。
      // 400 这类错误光看"哪一步失败"不够，必须看"到底发了什么"。
      // 用法：$env:AGENT_DEBUG_BODY='1'; npm run cli -- "..."
      if (process.env['AGENT_DEBUG_BODY'] === '1') {
        console.error('[DEBUG] 请求体：')
        console.error(JSON.stringify(body, null, 2))
      }

      response = await (this.config.fetchImpl ?? fetch)(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.apiKey}`,
        },
        body: JSON.stringify(body),
        signal,
      })
    } catch (error) {
      // 取消和超时要区分开：取消是用户意图，超时是故障
      if (request.signal?.aborted === true) {
        throw new LlmError({ code: 'cancelled', message: '请求已取消', retryable: false })
      }
      if ((error as Error).name === 'TimeoutError') {
        throw new LlmError({
          code: 'model.http',
          message: `模型请求超时（${this.config.requestTimeoutMs}ms）`,
          retryable: true,
        })
      }
      throw new LlmError({
        code: 'model.http',
        message: `网络错误：${(error as Error).message}`,
        retryable: true,
      })
    }

    // ── 错误响应 ─────────────────────────────────────────────────────────
    if (!response.ok) {
      const errorBody = await safeJson<DeepSeekResponse>(response)
      const detail = errorBody?.error?.message ?? (await safeText(response))
      throw new LlmError(mapHttpError(response.status, detail))
    }

    // ── 成功响应 ─────────────────────────────────────────────────────────
    const json = await safeJson<DeepSeekResponse>(response)
    if (json === undefined) {
      throw new LlmError({
        code: 'model.format',
        message: '响应不是合法 JSON',
        retryable: true,
      })
    }

    const choice = json.choices?.[0]
    if (choice?.message === undefined) {
      throw new LlmError({
        code: 'model.format',
        message: '响应里没有 choices[0].message',
        retryable: true,
      })
    }

    const rawMessage = choice.message

    // 把响应里的 message 转成我们的线格式类型。
    // 注意这里**保持 arguments 是字符串**，解析成对象的活交给 messages.ts ——
    // 一站式负责解析，才能保证"解析失败"这条路径只有一处。
    const message: WireMessage = {
      role: 'assistant',
      // 有些模型在只调工具时返回 content: null，统一成空字符串
      content: rawMessage.content ?? '',
    }

    if (rawMessage.reasoning_content !== undefined && rawMessage.reasoning_content !== null) {
      message.reasoning_content = rawMessage.reasoning_content
    }

    if (rawMessage.tool_calls !== undefined && rawMessage.tool_calls.length > 0) {
      message.tool_calls = rawMessage.tool_calls.map((call, index) => ({
        // 有些兼容端点不返回 id，兜一个稳定的
        id: call.id ?? `call_${index}`,
        type: 'function' as const,
        function: {
          name: call.function?.name ?? '',
          arguments: call.function?.arguments ?? '{}',
        },
      }))
    }

    return {
      message,
      usage: {
        inputTokens: json.usage?.prompt_tokens ?? 0,
        outputTokens: json.usage?.completion_tokens ?? 0,
        ...(json.usage?.prompt_cache_hit_tokens !== undefined
          ? { cachedInputTokens: json.usage.prompt_cache_hit_tokens }
          : {}),
        ...(json.usage?.completion_tokens_details?.reasoning_tokens !== undefined
          ? { reasoningTokens: json.usage.completion_tokens_details.reasoning_tokens }
          : {}),
      },
      finishReason: mapFinishReason(choice.finish_reason),
    }
  }
}

function mapFinishReason(raw: string | undefined): FinishReason {
  switch (raw) {
    case 'stop':
      return 'stop'
    case 'tool_calls':
    case 'function_call': // 老版本的名字，兼容一下
      return 'tool_calls'
    case 'length':
      return 'length'
    default:
      return 'other'
  }
}

/**
 * HTTP 状态码 → 结构化错误。
 *
 * 关键是 `retryable` 要判断对：
 *   429 / 5xx  值得重试（限流、服务端抖动）
 *   401 / 403  重试一万次也没用，key 是错的
 *   400        请求本身有问题，重试同样没用
 */
function mapHttpError(status: number, detail: string): ProtocolError {
  const message = `HTTP ${status}：${detail.slice(0, 500)}`

  if (status === 401 || status === 403) {
    return { code: 'model.auth', message, retryable: false }
  }
  if (status === 429 || status >= 500) {
    return { code: 'model.http', message, retryable: true }
  }
  return { code: 'model.http', message, retryable: false }
}

async function safeJson<T>(response: Response): Promise<T | undefined> {
  try {
    return (await response.json()) as T
  } catch {
    return undefined
  }
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text()
  } catch {
    return '(无法读取响应体)'
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 三、假实现：按剧本返回
// ═══════════════════════════════════════════════════════════════════════════

/** 剧本里的一步：模型这一次"想做什么"。 */
export interface ScriptedStep {
  /** 正文 */
  content?: string
  /** 思考内容 */
  thinking?: string
  /** 要调用的工具。args 会先 JSON.stringify 成线格式的 arguments 字符串。 */
  toolCalls?: Array<{
    id?: string
    name: string
    args?: unknown
    /** 直接给原始字符串，用来模拟"模型输出了坏 JSON" */
    argsRaw?: string
  }>
  /** 不给就按有没有 toolCalls 自动推断 */
  finishReason?: FinishReason
  /** 让这一次请求抛错，用来测错误路径 */
  throws?: ProtocolError
}

/**
 * 脚本化的假模型。
 *
 * 每次 `complete()` 消耗剧本里的一步。剧本用完后再被调用就抛错 ——
 * 这能抓出"循环比预期多跑了一步"这类问题（如果静默返回空内容，
 * 循环可能会愉快地转下去，你不容易发现）。
 *
 * ⚠️ 它会把请求**录下来**。这样测试就能断言"上次请求里到底发了什么"，
 *   而不只是看结果对不对 —— 比如不变量 8（reasoning_content 是否回传）
 *   就只能靠这个来验证。
 */
export class ScriptedLlm implements LlmClient {
  readonly id = 'scripted'

  /** 收到的全部请求，按顺序。测试断言用。 */
  readonly requests: LlmRequest[] = []

  private readonly steps: ScriptedStep[]
  private cursor = 0
  private readonly idPrefix: string

  constructor(steps: ScriptedStep[], idPrefix = 'call') {
    this.steps = steps
    this.idPrefix = idPrefix
  }

  /** 还剩几步没演。测试可以据此断言"剧本刚刚好用完"。 */
  get remaining(): number {
    return this.steps.length - this.cursor
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    this.requests.push(structuredClone(request))

    const step = this.steps[this.cursor]
    this.cursor += 1

    if (step === undefined) {
      throw new Error(
        `剧本已经用完，但循环又请求了一次（第 ${this.cursor} 次）。` +
          `这通常说明循环没有在应该停的时候停下来。`,
      )
    }

    if (step.throws !== undefined) {
      throw new LlmError(step.throws)
    }

    const message: WireMessage = {
      role: 'assistant',
      content: step.content ?? '',
    }

    if (step.thinking !== undefined) {
      message.reasoning_content = step.thinking
    }

    if (step.toolCalls !== undefined && step.toolCalls.length > 0) {
      message.tool_calls = step.toolCalls.map((call, index) => ({
        id: call.id ?? `${this.idPrefix}-${this.cursor}-${index}`,
        type: 'function' as const,
        function: {
          name: call.name,
          // 和真实 API 一样：给的一定是字符串
          arguments: call.argsRaw ?? JSON.stringify(call.args ?? {}),
        },
      }))
    }

    return {
      message,
      usage: { inputTokens: 100, outputTokens: 20 },
      finishReason:
        step.finishReason ?? (message.tool_calls !== undefined ? 'tool_calls' : 'stop'),
    }
  }
}
