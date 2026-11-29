/**
 * ═══════════════════════════════════════════════════════════════════════════
 * API 诊断脚本
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * 用途：当 API 返回 400 而错误信息又很笼统时，逐个变量隔离，找出到底哪个
 * 字段组合触发的。
 *
 * 用法：
 *   node --experimental-strip-types scripts/diagnose.ts
 *   node --experimental-strip-types scripts/diagnose.ts --endpoint https://api.deepseek.com
 *
 * 它会依次发几个最小请求，每个只改一个变量，打印状态码和服务端原话。
 * 每个成功请求只消耗几十个 token，失败的不计费。
 *
 * ⚠️ 不打印 key。只打印它的长度。
 */

import { DEFAULTS, loadDotEnv } from '../src/config.ts'
import { systemMessage, toWireMessageList, userMessage } from '../src/protocol/messages.ts'
import { readFileTool } from '../src/tools/read-file.ts'
import { toWireTool } from '../src/tools/types.ts'

loadDotEnv()

const apiKey = (process.env['DEEPSEEK_API_KEY'] ?? '').trim()
if (apiKey === '') {
  console.error('缺少 DEEPSEEK_API_KEY')
  process.exit(1)
}

const endpointArg = process.argv.indexOf('--endpoint')
const baseUrl =
  endpointArg >= 0
    ? (process.argv[endpointArg + 1] ?? 'https://api.deepseek.com/beta')
    : 'https://api.deepseek.com/beta'

const model = process.env['DEEPSEEK_MODEL'] ?? DEFAULTS.model

/** 一个绝对最小的工具定义，strict 兼容（所有字段必填、禁止额外字段）。 */
const strictTool = {
  type: 'function',
  function: {
    name: 'noop',
    description: '什么都不做，仅用于测试',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: '随便一段文字' } },
      required: ['text'],
      additionalProperties: false,
    },
    strict: true,
  },
}

/** 去掉 strict 字段的同一份工具（用来对比 strict 是否是触发点）。 */
const looseTool = {
  type: 'function',
  function: { ...strictTool.function, strict: undefined },
}

interface Variant {
  name: string
  body: Record<string, unknown>
}

const baseMessages = [{ role: 'user', content: '只回复一个词：好' }]

const variants: Variant[] = [
  {
    name: '① 基线：关思考 + 无工具',
    body: { model, messages: baseMessages, thinking: { type: 'disabled' }, stream: false },
  },
  {
    name: '② 开思考 + 无工具',
    body: {
      model,
      messages: baseMessages,
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
      stream: false,
    },
  },
  {
    name: '③ 关思考 + 有工具(strict)',
    body: {
      model,
      messages: baseMessages,
      thinking: { type: 'disabled' },
      tools: [strictTool],
      tool_choice: 'auto',
      stream: false,
    },
  },
  {
    name: '④ 开思考 + 有工具(strict)   ← 我们的实际组合',
    body: {
      model,
      messages: baseMessages,
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
      tools: [strictTool],
      tool_choice: 'auto',
      stream: false,
    },
  },
  {
    name: '⑤ 开思考 + 有工具(不带 strict 字段)',
    body: {
      model,
      messages: baseMessages,
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
      tools: [looseTool],
      tool_choice: 'auto',
      stream: false,
    },
  },
  {
    name: '⑥ 开思考 + 有工具，但 tool_choice 不给',
    body: {
      model,
      messages: baseMessages,
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
      tools: [strictTool],
      stream: false,
    },
  },
  {
    name: '⑦ 开思考 + 有工具 + system 消息',
    body: {
      model,
      messages: [{ role: 'system', content: '你是一个助手。' }, ...baseMessages],
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
      tools: [strictTool],
      tool_choice: 'auto',
      stream: false,
    },
  },
  {
    // 这一条用**项目自己的构造函数**拼请求 —— 和 loop.ts 发出去的一模一样。
    // 如果前面都过、只有这条挂，问题一定在我们的代码里，不在 API 契约上。
    name: '⑧ 完全用项目代码构造的请求   ← 与 CLI 实际发送一致',
    body: {
      model,
      messages: toWireMessageList([
        systemMessage('sys', '你是一个帮助用户阅读和理解代码的助手。'),
        userMessage('u1', '只回复一个词：好'),
      ]),
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
      tools: [toWireTool(readFileTool, true)],
      tool_choice: 'auto',
      stream: false,
    },
  },
]

console.log(`端点 ${baseUrl}`)
console.log(`模型 ${model}`)
console.log(`key  长度 ${apiKey.length}（不打印内容）`)
console.log('')

for (const variant of variants) {
  process.stdout.write(`${variant.name} … `)

  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(variant.body),
      signal: AbortSignal.timeout(60_000),
    })

    const text = await response.text()

    if (response.ok) {
      // 只取最有用的几个字段，别把整个响应刷屏
      const json = JSON.parse(text) as {
        choices?: Array<{ finish_reason?: string; message?: { reasoning_content?: string | null } }>
        usage?: { prompt_tokens?: number; completion_tokens?: number }
      }
      const choice = json.choices?.[0]
      const hasReasoning = choice?.message?.reasoning_content != null
      console.log(
        `200  (finish=${choice?.finish_reason ?? '?'} reason_tokens=${json.usage?.completion_tokens ?? '?'} reasoning_content=${hasReasoning ? '有' : '无'})`,
      )
    } else {
      console.log(`${response.status}`)
      // 服务端原话，截断到 300 字
      console.log(`      ${text.slice(0, 300).replace(/\s+/g, ' ')}`)
    }
  } catch (error) {
    console.log('网络/超时错误')
    console.log(`      ${(error as Error).message}`)
  }
}

console.log('')
console.log('判读方法：哪一个是 400，它就是触发点。')
console.log('如果 ④ 挂而 ⑤ 通过，说明 strict 字段是问题；')
console.log('如果 ④ 和 ⑤ 都挂而 ③ 通过，说明思考模式 + 工具的组合有问题。')
