/**
 * ═══════════════════════════════════════════════════════════════════════════
 * 命令行界面 —— 阶段 1 的验收界面
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * 为什么先做 CLI 再做网页：前端会同时引入「状态机」和「渲染」两类 bug，
 * 一起 debug 会很痛苦。CLI 把渲染压到最小（就是 console.log），
 * 先确认循环、协议、工具都对了，再接 React。
 *
 * ── 用法 ──────────────────────────────────────────────────────────────────
 *
 *   npm run cli -- "读一下 src/loop.ts 前 60 行，说明它在干什么"
 *   npm run cli -- --repl                      交互模式，保持同一会话
 *   npm run cli -- --root ../reference/deepseek-harness "看看 vendor/cordis 里有什么"
 *   npm run cli -- --no-thinking "1+1 等于几"   关掉思考模式（更快更便宜）
 *   npm run cli -- --no-tools "只聊聊天"
 *   npm run cli -- --verbose "..."             显示事件序号和类型
 *
 * 注意 `npm run` 后面那个 `--`：它告诉 npm「后面的参数是给脚本的，不是给你的」。
 * 少了它，参数会被 npm 自己吃掉。
 */

import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { resolve } from 'node:path'

import { loadConfig, requireApiKey } from './config.ts'
import { DeepSeekClient } from './llm.ts'
import { AgentSession } from './loop.ts'
import { isStreamFrame } from './protocol/events.ts'
import type { AgentOutput, SessionEvent } from './protocol/events.ts'
import type { ToolDefinition } from './tools/types.ts'
import { readFileTool } from './tools/read-file.ts'

// ───────────────────────────────────────────────────────────────────────────
// 极简终端着色。用 ANSI 转义序列，不装依赖。
// 在 Windows Terminal / PowerShell 7 里都能正常显示。
// ───────────────────────────────────────────────────────────────────────────
const useColor = stdout.isTTY === true
const paint = (code: number, text: string): string =>
  useColor ? `\u001B[${code}m${text}\u001B[0m` : text

const dim = (text: string): string => paint(2, text)
const bold = (text: string): string => paint(1, text)
const cyan = (text: string): string => paint(36, text)
const green = (text: string): string => paint(32, text)
const red = (text: string): string => paint(31, text)
const yellow = (text: string): string => paint(33, text)

// ───────────────────────────────────────────────────────────────────────────
// 参数解析
// ───────────────────────────────────────────────────────────────────────────

interface CliOptions {
  prompt: string
  repl: boolean
  verbose: boolean
  thinking: boolean
  tools: boolean
  root: string
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    prompt: '',
    repl: false,
    verbose: false,
    thinking: true,
    tools: true,
    root: '',
  }

  const rest: string[] = []

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    switch (arg) {
      case '--repl':
        options.repl = true
        break
      case '--verbose':
        options.verbose = true
        break
      case '--no-thinking':
        options.thinking = false
        break
      case '--no-tools':
        options.tools = false
        break
      case '--root': {
        const value = argv[i + 1]
        if (value === undefined) throw new Error('--root 后面要跟一个目录')
        options.root = value
        i += 1
        break
      }
      case '--help':
      case '-h':
        printHelp()
        process.exit(0)
        break
      default:
        // noUncheckedIndexedAccess 打开后 `argv[i]` 的类型是 string | undefined，
        // 即使循环条件保证了它存在，编译器也不会替我们推出来。
        // 显式挡一下，比用 `as string` 之类的断言诚实。
        if (arg !== undefined) rest.push(arg)
    }
  }

  options.prompt = rest.join(' ')
  return options
}

function printHelp(): void {
  console.log(`
${bold('agent-lab')} —— 阶段 1：最小循环 + 一个工具 + CLI

${bold('用法')}
  npm run cli -- "你的问题"
  npm run cli -- --repl

${bold('参数')}
  --repl          交互模式（同一个会话连续对话）
  --root <dir>    工具允许访问的根目录（默认是 agent-lab 目录）
  --no-thinking   关掉思考模式（更快、更省 token）
  --no-tools      不挂任何工具
  --verbose       显示每条事件的序号与类型

${bold('前置')}
  需要 DEEPSEEK_API_KEY。放在 .env 里或设为环境变量。
`)
}

// ───────────────────────────────────────────────────────────────────────────
// 事件渲染
// ───────────────────────────────────────────────────────────────────────────

/**
 * 渲染状态。
 *
 * 为什么渲染器需要状态：流式改动是**增量**的，一个字的 delta 一个 event。
 * 如果每个 delta 都自己换行，终端上会变成竖排的一个字一行。
 * 所以必须记住"我现在是不是停在一行中间"，才能决定下一个事件要不要先换行。
 *
 * 这也是将来写 React 时的对应物：那里的 state 是"正在流式的消息 id"，
 * 逻辑完全一样。
 */
interface RenderState {
  /** 已经用 delta 渲染过的消息 id —— 它们的 *.done 只需要收个尾，不再重复打印 */
  streamed: Set<string>
  /** 已经开始输出过"思考："前缀的消息 id */
  thinkingStarted: Set<string>
  /**
   * 当前停在哪一行中间：'thinking' 思考行 / 'text' 正文行 / null 不在行中。
   *
   * 为什么需要区分种类：连续的正文增量**不能**换行（否则一个字一行），
   * 但"思考 → 正文"的交界**必须**换行。只看 `inline` 布尔值区分不了这两种情况。
   */
  inlineKind: 'thinking' | 'text' | null
}

function createRenderState(): RenderState {
  return { streamed: new Set(), thinkingStarted: new Set(), inlineKind: null }
}

/** 如果正停在行中间，先收个尾。用于任何"整行"输出之前。 */
function endInline(state: RenderState): void {
  if (state.inlineKind !== null) {
    stdout.write('\n')
    state.inlineKind = null
  }
}

/**
 * 把一条输出打到终端上。
 *
 * ⚠️ 这个函数就是「渲染器」的全部。将来写 React 时，逻辑完全对应：
 *   这里 console.log，那里 setState。所以现在把 switch 写清楚很有价值。
 *
 * 注意 `switch` 里没有 `default` 分支的兜底报错 —— 协议约定新增事件时
 * 客户端必须忽略不认识的类型。所以最后的 `default: return` 是**故意的**。
 */
function render(output: AgentOutput, verbose: boolean, state: RenderState): void {
  // ── StreamFrame：流式增量 ────────────────────────────────────────────
  //
  // 这些**没有 seq**，不落盘、不参与重放。它们的唯一用途是"让用户早点看到"。
  // 内容最终会由后面的 *.done 完整收口一次 —— 所以即使全部丢掉，
  // 最终状态也是对的（这正是协议允许 delta 不入日志的前提）。
  if (isStreamFrame(output)) {
    switch (output.type) {
      case 'thinking.delta': {
        if (!state.thinkingStarted.has(output.messageId)) {
          state.thinkingStarted.add(output.messageId)
          endInline(state)
          stdout.write(dim('思考：'))
        }
        stdout.write(dim(output.delta))
        state.streamed.add(output.messageId)
        state.inlineKind = 'thinking'
        return
      }
      case 'text.delta': {
        // 从"思考行"切到"正文行"要换行；连续的正文增量不换行
        if (state.inlineKind === 'thinking') endInline(state)
        stdout.write(output.delta)
        state.streamed.add(output.messageId)
        state.inlineKind = 'text'
        return
      }
      case 'args.delta':
        // 参数碎片只在 --verbose 下显示，平时不刷屏
        if (verbose) {
          endInline(state)
          stdout.write(dim(output.delta))
        }
        return
      case 'turn.resume':
      case 'ping':
        return
    }
  }

  const event = output
  const prefix = verbose ? dim(`[${String(event.seq).padStart(3, ' ')}] `) : ''

  switch (event.type) {
    case 'turn.start':
      return // 用户输入由调用方自己回显

    case 'step.start':
      if (verbose) {
        endInline(state)
        console.log(`${prefix}${dim(`── step ${event.index} ──`)}`)
      }
      return

    case 'thinking.done': {
      // 流式路径：delta 已经把内容打出来了，这里只收尾
      if (state.streamed.has(event.messageId)) {
        endInline(state)
        return
      }
      // 非流式回退：一次打印完整内容
      console.log(`${prefix}${dim('思考：')}${dim(event.text.replace(/\n/g, '\n      '))}`)
      return
    }

    case 'text.done': {
      if (state.streamed.has(event.messageId)) {
        endInline(state)
        return
      }
      console.log(`${prefix}${event.text}`)
      return
    }

    case 'tool.call.start':
      endInline(state)
      console.log(`${prefix}${cyan('→ 调用')} ${bold(event.name)}`)
      return

    case 'tool.call.ready':
      console.log(`${prefix}  ${dim('参数')} ${dim(compactJson(event.args))}`)
      return

    case 'tool.call.invalid':
      console.log(`${prefix}  ${red('参数非法')} ${dim(event.error.message)}`)
      return

    case 'tool.result': {
      const size = formatBytes(event.bytes)
      const mark = event.ok ? green('✓') : red('✗')
      const extra = event.truncated ? dim('（已截断）') : ''
      console.log(
        `${prefix}  ${mark} ${bold(event.name)} ${dim(`${size} / ${event.durationMs}ms`)} ${extra}`,
      )
      if (!event.ok) {
        console.log(`${prefix}    ${red(event.error?.code ?? 'unknown')}: ${event.error?.message ?? ''}`)
      }
      return
    }

    case 'tool.call.cancelled':
      console.log(`${prefix}  ${yellow('⊘ 取消')} ${event.name}（${event.reason}）`)
      return

    case 'step.end':
      if (verbose) {
        const usage = event.usage
          ? ` in=${event.usage.inputTokens} out=${event.usage.outputTokens}`
          : ''
        console.log(`${prefix}${dim(`── step ${event.index} 结束：${event.reason}${usage} ──`)}`)
      }
      return

    case 'turn.end': {
      const usage = event.usage
        ? dim(
            `  输入 ${event.usage.inputTokens} / 输出 ${event.usage.outputTokens} tokens` +
              (event.usage.cachedInputTokens !== undefined
                ? `（缓存命中 ${event.usage.cachedInputTokens}）`
                : ''),
          )
        : ''
      const label = turnEndLabel(event.kind)
      console.log('')
      console.log(`${prefix}${label}${usage}`)
      if (event.error !== undefined) {
        console.log(`${prefix}${red(event.error.code)}: ${event.error.message}`)
      }
      return
    }

    // 阶段 1 不会发出这些；列出来是为了让 switch 穷尽，谁忘了处理新类型
    // TypeScript 会在这里报错。
    case 'session.created':
    case 'error':
    case 'llm.retry':
    case 'context.compacted':
    case 'context.cleared':
    case 'note.written':
    case 'title.updated':
      if (verbose) console.log(`${prefix}${dim(event.type)}`)
      return
  }
}

function turnEndLabel(kind: string): string {
  switch (kind) {
    case 'completed':
      return green('■ 完成')
    case 'aborted':
      return yellow('■ 已取消')
    case 'budget':
      return yellow('■ 达到步数上限')
    case 'length':
      return yellow('■ 达到输出长度上限')
    case 'error':
      return red('■ 出错')
    default:
      return dim(`■ ${kind}`)
  }
}

/** 把参数对象压成一行，方便在终端里看。 */
function compactJson(value: unknown): string {
  let text: string
  try {
    text = JSON.stringify(value)
  } catch {
    text = String(value)
  }
  if (text === undefined) return 'undefined'
  return text.length > 160 ? `${text.slice(0, 160)}…` : text
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

// ───────────────────────────────────────────────────────────────────────────
// 主流程
// ───────────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))

  if (!options.repl && options.prompt.trim() === '') {
    printHelp()
    process.exit(1)
  }

  // 配置：命令行覆盖环境变量覆盖默认值
  const config = loadConfig({
    thinking: { enabled: options.thinking, effort: 'high' },
    ...(options.root !== '' ? { workspaceRoot: resolve(options.root) } : {}),
  })

  // 先把 key 检查放在最前面：报错早，别等跑到一半才发现
  config.apiKey = requireApiKey()

  const tools: ToolDefinition[] = options.tools ? [readFileTool] : []

  const session = new AgentSession({
    llm: new DeepSeekClient({
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      strictTools: config.strictTools,
      requestTimeoutMs: config.requestTimeoutMs,
    }),
    tools,
    config,
  })

  // 头部信息：让人一眼看出这次跑的什么配置
  console.log('')
  console.log(
    `${dim('模型')} ${bold(config.model)}  ` +
      `${dim('思考')} ${config.thinking.enabled ? '开' : '关'}  ` +
      `${dim('工具')} ${tools.map((t) => t.name).join(', ') || '（无）'}  ` +
      `${dim('工作区')} ${config.workspaceRoot}`,
  )
  console.log(dim('─'.repeat(72)))

  if (options.repl) {
    await runRepl(session, options)
  } else {
    await runOnce(session, options.prompt, options)
  }
}

/** 单次问答。 */
async function runOnce(
  session: AgentSession,
  prompt: string,
  options: CliOptions,
): Promise<void> {
  const state = createRenderState()
  try {
    for await (const output of session.send(prompt)) {
      render(output, options.verbose, state)
    }
  } catch (error) {
    console.error(`${red('运行失败')}: ${(error as Error).message}`)
    process.exitCode = 1
  }
}

/** 交互模式：同一个会话连续对话，历史会累积。 */
async function runRepl(session: AgentSession, options: CliOptions): Promise<void> {
  const rl = createInterface({ input: stdin, output: stdout })
  const state = createRenderState()

  console.log(dim('输入问题后回车。Ctrl+C 取消当前回答，输入 exit 退出。'))
  console.log('')

  // Ctrl+C 有两种含义：正在回答时是"取消"，空闲时是"退出"
  let interrupted = false
  rl.on('SIGINT', () => {
    if (session.busy) {
      session.abort()
      interrupted = true
    } else {
      console.log(dim('\n再见。'))
      process.exit(0)
    }
  })

  for (;;) {
    let prompt: string
    try {
      prompt = await rl.question(bold('你 › '))
    } catch {
      // rl 被关掉了（比如 Ctrl+C 在空闲态）
      break
    }

    const trimmed = prompt.trim()
    if (trimmed === '') continue
    if (trimmed === 'exit' || trimmed === 'quit') break

    interrupted = false

    try {
      for await (const output of session.send(trimmed)) {
        // 用户取消之后，把剩下的事件也消耗掉但不渲染 ——
        // 不消耗的话生成器会停在原地，running 状态就永远不清
        if (interrupted) continue
        render(output, options.verbose, state)
      }
    } catch (error) {
      console.error(`${red('运行失败')}: ${(error as Error).message}`)
    }

    console.log('')
  }

  rl.close()
}

main().catch((error: unknown) => {
  console.error(`${red('致命错误')}: ${(error as Error).message}`)
  process.exitCode = 1
})

/** 供测试引用（避免 TS 抱怨未使用的导出）。 */
export type { SessionEvent }
