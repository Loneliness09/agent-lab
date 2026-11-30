/**
 * ═══════════════════════════════════════════════════════════════════════════
 * 工具层 ②：readFile —— 第一个真正的工具
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * 选它作为第一个工具，因为它是"源码学习搭档"最基础的手：
 * 想读懂一个项目的实现，第一件事就是读文件。
 *
 * 但这个「读文件」比你想的危险，有四件事必须做对：
 *
 *   ① 路径围栏     模型可能传 `../../../../etc/passwd` 或者 `C:\Windows\...`
 *   ② 参数校验     模型可能传 `{path: 42}`、`{path: null}`、缺字段
 *   ③ 大小限制     读一个 50 MB 的日志文件会直接把上下文顶爆
 *   ④ 二进制拒绝   读一个 .png 会得到一坨乱码，既浪费 token 又误导模型
 *
 * 前两条是**安全**问题，后两条是**可用性**问题。四条都在这个文件里解决。
 *
 * ── 关于 strict 模式的 schema 约束 ────────────────────────────────────────
 *
 * 协议 §2.4 提到 strict 模式能强制模型输出符合 schema。代价是：
 *   · 每个 object 的**所有** properties 都必须列进 required（不能有可选字段）
 *   · additionalProperties 必须是 false
 *   · 不支持 minLength / maxLength / minItems / maxItems
 *
 * 所以下面的 schema 里 offset 和 limit 也被标记为必填 —— 模型想读整个文件时
 * 就传 `offset: 0, limit: 400`。这不是设计缺陷，而是 strict 模式的取舍：
 * 用「参数多一点」换「参数一定合法」。
 */

import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'

import type { JsonSchema, ToolContext, ToolDefinition, ToolOutcome } from './types.ts'

/** 一次最多返回多少行。防止模型一次要 10000 行。 */
export const MAX_LINES = 400

/** 一次最多返回多少字节（在行数限制之外的第二道闸）。 */
export const MAX_BYTES = 24_000

/** 超过这个大小就直接拒绝，连读都不读。 */
export const MAX_FILE_BYTES = 4 * 1024 * 1024

/**
 * 参数 schema。
 *
 * ── 描述怎么写，是按官方 `tool-design.md` 的原则改过的 ────────────────────
 *
 * DSH 的 `references/tool-design.md` 给了几条硬规则，逐条对照：
 *
 * ✔ **Say each fact once（每个事实只说一次）**
 *   "上限 400" 属于 `limit` 的参数规则 → 只写在 `limit` 上，工具描述里不再重复。
 *
 * ✔ **Delete obvious constraints（删掉模型能从调用结果学到的规则）**
 *   原来工具描述里写"文件更大时请用 offset 分多次读"。
 *   但调用结果的 footer 本来就会说"还剩 N 行，可用 offset=… 继续读"——
 *   模型读一次就知道了，写在描述里是浪费首轮 token。
 *
 * ✔ **Put parameter rules on the parameter（参数规则写在参数上）**
 *   默认值、范围、什么时候该设 → 都放在对应参数的 description 里。
 *
 * ✔ **Describe behavior, not implementation（描述行为，不描述实现）**
 *   说"返回带行号的文本"，不说内部怎么切行、怎么判二进制。
 *
 * ✔ **Keep critical constraints visible（关键约束要显眼）**
 *   路径围栏属于"权限边界"，模型必须在调用**之前**知道，
 *   不能靠失败去学 —— 所以这条保留，但写成行为而不是实现（"只能读工作区内的文件"）。
 *
 * ⚠️ `path` 里"不支持通配符"也是有意的：模型不知道时可能传 `src/*.ts`，
 *   白跑一次。这类"模型的合理猜测"值得提前拦掉。
 */
const parameters: JsonSchema = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description:
        '要读取的文件路径，一次一个文件，不支持通配符。' +
        '只能读工作区内的文件；相对路径相对于工作区根目录。',
    },
    offset: {
      type: 'integer',
      description: '从第几行开始读，0 表示第一行。',
    },
    limit: {
      type: 'integer',
      description: `最多读多少行，上限 ${MAX_LINES}。`,
    },
  },
  required: ['path', 'offset', 'limit'],
  additionalProperties: false,
}

/** 校验通过后的参数。注意这是一个**运行期**真实存在的对象，不是类型幻觉。 */
interface ReadFileArgs {
  path: string
  offset: number
  limit: number
}

/**
 * 手工校验模型给的参数。
 *
 * ── 为什么非要手工写这一段 ────────────────────────────────────────────────
 *
 * TypeScript 的类型只在编译期存在，编译完就没了。而模型传来的参数是
 * **运行期**的外部输入 —— 它可能是一个数字、一个 null、或者干脆没有这个字段。
 *
 * 所以 `args as ReadFileArgs` 这种写法是**骗自己**：它让编译器闭嘴，
 * 但运行期 `args.path.toLowerCase()` 照样会炸。
 *
 * 正确做法就是老老实实逐个字段检查。这也是为什么很多 TS 项目会引入
 * zod / valibot 这类库 —— 阶段 1 我们不加依赖，手写一遍你能看清它在做什么。
 *
 * @returns 成功给 args，失败给错误信息
 */
function parseReadFileArgs(raw: unknown, ctx: ToolContext): { args?: ReadFileArgs; error?: string } {
  // 第一关：必须是个普通对象。
  // `typeof null === 'object'`，所以要单独排除 null；
  // 数组也是 object，也要排除。
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { error: `参数必须是一个对象，收到的是 ${describeType(raw)}` }
  }

  const record = raw as Record<string, unknown>

  const path = record['path']
  if (typeof path !== 'string' || path.length === 0) {
    return { error: `参数 path 必须是非空字符串，收到的是 ${describeType(path)}` }
  }

  const offset = record['offset']
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
    return { error: `参数 offset 必须是 >= 0 的整数，收到的是 ${describeType(offset)}` }
  }

  const limit = record['limit']
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0) {
    return { error: `参数 limit 必须是 > 0 的整数，收到的是 ${describeType(limit)}` }
  }

  // 超限不报错，而是**悄悄夹到上限**。
  //
  // 为什么不报错：模型请求 1000 行是常见且无害的，报错会让它反复重试、浪费 token。
  // 夹到上限后我们在结果里明确告诉它「被截断了，想读更多请用 offset 翻页」，
  // 它通常一次就懂了。
  return {
    args: {
      path,
      offset,
      limit: Math.min(limit, MAX_LINES),
    },
  }
}

/** 把任意值描述成人能看懂的类型名，用于错误信息。 */
function describeType(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/**
 * 路径围栏：把模型给的路径解析成绝对路径，并确认它没跑出工作区。
 *
 * ── 为什么不能只做字符串前缀检查 ──────────────────────────────────────────
 *
 * 直觉写法是 `if (!resolved.startsWith(root)) throw`。这有两个漏洞：
 *
 *   1. `root = "C:\work"`，路径 `"C:\work-evil\x"` 也能通过前缀检查
 *      → 所以比较时必须带上路径分隔符
 *
 *   2. 路径里的 `..` 必须在**比较之前**解析掉
 *      → 所以用 `resolve()` 而不是字符串拼接
 *
 * 另外还有个更隐蔽的：**符号链接/junction**。
 * `workspace/link -> C:\Windows`，路径是 `workspace/link/win.ini`，
 * 字符串检查全部通过，但实际读到了工作区外面。
 * 所以下面还会用 `realpath` 再查一次（仅当文件已存在）。
 */
async function resolveInsideWorkspace(
  rawPath: string,
  workspaceRoot: string,
): Promise<{ resolved?: string; error?: string }> {
  const root = resolve(workspaceRoot)
  const target = resolve(root, rawPath)

  // 第一道：解析后的路径必须在 root 内（含 root 本身）
  if (!isInside(root, target)) {
    return {
      error:
        `路径越界：${rawPath} 解析后是 ${target}，不在工作区 ${root} 内。` +
        `只能读取工作区里的文件。`,
    }
  }

  // 第二道：如果文件存在，用 realpath 解开符号链接再查一次。
  // 不存在就不查 —— 让后面读文件时自然报 ENOENT，错误信息更准确。
  try {
    const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(target)])
    if (!isInside(realRoot, realTarget)) {
      return {
        error:
          `路径越界：${rawPath} 通过符号链接指向了工作区外部（${realTarget}）。` +
          `这通常不是你的本意，请换一个路径。`,
      }
    }
    return { resolved: realTarget }
  } catch {
    return { resolved: target }
  }
}

/**
 * `child` 是否在 `parent` 里面（含相等）。
 *
 * 关键在于用 `relative()` 判断而不是字符串前缀 ——
 * `relative("C:\work", "C:\work-evil\x")` 会得到 `"..\work-evil\x"`，
 * 以 `..` 开头就说明逃出去了。
 */
function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  // 空字符串 = 两者相等，算在里面
  if (rel === '') return true
  // 以 .. 开头 = 逃出去了
  if (rel === '..' || rel.startsWith(`..${sep}`)) return false
  // isAbsolute 说明换了盘符（Windows 上 C: 和 D: 之间）
  if (isAbsolute(rel)) return false
  return true
}

/**
 * 简单的二进制检测：文件头里如果有 NUL 字节，基本可以断定是二进制。
 *
 * 为什么不做得更精确：这是个启发式判断，目的是"别把图片当文本喂给模型"，
 * 不需要 100% 准确。误判成二进制的代价是模型看不到内容；
 * 漏判的代价是一堆乱码吃掉几千 token。两害相权取前者。
 */
function looksBinary(buffer: Buffer): boolean {
  const sampleLength = Math.min(buffer.length, 8000)
  for (let i = 0; i < sampleLength; i += 1) {
    if (buffer[i] === 0) return true
  }
  return false
}

/** `readFile` 工具本体。 */
export const readFileTool: ToolDefinition = {
  name: 'readFile',
  // 按 tool-design.md 精简过：只说"做什么、返回什么"，
  // 不重复参数的规则（写在参数上），不重复模型能从结果里学到的约束。
  description: '读取一个文本文件，返回带行号的内容，便于引用具体行。',
  parameters,
  // 读文件没有副作用，可以和别的只读工具并行
  parallelSafe: true,

  async execute(rawArgs: unknown, ctx: ToolContext): Promise<ToolOutcome> {
    // ── ① 校验参数 ─────────────────────────────────────────────────────
    const parsed = parseReadFileArgs(rawArgs, ctx)
    if (parsed.error !== undefined) {
      return {
        ok: false,
        content: '',
        error: {
          // 用 tool.args 这个 code：模型看到后应当自己修正参数重试
          code: 'tool.args',
          message: parsed.error,
          retryable: true,
        },
      }
    }
    // 到这里 args 一定存在（上面已经 return 了），但 TS 不知道 —— 用非空断言不如显式检查
    const args = parsed.args
    if (args === undefined) {
      return {
        ok: false,
        content: '',
        error: { code: 'tool.args', message: '参数解析失败', retryable: true },
      }
    }

    // ── ② 路径围栏 ─────────────────────────────────────────────────────
    const fenced = await resolveInsideWorkspace(args.path, ctx.workspaceRoot)
    if (fenced.error !== undefined) {
      return {
        ok: false,
        content: '',
        error: {
          // 路径越界不是参数错误，重试也没用 —— 换个路径才有用，但那是模型的决定
          code: 'tool.execute',
          message: fenced.error,
          retryable: false,
        },
      }
    }
    const filePath = fenced.resolved
    if (filePath === undefined) {
      return {
        ok: false,
        content: '',
        error: { code: 'tool.execute', message: '路径解析失败', retryable: false },
      }
    }

    // ── ③ 取消检查 ─────────────────────────────────────────────────────
    // 工具必须自己检查取消信号。框架没法强杀一个已经跑起来的 Promise。
    if (ctx.signal?.aborted === true) {
      return {
        ok: false,
        content: '',
        error: { code: 'cancelled', message: '操作已取消', retryable: false },
      }
    }

    // ── ④ 读文件 ───────────────────────────────────────────────────────
    try {
      const info = await stat(filePath)

      if (!info.isFile()) {
        return {
          ok: false,
          content: '',
          error: {
            code: 'tool.execute',
            message: `${args.path} 不是一个普通文件（可能是目录或设备）。` +
              `想列目录请用其它工具。`,
            retryable: false,
          },
        }
      }

      if (info.size > MAX_FILE_BYTES) {
        return {
          ok: false,
          content: '',
          error: {
            code: 'tool.execute',
            message:
              `文件太大（${formatBytes(info.size)}，上限 ${formatBytes(MAX_FILE_BYTES)}）。` +
              `请改用 grep 之类的工具定位到具体位置。`,
            retryable: false,
          },
        }
      }

      const buffer = await readFile(filePath)

      if (looksBinary(buffer)) {
        return {
          ok: false,
          content: '',
          error: {
            code: 'tool.execute',
            message: `${args.path} 看起来是二进制文件，无法按文本读取。`,
            retryable: false,
          },
        }
      }

      return sliceLines(buffer.toString('utf8'), args, args.path)
    } catch (error) {
      // 把常见的 errno 翻译成模型能理解的话，比抛 `ENOENT: no such file` 好用得多
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        return {
          ok: false,
          content: '',
          error: {
            code: 'tool.execute',
            message: `文件不存在：${args.path}`,
            retryable: true,
          },
        }
      }
      if (code === 'EACCES' || code === 'EPERM') {
        return {
          ok: false,
          content: '',
          error: {
            code: 'tool.execute',
            message: `没有权限读取：${args.path}`,
            retryable: false,
          },
        }
      }
      return {
        ok: false,
        content: '',
        error: {
          code: 'tool.execute',
          message: `读取失败：${(error as Error).message}`,
          retryable: false,
        },
      }
    }
  },
}

/**
 * 按行切片 + 加行号 + 字节截断。
 *
 * 拆成独立函数是为了**可以单独测**。工具本体里有太多 IO 和分支，
 * 把纯逻辑分出来，测试就只需要喂字符串。
 */
export function sliceLines(
  text: string,
  args: ReadFileArgs,
  displayPath: string,
): ToolOutcome {
  // 统一换行符：Windows 的 CRLF 会让行号计算出现多余的 \r
  const lines = text.split(/\r?\n/)

  // 文件末尾的换行会 split 出一个空串，去掉它，否则行数永远多 1
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }

  const totalLines = lines.length

  if (args.offset >= totalLines) {
    return {
      ok: true,
      content:
        `文件 ${displayPath} 共 ${totalLines} 行，` +
        `你请求从第 ${args.offset} 行开始，已经超出文件末尾。`,
    }
  }

  const end = Math.min(args.offset + args.limit, totalLines)
  const selected = lines.slice(args.offset, end)

  // 行号从 1 开始显示（和编辑器的习惯一致），但 offset 参数是从 0 开始的。
  // 这个不一致很容易搞混，所以在这里统一：**对外显示 1-based，对内计算 0-based**。
  const startLineNumber = args.offset + 1

  // 用固定宽度右对齐行号：读代码时对齐能让眼睛快速扫描
  const width = String(end).length
  const body = selected
    .map((line, i) => {
      const lineNumber = String(startLineNumber + i).padStart(width, ' ')
      return `${lineNumber}| ${line}`
    })
    .join('\n')

  // ── 字节截断 ─────────────────────────────────────────────────────────
  // 行数限制之外的第二道闸：400 行里可能全是超长行（比如压缩过的 JS）。
  // 这里按 UTF-8 字节数算，不是字符数 —— token 大致和字节数相关。
  let output = body
  let truncated = end < totalLines

  if (Buffer.byteLength(output, 'utf8') > MAX_BYTES) {
    // ⚠️ 不能用 slice(0, MAX_BYTES) 直接切字符串：
    //    那样可能把一个多字节字符（中文/emoji）从中间切断，得到乱码。
    //    Buffer.from 再 subarray 再 toString 会安全地停在字符边界。
    const bytes = Buffer.from(output, 'utf8').subarray(0, MAX_BYTES)
    output = trimPartialTail(bytes.toString('utf8'))
    truncated = true
  }

  // 告诉模型「还有多少没读到」，它就知道下一步该用 offset 翻页
  const remaining = totalLines - end
  const footer =
    truncated || remaining > 0
      ? `\n\n[已截断] 文件 ${displayPath} 共 ${totalLines} 行，` +
        `本次返回第 ${startLineNumber}-${end} 行。` +
        (remaining > 0 ? `还剩 ${remaining} 行，可用 offset=${end} 继续读。` : '')
      : ''

  return {
    ok: true,
    content: output + footer,
    truncated,
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/**
 * 去掉被截断的"半个字符"。
 *
 * 背景：UTF-8 里一个中文是 3 个字节。按字节数截断时，很可能会切在
 * 第 1 或第 2 个字节上 —— 这时 `Buffer.toString('utf8')` 会在末尾
 * 产生 U+FFFD（替换字符 "�"）。
 *
 * 这个函数把末尾连续的 U+FFFD 去掉。为什么最多去掉 3 个：
 * 一个 4 字节的字符被切在最后一个字节上，最多产生 1 个 U+FFFD；
 * 但连续几个残缺字节也可能各产一个。3 是安全上限。
 *
 * 为什么不精确到"按字节回溯找字符起始位"：那样代码更绕，
 * 而这里的目标只是"不把乱码喂给模型"，去掉尾部就够了。
 */
function trimPartialTail(text: string): string {
  let result = text
  let guard = 0
  while (result.endsWith('\uFFFD') && guard < 3) {
    result = result.slice(0, -1)
    guard += 1
  }
  return result
}
