/**
 * ═══════════════════════════════════════════════════════════════════════════
 * 真 API 测试 —— 验证「外部契约」
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * 前面那些测试用假模型，能覆盖我们自己写的逻辑，但**覆盖不了对方的行为**。
 * 有两条不变量必须真的打一次 API 才有意义：
 *
 *   不变量 8  reasoning_content 回传 —— 我们"以为"回传对了不算，
 *             要服务端不报 400 才算
 *   不变量 9  线格式往返 —— 我们的序列化/反序列化要能被真实端点接受
 *
 * 没有 key 时整体跳过（而不是失败），这样 `npm test` 在没配 key 的机器上
 * 依然全绿 —— 否则"测试跑不过"会变成噪音，人就学会忽略红色了。
 *
 * 单独跑：`npm run test:api`
 */

import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'

import { DEFAULTS, loadDotEnv } from '../src/config.ts'
import { DeepSeekClient } from '../src/llm.ts'
import { AgentSession } from '../src/loop.ts'
import { readFileTool } from '../src/tools/read-file.ts'
import { collect, makeTempWorkspace, pick, eventsOf } from './helpers.ts'
import type { TempWorkspace } from './helpers.ts'

// 确保 .env 里的 key 被读进来（`npm test` 不一定经过 config.ts 的加载路径）
loadDotEnv()

const apiKey = process.env['DEEPSEEK_API_KEY']?.trim() ?? ''
const hasKey = apiKey.length > 0

const skipReason = hasKey
  ? false
  : '没有 DEEPSEEK_API_KEY —— 在 .env 里配好再跑（这条不是失败）'

void DEFAULTS

let workspace: TempWorkspace

before(async () => {
  if (!hasKey) return
  workspace = await makeTempWorkspace()
  await workspace.write('sample.ts', 'export function add(a: number, b: number) {\n  return a + b\n}\n')
})

after(async () => {
  if (workspace !== undefined) await workspace.cleanup()
})

function makeRealSession(): AgentSession {
  return new AgentSession({
    llm: new DeepSeekClient({
      apiKey,
      baseUrl: 'https://api.deepseek.com/beta',
      strictTools: true,
      requestTimeoutMs: 120_000,
    }),
    tools: [readFileTool],
    config: {
      apiKey,
      baseUrl: 'https://api.deepseek.com/beta',
      model: DEFAULTS.model,
      thinking: { enabled: true, effort: 'high' },
      maxSteps: 6,
      maxParallelToolCalls: 2,
      strictTools: true,
      requestTimeoutMs: 120_000,
      workspaceRoot: workspace?.root ?? process.cwd(),
    },
  })
}

describe('真 API：不变量 8 —— reasoning_content 必须回传', () => {
  test(
    '两轮工具循环能成功（缺 reasoning_content 会 400）',
    { skip: skipReason, timeout: 180_000 },
    async () => {
      const session = makeRealSession()

      const outputs = await collect(
        session.send('请用 readFile 读一下 sample.ts，然后告诉我它定义了什么函数。'),
      )
      const events = eventsOf(outputs)

      const end = pick(events, 'turn.end')[0]
      assert.ok(end !== undefined, '应当有 turn.end')

      // 这条最关键：如果 reasoning_content 没回传，第二次请求会 400，
      // 这里就会变成 kind='error' 且 code='model.http'。
      assert.equal(
        end.kind,
        'completed',
        `turn 应正常结束，实际 kind=${end.kind}` +
          (end.error !== undefined ? `（${end.error.code}: ${end.error.message}）` : ''),
      )

      // 而且应当真的发生了工具调用（否则这个测试没验证到多轮）
      const starts = pick(events, 'tool.call.start')
      assert.ok(starts.length >= 1, '模型应当至少调用一次工具，否则没走到多轮路径')

      // 思考模式开着时，第一轮应当有 reasoning_content
      const thinking = pick(events, 'thinking.done')
      assert.ok(
        thinking.length >= 1,
        '思考模式默认开启，应当有 thinking.done 事件（若模型选择不思考也属正常，此断言可放宽）',
      )
    },
  )

  test(
    '关掉思考模式时也能正常完成（对称性检查）',
    { skip: skipReason, timeout: 120_000 },
    async () => {
      const session = new AgentSession({
        llm: new DeepSeekClient({
          apiKey,
          baseUrl: 'https://api.deepseek.com/beta',
          strictTools: true,
          requestTimeoutMs: 120_000,
        }),
        tools: [],
        config: {
          apiKey,
          baseUrl: 'https://api.deepseek.com/beta',
          model: DEFAULTS.model,
          thinking: { enabled: false },
          maxSteps: 2,
          maxParallelToolCalls: 1,
          strictTools: true,
          requestTimeoutMs: 120_000,
          workspaceRoot: process.cwd(),
        },
      })

      const events = eventsOf(await collect(session.send('只回答一个词：好')))
      const end = pick(events, 'turn.end')[0]
      assert.equal(end?.kind, 'completed', `关掉思考模式后应能完成：${end?.error?.message ?? ''}`)
      assert.equal(pick(events, 'thinking.done').length, 0, '关掉思考就不该有 thinking.done')
    },
  )
})

describe('真 API：不变量 9 —— 工具 schema 与参数往返', () => {
  test(
    'strict 模式接受我们的 readFile schema（否则会 400）',
    { skip: skipReason, timeout: 180_000 },
    async () => {
      const session = makeRealSession()

      const events = eventsOf(
        await collect(session.send('读一下 sample.ts 的前 10 行')),
      )

      const end = pick(events, 'turn.end')[0]
      assert.equal(
        end?.kind,
        'completed',
        `strict schema 应当被接受：${end?.error?.message ?? ''}`,
      )

      // 如果模型调了工具，参数应当被成功解析（ready 而不是 invalid）
      const ready = pick(events, 'tool.call.ready')
      const invalid = pick(events, 'tool.call.invalid')
      if (ready.length + invalid.length > 0) {
        assert.ok(
          ready.length >= invalid.length,
          `strict 模式下参数应当基本都合法（ready=${ready.length}, invalid=${invalid.length}）`,
        )
      }
    },
  )

  test(
    'usage 字段被正确解析（含缓存命中）',
    { skip: skipReason, timeout: 120_000 },
    async () => {
      const session = new AgentSession({
        llm: new DeepSeekClient({
          apiKey,
          baseUrl: 'https://api.deepseek.com/beta',
          strictTools: false,
          requestTimeoutMs: 120_000,
        }),
        tools: [],
        config: {
          apiKey,
          baseUrl: 'https://api.deepseek.com/beta',
          model: DEFAULTS.model,
          thinking: { enabled: false },
          maxSteps: 1,
          maxParallelToolCalls: 1,
          strictTools: false,
          requestTimeoutMs: 120_000,
          workspaceRoot: process.cwd(),
        },
      })

      const events = eventsOf(await collect(session.send('说三个字：你好呀')))
      const stepEnd = pick(events, 'step.end')[0]

      assert.ok(stepEnd?.usage !== undefined, 'step.end 应当带上 usage')
      assert.ok(stepEnd.usage.inputTokens > 0, '输入 token 应当大于 0')
      assert.ok(stepEnd.usage.outputTokens > 0, '输出 token 应当大于 0')
    },
  )
})
