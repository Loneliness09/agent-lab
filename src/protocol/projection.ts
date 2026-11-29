/**
 * ═══════════════════════════════════════════════════════════════════════════
 * 协议层 ③：事件 → 消息 的投影
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * ── 这个文件在解决什么问题 ────────────────────────────────────────────────
 *
 * 我们有两套数据：
 *   SessionEvent  一条条发生的事（user 说了话、模型请求了工具、工具返回了内容）
 *   Message       模型要看的对话历史（user / assistant / tool 三种角色）
 *
 * 这两者**不是**一一对应的。比如：
 *
 *   事件序列                              投影出的消息
 *   ───────────────────────────────────   ─────────────────────────────
 *   turn.start(user 说"读一下 a.ts")   →  [user] "读一下 a.ts"
 *   step.start(messageId m1)           →  [assistant m1]（先占位，空的）
 *   thinking.done(m1, "我先看看...")   →      m1.thinking = "我先看看..."
 *   text.done(m1, "我来读一下")        →      m1.parts = [text "我来读一下"]
 *   tool.call.start(m1, c1, readFile)  →      m1.parts += [tool_call c1]
 *   tool.call.ready(m1, c1, {path})    →      c1.args = {path}
 *   tool.result(c1, content)           →  [tool c1] content
 *   step.end / ... 下一轮
 *
 * 注意 **[assistant m1] 必须在 [tool c1] 之前**。这就是为什么
 * `step.start` 一到就要把 assistant 消息插进数组占位 —— 否则工具结果
 * 会先被追加进去，历史顺序就反了，模型会看不懂。
 *
 * ── 为什么必须能「只靠事件」重建 ──────────────────────────────────────────
 *
 * 协议 §1.2 说 Message 是 SessionEvent 的投影。所以这个投影器是**纯函数**：
 * 给同样的日志，永远得到同样的消息数组。
 *
 * 这条性质让下面这些全都免费：
 *   · 断线重连（客户端重放日志就能还原 UI）
 *   · 崩溃恢复（重启后读日志接着聊）
 *   · 调试（把 logs 发给我，我能完整重现你当时看到的东西）
 *   · 压缩（阶段 5：不是删消息，而是追加一条事件改变投影规则）
 */

import type { Message, ToolCallPart } from './messages.ts'

import type { SessionEvent } from './events.ts'

/**
 * 消息在什么时候「冻结」。
 *
 * 冻结 = 此后不可变。为什么要有这个概念：
 *   · 投影的确定性依赖于「一条消息的最终内容只由它之前的事件决定」
 *   · 如果允许事后修改，日志就不再能重放出唯一结果
 *
 * step.end 时冻结这一步产出的 assistant 消息；turn.end 时全冻。
 */
export class Projector {
  /** 投影出来的消息，按时间顺序（含还在构建中的草稿）。 */
  private readonly list: Message[] = []

  /** 已冻结的消息 id。冻结后任何写入都会被拒绝（见 assertMutable）。 */
  private readonly frozen = new Set<string>()

  /** messageId → 在 list 里的下标，避免每次都线性查找。 */
  private readonly index = new Map<string, number>()

  /** 当前 step 正在产出的 assistant 消息 id（由 step.start 记录）。 */
  private currentStepMessageId: string | null = null

  /** 只读访问投影结果。 */
  get messages(): readonly Message[] {
    return this.list
  }

  /** 返回一份深拷贝，给调用方随便改（避免外部误改内部状态）。 */
  snapshot(): Message[] {
    return structuredClone(this.list)
  }

  /**
   * 构造模型请求时要用的历史 —— **去掉当前正在构建的那条草稿**。
   *
   * 为什么需要单独一个方法（这是个真踩过的坑）：
   *
   *   `step.start` 一到，投影器就立刻插入一条空的 assistant 消息占位
   *   （为了让后面 tool 结果能排在它后面，见 apply 里的说明）。
   *   但那条消息此刻是**空的** —— 它的正文和工具调用还没产生。
   *
   *   如果直接拿 `snapshot()` 去构造请求，就会把这条空消息发给 API：
   *
   *     { role: 'assistant', content: '' }
   *
   *   而思考模式下，每条 assistant 消息都必须带 reasoning_content，
   *   这条空消息既没有正文也没有 reasoning_content → API 直接 400：
   *
   *     The `reasoning_content` in the thinking mode must be passed back to the API.
   *
   * 所以请求用的历史必须是「**已经完成的历史 + 本次用户输入**」，
   * 不含正在写的那一条。
   */
  historyForRequest(): Message[] {
    const draftId = this.currentStepMessageId
    const result: Message[] = []
    for (const message of this.list) {
      // 只排除"当前 step 的草稿"。上一步的 assistant 消息在 step.end 时
      // 已经冻结、currentStepMessageId 也已清空，所以会正常包含进来。
      if (draftId !== null && message.id === draftId) continue
      result.push(structuredClone(message))
    }
    return result
  }

  /**
   * 吃进一条事件，更新投影。
   *
   * ⚠️ 这里只处理 SessionEvent。StreamFrame（各种 delta）**不参与投影** ——
   * 它们的内容最终都会由 text.done / thinking.done 完整给出。
   * 这正是「delta 不落盘也不影响还原」的原因。
   */
  apply(event: SessionEvent): void {
    switch (event.type) {
      // ── 用户输入 ───────────────────────────────────────────────────────
      case 'turn.start': {
        this.push({
          id: event.input.messageId,
          role: 'user',
          parts: [{ type: 'text', text: event.input.text }],
          createdAt: event.at,
        })
        return
      }

      // ── 一次模型请求开始：先给 assistant 消息占位 ─────────────────────
      case 'step.start': {
        // 占位很重要：后面 tool.result 追加的 tool 消息必须排在它后面，
        // 否则历史顺序会变成 [tool, assistant]，模型会看不懂。
        this.push({
          id: event.messageId,
          role: 'assistant',
          parts: [],
          createdAt: event.at,
        })
        this.currentStepMessageId = event.messageId
        return
      }

      case 'step.end': {
        // 冻住这一步的 assistant 消息：它已经完整了
        if (this.currentStepMessageId !== null) {
          this.frozen.add(this.currentStepMessageId)
          this.currentStepMessageId = null
        }
        return
      }

      // ── 文本收口 ───────────────────────────────────────────────────────
      case 'text.done': {
        const message = this.assertMutable(event.messageId, 'text.done')
        message.parts.push({ type: 'text', text: event.text })
        return
      }

      case 'thinking.done': {
        const message = this.assertMutable(event.messageId, 'thinking.done')
        message.thinking = event.text
        return
      }

      // ── 工具调用：先占位，再填参数 ─────────────────────────────────────
      case 'tool.call.start': {
        const message = this.assertMutable(event.messageId, 'tool.call.start')
        this.ensureToolCallPart(message, event.callId, event.name)
        return
      }

      case 'tool.call.ready': {
        const message = this.assertMutable(event.messageId, 'tool.call.ready')
        const part = this.ensureToolCallPart(message, event.callId, event.name)
        part.args = event.args
        // 解析成功后不该再有 argsRaw（两者互斥）
        delete part.argsRaw
        return
      }

      case 'tool.call.invalid': {
        const message = this.assertMutable(event.messageId, 'tool.call.invalid')
        const part = this.ensureToolCallPart(message, event.callId, event.name)
        // 保留原始字符串，回传时原样还给模型
        part.argsRaw = event.raw
        delete part.args

        // ⚠️ 这里**必须**同时产出一条 tool 消息。
        //
        // 直觉上「参数非法 = 没执行 = 没有结果」，但线格式的硬性要求是：
        // assistant 消息里每个 tool_calls 条目，后面都必须跟一条对应的
        // {role:'tool', tool_call_id} —— 少了任何一条，下一次请求就是 400。
        //
        // 所以「非法参数」也要作为一次"失败的调用结果"回给模型，
        // 让它自己看见错误并修正。这既满足了 API 契约，也正好是
        // 「回填错误让模型自纠」这个设计的落地点。
        this.push({
          id: event.callId,
          role: 'tool',
          parts: [
            {
              type: 'tool_result',
              callId: event.callId,
              name: event.name,
              ok: false,
              content: '',
              error: event.error,
            },
          ],
          createdAt: event.at,
        })
        return
      }

      // ── 工具结果 ───────────────────────────────────────────────────────
      case 'tool.result': {
        this.push({
          // 用 callId 当消息 id：确定性派生，不需要额外分配
          id: event.callId,
          role: 'tool',
          parts: [
            {
              type: 'tool_result',
              callId: event.callId,
              name: event.name,
              ok: event.ok,
              content: event.content,
              ...(event.error ? { error: event.error } : {}),
            },
          ],
          createdAt: event.at,
        })
        return
      }

      case 'tool.call.cancelled': {
        // 取消也要留下「这个调用发生过」的记录，否则历史里会出现
        // 「模型请求了工具但什么都没发生」的断层
        this.push({
          id: event.callId,
          role: 'tool',
          parts: [
            {
              type: 'tool_result',
              callId: event.callId,
              name: event.name,
              ok: false,
              content: '',
              error: {
                code: event.reason === 'timeout' ? 'tool.timeout' : 'cancelled',
                message: `工具调用未完成（${event.reason}）`,
                retryable: false,
              },
            },
          ],
          createdAt: event.at,
        })
        return
      }

      // ── 不影响消息内容的事件 ───────────────────────────────────────────
      // 这些事件对 UI / 计费 / 排障有用，但不改变对话历史。
      case 'turn.end':
      case 'session.created':
      case 'error':
      case 'llm.retry':
      case 'context.compacted':
      case 'context.cleared':
      case 'note.written':
      case 'title.updated':
        return
    }
  }

  // ═════════════════════════════════════════════════════════════════════════
  // 内部工具
  // ═════════════════════════════════════════════════════════════════════════

  private push(message: Message): void {
    // id 冲突是好几个 bug 的共同表现，这里直接炸掉而不是静默覆盖。
    // 会撞 id 的典型情况：投影器被复用、或者两个 step 用了同一个 messageId。
    if (this.index.has(message.id)) {
      throw new Error(
        `投影器收到重复消息 id "${message.id}"。` +
          `这通常意味着事件的 messageId 分配有问题，或者同一个 Projector 被用来投影了两份日志。`,
      )
    }
    this.index.set(message.id, this.list.length)
    this.list.push(message)
  }

  private find(messageId: string): Message {
    const at = this.index.get(messageId)
    if (at === undefined) {
      throw new Error(`投影时找不到消息 "${messageId}" —— 事件顺序可能不对（缺少 step.start？）`)
    }
    return this.list[at] as Message
  }

  /**
   * 拿到一条**可写**的消息。
   *
   * 如果它已经被冻结，说明事件顺序有问题（比如 step.end 之后又来了 text.done）。
   * 这种情况必须显式炸掉：静默忽略会让日志和投影悄悄不一致，
   * 而这种不一致最难排查。
   */
  private assertMutable(messageId: string, eventType: string): Message {
    if (this.frozen.has(messageId)) {
      throw new Error(`消息 "${messageId}" 已冻结，不能再被 ${eventType} 修改`)
    }
    return this.find(messageId)
  }

  /**
   * 确保 assistant 消息里有对应 callId 的 tool_call part，返回它。
   *
   * 为什么是「确保」而不是「新建」：`tool.call.start` 建它，`tool.call.ready`
   * 要往里填 args。后者不能重复添加一个 part，所以要能取回已有的那个。
   */
  private ensureToolCallPart(message: Message, callId: string, name: string): ToolCallPart {
    for (const part of message.parts) {
      if (part.type === 'tool_call' && part.id === callId) return part
    }
    const created: ToolCallPart = { type: 'tool_call', id: callId, name }
    message.parts.push(created)
    return created
  }
}

/**
 * 便捷函数：把一整串事件投影成消息数组。
 *
 * 用于「重放日志」的场景（阶段 4）。它内部就是 new 一个 Projector 逐条 apply。
 */
export function project(events: Iterable<SessionEvent>): Message[] {
  const projector = new Projector()
  for (const event of events) {
    projector.apply(event)
  }
  return projector.snapshot()
}
