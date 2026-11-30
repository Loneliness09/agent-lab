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

/**
 * 流式响应的一项。
 *
 * 最后一项一定是 `done`，里面装着拼装完整的消息。
 * 用这个形状（而不是"返回一个 AsyncIterable 再单独拿结果"）的原因：
 * `for await` 拿不到生成器的 return 值，而 `done` 作为最后一项
 * 既能被同一个循环消费，又不需要手动调 `.next()`。
 */
export type LlmStreamItem =
  /** 正文增量 */
  | { type: 'text'; delta: string }
  /** 思考增量 */
  | { type: 'reasoning'; delta: string }
  /**
   * 工具参数增量。
   *
   * ⚠️ `delta` 是**原始 JSON 字符串碎片**，不是半解析的对象。
   *    `index` 是唯一的分组键 —— 同一个 `index` 属于同一次调用。
   *    `callId` / `name` 只在首帧有值，这里已经帮下游补齐了。
   */
  | { type: 'tool_args'; index: number; callId: string; name: string; delta: string }
  /** 流结束，附带拼装完整的消息、usage 与停止原因 */
  | { type: 'done'; message: WireMessage; usage: Usage; finishReason: FinishReason }

/** 模型客户端。 */
export interface LlmClient {
  /** 便于日志/调试的标识 */
  readonly id: string
  /** 非流式：一次要回完整结果 */
  complete(request: LlmRequest): Promise<LlmResponse>
  /**
   * 流式：边收边吐增量，最后给一个 `done`。
   *
   * **这个方法可选。** 没有它的客户端（比如早期测试用的假模型）
   * 会让循环退回非流式路径 —— 只发 `text.done`，不发 delta。
   * 这样"流式"就成了一个可以逐层加上的能力，而不是必须一步到位。
   */
  stream?(request: LlmRequest): AsyncIterable<LlmStreamItem>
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
    const body = this.buildBody(request, false)

    // ── 超时与取消 ───────────────────────────────────────────────────────
    //
    // 两个信号要能同时生效：外部取消（用户按 Ctrl+C）和内部超时。
    // AbortSignal.any 是 Node 20+ 的 API，正好用得上。
    const signal = this.makeSignal(request)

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

  // ═════════════════════════════════════════════════════════════════════════
  // 流式
  // ═════════════════════════════════════════════════════════════════════════

  /**
   * 流式请求：边收边吐增量，最后给一个 `done`。
   *
   * ── 这里要处理的脏活 ─────────────────────────────────────────────────────
   *
   * 【1】SSE 的切帧
   *   一个 HTTP chunk 可能包含**半帧**或者**多帧**。必须自己缓冲、按空行切。
   *   这是 SSE 解析最容易写错的地方。
   *
   * 【2】工具参数的碎片
   *   真实帧长这样（用 scripts/probe-stream.ts 实测）：
   *
   *     第 1 帧  delta.tool_calls[0] = { index:0, id:'call_xx', function:{name:'readFile', arguments:''} }
   *     第 2 帧  delta.tool_calls[0] = { index:0, function:{arguments:'{"'} }
   *     第 3 帧  delta.tool_calls[0] = { index:0, function:{arguments:'path'} }
   *     ...
   *
   *   `id` 和 `name` **只在第一帧出现一次**，后面全靠 `index` 分组。
   *   所以必须按 index 累积，并且把 id/name 记住传给后续碎片。
   *
   * 【3】usage 在流式里要单独要
   *   加 `stream_options: { include_usage: true }` 才会有，实现在 buildBody 里。
   *
   * 【4】`content: null` 和 `reasoning_content: ''`
   *   首帧的两个字段都是"有值但为空"的形态，不能当成有内容。
   */
  async *stream(request: LlmRequest): AsyncIterable<LlmStreamItem> {
    const url = `${this.config.baseUrl.replace(/\/+$/, '')}/chat/completions`
    const body = this.buildBody(request, true)
    const signal = this.makeSignal(request)

    if (process.env['AGENT_DEBUG_BODY'] === '1') {
      console.error('[DEBUG] 流式请求体：')
      console.error(JSON.stringify(body, null, 2))
    }

    let response: Response
    try {
      response = await (this.config.fetchImpl ?? fetch)(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.apiKey}`,
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(body),
        signal,
      })
    } catch (error) {
      throw toTransportError(error, request, this.config.requestTimeoutMs)
    }

    if (!response.ok) {
      const errorBody = await safeJson<DeepSeekResponse>(response)
      const detail = errorBody?.error?.message ?? (await safeText(response))
      throw new LlmError(mapHttpError(response.status, detail))
    }

    if (response.body === null) {
      throw new LlmError({ code: 'model.format', message: '响应没有 body', retryable: true })
    }

    // ── 累积器 ───────────────────────────────────────────────────────────
    let content = ''
    let reasoning = ''
    let finishReason: FinishReason = 'other'
    let usage: Usage = { inputTokens: 0, outputTokens: 0 }
    /** index → 累积中的工具调用 */
    const calls = new Map<number, { id: string; name: string; args: string }>()

    const decoder = new TextDecoder()
    let buffer = ''

    try {
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk as Uint8Array, { stream: true })

        // 按空行切帧。注意 \n\n 和 \r\n\r\n 都要考虑 —— 不同服务端/代理不一样。
        let boundary = findFrameBoundary(buffer)
        while (boundary !== -1) {
          const rawFrame = buffer.slice(0, boundary.at)
          buffer = buffer.slice(boundary.at + boundary.length)
          boundary = findFrameBoundary(buffer)

          const data = extractDataLines(rawFrame)
          if (data === undefined) continue // 注释帧（: ping）或空帧
          if (data === '[DONE]') {
            continue // 真正的结束在循环外统一处理
          }

          let json: DeepSeekStreamChunk
          try {
            json = JSON.parse(data) as DeepSeekStreamChunk
          } catch {
            // 单帧坏掉不该中断整个流 —— 跳过它
            continue
          }

          // 流中途的错误帧
          if (json.error !== undefined) {
            throw new LlmError({
              code: 'model.http',
              message: json.error.message ?? '流式响应里出现错误帧',
              retryable: true,
            })
          }

          if (json.usage !== undefined && json.usage !== null) {
            usage = toUsage(json.usage)
          }

          const choice = json.choices?.[0]
          if (choice === undefined) continue

          const delta = choice.delta

          // 思考增量：空串当没有（首帧就是 reasoning_content: ''）
          if (typeof delta?.reasoning_content === 'string' && delta.reasoning_content !== '') {
            reasoning += delta.reasoning_content
            yield { type: 'reasoning', delta: delta.reasoning_content }
          }

          // 正文增量：null 当没有
          if (typeof delta?.content === 'string' && delta.content !== '') {
            content += delta.content
            yield { type: 'text', delta: delta.content }
          }

          // 工具调用增量
          for (const call of delta?.tool_calls ?? []) {
            const index = call.index ?? 0
            let slot = calls.get(index)
            if (slot === undefined) {
              slot = { id: '', name: '', args: '' }
              calls.set(index, slot)
            }

            // id / name 只在首帧有值
            if (typeof call.id === 'string' && call.id !== '') slot.id = call.id
            if (typeof call.function?.name === 'string' && call.function.name !== '') {
              slot.name += call.function.name
            }

            const fragment = call.function?.arguments
            if (typeof fragment === 'string' && fragment !== '') {
              slot.args += fragment
            }

            // 即使 fragment 为空也要 yield 一次首帧 ——
            // 下游靠它拿到 callId 和 name，才能把后续碎片挂到正确的调用上。
            if (fragment !== undefined || slot.args === '') {
              yield {
                type: 'tool_args',
                index,
                // 首帧之前 id 可能还没到，兜一个稳定的占位
                callId: slot.id === '' ? `call_${index}` : slot.id,
                name: slot.name,
                delta: fragment ?? '',
              }
            }
          }

          if (choice.finish_reason != null) {
            finishReason = mapFinishReason(choice.finish_reason)
          }
        }
      }
    } catch (error) {
      throw toTransportError(error, request, this.config.requestTimeoutMs)
    }

    // ── 组装最终消息 ─────────────────────────────────────────────────────
    //
    // 和 complete() 保持同样的语义：`reasoning_content` 只在非空时设置。
    // 空串没有任何信息量，带上它只会让下一轮请求多一个噪音字段。
    const message: WireMessage = { role: 'assistant', content }
    if (reasoning !== '') message.reasoning_content = reasoning

    if (calls.size > 0) {
      message.tool_calls = [...calls.entries()]
        // 按 index 排序：Map 的插入顺序不一定等于 index 顺序
        .sort(([a], [b]) => a - b)
        .map(([index, slot]) => ({
          id: slot.id === '' ? `call_${index}` : slot.id,
          type: 'function' as const,
          function: { name: slot.name, arguments: slot.args },
        }))
    }

    yield { type: 'done', message, usage, finishReason }
  }

  // ═════════════════════════════════════════════════════════════════════════
  // 内部
  // ═════════════════════════════════════════════════════════════════════════

  /** 组装请求体。流式与非流式共用，避免两处各写一份然后慢慢drift。 */
  private buildBody(request: LlmRequest, stream: boolean): Record<string, unknown> {
    return {
      model: request.model,
      messages: request.messages,
      // 工具可能为空（比如无工具的会话），空数组有些端点会报错，只在非空时带
      ...(request.tools.length > 0
        ? { tools: request.tools, tool_choice: 'auto' as const }
        : {}),
      stream,
      // 流式时显式要 usage —— 不要的话最后一帧里没有 token 统计
      ...(stream ? { stream_options: { include_usage: true } } : {}),
      // 显式关闭/开启，不依赖服务端默认值
      thinking: { type: request.thinking.enabled ? 'enabled' : 'disabled' },
      ...(request.thinking.enabled && request.thinking.effort !== undefined
        ? { reasoning_effort: request.thinking.effort }
        : {}),
    }
  }

  /** 超时 + 取消合成一个 signal。 */
  private makeSignal(request: LlmRequest): AbortSignal {
    const signals: AbortSignal[] = [AbortSignal.timeout(this.config.requestTimeoutMs)]
    if (request.signal !== undefined) signals.push(request.signal)
    return AbortSignal.any(signals)
  }
}

// ───────────────────────────────────────────────────────────────────────────
// 流式解析的纯函数（单独拆出来，方便测）
// ───────────────────────────────────────────────────────────────────────────

/** 流式响应里一帧的形状（只写我们用到的字段）。 */
interface DeepSeekStreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null
      reasoning_content?: string | null
      tool_calls?: Array<{
        index?: number
        id?: string
        function?: { name?: string; arguments?: string }
      }>
    }
    finish_reason?: string | null
  }>
  usage?: DeepSeekResponse['usage'] | null
  error?: { message?: string }
}

/**
 * 找帧边界。
 *
 * SSE 规范用空行分隔帧。但不同服务端/代理可能用 `\n\n` 或 `\r\n\r\n`，
 * 所以两种都认。
 *
 * @returns 边界位置与长度；找不到返回 -1
 */
function findFrameBoundary(buffer: string): { at: number; length: number } | -1 {
  const lf = buffer.indexOf('\n\n')
  const crlf = buffer.indexOf('\r\n\r\n')

  if (lf === -1 && crlf === -1) return -1
  if (lf === -1) return { at: crlf, length: 4 }
  if (crlf === -1) return { at: lf, length: 2 }

  // 两个都有：取靠前的
  return lf < crlf ? { at: lf, length: 2 } : { at: crlf, length: 4 }
}

/**
 * 从一帧里取出 `data:` 部分。
 *
 * 一帧可能有多行（`event:` / `id:` / `data:`），我们只关心 data。
 * 没有 data 行说明是注释帧（比如心跳 `: ping`）。
 */
function extractDataLines(rawFrame: string): string | undefined {
  const datas: string[] = []
  for (const line of rawFrame.split('\n')) {
    const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line
    if (trimmed.startsWith('data:')) {
      datas.push(trimmed.slice(5).trim())
    }
  }
  if (datas.length === 0) return undefined
  return datas.join('')
}

/** 把响应的 usage 字段转成我们的类型。 */
function toUsage(raw: NonNullable<DeepSeekResponse['usage']>): Usage {
  return {
    inputTokens: raw.prompt_tokens ?? 0,
    outputTokens: raw.completion_tokens ?? 0,
    ...(raw.prompt_cache_hit_tokens !== undefined
      ? { cachedInputTokens: raw.prompt_cache_hit_tokens }
      : {}),
    ...(raw.completion_tokens_details?.reasoning_tokens !== undefined
      ? { reasoningTokens: raw.completion_tokens_details.reasoning_tokens }
      : {}),
  }
}

/** 把 fetch/流读取期间的异常翻译成结构化错误。 */
function toTransportError(error: unknown, request: LlmRequest, timeoutMs: number): LlmError {
  if (error instanceof LlmError) return error

  // 取消和超时要区分开：取消是用户意图，超时是故障
  if (request.signal?.aborted === true) {
    return new LlmError({ code: 'cancelled', message: '请求已取消', retryable: false })
  }
  if ((error as Error).name === 'TimeoutError') {
    return new LlmError({
      code: 'model.http',
      message: `模型请求超时（${timeoutMs}ms）`,
      retryable: true,
    })
  }
  return new LlmError({
    code: 'model.http',
    message: `网络错误：${(error as Error).message}`,
    retryable: true,
  })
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
  /** 流式时每次吐多少个字符。设小一点才能逼出"碎片"的边界情况。 */
  private readonly chunkSize: number

  constructor(steps: ScriptedStep[], idPrefix = 'call', chunkSize = 4) {
    this.steps = steps
    this.idPrefix = idPrefix
    this.chunkSize = chunkSize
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

  /**
   * 流式版本：把剧本里的内容切碎，按真实 API 的形态吐出来。
   *
   * 为什么假模型也要实现流式：不实现的话，测试就只覆盖了非流式回退路径，
   * 而流式才是阶段 2 真正要验证的东西（不变量 10：delta 拼接 == done 文本）。
   *
   * 它刻意**模仿真实帧的怪癖**：
   *   · id / name 只出现在第一帧，后面只有 index + 参数碎片
   *   · 参数碎片是按字符切的，可能切在 JSON 的任意位置
   */
  async *stream(request: LlmRequest): AsyncIterable<LlmStreamItem> {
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

    const chunkSize = this.chunkSize
    const chunk = (text: string): string[] => {
      const parts: string[] = []
      for (let i = 0; i < text.length; i += chunkSize) {
        parts.push(text.slice(i, i + chunkSize))
      }
      return parts
    }

    let reasoning = ''
    if (step.thinking !== undefined && step.thinking !== '') {
      reasoning = step.thinking
      for (const piece of chunk(step.thinking)) {
        yield { type: 'reasoning', delta: piece }
      }
    }

    let content = ''
    if (step.content !== undefined && step.content !== '') {
      content = step.content
      for (const piece of chunk(step.content)) {
        yield { type: 'text', delta: piece }
      }
    }

    const calls: Array<{ id: string; name: string; args: string }> = []
    for (const [index, call] of (step.toolCalls ?? []).entries()) {
      const id = call.id ?? `${this.idPrefix}-${this.cursor}-${index}`
      const args = call.argsRaw ?? JSON.stringify(call.args ?? {})
      calls.push({ id, name: call.name, args })

      // 第一帧：带 id 和 name，参数为空 —— 和真实 API 一致
      yield { type: 'tool_args', index, callId: id, name: call.name, delta: '' }

      // 后续帧：只有参数碎片
      for (const piece of chunk(args)) {
        yield { type: 'tool_args', index, callId: id, name: call.name, delta: piece }
      }
    }

    const message: WireMessage = { role: 'assistant', content }
    if (reasoning !== '') message.reasoning_content = reasoning
    if (calls.length > 0) {
      message.tool_calls = calls.map((call) => ({
        id: call.id,
        type: 'function' as const,
        function: { name: call.name, arguments: call.args },
      }))
    }

    yield {
      type: 'done',
      message,
      usage: { inputTokens: 100, outputTokens: 20 },
      finishReason:
        step.finishReason ?? (calls.length > 0 ? 'tool_calls' : 'stop'),
    }
  }
}
