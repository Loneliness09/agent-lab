/**
 * ═══════════════════════════════════════════════════════════════════════════
 * 协议层 ①：事件类型
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * 这个文件只做一件事：把 `docs/01-protocol.md` 里的类型定义落到代码里。
 * 它不含任何逻辑，所以你读它的时候不需要想「这行在干什么」，只需要对照协议文档。
 *
 * ── 为什么要有这一层 ──────────────────────────────────────────────────────
 *
 * agent 的难点不是「调一次模型」，而是「状态怎么组织」。这个文件定义了
 * 整个项目里**唯一的一套事实描述方式**：发生了什么，就用一条事件记下来。
 *
 *   模型说了什么  →  text.done / thinking.done
 *   模型想调工具  →  tool.call.start / tool.call.ready
 *   工具结果如何  →  tool.result
 *   这轮结束了    →  turn.end
 *
 * 后面所有东西（UI、日志、断线续传、审计）都是从这些事件**推导**出来的，
 * 没有任何一处可以绕过事件直接改状态。这条纪律保证了「重放日志 = 还原现场」。
 *
 * ── 三层数据（见协议 §1.1）────────────────────────────────────────────────
 *
 *   Message       模型的输入输出（一整条，没有 seq）
 *   SessionEvent  会话状态的变化（有 seq，落盘，是真相）
 *   StreamFrame   传输层产物（没有 seq，不落盘，可丢）
 *
 * 本文件负责后两层。Message 在 messages.ts。
 *
 * ── 一句话判据 ────────────────────────────────────────────────────────────
 *
 *   「去掉它之后，重放日志还能不能得到同样的会话？」
 *     能  → StreamFrame
 *     不能 → SessionEvent
 *
 * 所以 `text.delta`（流式增量）是 StreamFrame —— 因为 `text.done` 已经包含了
 * 完整正文，重放时用不到那些碎片。而 `tool.result` 是 SessionEvent ——
 * 少了它就不知道工具到底读没读过那个文件。
 */

/** 协议版本。破坏性改动时 +1，见协议文档 §13。 */
export const PROTOCOL_VERSION = 2 as const

// ═══════════════════════════════════════════════════════════════════════════
// 一、通用类型
// ═══════════════════════════════════════════════════════════════════════════

/**
 * ISO 8601 时间戳，例如 `"2026-11-29T08:15:00.000Z"`。
 *
 * 为什么用字符串而不是 Date 对象：事件要序列化成 JSON 落盘/传输，
 * Date 序列化后会变成字符串，反序列化又得手动转回来 —— 直接用字符串省掉这一层。
 * （代价是排序要按字符串比，但 ISO 8601 的字典序恰好等于时间序，所以没问题。）
 */
export type IsoTimestamp = string

/**
 * 一个 turn 开始的运行配置。
 *
 * 为什么要记进事件（协议 §3.1 / 评审 P1-6）：
 *   ① 重放可复现 —— 半年后回看这个 turn，能知道当时用的什么模型、开没开思考
 *   ② 计费可归因 —— token 花在哪个配置上
 *   ③ `turn.budget` 可判定 —— 不记 maxSteps，就不知道预算是多少
 *
 * ⚠️ 刻意不记 temperature：DeepSeek 的思考模式会忽略它（不报错、静默无效），
 *   记进去会让人误以为它起作用了。
 */
export interface TurnConfig {
  model: string
  thinking: { enabled: boolean; effort?: 'low' | 'high' | 'max' }
  maxSteps: number
  maxParallelToolCalls: number
  /**
   * 工具集指纹，例如 `"readFile@1"`。
   *
   * 为什么需要：工具变了，同样的对话历史可能产生不同结果。
   * 记一个指纹，回放时能立刻看出「这次用的工具集和上次不一样」。
   */
  toolsetVersion: string
}

/**
 * 一次模型请求的 token 消耗。
 *
 * ⚠️ 唯一权威是 `step.end.usage`（协议 §10.1）。一次模型请求 = 一份 usage。
 * `turn.end.usage` 只是各 step 的累加，作为冗余字段存在，测试里会校验两者相等。
 */
export interface Usage {
  inputTokens: number
  outputTokens: number
  /** 命中前缀缓存的输入 token。DeepSeek 这部分价格低一个数量级。 */
  cachedInputTokens?: number
  /** 思考过程消耗的 token（包含在 outputTokens 里，单独列出来便于观察）。 */
  reasoningTokens?: number
}

/**
 * turn 的终止方式。**只有这一种**（协议里明确说过：v1 有三套，已收敛）。
 *
 * v1 同时存在 `turn.end`、`turn.aborted`、`error(scope=turn)` 三种表示，
 * 客户端要 switch 三处。现在统一成 `turn.end.kind`：
 *
 *   completed  模型正常收尾
 *   length     撞到输出长度上限
 *   budget     撞到 maxSteps 或 token 预算
 *   aborted    用户取消
 *   error      出错了，详情在 `error` 字段
 */
export type TurnEndKind = 'completed' | 'length' | 'budget' | 'aborted' | 'error'

/** 一个 step 为什么结束。 */
export type StepEndReason = 'tool_calls' | 'stop' | 'length' | 'aborted' | 'error'

/**
 * 错误归属。
 *
 * ⚠️ 没有 `'tool'` —— 工具错误只走 `tool.result.error`（协议 §10.1）。
 * 否则「每个 tool.call 必有 result」和「错误发 error 事件」会打架：
 * 到底该发哪一个？两套并存就等于两套真相。
 */
export type ErrorScope = 'model' | 'turn' | 'session'

/** 结构化错误信息。 */
export interface ProtocolError {
  code: string
  message: string
  /** 客户端是否值得重试。注意这是**建议**，服务端不会自动重试 turn。 */
  retryable: boolean
}

// ═══════════════════════════════════════════════════════════════════════════
// 二、SessionEvent —— 有 seq、落盘、是真相
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 所有 SessionEvent 共享的字段。
 *
 * 注意这里没有 `type` 字段 —— 它在下面的 Payload 联合里，
 * 这样 TypeScript 才能把整个联合类型收窄（discriminated union）。
 */
export interface SessionEventContext {
  /** 协议版本 */
  v: typeof PROTOCOL_VERSION
  /**
   * 会话内严格递增的序号，从 1 开始，**稠密无空洞**。
   *
   * 为什么能保证稠密：只有 SessionEvent 占号，StreamFrame 不占（协议 §1.5）。
   * 断线续传就是靠它：客户端说「我最后收到 42」，服务端补 43 之后的。
   */
  seq: number
  at: IsoTimestamp
  sessionId: string
  /** 属于哪个 turn（会话级事件如 session.created 没有） */
  turnId?: string
  /** 属于哪个 step */
  stepId?: string
}

/**
 * 所有 SessionEvent 的「载荷」联合。
 *
 * 每种事件 = 一个 `type` 字面量 + 它自己的字段。新增事件只往这个联合里加一项，
 * 已有事件不动 —— 这就是协议文档 §13 说的「只能扩展」。
 */
export type SessionEventPayload =
  // ── 会话级 ────────────────────────────────────────────────────────────
  | { type: 'session.created'; title: string }

  // ── turn 生命周期 ──────────────────────────────────────────────────────
  | {
      type: 'turn.start'
      input: { messageId: string; text: string }
      config: TurnConfig
    }
  | {
      type: 'turn.end'
      /** 终止方式；详情见 TurnEndKind */
      kind: TurnEndKind
      /** 本 turn 全部 step 的累加（冗余字段，测试里校验） */
      usage?: Usage
      /** 仅 kind === 'error' 时存在 */
      error?: ProtocolError
    }

  // ── step 生命周期 ──────────────────────────────────────────────────────
  | {
      type: 'step.start'
      /** 在一次 turn 内从 0 连续递增 */
      index: number
      /**
       * 这一步将要产出的 assistant 消息 id。
       *
       * 为什么提前给：客户端收到 `step.start` 就能先把消息气泡占好位，
       * 后面 `text.done` 直接往里填，不用再处理「消息突然凭空出现」。
       */
      messageId: string
    }
  | {
      type: 'step.end'
      index: number
      reason: StepEndReason
      /**
       * 本次模型请求的 token 消耗 —— **usage 的唯一权威**。
       * step 因取消/出错而没拿到响应时，这个字段不存在。
       */
      usage?: Usage
      /** 第几次尝试（重试用；阶段 1 恒为 1） */
      attempt?: number
    }

  // ── 文本收口 ───────────────────────────────────────────────────────────
  | { type: 'text.done'; messageId: string; text: string }
  | { type: 'thinking.done'; messageId: string; text: string }

  // ── 工具调用 ───────────────────────────────────────────────────────────
  | {
      type: 'tool.call.start'
      /** 挂到哪条 assistant 消息上（事件投影时要用） */
      messageId: string
      callId: string
      name: string
    }
  | {
      type: 'tool.call.ready'
      messageId: string
      callId: string
      name: string
      /** 已解析的参数对象。⚠️ 只在这里出现，delta 阶段绝不给半成品。 */
      args: unknown
    }
  | {
      type: 'tool.call.invalid'
      messageId: string
      callId: string
      name: string
      /** 原始非法 JSON 字符串：必须原样回传给模型，它才能自己修正 */
      raw: string
      error: ProtocolError
    }
  | {
      type: 'tool.result'
      stepId: string
      callId: string
      name: string
      ok: boolean
      /**
       * ⚠️ 完整内容，不是预览。
       *
       * 这是 v2 相对 v1 最重要的修正：v1 只给 preview，导致「重放日志无法重建会话」。
       * 可能很大（一个 100 KB 的文件），但日志在磁盘上，几百 KB 不算什么；
       * 丢掉它就真的丢了。
       */
      content: string
      /** 从 content 派生的 UI 便利字段（截断后的），不是第二份真相 */
      preview: string
      bytes: number
      truncated: boolean
      durationMs: number
      /** ok === false 时才有 */
      error?: ProtocolError
    }
  | {
      type: 'tool.call.cancelled'
      stepId: string
      callId: string
      name: string
      reason: 'cancelled' | 'timeout' | 'interrupted'
    }

  // ── 错误与重试 ─────────────────────────────────────────────────────────
  | ({ type: 'error'; scope: ErrorScope } & ProtocolError)
  | {
      type: 'llm.retry'
      stepId: string
      attempt: number
      delayMs: number
      code: string
    }

  // ── 为后续阶段预留（现在不会发出，但类型已定）────────────────────────
  | { type: 'context.compacted'; droppedSeqs: number[]; summary: string }
  | { type: 'context.cleared'; callIds: string[]; savedBytes: number }
  | { type: 'note.written'; path: string; title: string }
  | { type: 'title.updated'; title: string }

/**
 * 完整的 SessionEvent 类型。
 *
 * `SessionEventPayload` 是联合类型，与 `SessionEventContext` 交叉之后，
 * TypeScript 会自动把它「分配」成各成员的交叉 —— 于是一个
 * `switch (event.type)` 就能把 `event` 收窄到具体那种事件，拿到它独有的字段。
 *
 * 这是 TypeScript 里最有用的模式之一，叫 discriminated union（可辨识联合）。
 */
export type SessionEvent = SessionEventPayload & SessionEventContext

/** 所有 SessionEvent 的 `type` 字面量集合，用于穷尽性检查。 */
export type SessionEventType = SessionEventPayload['type']

// ═══════════════════════════════════════════════════════════════════════════
// 三、StreamFrame —— 没有 seq、不落盘、可丢
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 续传快照。
 *
 * 为什么需要它：delta 不落盘，所以断线重连时「已经流出但还没收口」的那部分正文
 * 无法从日志补回来。服务端在重连时发一条 `turn.resume`，用一次快照补上。
 *
 * 客户端收到它应当**替换**草稿，而不是追加 —— 否则会重复。
 */
export interface ResumeSnapshot {
  messageId?: string
  text?: string
  thinking?: string
  /** 正在执行、还没出结果的工具调用 */
  inFlight: Array<{ callId: string; name: string; argsRaw?: string }>
}

/**
 * 所有 StreamFrame 的载荷联合。
 *
 * 命名上刻意把工具参数的增量叫 `args.delta` 而不是 `tool.call.args.delta`：
 * `tool.call.*` 是持久化事件的命名空间，而它不是事件。
 */
export type StreamFramePayload =
  | { type: 'text.delta'; messageId: string; delta: string }
  | { type: 'thinking.delta'; messageId: string; delta: string }
  /** 工具参数的**原始 JSON 字符串**碎片。永远不是半解析的对象。 */
  | { type: 'args.delta'; callId: string; delta: string }
  | { type: 'turn.resume'; turnId: string; partial: ResumeSnapshot }
  /** 心跳。SSE 里渲染成注释帧 `: ping`，客户端忽略。 */
  | { type: 'ping' }

/** 完整的 StreamFrame 类型。 */
export type StreamFrame = StreamFramePayload & { v: typeof PROTOCOL_VERSION }

/** agent 产出的东西：要么是事件，要么是帧。传输层两者都发。 */
export type AgentOutput = SessionEvent | StreamFrame

// ═══════════════════════════════════════════════════════════════════════════
// 四、构造与判别
// ═══════════════════════════════════════════════════════════════════════════

/** 构造 SessionEvent 时需要的上下文（由会话状态机提供）。 */
export interface EventStamping {
  sessionId: string
  /** 由 SeqAllocator 分配 */
  seq: number
  /** 不传则用当前时间 */
  at?: IsoTimestamp
  turnId?: string
  stepId?: string
}

/**
 * 给载荷盖上「时间戳 + 序号 + 会话 id」这几个章，得到完整事件。
 *
 * 为什么要强行盖章而不是让调用方自己拼：`seq` 一旦被各个产出者自己编，
 * 就必然出现重复或乱序。集中分配是不变量 1 的前提。
 */
export function stampEvent(
  stamping: EventStamping,
  payload: SessionEventPayload,
): SessionEvent {
  const base: SessionEventContext = {
    v: PROTOCOL_VERSION,
    seq: stamping.seq,
    at: stamping.at ?? new Date().toISOString(),
    sessionId: stamping.sessionId,
  }
  // 可选字段：只有真的有值时才写进去，避免序列化出一堆 `"turnId": undefined`
  if (stamping.turnId !== undefined) base.turnId = stamping.turnId
  if (stamping.stepId !== undefined) base.stepId = stamping.stepId

  return { ...base, ...payload } as SessionEvent
}

/** 给载荷盖上协议版本，得到 StreamFrame。**不分配 seq**。 */
export function makeFrame(payload: StreamFramePayload): StreamFrame {
  return { v: PROTOCOL_VERSION, ...payload } as StreamFrame
}

/**
 * 判别一个 `AgentOutput` 是事件还是帧。
 *
 * 判据就是有没有 `seq` —— 因为 `seq` 正是「是不是真相」的标志。
 * 用 `in` 而不是 `item.seq !== undefined`：前者对类型收窄更可靠。
 */
export function isSessionEvent(item: AgentOutput): item is SessionEvent {
  return 'seq' in item
}

/** 与 `isSessionEvent` 相反。 */
export function isStreamFrame(item: AgentOutput): item is StreamFrame {
  return !('seq' in item)
}

// ═══════════════════════════════════════════════════════════════════════════
// 五、序号分配器
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 会话内序号分配器。
 *
 * 规则（协议 §1.5）：
 *   · 只有 SessionEvent 调 `next()`，StreamFrame 不调
 *   · 从 1 开始，每次 +1，永不复用、永不回退
 *
 * 于是日志里的 seq 一定是连续的 1,2,3,... —— 断线续传时
 * 「补发 seq > N 的全部事件」这句话没有歧义。
 */
export class SeqAllocator {
  /**
   * 下一个要发出的序号。
   *
   * 用 `private` 只是给读代码的人看，运行期没有这个限制 ——
   * 它是 TS 的类型层修饰符，会被类型擦除掉（所以符合 erasableSyntaxOnly）。
   */
  private nextValue: number

  /** `startAt` 用于从磁盘恢复：传入「日志里最大 seq + 1」即可接着编号。 */
  constructor(startAt = 1) {
    if (!Number.isInteger(startAt) || startAt < 1) {
      throw new RangeError(`SeqAllocator 起始值必须是 >= 1 的整数，收到 ${startAt}`)
    }
    this.nextValue = startAt
  }

  /** 取走一个序号。 */
  next(): number {
    const value = this.nextValue
    this.nextValue += 1
    return value
  }

  /** 只看下一个会是多少，不消耗。 */
  peek(): number {
    return this.nextValue
  }
}
