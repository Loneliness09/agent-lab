/**
 * ═══════════════════════════════════════════════════════════════════════════
 * 循环与协议不变量测试
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * 每个 `test()` 的名字就是它验证的那条不变量（对应协议文档 §10.3）。
 *
 * 用假模型（ScriptedLlm）而不是真 API，原因：
 *   · 确定性：同样的剧本，永远同样的结果
 *   · 免费：不用 token
 *   · 能造难复现的情况（模型给坏 JSON、一次调三个工具、直接报错）
 *
 * 真 API 只用来验证"外部契约"（不变量 8 的服务端行为、不变量 9 的往返），
 * 那些在 api.test.ts 里。
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { LlmError } from '../src/llm.ts'
import { argumentsToWireString, parseArguments } from '../src/protocol/messages.ts'
import type { AgentOutput } from '../src/protocol/events.ts'
import {
  collect,
  echoTool,
  eventsOf,
  makeSession,
  pick,
  slowTool,
  testConfig,
  throwingTool,
} from './helpers.ts'

// ═══════════════════════════════════════════════════════════════════════════
// 不变量 1：seq 稠密递增
// ═══════════════════════════════════════════════════════════════════════════

describe('不变量 1 —— seq 从 1 开始、严格递增、无空洞', () => {
  test('单步 turn 的 seq 是连续的 1..N', async () => {
    const { session } = makeSession([{ content: '你好' }])
    const events = eventsOf(await collect(session.send('在吗')))

    assert.ok(events.length > 0, '应该有事件')
    assert.deepEqual(
      events.map((event) => event.seq),
      Array.from({ length: events.length }, (_, i) => i + 1),
      'seq 必须是从 1 开始的连续整数',
    )
  })

  test('多步 turn（含工具调用）的 seq 依然连续', async () => {
    const { session } = makeSession(
      [
        { thinking: '先看一眼', toolCalls: [{ name: 'echo', args: { text: 'hi' } }] },
        { content: '看完了' },
      ],
      { tools: [echoTool()] },
    )
    const events = eventsOf(await collect(session.send('试一下')))

    assert.deepEqual(
      events.map((event) => event.seq),
      Array.from({ length: events.length }, (_, i) => i + 1),
    )
  })

  test('会话内跨 turn 继续递增（不重头开始）', async () => {
    const { session } = makeSession([{ content: '第一轮' }, { content: '第二轮' }])

    const first = eventsOf(await collect(session.send('一')))
    const second = eventsOf(await collect(session.send('二')))

    const lastFirst = first[first.length - 1]
    const firstSecond = second[0]
    assert.ok(lastFirst !== undefined && firstSecond !== undefined)
    assert.equal(firstSecond.seq, lastFirst.seq + 1, '第二个 turn 应当接着编号')
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 不变量 2：turn 必有终态
// ═══════════════════════════════════════════════════════════════════════════

describe('不变量 2 —— 每个 turn.start 最终必有 turn.end', () => {
  test('正常完成', async () => {
    const { session } = makeSession([{ content: '好' }])
    const events = eventsOf(await collect(session.send('问')))

    assert.equal(pick(events, 'turn.start').length, 1)
    assert.equal(pick(events, 'turn.end').length, 1)
    assert.equal(pick(events, 'turn.end')[0]?.kind, 'completed')
  })

  test('模型报错时也有终态（kind=error）', async () => {
    const { session } = makeSession([
      { throws: { code: 'model.http', message: '限流', retryable: true } },
    ])
    const events = eventsOf(await collect(session.send('问')))

    const ends = pick(events, 'turn.end')
    assert.equal(ends.length, 1)
    assert.equal(ends[0]?.kind, 'error')
    assert.equal(ends[0]?.error?.code, 'model.http')
  })

  test('达到步数上限时终态是 budget（不是 error）', async () => {
    // 剧本里每一步都要调工具，永远不收敛
    const { session } = makeSession(
      Array.from({ length: 3 }, () => ({
        toolCalls: [{ name: 'echo', args: { text: 'again' } }],
      })),
      { tools: [echoTool()], config: { maxSteps: 3 } },
    )
    const events = eventsOf(await collect(session.send('无限循环')))

    assert.equal(pick(events, 'turn.end')[0]?.kind, 'budget')
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 不变量 3：每个工具调用必有终态
// ═══════════════════════════════════════════════════════════════════════════

describe('不变量 3 —— 每个 tool.call.start 必有 result / invalid / cancelled', () => {
  test('成功调用', async () => {
    const { session } = makeSession(
      [
        { toolCalls: [{ name: 'echo', args: { text: 'x' } }] },
        { content: '好了' },
      ],
      { tools: [echoTool()] },
    )
    const events = eventsOf(await collect(session.send('调一下')))

    const starts = pick(events, 'tool.call.start')
    assert.equal(starts.length, 1)

    const terminals = [
      ...pick(events, 'tool.result'),
      ...pick(events, 'tool.call.invalid'),
      ...pick(events, 'tool.call.cancelled'),
    ]
    assert.equal(terminals.length, starts.length, '每个 start 都应该有一个终态')
  })

  test('参数非法时走 invalid，且不执行工具', async () => {
    const { session } = makeSession(
      [
        { toolCalls: [{ name: 'echo', argsRaw: '{"text": ' }] }, // 故意坏 JSON
        { content: '我失败了' },
      ],
      { tools: [echoTool()] },
    )
    const events = eventsOf(await collect(session.send('调一下')))

    assert.equal(pick(events, 'tool.result').length, 0, '参数非法不该产生 tool.result')
    const invalid = pick(events, 'tool.call.invalid')
    assert.equal(invalid.length, 1)
    assert.equal(invalid[0]?.raw, '{"text": ', '原始字符串必须原样保留')
  })

  test('调用不存在的工具时走 invalid，并列出可用工具', async () => {
    const { session } = makeSession(
      [
        { toolCalls: [{ name: '不存在的工具', args: {} }] },
        { content: '好吧' },
      ],
      { tools: [echoTool()] },
    )
    const events = eventsOf(await collect(session.send('调一下')))

    const invalid = pick(events, 'tool.call.invalid')
    assert.equal(invalid.length, 1)
    assert.match(invalid[0]?.error.message ?? '', /echo/, '错误信息里应当提示有哪些工具可用')
  })

  test('工具抛异常时仍然是 tool.result（ok=false），不是崩溃', async () => {
    const { session } = makeSession(
      [
        { toolCalls: [{ name: 'boom', args: {} }] },
        { content: '它炸了' },
      ],
      { tools: [throwingTool()] },
    )
    const events = eventsOf(await collect(session.send('调一下')))

    const results = pick(events, 'tool.result')
    assert.equal(results.length, 1)
    assert.equal(results[0]?.ok, false)
    assert.equal(results[0]?.error?.code, 'tool.execute')
    // 而且 turn 仍然正常结束
    assert.equal(pick(events, 'turn.end')[0]?.kind, 'completed')
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 不变量 4 / 5：step 的序号与边界
// ═══════════════════════════════════════════════════════════════════════════

describe('不变量 4 —— step.index 从 0 连续，start/end 配对', () => {
  test('两步 turn 的 index 是 0 和 1', async () => {
    const { session } = makeSession(
      [
        { toolCalls: [{ name: 'echo', args: { text: 'a' } }] },
        { content: '结束' },
      ],
      { tools: [echoTool()] },
    )
    const events = eventsOf(await collect(session.send('问')))

    assert.deepEqual(
      pick(events, 'step.start').map((event) => event.index),
      [0, 1],
    )
    assert.equal(pick(events, 'step.start').length, pick(events, 'step.end').length)
  })
})

describe('不变量 5 —— step.end 在所有工具结果之后', () => {
  test('tool.result 的 seq 小于所属 step.end 的 seq', async () => {
    const { session } = makeSession(
      [
        { toolCalls: [{ name: 'echo', args: { text: 'a' } }] },
        { content: '结束' },
      ],
      { tools: [echoTool()] },
    )
    const events = eventsOf(await collect(session.send('问')))

    const result = pick(events, 'tool.result')[0]
    const endOfStep0 = pick(events, 'step.end').find((event) => event.index === 0)

    assert.ok(result !== undefined && endOfStep0 !== undefined)
    assert.ok(
      result.seq < endOfStep0.seq,
      `工具结果 (seq=${result.seq}) 必须早于它所属 step 的结束 (seq=${endOfStep0.seq})`,
    )
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 不变量 6：tool 消息能对上 tool_call
// ═══════════════════════════════════════════════════════════════════════════

describe('不变量 6 —— role:tool 消息的 callId 能对上某个 tool_call.id', () => {
  test('执行完一轮后，每个 tool 消息都有对应的调用', async () => {
    const { session } = makeSession(
      [
        { toolCalls: [{ name: 'echo', args: { text: 'a' } }] },
        { content: '结束' },
      ],
      { tools: [echoTool()] },
    )
    await collect(session.send('问'))

    const callIds = new Set<string>()
    for (const message of session.messages) {
      for (const part of message.parts) {
        if (part.type === 'tool_call') callIds.add(part.id)
      }
    }

    const toolMessages = session.messages.filter((message) => message.role === 'tool')
    assert.ok(toolMessages.length > 0, '应当有 tool 消息')

    for (const message of toolMessages) {
      for (const part of message.parts) {
        if (part.type !== 'tool_result') continue
        assert.ok(
          callIds.has(part.callId),
          `tool 消息引用了不存在的 callId: ${part.callId}`,
        )
      }
    }
  })

  test('消息顺序是 user → assistant(带tool_call) → tool', async () => {
    const { session } = makeSession(
      [
        { toolCalls: [{ name: 'echo', args: { text: 'a' } }] },
        { content: '结束' },
      ],
      { tools: [echoTool()] },
    )
    await collect(session.send('问'))

    const roles = session.messages.map((message) => message.role)
    assert.deepEqual(roles.slice(0, 3), ['user', 'assistant', 'tool'])
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 不变量 7：args 只在 ready 出现
// ═══════════════════════════════════════════════════════════════════════════

describe('不变量 7 —— 参数只在 tool.call.ready 出现，绝不在中途给半成品', () => {
  test('ready 事件的 args 是已解析的对象', async () => {
    const { session } = makeSession(
      [
        { toolCalls: [{ name: 'echo', args: { text: '完整参数' } }] },
        { content: '好' },
      ],
      { tools: [echoTool()] },
    )
    const events = eventsOf(await collect(session.send('问')))

    const ready = pick(events, 'tool.call.ready')
    assert.equal(ready.length, 1)
    assert.deepEqual(ready[0]?.args, { text: '完整参数' })
  })

  test('args.delta 只带原始字符串碎片，拼接后才等于完整参数', async () => {
    // 阶段 1 里这条断言是"没有任何 delta 帧"（非流式）。
    // 阶段 2 加了流式之后，正确的断言变成：**有**碎片，但每个碎片都不是半解析的对象，
    // 拼起来才等于完整参数。这正是协议 §3.4 那条硬约定。
    const { session } = makeSession(
      [
        { toolCalls: [{ name: 'echo', args: { text: '完整参数' } }] },
        { content: '好' },
      ],
      { tools: [echoTool()] },
    )
    const outputs = await collect(session.send('问'))

    const deltas = outputs.filter(
      (output): output is Extract<AgentOutput, { type: 'args.delta' }> =>
        output.type === 'args.delta',
    )
    assert.ok(deltas.length > 1, `应当收到多个参数碎片，实际 ${deltas.length} 个`)

    // 每个碎片都必须是字符串（不是对象），且不能带 seq
    for (const delta of deltas) {
      assert.equal(typeof delta.delta, 'string')
      assert.equal('seq' in delta, false, '帧不该占 seq')
    }

    // 拼起来才是合法 JSON
    const joined = deltas.map((delta) => delta.delta).join('')
    assert.deepEqual(JSON.parse(joined) as unknown, { text: '完整参数' })
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 不变量 8（发送侧）：reasoning_content 必须回传
// ═══════════════════════════════════════════════════════════════════════════

describe('不变量 8（发送侧）—— 历史里的 reasoning_content 必须回传', () => {
  test('第二轮请求里，assistant 消息带上了 reasoning_content', async () => {
    const { session, llm } = makeSession(
      [
        { thinking: '我需要先读一下', toolCalls: [{ name: 'echo', args: { text: 'a' } }] },
        { content: '读完了' },
      ],
      { tools: [echoTool()] },
    )
    await collect(session.send('问'))

    assert.equal(llm.requests.length, 2, '应当有两次模型请求')

    const secondRequest = llm.requests[1]
    assert.ok(secondRequest !== undefined)

    const assistant = secondRequest.messages.find((message) => message.role === 'assistant')
    assert.ok(assistant !== undefined, '第二次请求里应当有 assistant 消息')
    assert.equal(
      assistant.reasoning_content,
      '我需要先读一下',
      'reasoning_content 必须原样回传 —— 缺了 DeepSeek 会返回 400',
    )
  })

  test('模型没有思考内容时，不带 reasoning_content 字段', async () => {
    const { session, llm } = makeSession(
      [
        { toolCalls: [{ name: 'echo', args: { text: 'a' } }] },
        { content: '好' },
      ],
      { tools: [echoTool()] },
    )
    await collect(session.send('问'))

    const assistant = llm.requests[1]?.messages.find((m) => m.role === 'assistant')
    assert.ok(assistant !== undefined)
    assert.equal(
      Object.hasOwn(assistant, 'reasoning_content'),
      false,
      '没有思考内容就不该凭空造一个空字段',
    )
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 不变量 9：线格式往返
// ═══════════════════════════════════════════════════════════════════════════

describe('不变量 9 —— args ↔ arguments 往返', () => {
  test('对象 → 字符串 → 对象，深相等', () => {
    const original = { path: 'a/b.ts', offset: 0, limit: 100, nested: { deep: [1, 2, 3] } }
    const wire = JSON.stringify(original)
    const parsed = parseArguments(wire)

    assert.equal(parsed.argsRaw, undefined)
    assert.deepEqual(parsed.args, original)
  })

  test('argsRaw 原样往返，不经过任何重新序列化', () => {
    const broken = '{"path": '
    const wire = argumentsToWireString({ type: 'tool_call', id: 'c1', name: 'readFile', argsRaw: broken })
    assert.equal(wire, broken, '坏 JSON 必须一字不差地还回去')

    // 再解析一次，还是失败 —— 说明我们没偷偷"修好"它
    const again = parseArguments(wire)
    assert.equal(again.argsRaw, broken)
    assert.equal(again.args, undefined)
  })

  test('空字符串参数被当成空对象（有些模型无参数工具会这样给）', () => {
    const parsed = parseArguments('')
    assert.deepEqual(parsed.args, {})
    assert.equal(parsed.argsRaw, undefined)
  })

  test('坏 JSON 回填后，下一次请求的 arguments 仍是原始字符串', async () => {
    // 这条是评审明确要求的验收：
    //   模型输出过什么，就要原样还回去什么 —— 否则线格式对不上，
    //   模型也认不出"这是我刚才那次失败的调用"。
    const broken = '{"path": '
    const { session, llm } = makeSession(
      [
        { toolCalls: [{ name: 'readFile', argsRaw: broken }] },
        { content: '我改一下' },
      ],
      { tools: [echoTool()] }, // 故意用 echo 但名字叫 readFile 也不影响这条测试
    )

    await collect(session.send('读一下'))

    assert.equal(llm.requests.length, 2)
    const second = llm.requests[1]

    // 找到历史里那条 assistant 的 tool_calls
    const assistant = second?.messages.find((message) => message.role === 'assistant')
    assert.ok(assistant?.tool_calls !== undefined, '第二次请求里应当带着模型自己的 tool_call')
    assert.equal(
      assistant.tool_calls[0]?.function.arguments,
      broken,
      'arguments 必须一字不差地原样回传，不能被重新序列化',
    )

    // 而且必须有一条 tool 消息响应它，否则 API 会报 tool_calls 未被响应
    const toolMessage = second?.messages.find((message) => message.role === 'tool')
    assert.ok(toolMessage !== undefined, '坏参数也必须回一条 tool 消息')
    assert.match(toolMessage.content, /\[tool error\]/, '失败结果的文本格式必须是约定的那种')
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 请求组装 —— 这条是为一个真实 400 加的回归测试
// ═══════════════════════════════════════════════════════════════════════════

describe('请求组装 —— 不能把未完成的草稿发给模型', () => {
  test('第一次请求里不能出现任何 assistant 消息', async () => {
    // 背景：step.start 一到，投影器就插入一条空的 assistant 消息占位
    // （为了让后面的 tool 消息能排在它后面）。如果构造请求时直接用 snapshot()，
    // 就会把这条空消息发出去：
    //
    //   { role: 'assistant', content: '' }
    //
    // 思考模式下每条 assistant 消息都必须带 reasoning_content，
    // 这条空的既没正文也没 reasoning_content → API 返回 400：
    //   "The `reasoning_content` in the thinking mode must be passed back to the API."
    //
    // 这个报错极具误导性：听起来像"历史里漏传了思考内容"，
    // 实际上第一次请求根本没有历史。
    const { session, llm } = makeSession(
      [
        { thinking: '先读文件', toolCalls: [{ name: 'echo', args: { text: 'a' } }] },
        { content: '好了' },
      ],
      { tools: [echoTool()] },
    )

    await collect(session.send('读一下'))

    const first = llm.requests[0]
    assert.ok(first !== undefined)
    const assistants = first.messages.filter((message) => message.role === 'assistant')
    assert.equal(
      assistants.length,
      0,
      `第一次请求不该有 assistant 消息，实际收到：${JSON.stringify(assistants)}`,
    )
  })

  test('第二次请求里只包含上一步那条（已完成的）assistant', async () => {
    const { session, llm } = makeSession(
      [
        { thinking: '先读文件', toolCalls: [{ name: 'echo', args: { text: 'a' } }] },
        { content: '好了' },
      ],
      { tools: [echoTool()] },
    )

    await collect(session.send('读一下'))

    const second = llm.requests[1]
    assert.ok(second !== undefined)
    const assistants = second.messages.filter((message) => message.role === 'assistant')

    assert.equal(assistants.length, 1, '第二次请求里应当只有上一步那一条')
    assert.equal(assistants[0]?.reasoning_content, '先读文件')
    assert.ok(
      (assistants[0]?.tool_calls?.length ?? 0) > 0,
      '这条 assistant 应当带着它请求的工具调用',
    )
  })

  test('请求里不含空内容的 assistant 消息（任意一步）', async () => {
    const { session, llm } = makeSession(
      [
        { toolCalls: [{ name: 'echo', args: { text: 'a' } }] },
        { content: '好了' },
      ],
      { tools: [echoTool()] },
    )

    await collect(session.send('读一下'))

    for (const [index, request] of llm.requests.entries()) {
      for (const message of request.messages) {
        if (message.role !== 'assistant') continue
        const hasContent = message.content.length > 0
        const hasTools = (message.tool_calls?.length ?? 0) > 0
        assert.ok(
          hasContent || hasTools,
          `第 ${index + 1} 次请求里有一条 assistant 既没正文也没工具调用：${JSON.stringify(message)}`,
        )
      }
    }
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 阶段 2：流式（不变量 10）
// ═══════════════════════════════════════════════════════════════════════════

describe('不变量 10 —— text.delta 按序拼接 == text.done.text', () => {
  test('正文增量拼起来等于收口文本', async () => {
    const content = '这是一段会被切成很多碎片的正文，中文和 English 混排，还有标点。'
    const { session } = makeSession([{ content }])
    const outputs = await collect(session.send('说点什么'))

    const deltas = outputs.filter(
      (output): output is Extract<AgentOutput, { type: 'text.delta' }> =>
        output.type === 'text.delta',
    )
    const done = pick(eventsOf(outputs), 'text.done')[0]

    assert.ok(deltas.length > 1, `应当被切成多个碎片，实际 ${deltas.length} 个`)
    assert.ok(done !== undefined)

    assert.equal(
      deltas.map((delta) => delta.delta).join(''),
      done.text,
      '增量拼接必须与收口文本完全一致',
    )
  })

  test('思考增量拼起来等于 thinking.done.text', async () => {
    const thinking = '我先想想这个问题，然后再回答。'
    const { session } = makeSession([{ thinking, content: '好' }])
    const outputs = await collect(session.send('问'))

    const deltas = outputs.filter(
      (output): output is Extract<AgentOutput, { type: 'thinking.delta' }> =>
        output.type === 'thinking.delta',
    )
    const done = pick(eventsOf(outputs), 'thinking.done')[0]

    assert.ok(deltas.length > 1)
    assert.equal(deltas.map((delta) => delta.delta).join(''), done?.text)
  })

  test('帧不占 seq —— 加了流式之后 seq 依然稠密', async () => {
    // 这条是三层数据模型的核心收益：
    // delta 再多也不影响 seq 的连续性，断线续传的语义不变。
    const { session } = makeSession([{ thinking: '想', content: '一段比较长的正文用来产生很多碎片' }])
    const outputs = await collect(session.send('问'))

    const frames = outputs.filter((output) => !('seq' in output))
    assert.ok(frames.length > 1, '应当有多个帧')

    const events = eventsOf(outputs)
    assert.deepEqual(
      events.map((event) => event.seq),
      Array.from({ length: events.length }, (_, i) => i + 1),
      '帧不占号，所以事件的 seq 仍然是从 1 开始的连续整数',
    )
  })

  test('空思考内容不产生 thinking.done（首帧常带空串）', async () => {
    // 真实 API 的第一帧长这样：delta: { role:'assistant', content:null, reasoning_content:'' }
    // 空串没有任何信息量，不该变成一条 thinking.done 事件。
    const { session } = makeSession([{ content: '直接回答' }])
    const events = eventsOf(await collect(session.send('问')))

    assert.equal(pick(events, 'thinking.done').length, 0)
    assert.equal(pick(events, 'text.done').length, 1)
  })
})

describe('流式的优雅降级 —— 客户端没有 stream 方法时退回非流式', () => {
  test('只有 complete() 的客户端仍然能跑，且不产生任何帧', async () => {
    const { AgentSession } = await import('../src/loop.ts')
    const { userMessage } = await import('../src/protocol/messages.ts')

    const session = new AgentSession({
      llm: {
        id: 'no-stream',
        async complete() {
          // 模拟一个只会非流式的客户端
          void userMessage
          return {
            message: { role: 'assistant' as const, content: '我只会一次性回答' },
            usage: { inputTokens: 10, outputTokens: 5 },
            finishReason: 'stop' as const,
          }
        },
      },
      tools: [],
      config: testConfig(),
    })

    const outputs = await collect(session.send('问'))
    const frames = outputs.filter((output) => !('seq' in output))
    assert.equal(frames.length, 0, '非流式回退不该产生任何帧')

    const done = pick(eventsOf(outputs), 'text.done')[0]
    assert.equal(done?.text, '我只会一次性回答')
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 投影确定性
// ═══════════════════════════════════════════════════════════════════════════

describe('投影确定性 —— 同一批事件永远投影出同一组消息', () => {
  test('用会话产生的事件重新投影，得到相同的消息', async () => {
    const { session } = makeSession(
      [
        { thinking: '嗯', toolCalls: [{ name: 'echo', args: { text: 'a' } }] },
        { content: '结束' },
      ],
      { tools: [echoTool()] },
    )
    await collect(session.send('问'))

    const live = session.messages

    // 拿事件重新投影一遍
    const { project } = await import('../src/protocol/projection.ts')
    const replayed = project(session.events)

    assert.deepEqual(replayed, live, '重放日志必须得到同样的消息数组')
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 其它行为
// ═══════════════════════════════════════════════════════════════════════════

describe('并发与取消', () => {
  test('同一个会话同时只允许一个 turn', async () => {
    const { session } = makeSession([{ content: 'a' }, { content: 'b' }])

    const first = session.send('一')
    // 先推进一步，让 running 变成 true
    const iterator = first[Symbol.asyncIterator]()
    await iterator.next()

    await assert.rejects(
      async () => {
        // 第二个 send 应当立刻拒绝
        const second = session.send('二')
        for await (const _ of second) {
          void _
        }
      },
      /已经有一个 turn/,
    )

    // 收尾，避免留下未消费的生成器
    while ((await iterator.next()).done !== true) {
      // 消费完
    }
  })

  test('取消后 turn.end 的 kind 是 aborted', async () => {
    const { session } = makeSession(
      [
        { toolCalls: [{ name: 'slow', args: {} }] },
        { content: '不该走到这里' },
      ],
      { tools: [slowTool('slow', 80)] },
    )

    // 在工具执行期间取消
    const outputs: AgentOutput[] = []
    const iterator = session.send('开始')[Symbol.asyncIterator]()
    setTimeout(() => session.abort(), 20)

    for (;;) {
      const next = await iterator.next()
      if (next.done === true) break
      outputs.push(next.value)
    }

    const events = eventsOf(outputs)
    const end = pick(events, 'turn.end')[0]
    assert.equal(end?.kind, 'aborted')
  })
})

describe('错误路径', () => {
  test('模型报错时，turn.end 里带上结构化错误', async () => {
    const { session } = makeSession([
      { throws: { code: 'model.auth', message: 'key 无效', retryable: false } },
    ])
    const events = eventsOf(await collect(session.send('问')))

    const end = pick(events, 'turn.end')[0]
    assert.equal(end?.kind, 'error')
    assert.equal(end?.error?.code, 'model.auth')
    assert.equal(end?.error?.retryable, false)
  })

  test('LlmError 之外的东西也不会让进程崩', async () => {
    // 造一个会抛普通 Error 的假客户端
    const { AgentSession } = await import('../src/loop.ts')
    const session = new AgentSession({
      llm: {
        id: 'broken',
        async complete() {
          throw new Error('我是个普通错误')
        },
      },
      tools: [],
      config: testConfig(),
    })

    const events = eventsOf(await collect(session.send('问')))
    const end = pick(events, 'turn.end')[0]
    assert.equal(end?.kind, 'error')
    assert.match(end?.error?.message ?? '', /普通错误/)
  })
})

// 让 linter 满意：LlmError 在上面用作类型判断的依据
void LlmError
