/**
 * ═══════════════════════════════════════════════════════════════════════════
 * 核心：会话状态机与 agent 循环
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * 这个文件是整个项目的心脏。协议里的 turn / step 概念在这里变成真实代码。
 *
 * ── 一次 turn 长什么样 ────────────────────────────────────────────────────
 *
 *   turn.start（用户说了话）
 *     ├─ step 0: step.start → 请求模型 → 模型要调工具 → 执行工具 → step.end
 *     ├─ step 1: step.start → 请求模型 → 模型又调工具 → 执行 → step.end
 *     └─ step 2: step.start → 请求模型 → 模型给最终答案（没有 tool_calls）→ step.end
 *   turn.end
 *
 * 关键认知：**一个 turn 里有多个 step，一个 step 就是「一次模型请求 + 它请求的工具执行」**。
 * 为什么要分两级：
 *   · turn 是「用户感知的一次交互」
 *   · step 是「一次模型往返」，直接对应一次计费
 *
 * 把两者混为一谈，你就无法回答"这一轮到底调了几次模型、花了多少钱"。
 *
 * ── 这个类为什么既像状态机又像生成器 ──────────────────────────────────────
 *
 * `send()` 是一个**异步生成器**：它一边推进状态，一边把事件 yield 出去。
 *
 *   调用方（CLI / 未来的 HTTP 层）          AgentSession
 *   ────────────────────────────────       ─────────────
 *   for await (const output of send(x))    每产生一条事件就 yield
 *     渲染 / 转发
 *
 * 好处：不需要事件总线、不需要回调注册，谁消费谁负责渲染。
 * 同一个 `send()` 既能给 CLI 用，也能给未来的 SSE 适配器用。
 *
 * ⚠️ 但有个代价：**生成器是惰性的**。如果调用方不消费，循环就停在原地不推进。
 *   所以 `record()` 里我们同步落盘 + 投影，保证「产出的那一刻状态已经更新」，
 *   不依赖调用方是否及时消费。
 */

import type { AppConfig } from './config.ts'
import type { LlmClient, LlmResponse } from './llm.ts'
import type {
  AgentOutput,
  SessionEvent,
  SessionEventPayload,
  TurnConfig,
  TurnEndKind,
  Usage,
} from './protocol/events.ts'

import { LlmError } from './llm.ts'
import { PROTOCOL_VERSION, SeqAllocator, makeFrame, stampEvent } from './protocol/events.ts'
import { IdGenerator, parseArguments, toWireMessageList } from './protocol/messages.ts'
import type { Message } from './protocol/messages.ts'
import { Projector } from './protocol/projection.ts'
import type { ToolDefinition } from './tools/types.ts'
import { toWireTool, toolsetVersion } from './tools/types.ts'
import type { EventStore } from './store/memory.ts'
import { MemoryEventStore } from './store/memory.ts'

export interface AgentSessionOptions {
  llm: LlmClient
  tools: ToolDefinition[]
  config: AppConfig
  /** 不给就自动生成 */
  sessionId?: string
  /** 不给就用内存实现（阶段 1）；阶段 4 换成 JSONL */
  store?: EventStore
  /** 系统提示词。阶段 1 是常量字符串，阶段 5 会做成分段组装。 */
  systemPrompt?: string
}

/** 默认系统提示词。写得克制：只描述身份和边界，不堆砌规则。 */
const DEFAULT_SYSTEM_PROMPT = [
  '你是一个帮助用户阅读和理解代码的助手。',
  '',
  '工作方式：',
  '- 需要看代码时用 readFile 工具，不要凭空猜测文件内容。',
  '- 一次读不完就用 offset 分批读，不要一次要求几千行。',
  '- 回答时引用具体文件路径和行号，方便用户核对。',
  '- 不确定的地方直说不确定，不要编造。',
].join('\n')

export class AgentSession {
  readonly sessionId: string

  private readonly llm: LlmClient
  private readonly tools: ToolDefinition[]
  private readonly config: AppConfig
  private readonly store: EventStore
  private readonly projector: Projector
  private readonly seq: SeqAllocator
  private readonly systemPrompt: string

  private readonly turnIds = new IdGenerator('turn')
  private readonly messageIds = new IdGenerator('msg')

  /** 当前是否有一个 turn 在跑。协议 §5.1：同一会话同时最多一个 turn。 */
  private running = false
  private abortController: AbortController | null = null

  constructor(options: AgentSessionOptions) {
    this.sessionId = options.sessionId ?? `session-${Date.now().toString(36)}`
    this.llm = options.llm
    this.tools = options.tools
    this.config = options.config
    this.store = options.store ?? new MemoryEventStore()
    this.projector = new Projector()
    this.seq = new SeqAllocator(1)
    this.systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT
  }

  /** 当前投影出来的对话历史（只读）。 */
  get messages(): readonly Message[] {
    return this.projector.messages
  }

  /** 全部事件（阶段 4 会从磁盘读）。 */
  get events(): readonly SessionEvent[] {
    return this.store.all()
  }

  /** 是否有 turn 在跑。 */
  get busy(): boolean {
    return this.running
  }

  /**
   * 取消当前 turn。
   *
   * ⚠️ 这是**协作式**取消，不是强杀：我们只是把 abort 信号立起来，
   *   循环跑到下一个检查点时自己退出。正在 `await` 的那次 fetch 会被 abort，
   *   但它的返回值我们只能丢弃 —— 没法让已经发出去的 HTTP 请求"没发生"。
   */
  abort(reason = '用户取消'): void {
    this.abortController?.abort(reason)
  }

  /**
   * 处理一次用户输入，产出事件流。
   *
   * 用 `for await` 消费它。**必须消费**，否则循环不推进（生成器是惰性的）。
   */
  async *send(userText: string): AsyncIterable<AgentOutput> {
    if (this.running) {
      throw new Error('这个会话已经有一个 turn 在跑了。协议规定同一会话同时最多一个 turn。')
    }

    this.running = true
    this.abortController = new AbortController()

    try {
      yield* this.runTurn(userText)
    } finally {
      this.running = false
      this.abortController = null
    }
  }

  // ═════════════════════════════════════════════════════════════════════════
  // 主循环
  // ═════════════════════════════════════════════════════════════════════════

  private async *runTurn(userText: string): AsyncIterable<AgentOutput> {
    const turnId = this.turnIds.next()
    const userMessageId = this.messageIds.next()
    const config = this.turnConfig()

    yield this.record(
      { type: 'turn.start', input: { messageId: userMessageId, text: userText }, config },
      { turnId },
    )

    // usage 累加器：turn.end 里放各 step 之和（协议 §10.1）
    const totalUsage: Usage = { inputTokens: 0, outputTokens: 0 }
    // 已经产出的最后一条 assistant 的正文，用于"取消时也要保住已流出的内容"
    let turnEnded = false

    for (let index = 0; index < config.maxSteps; index += 1) {
      const stepId = `${turnId}-step-${index}`
      const messageId = this.messageIds.next()

      yield this.record({ type: 'step.start', index, messageId }, { turnId, stepId })

      // ── 组装本次请求 ───────────────────────────────────────────────────
      //
      // 历史来自投影（不是另存一份），系统提示词在请求时才插到最前面。
      //
      // ⚠️ 必须用 `historyForRequest()` 而不是 `snapshot()`。
      //
      //   因为上一条语句已经发出了 `step.start`，投影器此刻已经插入了一条
      //   **空的** assistant 消息占位。用 snapshot() 会把这条空消息发给 API，
      //   而思考模式下 assistant 消息必须带 reasoning_content → 400：
      //     "The `reasoning_content` in the thinking mode must be passed back to the API."
      //
      //   这个错误信息很有误导性：它听起来像"历史里的思考内容漏传了"，
      //   实际上第一次请求就挂了，而第一次请求根本没有 assistant 历史。
      //
      // 为什么系统提示词不进投影：
      //   它是"装配期材料"，不是"发生过的事"。阶段 5 做上下文工程时，
      //   系统提示词的分段组装会和历史投影分开处理 —— 现在就把它们分开，
      //   以后不用改结构。
      const history = toWireMessageList(this.projector.historyForRequest())
      const wireMessages = [
        { role: 'system' as const, content: this.systemPrompt },
        ...history,
      ]

      // ── 请求模型 ───────────────────────────────────────────────────────
      //
      // 有流式能力就用流式，没有就退回非流式。
      //
      // 为什么要留退路：`LlmClient.stream` 是可选的。这样
      //   · 阶段 1 那种简单客户端不用改
      //   · 测试可以只测非流式路径
      //   · 流式成了一个能逐层加上的能力，而不是必须一步到位
      const request = {
        model: config.model,
        messages: wireMessages,
        tools: this.tools.map((tool) => toWireTool(tool, this.config.strictTools)),
        thinking: config.thinking,
        ...(this.abortController?.signal ? { signal: this.abortController.signal } : {}),
      }

      let response: LlmResponse | undefined
      try {
        if (this.llm.stream !== undefined) {
          // ── 流式路径 ─────────────────────────────────────────────────
          //
          // 增量作为 **StreamFrame** 发出去 —— 注意它们**没有 seq**：
          // 不落盘、不参与重放、不进投影。内容最终由后面的
          // `thinking.done` / `text.done` 完整收口一次。
          //
          // 这正是协议里"三层数据"的价值：加流式不需要动任何数据结构，
          // 只是多了一种可以被忽略的东西。
          for await (const item of this.llm.stream(request)) {
            switch (item.type) {
              case 'reasoning':
                yield makeFrame({ type: 'thinking.delta', messageId, delta: item.delta })
                break
              case 'text':
                yield makeFrame({ type: 'text.delta', messageId, delta: item.delta })
                break
              case 'tool_args':
                // ⚠️ 只发原始字符串碎片。下发半解析的对象会让客户端
                //    不得不在自己那边拼 JSON —— 那是协议明确禁止的。
                yield makeFrame({ type: 'args.delta', callId: item.callId, delta: item.delta })
                break
              case 'done':
                response = {
                  message: item.message,
                  usage: item.usage,
                  finishReason: item.finishReason,
                }
                break
            }
          }

          if (response === undefined) {
            // 流正常结束却没有 done 帧：这是客户端的 bug，不是网络问题
            throw new LlmError({
              code: 'model.format',
              message: '流式响应结束了但没有 done 帧',
              retryable: true,
            })
          }
        } else {
          // ── 非流式回退 ───────────────────────────────────────────────
          response = await this.llm.complete(request)
        }
      } catch (error) {
        // 取消：不是错误，走 aborted 路径
        if (this.isAborted(error)) {
          yield this.record({ type: 'step.end', index, reason: 'aborted' }, { turnId, stepId })
          yield this.record(
            { type: 'turn.end', kind: 'aborted', usage: totalUsage },
            { turnId },
          )
          return
        }

        // 真正的错误：只在 turn.end 里表达，不再额外发一条 error 事件。
        //
        // 为什么（协议 §10.1 的延伸）：v1 里"错误"和"终止"有两套表示，
        // 客户端要 switch 两处。现在统一 —— 终止类的错误只体现在 turn.end，
        // `error` 事件留给"不终止 turn 的问题"。
        const protocolError =
          error instanceof LlmError
            ? error.protocolError
            : { code: 'model.http', message: String(error), retryable: false }

        yield this.record({ type: 'step.end', index, reason: 'error' }, { turnId, stepId })
        yield this.record(
          { type: 'turn.end', kind: 'error', usage: totalUsage, error: protocolError },
          { turnId },
        )
        return
      }

      // 到这里 response 一定有值：两条失败路径都已经 return，流式分支也保证了 done。
      // 但 TypeScript 看不出来（赋值发生在嵌套循环里），显式挡一下更诚实。
      if (response === undefined) {
        yield this.record({ type: 'step.end', index, reason: 'error' }, { turnId, stepId })
        yield this.record(
          {
            type: 'turn.end',
            kind: 'error',
            usage: totalUsage,
            error: { code: 'model.format', message: '模型响应缺失', retryable: false },
          },
          { turnId },
        )
        return
      }

      // ── 累积 usage ─────────────────────────────────────────────────────
      addUsage(totalUsage, response.usage)

      // ── 记录正文与思考 ─────────────────────────────────────────────────
      //
      // 阶段 1 是非流式的：模型一次给完整内容，所以直接发 *.done，
      // 没有 *.delta。阶段 2 加流式时，这里会先发一串 delta，最后再发 done。
      if (response.message.reasoning_content !== undefined) {
        yield this.record(
          { type: 'thinking.done', messageId, text: response.message.reasoning_content },
          { turnId, stepId },
        )
      }

      if (response.message.content !== undefined && response.message.content.length > 0) {
        yield this.record(
          { type: 'text.done', messageId, text: response.message.content },
          { turnId, stepId },
        )
      }

      // ── 判断要不要继续 ─────────────────────────────────────────────────
      //
      // ⚠️ 判据是 `tool_calls` 是否为空，**不是** finishReason。
      //   有些端点会给出矛盾的组合（finish_reason=stop 但带 tool_calls），
      //   以数据结构为准更可靠。
      const toolCalls = response.message.tool_calls ?? []

      if (toolCalls.length === 0) {
        yield this.record(
          {
            type: 'step.end',
            index,
            reason: response.finishReason === 'length' ? 'length' : 'stop',
            usage: response.usage,
          },
          { turnId, stepId },
        )

        const kind: TurnEndKind = response.finishReason === 'length' ? 'length' : 'completed'
        yield this.record({ type: 'turn.end', kind, usage: totalUsage }, { turnId })
        turnEnded = true
        return
      }

      // ── 公告工具调用 ───────────────────────────────────────────────────
      //
      // 注意顺序：start → (ready | invalid)，然后才执行。
      // 这样客户端能区分"模型想调什么"和"实际调成了什么"。
      //
      // ⚠️ 参数从**模型响应**里解析，不要从投影里读。
      //
      //   这里踩过一个坑：最初写成"从投影里找回刚才那条 tool_call part 的 args"，
      //   结果永远是 undefined —— 因为 `tool.call.ready` 还没发出去，
      //   投影里那条 part 自然还没有 args。等于"读了自己还没写的状态"。
      //
      //   投影是**已经发生的事**的只读视图，不能拿来当作本 step 的数据源。
      //   数据源只有一个：模型这次的响应。
      const planned: PlannedCall[] = []

      for (const call of toolCalls) {
        yield this.record(
          { type: 'tool.call.start', messageId, callId: call.id, name: call.function.name },
          { turnId, stepId },
        )

        const tool = this.tools.find((t) => t.name === call.function.name)
        const parsed = parseArguments(call.function.arguments)

        if (parsed.argsRaw !== undefined) {
          // 模型给了非法 JSON：不执行，回填错误让它自己修
          yield this.record(
            {
              type: 'tool.call.invalid',
              messageId,
              callId: call.id,
              name: call.function.name,
              raw: parsed.argsRaw,
              error: {
                code: 'tool.args',
                message: '工具参数不是合法 JSON，无法解析。请重新生成完整的 JSON 参数。',
                retryable: true,
              },
            },
            { turnId, stepId },
          )
          continue
        }

        if (tool === undefined) {
          // 模型调了不存在的工具。同样回填错误，并走 tool.call.invalid
          // —— 复用同一个事件类型，避免又多一种"失败了"的表示。
          yield this.record(
            {
              type: 'tool.call.invalid',
              messageId,
              callId: call.id,
              name: call.function.name,
              raw: call.function.arguments,
              error: {
                code: 'tool.args',
                message:
                  `没有叫 "${call.function.name}" 的工具。` +
                  `可用工具：${this.tools.map((t) => t.name).join(', ')}。`,
                retryable: true,
              },
            },
            { turnId, stepId },
          )
          continue
        }

        yield this.record(
          {
            type: 'tool.call.ready',
            messageId,
            callId: call.id,
            name: call.function.name,
            args: parsed.args,
          },
          { turnId, stepId },
        )

        planned.push({ callId: call.id, name: call.function.name, tool, args: parsed.args })
      }

      // ── 执行工具 ───────────────────────────────────────────────────────
      //
      // 并发执行，但**按原始顺序发出结果**。
      //
      // 为什么按顺序发：并行跑完的先后是不确定的，如果谁先完谁先发，
      // 同样的输入会产生不同的日志顺序，测试就没法断言了。
      // 执行可以并发，事件顺序必须确定。
      const outcomes = await this.executeTools(planned, { turnId, stepId })

      // ── 检查取消 ───────────────────────────────────────────────────────
      //
      // 工具跑完之后再检查一次：用户可能在工具执行期间按了取消。
      // 协议 §9.1 的顺序是「先收口工具、再终止 turn」。
      if (this.abortController?.signal.aborted === true) {
        for (const outcome of outcomes) {
          if (outcome.kind === 'completed') {
            yield* this.emitToolResult(outcome, { turnId, stepId })
          } else {
            yield this.record(
              {
                type: 'tool.call.cancelled',
                stepId,
                callId: outcome.callId,
                name: outcome.name,
                reason: 'cancelled',
              },
              { turnId, stepId },
            )
          }
        }
        yield this.record({ type: 'step.end', index, reason: 'aborted' }, { turnId, stepId })
        yield this.record({ type: 'turn.end', kind: 'aborted', usage: totalUsage }, { turnId })
        turnEnded = true
        return
      }

      // ── 发出工具结果 ───────────────────────────────────────────────────
      for (const outcome of outcomes) {
        yield* this.emitToolResult(outcome, { turnId, stepId })
      }

      yield this.record(
        { type: 'step.end', index, reason: 'tool_calls', usage: response.usage },
        { turnId, stepId },
      )

      // 循环继续，进入下一个 step
    }

    // ── 步数用尽 ─────────────────────────────────────────────────────────
    // 走到这里说明 maxSteps 次都没收敛。这不是"错误"，是预算限制，
    // 所以 kind 是 budget 而不是 error。
    if (!turnEnded) {
      yield this.record({ type: 'turn.end', kind: 'budget', usage: totalUsage }, { turnId })
    }
  }

  // ═════════════════════════════════════════════════════════════════════════
  // 工具执行
  // ═════════════════════════════════════════════════════════════════════════

  /**
   * 执行一批工具调用。
   *
   * 策略：
   *   · `parallelSafe` 的工具可以并行（受 maxParallelToolCalls 限制）
   *   · 不安全的工具必须串行 —— 它们可能有副作用，并发会互相踩
   *
   * 返回顺序**与传入顺序一致**（见上面"为什么按顺序发"的说明）。
   */
  private async executeTools(
    planned: PlannedCall[],
    ids: { turnId: string; stepId: string },
  ): Promise<ToolOutcomeRecord[]> {
    if (planned.length === 0) return []

    const results: ToolOutcomeRecord[] = new Array(planned.length)

    // 分成「可并行」和「必须串行」两组，但保持下标以便还原顺序
    const parallelIndexes: number[] = []
    const serialIndexes: number[] = []

    for (let i = 0; i < planned.length; i += 1) {
      const call = planned[i]
      if (call !== undefined && call.tool.parallelSafe) parallelIndexes.push(i)
      else serialIndexes.push(i)
    }

    // ── 串行的先跑 ─────────────────────────────────────────────────────
    // 为什么串行优先：副作用工具通常要看到之前的状态，
    // 先跑它们再跑只读工具，行为更容易预测。
    for (const i of serialIndexes) {
      const call = planned[i]
      if (call === undefined) continue
      results[i] = await this.runOne(call, ids)
    }

    // ── 并行的按并发上限分批 ───────────────────────────────────────────
    const limit = Math.max(1, this.config.maxParallelToolCalls)
    for (let start = 0; start < parallelIndexes.length; start += limit) {
      const batch = parallelIndexes.slice(start, start + limit)
      const settled = await Promise.all(
        batch.map(async (i) => {
          const call = planned[i]
          if (call === undefined) return undefined
          return { index: i, record: await this.runOne(call, ids) }
        }),
      )
      for (const item of settled) {
        if (item !== undefined) results[item.index] = item.record
      }
    }

    return results
  }

  /** 执行单个工具，并把结果整理成可发事件的形态。 */
  private async runOne(
    call: PlannedCall,
    ids: { turnId: string; stepId: string },
  ): Promise<ToolOutcomeRecord> {
    void ids
    const startedAt = Date.now()

    // 取消已经立起来了，就别再启动新的工具
    if (this.abortController?.signal.aborted === true) {
      return { kind: 'cancelled', callId: call.callId, name: call.name }
    }

    try {
      const outcome = await call.tool.execute(call.args, {
        workspaceRoot: this.config.workspaceRoot,
        ...(this.abortController?.signal ? { signal: this.abortController.signal } : {}),
      })

      return {
        kind: 'completed',
        callId: call.callId,
        name: call.name,
        ok: outcome.ok,
        content: outcome.content,
        truncated: outcome.truncated ?? false,
        durationMs: Date.now() - startedAt,
        ...(outcome.error ? { error: outcome.error } : {}),
      }
    } catch (error) {
      // 工具抛异常不该让整个 turn 崩掉：把它变成一次失败的工具结果，
      // 让模型知道"这个工具坏了"，它通常会换个办法。
      if (this.isAborted(error)) {
        return { kind: 'cancelled', callId: call.callId, name: call.name }
      }
      return {
        kind: 'completed',
        callId: call.callId,
        name: call.name,
        ok: false,
        content: '',
        truncated: false,
        durationMs: Date.now() - startedAt,
        error: {
          code: 'tool.execute',
          message: `工具执行抛异常：${(error as Error).message}`,
          retryable: false,
        },
      }
    }
  }

  /** 把一次完成的结果发成 `tool.result` 事件。 */
  private *emitToolResult(
    outcome: ToolOutcomeRecord,
    ids: { turnId: string; stepId: string },
  ): Generator<SessionEvent> {
    if (outcome.kind !== 'completed') {
      // 走到这里说明调用方漏了 cancelled 分支，防御性地当成取消处理
      yield this.record(
        {
          type: 'tool.call.cancelled',
          stepId: ids.stepId,
          callId: outcome.callId,
          name: outcome.name,
          reason: 'cancelled',
        },
        ids,
      )
      return
    }

    const content = outcome.content
    yield this.record(
      {
        type: 'tool.result',
        stepId: ids.stepId,
        callId: outcome.callId,
        name: outcome.name,
        ok: outcome.ok,
        // 完整内容：日志靠它重建会话，不能只给预览
        content,
        // 预览只是 UI 便利字段，从 content 派生
        preview: content.length > 500 ? `${content.slice(0, 500)}…` : content,
        bytes: Buffer.byteLength(content, 'utf8'),
        truncated: outcome.truncated,
        durationMs: outcome.durationMs,
        ...(outcome.error ? { error: outcome.error } : {}),
      },
      ids,
    )
  }

  // ═════════════════════════════════════════════════════════════════════════
  // 小工具
  // ═════════════════════════════════════════════════════════════════════════

  /**
   * 记录一条事件：分配 seq → 落盘 → 投影 → 返回。
   *
   * 这三步**必须同步完成**，不能延迟到调用方 yield 之后 ——
   * 否则调用方一旦慢下来，内存状态和已发出的事件就会不一致。
   */
  private record(
    payload: SessionEventPayload,
    ids: { turnId?: string; stepId?: string },
  ): SessionEvent {
    const event = stampEvent(
      {
        sessionId: this.sessionId,
        seq: this.seq.next(),
        ...(ids.turnId !== undefined ? { turnId: ids.turnId } : {}),
        ...(ids.stepId !== undefined ? { stepId: ids.stepId } : {}),
      },
      payload,
    )

    // 先落盘（会校验 seq 连续性），再投影。
    // 顺序不能反：如果投影先跑、落盘失败，内存里就有了一条日志里没有的事件。
    this.store.append(event)
    this.projector.apply(event)

    return event
  }

  /** 把当前配置冻结成 turn.start 里要记的那份。 */
  private turnConfig(): TurnConfig {
    return {
      model: this.config.model,
      thinking: this.config.thinking,
      maxSteps: this.config.maxSteps,
      maxParallelToolCalls: this.config.maxParallelToolCalls,
      toolsetVersion: toolsetVersion(this.tools),
    }
  }


  private isAborted(error: unknown): boolean {
    if (this.abortController?.signal.aborted === true) return true
    if (error instanceof LlmError && error.protocolError.code === 'cancelled') return true
    const name = (error as Error | undefined)?.name
    return name === 'AbortError'
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 内部类型
// ═══════════════════════════════════════════════════════════════════════════

interface PlannedCall {
  callId: string
  name: string
  tool: ToolDefinition
  args: unknown
}

type ToolOutcomeRecord =
  | {
      kind: 'completed'
      callId: string
      name: string
      ok: boolean
      content: string
      truncated: boolean
      durationMs: number
      error?: { code: string; message: string; retryable: boolean }
    }
  | { kind: 'cancelled'; callId: string; name: string }

/** 把一次 usage 累加进总数。 */
function addUsage(total: Usage, delta: Usage): void {
  total.inputTokens += delta.inputTokens
  total.outputTokens += delta.outputTokens
  if (delta.cachedInputTokens !== undefined) {
    total.cachedInputTokens = (total.cachedInputTokens ?? 0) + delta.cachedInputTokens
  }
  if (delta.reasoningTokens !== undefined) {
    total.reasoningTokens = (total.reasoningTokens ?? 0) + delta.reasoningTokens
  }
}

/** 供外部构造会话时复用协议版本号。 */
export { PROTOCOL_VERSION }
