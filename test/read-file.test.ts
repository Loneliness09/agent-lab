/**
 * ═══════════════════════════════════════════════════════════════════════════
 * readFile 工具测试
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * 这个工具是模型能接触到的、唯一能读文件系统的地方，所以它的测试
 * 重点不是"能不能读到"，而是"**能不能挡住不该读的**"。
 *
 * 安全测试有个特点：正常路径只要跑一次，而攻击路径要穷举。
 * 下面 §路径围栏 那一组就是在穷举。
 */

import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { join } from 'node:path'

import { MAX_BYTES, MAX_LINES, readFileTool, sliceLines } from '../src/tools/read-file.ts'
import type { ToolContext } from '../src/tools/types.ts'
import { makeTempWorkspace } from './helpers.ts'
import type { TempWorkspace } from './helpers.ts'

let workspace: TempWorkspace
let ctx: ToolContext

before(async () => {
  workspace = await makeTempWorkspace()
  ctx = { workspaceRoot: workspace.root }

  // 一个普通文本文件
  await workspace.write('hello.txt', '第一行\n第二行\n第三行\n')
  // 一个长文件，用来测翻页
  await workspace.write(
    'long.txt',
    Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join('\n'),
  )
  // 一个二进制文件（含 NUL 字节）
  await workspace.write('binary.bin', 'abc\u0000def')
  // 子目录里的文件
  await workspace.write('src/deep/file.ts', 'export const x = 1\n')
})

after(async () => {
  await workspace.cleanup()
})

// ═══════════════════════════════════════════════════════════════════════════
// 正常路径
// ═══════════════════════════════════════════════════════════════════════════

describe('正常读取', () => {
  test('读出全文并带行号（行号从 1 开始）', async () => {
    const outcome = await readFileTool.execute(
      { path: 'hello.txt', offset: 0, limit: 10 },
      ctx,
    )

    assert.equal(outcome.ok, true)
    assert.match(outcome.content, /^1\| 第一行/m)
    assert.match(outcome.content, /^3\| 第三行/m)
  })

  test('offset 从 0 开始计数（和第二行的显示行号 2 对应）', async () => {
    const outcome = await readFileTool.execute(
      { path: 'hello.txt', offset: 1, limit: 1 },
      ctx,
    )

    assert.equal(outcome.ok, true)
    assert.match(outcome.content, /^2\| 第二行/m)
    assert.doesNotMatch(outcome.content, /第一行/)
  })

  test('能读子目录里的文件', async () => {
    const outcome = await readFileTool.execute(
      { path: 'src/deep/file.ts', offset: 0, limit: 5 },
      ctx,
    )
    assert.equal(outcome.ok, true)
    assert.match(outcome.content, /export const x = 1/)
  })

  test('limit 超过 MAX_LINES 时被夹到上限（不报错）', async () => {
    const outcome = await readFileTool.execute(
      { path: 'long.txt', offset: 0, limit: 99999 },
      ctx,
    )

    assert.equal(outcome.ok, true)
    assert.match(outcome.content, /已截断/, '应当明确告诉模型被截断了')
    // 被夹到 MAX_LINES 行，不该出现第 MAX_LINES+1 行
    assert.doesNotMatch(outcome.content, new RegExp(`^${MAX_LINES + 1}\\|`, 'm'))
  })

  test('翻页：用 offset 能读到后半部分', async () => {
    const outcome = await readFileTool.execute(
      { path: 'long.txt', offset: 900, limit: 50 },
      ctx,
    )

    assert.equal(outcome.ok, true)
    assert.match(outcome.content, /^901\| line 901/m)
  })

  test('offset 超出文件末尾时给出友好提示，而不是报错', async () => {
    const outcome = await readFileTool.execute(
      { path: 'hello.txt', offset: 999, limit: 10 },
      ctx,
    )

    assert.equal(outcome.ok, true)
    assert.match(outcome.content, /超出文件末尾/)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 路径围栏 —— 这一组是安全测试
// ═══════════════════════════════════════════════════════════════════════════

describe('路径围栏：必须挡住工作区外的访问', () => {
  const escapes = [
    '../outside.txt',
    '../../outside.txt',
    'src/../../outside.txt',
    '..\\outside.txt',
    '/etc/passwd',
    'C:\\Windows\\win.ini',
  ]

  for (const attempt of escapes) {
    test(`挡住 "${attempt}"`, async () => {
      const outcome = await readFileTool.execute(
        { path: attempt, offset: 0, limit: 10 },
        ctx,
      )

      assert.equal(outcome.ok, false, `"${attempt}" 不该被允许`)
      assert.equal(outcome.error?.code, 'tool.execute')
      assert.match(outcome.error?.message ?? '', /越界|不在工作区/)
    })
  }

  test('工作区根目录本身不允许被当作文件读', async () => {
    const outcome = await readFileTool.execute({ path: '.', offset: 0, limit: 10 }, ctx)
    assert.equal(outcome.ok, false)
  })

  test('前缀相似的兄弟目录不能通过（C:\\work vs C:\\work-evil）', async () => {
    // 用临时目录的父目录模拟"名字相近但不在里面"
    const sibling = `${workspace.root}-evil`
    const outcome = await readFileTool.execute({
      path: sibling,
      offset: 0,
      limit: 10,
    }, ctx)
    assert.equal(outcome.ok, false)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 参数校验 —— 模型可能传来任何东西
// ═══════════════════════════════════════════════════════════════════════════

describe('参数校验', () => {
  const badArgs: Array<{ label: string; args: unknown }> = [
    { label: 'null', args: null },
    { label: '数组', args: [] },
    { label: '字符串', args: 'hello.txt' },
    { label: '缺 path', args: { offset: 0, limit: 10 } },
    { label: 'path 是数字', args: { path: 42, offset: 0, limit: 10 } },
    { label: 'path 是空串', args: { path: '', offset: 0, limit: 10 } },
    { label: 'offset 是负数', args: { path: 'hello.txt', offset: -1, limit: 10 } },
    { label: 'offset 是小数', args: { path: 'hello.txt', offset: 1.5, limit: 10 } },
    { label: 'limit 是 0', args: { path: 'hello.txt', offset: 0, limit: 0 } },
    { label: 'limit 是字符串', args: { path: 'hello.txt', offset: 0, limit: '10' } },
  ]

  for (const { label, args } of badArgs) {
    test(`拒绝 ${label}`, async () => {
      const outcome = await readFileTool.execute(args, ctx)

      assert.equal(outcome.ok, false)
      assert.equal(
        outcome.error?.code,
        'tool.args',
        '参数问题应当用 tool.args，模型看到后可以自己修正',
      )
    })
  }

  test('参数错误时 retryable 为 true（模型该重试）', async () => {
    const outcome = await readFileTool.execute({ path: 42, offset: 0, limit: 10 }, ctx)
    assert.equal(outcome.error?.retryable, true)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 文件类型与大小
// ═══════════════════════════════════════════════════════════════════════════

describe('文件类型', () => {
  test('拒绝二进制文件', async () => {
    const outcome = await readFileTool.execute(
      { path: 'binary.bin', offset: 0, limit: 10 },
      ctx,
    )

    assert.equal(outcome.ok, false)
    assert.match(outcome.error?.message ?? '', /二进制/)
  })

  test('不存在的文件给出清楚的提示', async () => {
    const outcome = await readFileTool.execute(
      { path: 'nope.txt', offset: 0, limit: 10 },
      ctx,
    )

    assert.equal(outcome.ok, false)
    assert.match(outcome.error?.message ?? '', /不存在/)
    assert.equal(outcome.error?.retryable, true, '换个文件名可能就好了，值得重试')
  })

  test('读目录被拒绝', async () => {
    const outcome = await readFileTool.execute({ path: 'src', offset: 0, limit: 10 }, ctx)
    assert.equal(outcome.ok, false)
    assert.match(outcome.error?.message ?? '', /不是.*普通文件/)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 纯函数部分：sliceLines
// ═══════════════════════════════════════════════════════════════════════════

describe('sliceLines 的纯逻辑', () => {
  test('CRLF 换行不会多出行号', () => {
    const outcome = sliceLines('a\r\nb\r\nc', { path: 'x', offset: 0, limit: 10 }, 'x')
    assert.match(outcome.content, /^1\| a/m)
    assert.match(outcome.content, /^2\| b/m)
    assert.match(outcome.content, /^3\| c/m)
  })

  test('超长内容会被字节截断', () => {
    // 每行 1000 个字符，400 行 = 400 KB，远超 MAX_BYTES
    const huge = Array.from({ length: 400 }, () => 'x'.repeat(1000)).join('\n')
    const outcome = sliceLines(huge, { path: 'x', offset: 0, limit: MAX_LINES }, 'x')

    assert.equal(outcome.truncated, true)
    assert.ok(
      Buffer.byteLength(outcome.content, 'utf8') <= MAX_BYTES + 500, // 留出 footer 的余量
      `截断后应当不超过 ${MAX_BYTES} 字节（实际 ${Buffer.byteLength(outcome.content, 'utf8')}）`,
    )
  })

  test('截断中文时不会产生乱码', () => {
    // 每行 100 个中文（300 字节），400 行 ≈ 120 KB，必然触发 MAX_BYTES 截断。
    // 而且截断点几乎一定落在某个中文字的中间 —— 正是要验证的情况。
    const chinese = Array.from({ length: 400 }, () => '中'.repeat(100)).join('\n')
    const outcome = sliceLines(chinese, { path: 'x', offset: 0, limit: MAX_LINES }, 'x')

    assert.equal(outcome.truncated, true, '这个体积应当触发字节截断')
    // U+FFFD 是解码失败的替换字符，出现它就说明切坏了
    assert.doesNotMatch(outcome.content, /\uFFFD/, '截断不应当切在多字节字符中间')
  })

  test('空文件不崩', () => {
    const outcome = sliceLines('', { path: 'x', offset: 0, limit: 10 }, 'x')
    assert.equal(outcome.ok, true)
  })
})

// 让 lint 知道 join 被用到了（上面字符串里是拼出来的）
void join
