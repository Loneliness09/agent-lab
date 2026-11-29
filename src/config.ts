/**
 * ═══════════════════════════════════════════════════════════════════════════
 * 配置装配
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * 配置有两个来源，优先级从低到高：
 *   1. 内置默认值（本文件里的 DEFAULTS）
 *   2. `.env` 文件或环境变量（适合放 API key 这种不该进代码库的东西）
 *   3. 命令行参数（`--model`、`--root` 这些）
 *
 * ── 为什么 API key 不写在代码里 ───────────────────────────────────────────
 *
 * 因为代码会进 git，而 git 的历史是**删不掉**的 —— 撤掉一个提交，
 * 内容还在 reflog 和远程仓库里。key 一旦提交过就等于泄露，只能去平台作废重发。
 *
 * 所以 `.env` 必须进 `.gitignore`（本项目已经加好）。
 */

import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

/** 项目根目录（这个文件在 src/ 下，所以往上退一层）。 */
export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 默认配置。改这里会改变所有没显式传参的运行。 */
export const DEFAULTS = {
  /**
   * 模型。按要求固定用 flash：
   *   · 1M 上下文、384K 最大输出
   *   · 单价远低于 v4-pro
   *   · 支持思考模式与工具调用
   */
  model: 'deepseek-flash',
  /**
   * 思考模式。DeepSeek **默认开启**，我们显式写出来，避免"靠默认值"带来意外。
   *
   * 关掉它的好处：省 token、更快、且不用回传 reasoning_content
   * （但回传逻辑我们已经实现了，开着也安全）。
   * 阶段 1 开着，因为后面要验证 reasoning_content 回环。
   */
  thinking: { enabled: true, effort: 'high' as const },
  /** 一次 turn 最多几个 step（防止模型无限调工具）。 */
  maxSteps: 20,
  /** 同一 step 内最多并行执行几个工具。 */
  maxParallelToolCalls: 4,
  /** 是否用 /beta 端点 + strict 模式。 */
  strictTools: true,
  /** 单次模型请求的超时（毫秒）。 */
  requestTimeoutMs: 120_000,
} as const

export interface AppConfig {
  apiKey: string
  baseUrl: string
  model: string
  /**
   * 思考模式。`effort` 是可选的：关掉思考时它没有意义，
   * 开着时不给就用服务端默认（high）。
   */
  thinking: { enabled: boolean; effort?: 'low' | 'high' | 'max' }
  maxSteps: number
  maxParallelToolCalls: number
  strictTools: boolean
  requestTimeoutMs: number
  workspaceRoot: string
}

/**
 * 极简 `.env` 解析。
 *
 * 为什么自己写而不装 dotenv：需求就是「KEY=VALUE 一行一个」，
 * 二十行代码够了。装个依赖反而多一层不透明。
 *
 * 支持：注释（# 开头）、空行、值两侧的引号。
 * 不支持：多行值、变量展开 —— 我们用不到。
 */
export function parseDotEnv(text: string): Record<string, string> {
  const result: Record<string, string> = {}

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue

    const eq = line.indexOf('=')
    if (eq <= 0) continue

    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()

    // 去掉配对的首尾引号
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }

    result[key] = value
  }

  return result
}

/**
 * 读 `.env` 并**不覆盖**已经存在的环境变量。
 *
 * 这个方向很重要：环境变量优先。这样 CI 里注入的 key 不会被仓库里的
 * `.env` 意外顶掉。
 */
export function loadDotEnv(path = resolve(projectRoot, '.env')): void {
  if (!existsSync(path)) return

  const parsed = parseDotEnv(readFileSync(path, 'utf8'))
  for (const [key, value] of Object.entries(parsed)) {
    if (process.env[key] === undefined) {
      process.env[key] = value
    }
  }
}

/** 从环境变量取 API key。缺失时给出**可操作**的提示，而不是一个 undefined。 */
export function requireApiKey(): string {
  const key = process.env['DEEPSEEK_API_KEY']
  if (key === undefined || key.trim() === '') {
    throw new Error(
      '缺少 DEEPSEEK_API_KEY。\n\n' +
        `请在 ${resolve(projectRoot, '.env')} 里写一行：\n` +
        '  DEEPSEEK_API_KEY=sk-你的key\n\n' +
        '或者临时设一个环境变量：\n' +
        '  $env:DEEPSEEK_API_KEY="sk-..."      (PowerShell)\n' +
        '  export DEEPSEEK_API_KEY=sk-...      (bash)\n\n' +
        '⚠️ 不要把 key 提交进 git —— `.env` 已经在 .gitignore 里了。',
    )
  }
  return key.trim()
}

/**
 * 组装最终配置：默认值 ← 环境变量 ← 显式覆盖。
 *
 * `workspaceRoot` 默认是项目根，也就是 `agent-lab/`。
 * 阶段 1 让它能读自己的源码，正好可以用来做演示。
 */
export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  loadDotEnv()

  const envThinking = process.env['AGENT_THINKING']
  const thinkingEnabled =
    envThinking === undefined ? DEFAULTS.thinking.enabled : envThinking !== 'off' && envThinking !== '0'

  const base: AppConfig = {
    apiKey: process.env['DEEPSEEK_API_KEY'] ?? '',
    // strict 模式只在 /beta 端点可用，所以两者绑定
    baseUrl: process.env['DEEPSEEK_BASE_URL'] ?? 'https://api.deepseek.com/beta',
    model: process.env['DEEPSEEK_MODEL'] ?? DEFAULTS.model,
    thinking: { enabled: thinkingEnabled, effort: DEFAULTS.thinking.effort },
    maxSteps: Number(process.env['AGENT_MAX_STEPS'] ?? DEFAULTS.maxSteps),
    maxParallelToolCalls: Number(
      process.env['AGENT_MAX_PARALLEL'] ?? DEFAULTS.maxParallelToolCalls,
    ),
    strictTools: (process.env['AGENT_STRICT'] ?? '1') !== '0',
    requestTimeoutMs: Number(process.env['AGENT_TIMEOUT_MS'] ?? DEFAULTS.requestTimeoutMs),
    workspaceRoot: process.env['AGENT_ROOT'] ?? projectRoot,
  }

  return { ...base, ...overrides }
}
