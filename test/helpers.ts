/**
 * ═══════════════════════════════════════════════════════════════════════════
 * 测试辅助
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * 测试代码也是要读的代码。这个文件把「造一个会话、跑一轮、把事件收集起来」
 * 这几件重复的事封起来，让每个测试只剩下它真正要断言的那一件事。
 */

import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { AppConfig } from '../src/config.ts'
import type { ScriptedStep } from '../src/llm.ts'
import { ScriptedLlm } from '../src/llm.ts'
import { AgentSession } from '../src/loop.ts'
import type { AgentOutput, SessionEvent } from '../src/protocol/events.ts'
import type { ToolDefinition, ToolOutcome } from '../src/tools/types.ts'

/** 一份测试用的最小配置。不需要真的 key。 */
export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    apiKey: 'test-key',
    baseUrl: 'http://localhost:0/never-used',
    model: 'deepseek-flash',
    thinking: { enabled: true, effort: 'high' },
    maxSteps: 10,
    maxParallelToolCalls: 2,
    strictTools: true,
    requestTimeoutMs: 5_000,
    workspaceRoot: process.cwd(),
    ...overrides,
  }
}

/** 造一个脚本化会话。 */
export function makeSession(
  steps: ScriptedStep[],
  options: {
    tools?: ToolDefinition[]
    config?: Partial<AppConfig>
    systemPrompt?: string
  } = {},
): { session: AgentSession; llm: ScriptedLlm } {
  const llm = new ScriptedLlm(steps)
  const session = new AgentSession({
    llm,
    tools: options.tools ?? [],
    config: testConfig(options.config),
    ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
  })
  return { session, llm }
}

/** 把一次 `send()` 产出的所有东西收成数组。 */
export async function collect(iterable: AsyncIterable<AgentOutput>): Promise<AgentOutput[]> {
  const outputs: AgentOutput[] = []
  for await (const output of iterable) {
    outputs.push(output)
  }
  return outputs
}

/**
 * 从混合输出里挑出会话事件。
 *
 * 阶段 1 没有 StreamFrame，所以理论上全是事件 —— 但显式过滤能让
 * 阶段 2 加了 delta 之后这些测试不用改。
 */
export function eventsOf(outputs: AgentOutput[]): SessionEvent[] {
  return outputs.filter((output): output is SessionEvent => 'seq' in output)
}

/** 按类型筛选事件。 */
export function pick<T extends SessionEvent['type']>(
  events: SessionEvent[],
  type: T,
): Array<Extract<SessionEvent, { type: T }>> {
  return events.filter((event): event is Extract<SessionEvent, { type: T }> => event.type === type)
}

// ───────────────────────────────────────────────────────────────────────────
// 临时工作区
// ───────────────────────────────────────────────────────────────────────────

export interface TempWorkspace {
  root: string
  /** 写一个文件（自动建父目录） */
  write(relativePath: string, content: string): Promise<void>
  /** 用完清理 */
  cleanup(): Promise<void>
}

/**
 * 造一个临时目录当作工具的 workspaceRoot。
 *
 * 为什么不在项目目录里测：工具测试会涉及"越界访问"，如果拿真实项目当工作区，
 * 一个路径围栏的 bug 就可能读到不该读的文件。临时目录隔离得更彻底。
 */
export async function makeTempWorkspace(): Promise<TempWorkspace> {
  const root = await mkdtemp(join(tmpdir(), 'agent-lab-test-'))

  return {
    root,
    async write(relativePath: string, content: string): Promise<void> {
      const full = join(root, relativePath)
      const dir = join(full, '..')
      await mkdir(dir, { recursive: true })
      await writeFile(full, content, 'utf8')
    },
    async cleanup(): Promise<void> {
      await rm(root, { recursive: true, force: true })
    },
  }
}

// ───────────────────────────────────────────────────────────────────────────
// 造工具
// ───────────────────────────────────────────────────────────────────────────

/** 一个最简单的工具：原样返回参数。用来验证循环本身，不掺 IO。 */
export function echoTool(): ToolDefinition {
  return {
    name: 'echo',
    description: '把输入原样返回',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
    parallelSafe: true,
    async execute(args: unknown): Promise<ToolOutcome> {
      return { ok: true, content: JSON.stringify(args) }
    },
  }
}

/**
 * 一个会睡一会儿的工具。用来测取消：
 * 有了它，我们才能在工具执行期间按下取消。
 */
export function slowTool(name = 'slow', ms = 60): ToolDefinition {
  return {
    name,
    description: '故意很慢的工具',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    parallelSafe: true,
    async execute(): Promise<ToolOutcome> {
      await new Promise((resolveTimer) => setTimeout(resolveTimer, ms))
      return { ok: true, content: 'done' }
    },
  }
}

/** 一个总是抛异常的工具。用来测「工具炸了不该让整个 turn 崩」。 */
export function throwingTool(): ToolDefinition {
  return {
    name: 'boom',
    description: '总是抛异常',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    parallelSafe: false,
    async execute(): Promise<ToolOutcome> {
      throw new Error('故意炸的')
    },
  }
}
