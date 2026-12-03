// 0.15.1 注入缓存键收窄：MEMORY.md 按 5% 容量档位进键、配置只取白名单字段，以及白名单的守护用例。
// 全部在临时沙箱里跑：合成工作区与合成记忆，不触碰任何真实 .workbuddy/memory。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, readdirSync, copyFileSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const sandbox = mkdtempSync(join(tmpdir(), 'dsh-wb-memory-key-'))
process.on('exit', () => { try { rmSync(sandbox, { recursive: true, force: true }) } catch {} })
const plugin = join(sandbox, 'plugin'), wsroot = join(sandbox, 'workspaces')
const wsA = join(wsroot, 'A'), memA = join(wsA, '.workbuddy', 'memory')
mkdirSync(join(plugin, 'lib'), { recursive: true }); mkdirSync(memA, { recursive: true })
for (const f of readdirSync(join(root, 'lib'))) if (f.endsWith('.js')) copyFileSync(join(root, 'lib', f), join(plugin, 'lib', f))
copyFileSync(join(root, 'package.json'), join(plugin, 'package.json'))
const baseCfg = { enabled: true, workspaceRoot: wsroot, activeProject: null, memoryCharThreshold: 1000 }
writeFileSync(join(plugin, 'config.json'), JSON.stringify(baseCfg))
writeFileSync(join(plugin, 'USER.md'), '合成画像甲')
process.env.DSH_WORKSPACE_ROOT = wsroot

const idx = await import(pathToFileURL(join(plugin, 'lib', 'index.js')))
const { INJECT_KEY_CONFIG_FIELDS, MEMORY_ABSENT, memoryCapacityBucket, pickInjectConfig } = await import(pathToFileURL(join(plugin, 'lib', 'inject-cache.js')))

let passed = 0
const test = (name, fn) => { fn(); console.log('PASS ' + name); passed++ }
const memFile = join(memA, 'MEMORY.md')
const writeMem = (n, ch = '记') => writeFileSync(memFile, ch.repeat(n))
const dropMem = () => rmSync(memFile, { force: true })
const keyOf = (patch = {}) => idx.injectKeyForTest({ ...baseCfg, ...patch }, wsA, 'A')
const keyAt = (n, ch) => { writeMem(n, ch); return keyOf() }

// ---------- MEMORY.md 容量档位 ----------
test('memoryCapacityBucket：每 5% 一档，超 100% 继续分档，不存在与 0 档区分', () => {
  for (const [n, b] of [[0, 0], [49, 0], [50, 1], [799, 15], [800, 16], [999, 19], [1000, 20], [1049, 20], [1050, 21], [2500, 50]]) {
    assert.equal(memoryCapacityBucket('x'.repeat(n), 1000), b, 'len=' + n)
  }
  assert.equal(memoryCapacityBucket(null, 1000), MEMORY_ABSENT)
  assert.equal(memoryCapacityBucket(undefined, 1000), MEMORY_ABSENT)
  assert.notEqual(MEMORY_ABSENT, memoryCapacityBucket('', 1000))
})
test('同一档位内增、删、改写内容：键不变', () => {
  const k = keyAt(120)
  for (const [n, ch] of [[100, '记'], [149, '记'], [120, '改']]) assert.equal(keyAt(n, ch), k, n + ch)
})
test('跨档（含 80% 提醒线与超过 100% 之后）：键变化', () => {
  for (const [a, b] of [[149, 150], [100, 99], [799, 800], [999, 1000], [1049, 1050], [1500, 1550]]) assert.notEqual(keyAt(a), keyAt(b), a + ' -> ' + b)
})
test('文件从无到有、从有到无：键变化；空文件不等同于不存在', () => {
  dropMem(); const none = keyOf()
  assert.equal(keyOf(), none)
  assert.notEqual(keyAt(0), none, '空文件')
  assert.notEqual(keyAt(10), none, '0 档内容')
  dropMem(); assert.equal(keyOf(), none)
})
test('阈值未配置时按默认 8000 分档（与容量行同一配置项）', () => {
  const k = (n) => { writeMem(n); return keyOf({ memoryCharThreshold: undefined }) }
  assert.equal(k(400), k(799)); assert.notEqual(k(799), k(800))
  writeMem(800); assert.ok(idx.memoryCapacityLine('记'.repeat(800), {}).includes('800 / 8000 字符（10%）'))
})
test('USER.md / PINNED.md 仍按内容哈希：同长度改写也改键', () => {
  writeMem(120)
  writeFileSync(join(memA, 'PINNED.md'), '置顶甲'); const k1 = keyOf()
  writeFileSync(join(memA, 'PINNED.md'), '置顶乙'); const k2 = keyOf(); assert.notEqual(k2, k1)
  writeFileSync(join(plugin, 'USER.md'), '合成画像乙'); assert.notEqual(keyOf(), k2)
})

// ---------- 配置白名单 ----------
test('与装配无关的配置改动：键不变', () => {
  const k = keyOf()
  const unrelated = { distillModel: 'm1', compactModel: 'm2', distillProvider: 'p1', compactProvider: 'p2', distillMaxInputChars: 9999, distillMaxTokens: 9999, autoDigest: false, autoDistill: false, sessionSummary: false, summaryIdleMs: 1, summaryMaxPerDay: 1, searchLogDays: 1, digestMaxPerDay: 1, 未知字段: 'x' }
  for (const [f, v] of Object.entries(unrelated)) assert.equal(keyOf({ [f]: v }), k, f)
  assert.equal(keyOf(unrelated), k)
  assert.equal(keyOf({ enabled: false }), k, 'enabled 由 text() 单独处理，不进键')
})
const changed = {
  workspaceRoot: 'X:/other', activeProject: 'B', dayBoundaryHour: 7, profileMaxChars: 1111, pinnedMaxChars: 1112,
  summaryMaxChars: 1113, entryMaxChars: 1114, relevantTopK: 9, logMaxChars: 1115, weekWindowDays: 3, weekMaxChars: 1116,
  weekSummaryDailyChars: 111, injectionMaxChars: 20000, memoryCharThreshold: 3000, summaryCollapse: false,
  summaryCollapseAcrossDays: false, summaryIncremental: false,
}
test('每个白名单字段单独改动：键变化', () => {
  assert.deepEqual(Object.keys(changed).sort(), [...INJECT_KEY_CONFIG_FIELDS].sort(), '新增白名单字段时请在 changed 里补一个取值')
  writeMem(120)
  const k = keyOf()
  for (const f of INJECT_KEY_CONFIG_FIELDS) assert.notEqual(keyOf({ [f]: changed[f] }), k, f)
})
test('白名单无重复、不含 enabled；pickInjectConfig 只取白名单字段', () => {
  assert.equal(new Set(INJECT_KEY_CONFIG_FIELDS).size, INJECT_KEY_CONFIG_FIELDS.length)
  assert.ok(!INJECT_KEY_CONFIG_FIELDS.includes('enabled'))
  assert.deepEqual(Object.keys(pickInjectConfig({ distillModel: 'x', logMaxChars: 1 })), [...INJECT_KEY_CONFIG_FIELDS])
})

// ---------- 守护：装配路径读取的配置字段必须在白名单内 ----------
// 静态扫描：从装配入口出发，按标识符引用在 lib/index.js 的顶层声明间做可达性遍历（宁可多算），
// 引用到的本地模块整份扫描；提取 cfg.x / cfg?.x / readConfig().x / budget(cfg, 'x')。
// 扫不到的写法（动态键、解构、改名别名、budget 的非字面量键）直接判失败。
const IGNORED_READS = ['enabled'] // 与装配无关的排除清单：enabled 在 text() 里单独处理
const KEY_SIDE_MODULES = ['inject-cache.js'] // 算键本身，不属于装配
const srcOf = (file) => readFileSync(join(root, 'lib', file), 'utf8').replace(/\r\n/g, '\n').split('\n').filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join('\n')
function topLevelDecls(src) {
  const ls = src.split('\n'), out = new Map()
  for (let i = 0; i < ls.length; i++) {
    const m = /^(?:export )?(?:(?:async )?function\*? ([\w$]+)|(?:const|let) ([\w$]+)\s*=)/.exec(ls[i])
    if (!m) continue
    let j = i + 1
    while (j < ls.length && (ls[j] === '' || /^[\s})\]]/.test(ls[j]))) j++
    const body = ls.slice(i, j).join('\n').trimEnd()
    if (m[1]) assert.ok(body.endsWith('}'), '扫描器没能完整切出函数 ' + m[1])
    out.set(m[1] || m[2], body)
  }
  return out
}
const identsOf = (text) => new Set(text.replace(/\.\.\./g, ' ').match(/(?<![\w$.])[A-Za-z_$][\w$]*/g) || [])
function importsOf(src) {
  const out = new Map()
  for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*'\.\/([\w-]+\.js)'/g)) {
    for (const part of m[1].split(',')) { const n = part.trim().split(/\s+as\s+/).pop(); if (n) out.set(n, m[2]) }
  }
  return out
}
function assemblySources(indexSrc) {
  const decls = topLevelDecls(indexSrc), imports = importsOf(indexSrc)
  const from = indexSrc.indexOf("name: 'wb-memory',"), to = indexSrc.indexOf("ctx.inject(['webServer'", from)
  assert.ok(from > 0 && to > from, '定位不到 systemPrompt 的 text() 回调')
  const queue = [indexSrc.slice(from, to)], seen = new Set(), modules = new Set()
  const visit = (name) => {
    if (decls.has(name) && !seen.has(name)) { seen.add(name); queue.push(decls.get(name)) }
    const mod = imports.get(name)
    if (mod && !KEY_SIDE_MODULES.includes(mod)) modules.add(mod)
  }
  for (const n of ['buildMemoryBlock', 'injectKeyFor', 'resolveActiveProject']) { assert.ok(decls.has(n), n); visit(n) }
  const texts = []
  for (let i = 0; i < queue.length; i++) { texts.push(queue[i]); for (const n of identsOf(queue[i])) visit(n) }
  for (const mod of modules) { // Set 遍历包含途中新增项：连带本地依赖
    const s = srcOf(mod)
    texts.push(s)
    for (const dep of importsOf(s).values()) if (!KEY_SIDE_MODULES.includes(dep)) modules.add(dep)
  }
  return { texts, seen, modules }
}
function scanReads(indexSrc) {
  const { texts, seen, modules } = assemblySources(indexSrc)
  const budgetDecl = topLevelDecls(indexSrc).get('budget')
  const all = texts.filter((t) => t !== budgetDecl).join('\n')
  const reads = new Set()
  for (const re of [/(?<![\w$.])cfg\s*\??\.\s*([A-Za-z_$][\w$]*)/g, /\breadConfig\(\)\s*\??\.\s*([A-Za-z_$][\w$]*)/g, /\bbudget\(\s*cfg\s*,\s*'([\w$]+)'/g]) {
    for (const m of all.matchAll(re)) reads.add(m[1])
  }
  assert.deepEqual(all.match(/\b(?:cfg|readConfig\(\))\s*(?:\?\.)?\[/g), null, '装配路径出现动态键读取 cfg[...]')
  assert.deepEqual(all.match(/\{[^{}\n]*\}\s*=\s*(?:cfg\b|readConfig\(\))/g), null, '装配路径出现配置解构')
  assert.deepEqual(all.match(/\b(?:const|let|var)\s+(?!cfg\b)[\w$]+\s*=\s*(?:cfg|readConfig\(\))[ \t]*(?:;|$)/gm), null, '装配路径给配置起了别名')
  for (const m of all.matchAll(/\bbudget\(([^,()]*),\s*([^,()]*),/g)) assert.ok(m[1].trim() === 'cfg' && /^'[\w$]+'$/.test(m[2].trim()), 'budget 调用须写成 budget(cfg, 字面量键, 默认值)：' + m[0])
  return { reads, seen, modules }
}
const indexSrc = srcOf('index.js')
test('守护（静态扫描）：装配路径读到的配置字段 = 白名单 + 排除清单', () => {
  const { reads, seen, modules } = scanReads(indexSrc)
  for (const n of ['buildWeekSection', 'buildPinnedSection', 'memoryCapacityLine', 'logicalDayStamp', 'collapseFlags', 'configuredWorkspaceRoot', 'recoverColdRestore']) assert.ok(seen.has(n), '可达性遍历漏了 ' + n)
  for (const m of ['injection-budget.js', 'injection-slim.js', 'retrieve.js', 'log-collapse.js']) assert.ok(modules.has(m), '漏扫模块 ' + m)
  const unknown = [...reads].filter((f) => !INJECT_KEY_CONFIG_FIELDS.includes(f) && !IGNORED_READS.includes(f))
  assert.deepEqual(unknown, [], '装配路径读取了未列入 INJECT_KEY_CONFIG_FIELDS 的配置字段')
  assert.deepEqual(INJECT_KEY_CONFIG_FIELDS.filter((f) => !reads.has(f)), [], '白名单里有装配路径已不再读取的字段')
})
test('守护自检：在装配函数里偷偷多读一个字段会被扫出来', () => {
  const anchor = 'export function buildPinnedSection(dir, cfg) {'
  assert.ok(indexSrc.includes(anchor))
  assert.ok(scanReads(indexSrc.replace(anchor, anchor + '\n  if (cfg?.sneakyField) return null')).reads.has('sneakyField'))
  assert.ok(scanReads(indexSrc.replace(anchor, anchor + "\n  budget(cfg, 'sneakyBudget', 1)")).reads.has('sneakyBudget'))
  assert.throws(() => scanReads(indexSrc.replace(anchor, anchor + '\n  const { sneaky } = cfg')), /解构/)
})
test('守护（运行时）：实际装配时经 cfg 读到的字段都在白名单内', () => {
  writeFileSync(memFile, '## 蓝鲸迁移\n蓝鲸迁移需先停服再切换数据库。\n\n## 夜间备份\n夜间备份每天凌晨执行。\n')
  for (let d = 1; d <= 8; d++) writeFileSync(join(memA, '2026-01-0' + d + '.md'), '## 会话小结 10:00\n' + '合成回顾内容'.repeat(80) + '\n')
  const read = new Set()
  const spy = new Proxy({ ...baseCfg }, { get(t, k) { if (typeof k === 'string') read.add(k); return t[k] } })
  idx.buildMemoryBlock(wsA, { messages: [{ role: 'user', content: '蓝鲸迁移怎么做' }] }, spy)
  idx.buildMemoryBlock(wsA, {}, spy)
  idx.buildMemoryBlock(sandbox, {}, spy)
  assert.ok(read.has('weekSummaryDailyChars') && read.has('entryMaxChars') && read.has('summaryCollapse'), '装配分支覆盖不足')
  assert.deepEqual([...read].filter((f) => !INJECT_KEY_CONFIG_FIELDS.includes(f) && !IGNORED_READS.includes(f)), [])
})

console.log('inject-key-v0151: ' + passed + ' passed')
