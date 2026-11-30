/**
 * ═══════════════════════════════════════════════════════════════════════════
 * SSE 流式响应探针
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * 用途：实现流式解析之前，先看清**真实的帧长什么样**，而不是照文档猜。
 *
 * 为什么值得单独写一个：流式工具调用的 delta 结构是所有 agent 框架里
 * 最难写对的一段（参数是碎片、索引是分组的、id 只在第一帧出现）。
 * 与其猜，不如把原始帧打出来看一遍。
 *
 * 用法：
 *   node --experimental-strip-types scripts/probe-stream.ts
 *   node --experimental-strip-types scripts/probe-stream.ts --tools
 *   node --experimental-strip-types scripts/probe-stream.ts --no-thinking
 *   node --experimental-strip-types scripts/probe-stream.ts --max-frames 40
 *
 * 它会打印每一帧的原始 JSON（截断到 400 字符）和一个字段摘要，
 * 最后给出"这次流式响应里到底出现了哪些 delta 类型"。
 *
 * ⚠️ 不打印 key。
 */

import { DEFAULTS, loadDotEnv } from '../src/config.ts'
import { readFileTool } from '../src/tools/read-file.ts'
import { toWireTool } from '../src/tools/types.ts'

loadDotEnv()

const apiKey = (process.env['DEEPSEEK_API_KEY'] ?? '').trim()
if (apiKey === '') {
  console.error('缺少 DEEPSEEK_API_KEY')
  process.exit(1)
}

const argv = process.argv.slice(2)
const has = (flag: string): boolean => argv.includes(flag)
const valueOf = (flag: string): string | undefined => {
  const i = argv.indexOf(flag)
  return i >= 0 ? argv[i + 1] : undefined
}

const useTools = has('--tools')
const thinking = !has('--no-thinking')
const maxFrames = Number(valueOf('--max-frames') ?? '20')
const baseUrl = valueOf('--endpoint') ?? 'https://api.deepseek.com/beta'
const model = process.env['DEEPSEEK_MODEL'] ?? DEFAULTS.model

// 用一个必然会调工具的提问，这样能看到 tool_calls 的 delta
const prompt = useTools
  ? '读一下 package.json 的前 5 行'
  : '用一句话解释什么是事件溯源，然后再说一句谢谢。'

const body: Record<string, unknown> = {
  model,
  messages: [
    { role: 'system', content: '你是一个助手。' },
    { role: 'user', content: prompt },
  ],
  stream: true,
  // OpenAI 兼容端点用这个开关让最后一帧带上 usage。
  // 如果服务端不认，会直接 400 —— 这也正是需要探的原因。
  stream_options: { include_usage: true },
  thinking: { type: thinking ? 'enabled' : 'disabled' },
  ...(thinking ? { reasoning_effort: 'high' } : {}),
  ...(useTools
    ? { tools: [toWireTool(readFileTool, true)], tool_choice: 'auto' }
    : {}),
}

console.log(`端点  ${baseUrl}`)
console.log(`模型  ${model}`)
console.log(`工具  ${useTools ? 'readFile(strict)' : '无'}`)
console.log(`思考  ${thinking ? '开' : '关'}`)
console.log(`提问  ${prompt}`)
console.log('')

const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
    Accept: 'text/event-stream',
  },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(120_000),
})

if (!response.ok) {
  console.log(`HTTP ${response.status}（请求被拒，说明这个形状不对）`)
  console.log((await response.text()).slice(0, 500))
  process.exit(1)
}

if (response.body === null) {
  console.log('响应没有 body，无法流式读取')
  process.exit(1)
}

// ───────────────────────────────────────────────────────────────────────────
// 逐帧读取
// ───────────────────────────────────────────────────────────────────────────

/** 统计每种 delta 出现了多少次，用来判断"这次到底有没有流式工具调用"。 */
const seen = new Map<string, number>()
const bump = (key: string): void => {
  seen.set(key, (seen.get(key) ?? 0) + 1)
}

/** 累积工具调用参数，最后验证能不能拼成合法 JSON。 */
const toolArgs = new Map<number, { id: string; name: string; args: string }>()

let frameCount = 0
let sawDone = false
let usage: unknown = undefined

const decoder = new TextDecoder()
let buffer = ''

/**
 * 手动按 SSE 规范切帧。
 *
 * 为什么不能简单地 `for await (const chunk of response.body)` 就完事：
 * 一个 chunk 可能包含**半帧**或者**多帧**。必须自己缓冲、按空行切。
 * 这就是 SSE 解析最容易写错的地方。
 */
for await (const chunk of response.body) {
  buffer += decoder.decode(chunk as Uint8Array, { stream: true })

  let boundary = buffer.indexOf('\n\n')
  while (boundary >= 0) {
    const rawFrame = buffer.slice(0, boundary)
    buffer = buffer.slice(boundary + 2)
    boundary = buffer.indexOf('\n\n')

    // 一行帧里可能有多行（event: / data: / id:），我们只关心 data
    const dataLines = rawFrame
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())

    if (dataLines.length === 0) {
      // 注释帧（比如 `: ping`）或空帧，跳过
      bump('（非 data 帧）')
      continue
    }

    const data = dataLines.join('')

    if (data === '[DONE]') {
      sawDone = true
      bump('[DONE]')
      continue
    }

    frameCount += 1

    let json: {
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
      usage?: unknown
    }
    try {
      json = JSON.parse(data)
    } catch {
      console.log(`  [无法解析] ${data.slice(0, 200)}`)
      continue
    }

    if (json.usage !== undefined && json.usage !== null) usage = json.usage

    const choice = json.choices?.[0]
    const delta = choice?.delta

    // 打一帧原始内容（前 maxFrames 帧）
    if (frameCount <= maxFrames) {
      const brief = data.length > 400 ? `${data.slice(0, 400)}…` : data
      console.log(`[${String(frameCount).padStart(2, ' ')}] ${brief}`)
    }

    if (delta?.reasoning_content != null) bump('reasoning_content')
    if (delta?.content != null) bump('content')

    for (const call of delta?.tool_calls ?? []) {
      bump('tool_calls')

      const index = call.index ?? 0
      let slot = toolArgs.get(index)
      if (slot === undefined) {
        slot = { id: '', name: '', args: '' }
        toolArgs.set(index, slot)
      }
      // id 和 name 通常只在第一帧出现
      if (call.id !== undefined && call.id !== '') {
        slot.id = call.id
        bump('  └ tool_call.id（首帧）')
      }
      if (call.function?.name !== undefined && call.function.name !== '') {
        slot.name += call.function.name
      }
      if (call.function?.arguments !== undefined) {
        slot.args += call.function.arguments
        bump('  └ tool_call.arguments（碎片）')
      }
    }

    if (choice?.finish_reason != null) {
      bump(`finish_reason=${choice.finish_reason}`)
    }
  }
}

// ───────────────────────────────────────────────────────────────────────────
// 汇总
// ───────────────────────────────────────────────────────────────────────────

console.log('')
console.log('=== 汇总 ===')
console.log(`  帧数 ${frameCount}，收到 [DONE]：${sawDone ? '是' : '否'}`)
console.log('  delta 类型统计：')
for (const [key, count] of seen) {
  console.log(`    ${key.padEnd(36)} ${count}`)
}

if (toolArgs.size > 0) {
  console.log('')
  console.log('  拼起来的工具调用：')
  for (const [index, slot] of toolArgs) {
    let parsedOk = false
    try {
      const parsed: unknown = JSON.parse(slot.args)
      parsedOk = typeof parsed === 'object'
    } catch {
      parsedOk = false
    }
    console.log(`    [${index}] id=${slot.id}`)
    console.log(`        name=${slot.name}`)
    console.log(`        args=${slot.args.length > 200 ? `${slot.args.slice(0, 200)}…` : slot.args}`)
    console.log(`        能解析成 JSON：${parsedOk ? '是' : '否 ← 说明累积逻辑有问题'}`)
  }
}

console.log('')
console.log('  usage：', usage === undefined ? '没有（说明这个端点不返回流式 usage）' : JSON.stringify(usage))
