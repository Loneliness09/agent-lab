/**
 * ═══════════════════════════════════════════════════════════════════════════
 * 存储层：事件日志
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * 阶段 1 只有内存实现。但**接口先按落盘的思路设计** —— 这样阶段 4 换成
 * JSONL 文件时，上层代码一行都不用改。
 *
 * ── 为什么先定接口再实现 ──────────────────────────────────────────────────
 *
 * 如果现在直接用一个 `SessionEvent[]` 数组，等要落盘时会发现：
 * 「谁在什么时候 append」「seq 由谁校验」「读的时候要不要过滤」
 * 这些决定散落在各处，改起来很痛苦。
 *
 * 定成接口之后，边界很清楚：
 *   写 → 只能通过 append，且 append 会校验 seq 不变量
 *   读 → all() 全量 / readAfter(seq) 增量（断线续传用）
 *
 * ── 一个刻意的设计：append 是「不可变」的 ─────────────────────────────────
 *
 * 存进去的事件不应该再被修改。所以 append 时会做一次浅冻结（`Object.freeze`）。
 * 阶段 4 写文件时这就更重要了：已经落盘的东西再被改，日志就和内存不一致了。
 *
 *   ⚠️ 冻结是浅的：事件里的 `input`、`config` 这些嵌套对象仍可被改。
 *     阶段 1 够用；真要严谨得深冻结，但那会拖慢热路径，暂时不值得。
 */

import type { SessionEvent } from '../protocol/events.ts'

/** 事件存储的契约。阶段 4 会用 JSONL 文件实现同一个接口。 */
export interface EventStore {
  /** 追加一条事件。**会校验 seq 必须等于上一条 + 1**（不变量 1）。 */
  append(event: SessionEvent): void

  /** 全部事件（只读视图）。 */
  all(): readonly SessionEvent[]

  /**
   * 取 `seq > after` 的事件 —— 断线续传用。
   *
   * 注意参数语义是「严格大于」：客户端说"我最后收到 42"，
   * 服务端就应该从 43 开始补，不能把 42 再发一遍。
   */
  readAfter(after: number): SessionEvent[]

  /** 最后一条事件的 seq；空日志返回 0。 */
  lastSeq(): number

  /** 事件条数。 */
  size(): number
}

/**
 * 内存事件日志。
 *
 * 阶段 1 的 CLI 用完就丢；阶段 4 会加一个写文件的实现，接口不变。
 */
export class MemoryEventStore implements EventStore {
  private readonly events: SessionEvent[] = []

  append(event: SessionEvent): void {
    const expected = this.events.length + 1

    // ── 不变量 1 的执行点 ──────────────────────────────────────────────
    //
    // 「seq 严格递增、从 1 开始、稠密无空洞」不是靠自觉，是在这里挡住的。
    // 任何产出者如果自己编号、或者漏发一条，都会在第一次 append 时炸掉。
    //
    // 为什么要炸而不是自动修正：自动补号会让日志和实际发生的事情不符，
    // 而这种偏差在排查时极难发现 —— 宁可早崩。
    if (event.seq !== expected) {
      throw new Error(
        `事件 seq 不连续：期望 ${expected}，收到 ${event.seq}` +
          `（type=${event.type}）。` +
          `这通常意味着有事件没有落盘，或者 seq 分配器被重置了。`,
      )
    }

    // 浅冻结：防止存进来之后又被改
    this.events.push(Object.freeze({ ...event }) as SessionEvent)
  }

  all(): readonly SessionEvent[] {
    return this.events
  }

  readAfter(after: number): SessionEvent[] {
    // 因为 seq 稠密且从 1 开始，seq 和数组下标的关系是 seq = index + 1，
    // 所以可以直接切片 —— 不需要遍历比较。
    //
    // ⚠️ 这个优化只在「稠密」成立时才对。如果不变量 1 被破坏，这里会静默出错，
    //    所以上面的 append 校验是这里敢这么写的前提。
    const startIndex = Math.max(0, after)
    return this.events.slice(startIndex)
  }

  lastSeq(): number {
    return this.events.length
  }

  size(): number {
    return this.events.length
  }
}
