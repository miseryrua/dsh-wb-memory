/**
 * dsh-wb-memory 0.15.0：会话小结按会话去重与流水回填（test/summary-collapse-v015.mjs）。
 * 覆盖方案 §8：log-collapse 单元、生成端增量输入与落盘格式、注入（近 N 日回顾 / 今日日志）、
 * memory_search 折叠、流水行会话标签写入。全部在临时目录里跑，不读写真实记忆。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, copyFileSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseLogDay, collapseSessions, collapseLogText, stripTags, weekDayText, fitWeekDay, hasSessionTags } from '../lib/log-collapse.js'
import { summaryConfig, summaryInputText, summarySystemPrompt, normalizeSummaryOutput, clipEnds, loadPrevContext, appendSessionSummary, countSummariesToday, installSessionSummary } from '../lib/summary.js'
import { sessionTag, sessionMarker, flowMarker, mkBatchId, logHasBatch, getPendingSession, updatePendingSession } from '../lib/summary-store.js'
import { tokenize } from '../lib/retrieve.js'

process.env.WB_SUMMARY_PERSIST_DELAY_MS = '5'
const root = mkdtempSync(join(tmpdir(), 'wb-collapse-v015-'))
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }) } catch {} })
let passes = 0
let failures = 0
async function test(name, fn) {
  try { await fn(); passes++; console.log('PASS ' + name) } catch (e) { failures++; console.log('FAIL ' + name + ': ' + ((e && e.stack) || e)) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(cond, ms = 3000) {
  const end = Date.now() + ms
  while (Date.now() < end) { if (cond()) return; await sleep(10) }
  throw new Error('waitFor timeout')
}
const TA = sessionTag('sess-A')
const TB = sessionTag('sess-B')
let bn = 0
const S = (time, tag, body, pending) => '## 会话小结 ' + time + ' [batch:' + String(++bn).padStart(64, '0') + ']' + (tag ? ' ' + sessionMarker(tag) : '') + '\n' + body + (pending != null ? '\n未竟：' + pending : '') + '\n'
const F = (time, tag, text) => '- ' + time + '【自动】' + text + (tag ? ' ' + flowMarker(tag) : '')

// 仿 2026-11-23 的真实现象：同一会话两条小结，中间那条流水说明遗留事项已解决
const D1123 = [
  '# 2026-11-23 日志（含自动流水）',
  F('15:34', TA, '理财收尾核对 → 第一轮核对完成'),
  S('15:45', TA, '核对了理财收尾，结果一致。', 'jobs.json 与 history 待查'),
  F('15:50', TA, '保活与 dshprobe 已由新环境处理，jobs.json 不动 → 好，不再改动'),
  S('16:00', TA, '核对完成，用户确认保活已由新环境接手。', '无'),
  F('16:10', TA, '最后确认一下 → 已确认'),
  '',
].join('\n')

// 0.14.4 的 extractWeekDayBlock 原样复刻，用来断言旧日志装配不变
function oldExtract(raw, sumCap) {
  const summaries = [], heads = [], flows = []
  let inSummary = false, sumBuf = []
  const flush = () => { if (sumBuf.length) { const s = sumBuf.join(' ').replace(/\s+/g, ' ').trim(); if (s) summaries.push(s.length > sumCap ? s.slice(0, sumCap) + '…' : s) } sumBuf = [] }
  for (const ln of raw.split(/\r?\n/)) {
    if (/^##\s/.test(ln)) { flush(); inSummary = /^##\s*会话小结/.test(ln); if (!inSummary) heads.push(ln.replace(/^##\s*/, '').trim()); continue }
    if (/^#\s/.test(ln)) { flush(); inSummary = false; continue }
    if (inSummary && ln.trim()) { sumBuf.push(ln.trim()); continue }
    if (/^- \d{2}:\d{2}【自动】/.test(ln)) flows.push(ln.replace(/^- /, '').trim())
  }
  flush()
  const body = [...summaries.map((s) => '· 小结：' + s), ...heads.map((h) => '· 段落：' + h), ...flows]
  return body.length ? body.join('\n') : null
}
// 0.14.4 的 summaryInputText 原样复刻
function oldInput(buf, sc) {
  const user = String((buf && buf.userTexts) ? buf.userTexts.join(' / ') : '').slice(-sc.userMaxChars).replace(/^[\uDC00-\uDFFF]/, '')
  const assist = ((buf && buf.lastAssistants) || []).slice(-sc.assistantKeep).map((t) => (t.length > sc.assistantChars ? t.slice(0, sc.assistantChars) + '…' : t)).join('\n---\n')
  return ['--- 用户消息 ---', user, '', '--- 助手最后回复 ---', assist || '（无）'].join('\n')
}
const OLD_PROMPT = '你是会话总结器。用 150-300 字概括这个会话：做了什么、为什么这么决定、未竟事项或遗留问题。直接输出一段文字，不要列表、不要标题。'

// ---------------- log-collapse 单元 ----------------
await test('1 同一天同会话两条小结：只留后一条，中间流水被覆盖', () => {
  const [d] = collapseSessions([{ date: '2026-11-23', entries: parseLogDay(D1123, '2026-11-23') }])
  const sums = d.entries.filter((e) => e.kind === 'summary')
  assert.equal(sums.length, 2)
  assert.equal(sums[0].superseded, true)
  assert.ok(!sums[1].superseded)
  assert.equal(sums[1].body, '核对完成，用户确认保活已由新环境接手。')
  assert.equal(sums[1].pending, '无')
  assert.equal(d.entries.find((e) => e.time === '15:50').superseded, true)
  assert.equal(d.entries.find((e) => e.time === '15:34').superseded, true)
})
await test('2 小结之后的同会话流水挂进 after，渲染在小结正下方', () => {
  const [d] = collapseSessions([{ date: '2026-11-23', entries: parseLogDay(D1123, '2026-11-23') }])
  const last = d.entries.filter((e) => e.kind === 'summary')[1]
  assert.deepEqual(last.after.map((e) => e.time), ['16:10'])
  const text = weekDayText(d.entries, { date: '2026-11-23', today: '2026-11-29', sumCap: 400 })
  assert.equal(text, '· 小结：核对完成，用户确认保活已由新环境接手。\n  未竟：无\n  ↳ 16:10【自动】最后确认一下 → 已确认')
  assert.ok(!hasSessionTags(text))
})
await test('3 两个会话交错写入：各自折叠', () => {
  const raw = ['# d', F('09:00', TA, 'A1'), F('09:05', TB, 'B1'), S('09:10', TA, 'A小结一', 'A待办'), S('09:20', TB, 'B小结一', 'B待办'), F('09:30', TA, 'A2'), S('09:40', TA, 'A小结二', '无'), F('09:50', TB, 'B2'), ''].join('\n')
  const [d] = collapseSessions([{ date: 'x', entries: parseLogDay(raw, 'x') }])
  const by = (body) => d.entries.find((e) => e.body === body)
  assert.equal(by('A小结一').superseded, true)
  assert.ok(!by('B小结一').superseded)
  assert.ok(!by('A小结二').superseded)
  assert.deepEqual(by('B小结一').after.map((e) => e.text), ['09:50【自动】B2'])
  assert.deepEqual(by('A小结二').after, [])
  for (const t of ['A1', 'B1', 'A2']) assert.equal(d.entries.find((e) => e.kind === 'flow' && e.text.endsWith(t)).superseded, true, t)
})
await test('4 跨天：acrossDays=true 时昨天被今天覆盖，false 时保留', () => {
  const y = ['# y', S('20:00', TA, '昨天的小结', '待办Y'), F('20:30', TA, '昨天收尾'), ''].join('\n')
  const t = ['# t', S('10:00', TA, '今天的小结', '无'), ''].join('\n')
  const days = () => [{ date: '2026-11-28', entries: parseLogDay(y, '2026-11-28') }, { date: '2026-11-29', entries: parseLogDay(t, '2026-11-29') }]
  const [a] = collapseSessions(days())
  assert.ok(a.entries.every((e) => e.kind !== 'summary' && e.kind !== 'flow' || e.superseded))
  const [b] = collapseSessions(days(), { acrossDays: false })
  const s = b.entries.find((e) => e.kind === 'summary')
  assert.ok(!s.superseded)
  assert.deepEqual(s.after.map((e) => e.text), ['20:30【自动】昨天收尾'])
})
await test('5 没有标签的旧日志：今日日志逐字不变，回顾装配与 0.14.4 相同', () => {
  const raw = '# 2026-10-16 日志\n\n- 09:00【自动】任务 → 结论\n## 会话小结 10:00 [batch:' + 'b'.repeat(64) + ']\n旧小结正文第一行\n未竟：旧格式里的未竟\n\n## 小节\n- 11:00【自动】后续 → 结果\n'
  assert.equal(collapseLogText(raw, '2026-10-16'), raw)
  const [d] = collapseSessions([{ date: '2026-10-16', entries: parseLogDay(raw, '2026-10-16') }])
  assert.equal(weekDayText(d.entries, { date: '2026-10-16', today: '2026-11-29', sumCap: 400 }), oldExtract(raw, 400))
  assert.equal(weekDayText(d.entries, { date: '2026-10-16', today: '2026-11-29', sumCap: 8 }), oldExtract(raw, 8))
  assert.equal(fitWeekDay(d.entries, { date: '2026-10-16', today: '2026-11-29', sumCap: 400 }, 30), oldExtract(raw, 400).slice(0, 30))
})
await test('5b 旧日志里紧跟小结的流水不再并进小结正文（0.15.0 有意修正）', () => {
  const raw = '# d\n## 会话小结 15:45 [batch:' + 'c'.repeat(64) + ']\n旧小结\n\n- 15:50【自动】已解决 → 好\n'
  const [d] = collapseSessions([{ date: 'd', entries: parseLogDay(raw, 'd') }])
  assert.equal(oldExtract(raw, 400), '· 小结：旧小结 - 15:50【自动】已解决 → 好')
  assert.equal(weekDayText(d.entries, { date: 'd', today: 'z', sumCap: 400 }), '· 小结：旧小结\n15:50【自动】已解决 → 好')
})
await test('6 新旧格式混在同一天：旧条目原样，新条目折叠', () => {
  const old = '## 会话小结 08:00 [batch:' + 'd'.repeat(64) + ']\n旧格式小结\n'
  const raw = ['# d', old, F('08:30', null, '旧流水'), S('09:00', TA, '新一', '待办'), F('09:10', TA, '中间'), S('09:20', TA, '新二', '无'), ''].join('\n')
  const out = collapseLogText(raw, 'd')
  assert.ok(out.includes('旧格式小结') && out.includes('- 08:30【自动】旧流水'))
  assert.ok(!out.includes('新一') && !out.includes('中间'))
  assert.ok(out.includes('新二\n未竟：无'))
  assert.ok(!hasSessionTags(out))
  assert.ok(!/\n\n\n/.test(out), '删除后不留连续空行')
})
await test('7 截断：小结正文超长时「未竟：」行完整保留', () => {
  const raw = ['# d', S('09:00', TA, '长'.repeat(600), '关键待办Z'), F('09:30', TA, '之后的流水'.repeat(20)), F('09:40', null, '别的流水'), ''].join('\n')
  const [d] = collapseSessions([{ date: 'd', entries: parseLogDay(raw, 'd') }])
  const opts = { date: 'd', today: 'z', sumCap: 400 }
  const full = weekDayText(d.entries, opts)
  assert.ok(full.includes('\n  未竟：关键待办Z'))
  for (const room of [400, 200, 150]) {
    const t = fitWeekDay(d.entries, opts, room)
    assert.ok(t.length <= room, 'room ' + room)
    assert.ok(t.includes('未竟：关键待办Z'), 'room ' + room + ': ' + t)
  }
})
await test('8 stripTags 去掉两种标签，正文不变', () => {
  const line = '## 会话小结 16:00 [batch:' + 'e'.repeat(64) + '] ' + sessionMarker(TA)
  assert.equal(stripTags(line), '## 会话小结 16:00 [batch:' + 'e'.repeat(64) + ']')
  assert.equal(stripTags(F('15:50', TA, '用户 → 助手')), '- 15:50【自动】用户 → 助手')
  const plain = '- 15:50【自动】没有标签 <!-- 别的注释 -->'
  assert.equal(stripTags(plain), plain)
})

// ---------------- 生成端 ----------------
await test('9 summaryInputText 不传 extra：与 0.14.4 逐字相同；旧提示词不变', () => {
  const sc = summaryConfig({})
  for (const buf of [
    { userTexts: ['帮我修插件', '再检查一遍逻辑日'], lastAssistants: ['第一次回复内容。'.repeat(80), '最终结论：已修复'] },
    { userTexts: ['旧'.repeat(2200), '最新决策'], lastAssistants: [] },
    { userTexts: ['x'], lastAssistants: ['a', 'b', 'c'.repeat(900)] },
  ]) assert.equal(summaryInputText(buf, sc), oldInput(buf, sc))
  assert.equal(summarySystemPrompt(), OLD_PROMPT)
  const p = summarySystemPrompt({ incremental: true })
  assert.ok(p.includes('上一份小结') && p.includes('未竟：') && p.includes('程序裁剪'))
})
await test('9b 增量提示词：待办不论谁负责都算未竟，明确完成或决定不做才去掉；非增量提示词与原文一致', () => {
  const p = summarySystemPrompt({ incremental: true })
  assert.ok(!p.includes('已由用户接手'), p)
  // 语义要点一：还没落实就算未竟，用户自己要办的也算
  assert.ok(p.includes('提到但还没落实的事都算未竟') && p.includes('不论谁负责') && p.includes('包括用户自己要办的'), p)
  // 语义要点二：只有明确完成或明确决定不做才去掉
  assert.ok(p.includes('只有"上一份小结之后的流水"或最新消息里明确已经完成、或明确决定不做的事项，才不再列为未竟'), p)
  // 语义要点三：正文与末行一致
  assert.ok(p.includes('正文里写到的待办必须同时出现在"未竟："行'), p)
  // 其他规则保留
  assert.ok(p.includes('输入里的"…"表示材料被程序裁剪过') && p.includes('没有就写"未竟：无"'), p)
  for (const opts of [undefined, {}, { incremental: false }]) assert.equal(summarySystemPrompt(opts), OLD_PROMPT)
})
await test('10 有墓碑 lastSummary、日志里没有带标签的小结：取墓碑 + 之后流水（按时间、去标签、限长）', () => {
  const dir = mkdtempSync(join(root, 'prev10-'))
  const day = '2026-11-29'
  const tag = sessionTag('sess-10')
  writeFileSync(join(dir, day + '.md'), ['# d', F('10:00', tag, '之前的流水'), F('10:30', tag, '之后一'), F('10:35', TB, '别的会话'), F('10:45', tag, '之后二'), ''].join('\n'))
  const rec = { lastSummary: { day, time: '10:15', batchId: 'x', text: '墓碑里的小结\n未竟：X' } }
  const sc = summaryConfig({})
  const ctx = loadPrevContext(dir, day, 'sess-10', rec, sc)
  assert.equal(ctx.prevSummary, '墓碑里的小结\n未竟：X')
  assert.equal(ctx.prevLabel, '10:15')
  assert.equal(ctx.laterFlows, '10:30【自动】之后一\n10:45【自动】之后二')
  const small = loadPrevContext(dir, day, 'sess-10', rec, { ...sc, prevFlowChars: 20 })
  assert.equal(small.laterFlows, '10:45【自动】之后二')
  const input = summaryInputText({ userTexts: ['u'], lastAssistants: [] }, sc, ctx)
  assert.ok(input.startsWith('--- 上一份小结（本会话，10:15） ---\n墓碑里的小结\n未竟：X\n\n--- 上一份小结之后的流水 ---\n10:30【自动】之后一'))
  assert.ok(!hasSessionTags(input))
})
await test('11 墓碑过期：回退扫日志找到同标签的上一份（可跨天）', () => {
  const dir = mkdtempSync(join(root, 'prev11-'))
  const tag = sessionTag('sess-11')
  writeFileSync(join(dir, '2026-11-28.md'), ['# y', S('21:00', tag, '昨天的小结', '待办甲'), F('21:30', tag, '昨晚收尾'), S('22:00', TB, '别人的小结', '无'), ''].join('\n'))
  writeFileSync(join(dir, '2026-11-29.md'), ['# t', F('09:00', tag, '今天早上'), ''].join('\n'))
  const ctx = loadPrevContext(dir, '2026-11-29', 'sess-11', null, summaryConfig({}))
  assert.equal(ctx.prevSummary, '昨天的小结\n未竟：待办甲')
  assert.equal(ctx.prevLabel, '11-28 21:00')
  assert.equal(ctx.laterFlows, '11-28 21:30【自动】昨晚收尾\n09:00【自动】今天早上')
  const none = loadPrevContext(dir, '2026-11-29', 'sess-none', null, summaryConfig({}))
  assert.deepEqual(none, { prevSummary: null, prevLabel: '', laterFlows: '' })
})
await test('12 标题行带 [session:]：countSummariesToday 与 logHasBatch 结果不变', () => {
  const dir = mkdtempSync(join(root, 'append12-'))
  const p = join(dir, '2026-11-29.md')
  const b1 = mkBatchId('sess-A', '2026-11-29', 1)
  const b2 = mkBatchId('sess-A', '2026-11-29', 2)
  appendSessionSummary(p, '2026-11-29', '旧格式正文', b1)
  const hhmm = appendSessionSummary(p, '2026-11-29', '新正文\n未竟：无', b2, TA)
  assert.match(hhmm, /^\d{2}:\d{2}$/)
  assert.equal(countSummariesToday(p), 2)
  assert.ok(logHasBatch(p, b1) && logHasBatch(p, b2))
  const raw = readFileSync(p, 'utf8')
  assert.ok(raw.includes('[batch:' + b2 + '] [session:' + TA + ']\n新正文\n未竟：无\n\n'))
  assert.ok(raw.includes('[batch:' + b1 + ']\n旧格式正文\n'))
})
await test('13 头尾截取：长回复的结尾出现在输入里', () => {
  const reply = '开头复述任务。'.repeat(150) + '最终结论在尾部'
  const c = clipEnds(reply, 500)
  assert.ok(c.length <= 500 && c.includes('（中间省略）') && c.endsWith('最终结论在尾部'))
  const input = summaryInputText({ userTexts: ['u'], lastAssistants: [reply] }, summaryConfig({}), { prevSummary: null, laterFlows: '' })
  assert.ok(input.includes('最终结论在尾部'))
  assert.ok(!input.includes('--- 上一份小结'), '没有上一份小结时整段省略')
})
await test('14 模型输出：「未竟：」换行落盘保留；没有未竟行整段当正文', () => {
  assert.equal(normalizeSummaryOutput('正文一\n  正文二\n未竟：等用户确认\n', 600, true), '正文一 正文二\n未竟：等用户确认')
  assert.equal(normalizeSummaryOutput('正文一\n正文二', 600, true), '正文一 正文二')
  assert.equal(normalizeSummaryOutput('正文。未竟：X', 600, true), '正文。\n未竟：X')
  assert.equal(normalizeSummaryOutput('正文一\n未竟：X', 600, false), '正文一 未竟：X')
  const long = normalizeSummaryOutput('长'.repeat(1000) + '\n未竟：等用户确认', 600, true)
  assert.ok(long.length <= 600 && long.endsWith('\n未竟：等用户确认'))
  assert.equal(normalizeSummaryOutput('\n未竟：无', 600, true), '')
})
await test('15 updatePendingSession 沿用盘上 lastSummary，显式传值时覆盖', () => {
  const dir = mkdtempSync(join(root, 'store15-'))
  updatePendingSession(dir, { sessionId: 's', state: 'done', lastSummary: { text: 'L1' } })
  updatePendingSession(dir, { sessionId: 's', state: 'pending' })
  assert.equal(getPendingSession(dir, 's').lastSummary.text, 'L1')
  updatePendingSession(dir, { sessionId: 's', state: 'done', lastSummary: { text: 'L2' } })
  assert.equal(getPendingSession(dir, 's').lastSummary.text, 'L2')
})
await test('16 真实事件：第二次小结带上一份小结与之后流水；标题带标签；墓碑存 lastSummary', async () => {
  const dir = mkdtempSync(join(root, 'gen16-'))
  const day = '2026-11-29'
  const logPath = join(dir, day + '.md')
  const cfg = { enabled: true, sessionSummary: true, summaryIdleMs: 1, summaryMinUserChars: 1 }
  const calls = []
  const outs = ['第一次：核对了理财收尾。\n未竟：jobs.json 待查', '第二次：用户说明 jobs.json 不动。\n未竟：无']
  let handler
  const api = {
    readConfig: () => cfg, digestClip: (s, n) => String(s).slice(0, n), digestTextOf: (s) => String(s || ''),
    resolveActiveProject: () => '隔离', memoryDirOf: () => dir, listMemoryDirs: () => [dir], logicalDayStamp: () => day,
    distillConfig: () => ({ model: 'mock' }), getLlm: () => ({}),
    distillCallLlm: async (l, d, sys, input) => { calls.push({ sys, input }); return outs[calls.length - 1] },
  }
  const dispose = installSessionSummary({ on: (e, f) => { handler = f; return () => {} } }, api)
  const session = { id: 'sess-gen', header: { cwd: dir } }
  const emit = (type, data) => handler(session, { type, data })
  try {
    emit('user/message', { role: 'user', source: { kind: 'user' }, content: '帮我核对理财收尾' })
    emit('assistant/message', { message: { content: '核对完成，jobs.json 待查。' } })
    emit('turn/end', { reason: { kind: 'completed' } })
    await waitFor(() => countSummariesToday(logPath) === 1 && getPendingSession(dir, 'sess-gen')?.state === 'done')
    assert.ok(!calls[0].input.includes('--- 上一份小结') && calls[0].sys.includes('未竟：'))
    writeFileSync(logPath, readFileSync(logPath, 'utf8') + F('23:58', sessionTag('sess-gen'), '保活已由新环境处理，jobs.json 不动 → 好') + '\n' + F('23:59', TB, '别的会话') + '\n')
    emit('user/message', { role: 'user', source: { kind: 'user' }, content: '保活与 dshprobe 已由新环境处理，jobs.json 不动' })
    emit('assistant/message', { message: { content: '好的，不再改动。' } })
    emit('turn/end', { reason: { kind: 'completed' } })
    await waitFor(() => countSummariesToday(logPath) === 2 && getPendingSession(dir, 'sess-gen')?.lastSummary?.text === outs[1])
    const second = calls[1].input
    assert.ok(second.includes('第一次：核对了理财收尾。\n未竟：jobs.json 待查'), second)
    assert.ok(second.includes('--- 上一份小结之后的流水 ---\n23:58【自动】保活已由新环境处理'))
    assert.ok(!second.includes('别的会话') && !hasSessionTags(second))
    const raw = readFileSync(logPath, 'utf8')
    assert.equal((raw.match(/ \[session:[0-9a-f]{12}\]\n/g) || []).length, 2)
    assert.ok(raw.includes('\n第二次：用户说明 jobs.json 不动。\n未竟：无\n\n'))
    const folded = collapseLogText(raw, day)
    assert.ok(!folded.includes('第一次') && !folded.includes('23:58') && folded.includes('别的会话') && folded.includes('第二次'))
    const rec = getPendingSession(dir, 'sess-gen')
    assert.equal(rec.state, 'done')
    assert.equal(rec.lastSummary.day, day)
  } finally { dispose() }
})
await test('17 summaryIncremental=false：旧提示词、旧输入、旧落盘口径', async () => {
  const dir = mkdtempSync(join(root, 'gen17-'))
  const day = '2026-11-29'
  const cfg = { enabled: true, sessionSummary: true, summaryIdleMs: 1, summaryMinUserChars: 1, summaryIncremental: false }
  const calls = []
  let handler
  const api = { readConfig: () => cfg, digestClip: (s, n) => String(s).slice(0, n), digestTextOf: (s) => String(s || ''), resolveActiveProject: () => '隔离', memoryDirOf: () => dir, listMemoryDirs: () => [dir], logicalDayStamp: () => day, distillConfig: () => ({ model: 'mock' }), getLlm: () => ({}), distillCallLlm: async (l, d, sys, input) => { calls.push({ sys, input }); return '正文\n未竟：无' } }
  const dispose = installSessionSummary({ on: (e, f) => { handler = f; return () => {} } }, api)
  try {
    const s = { id: 'sess-17', header: { cwd: dir } }
    handler(s, { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: '一条足够的输入' } })
    handler(s, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await waitFor(() => countSummariesToday(join(dir, day + '.md')) === 1)
    assert.equal(calls[0].sys, OLD_PROMPT)
    assert.equal(calls[0].input, oldInput({ userTexts: ['一条足够的输入'], lastAssistants: [] }, summaryConfig(cfg)))
    assert.ok(readFileSync(join(dir, day + '.md'), 'utf8').includes('\n正文 未竟：无\n'))
  } finally { dispose() }
})

// ---------------- 注入与检索（index.js，隔离沙箱）----------------
const sandbox = mkdtempSync(join(root, 'idx-'))
const plugin = join(sandbox, 'plugin'), wsroot = join(sandbox, 'ws')
const memA = join(wsroot, 'A', '.workbuddy', 'memory'), memB = join(wsroot, 'B', '.workbuddy', 'memory')
mkdirSync(join(plugin, 'lib'), { recursive: true }); mkdirSync(memA, { recursive: true }); mkdirSync(memB, { recursive: true })
for (const f of readdirSync(new URL('../lib/', import.meta.url))) if (f.endsWith('.js')) copyFileSync(new URL('../lib/' + f, import.meta.url), join(plugin, 'lib', f))
copyFileSync(new URL('../package.json', import.meta.url), join(plugin, 'package.json'))
const icfg = { enabled: true, workspaceRoot: wsroot, activeProject: 'A', autoDistill: false, sessionSummary: false, autoDigest: true }
writeFileSync(join(plugin, 'config.json'), JSON.stringify(icfg))
writeFileSync(join(plugin, 'USER.md'), '画像')
writeFileSync(join(memA, 'MEMORY.md'), '## 无关条目\n与本测试无关。\n')
const idx = await import(pathToFileURL(join(plugin, 'lib', 'index.js')))
const today = idx.logicalDayStamp(icfg)

await test('18 近 N 日回顾：同一会话只出现最新小结，已解决的流水紧跟其后', () => {
  const dir = mkdtempSync(join(root, 'week18-'))
  writeFileSync(join(dir, '2026-11-23.md'), D1123)
  const week = idx.buildWeekSection(dir, { weekWindowDays: 6, weekMaxChars: 1200, weekSummaryDailyChars: 400 }, '2026-11-29')
  assert.ok(week.includes('**11-23**\n· 小结：核对完成，用户确认保活已由新环境接手。\n  未竟：无\n  ↳ 16:10【自动】最后确认一下 → 已确认'), week)
  assert.ok(!week.includes('jobs.json 与 history') && !week.includes('第一轮核对完成') && !hasSessionTags(week))
})
await test('19 近 N 日回顾跨天：今天的新小结覆盖旧日；关闭跨天或关闭增量时保留', () => {
  const dir = mkdtempSync(join(root, 'week19-'))
  writeFileSync(join(dir, '2026-11-23.md'), D1123)
  writeFileSync(join(dir, '2026-11-29.md'), ['# t', S('10:00', TA, '今天续聊的小结', '无'), ''].join('\n'))
  const base = { weekWindowDays: 6, weekMaxChars: 1200, weekSummaryDailyChars: 400 }
  const w = idx.buildWeekSection(dir, base, '2026-11-29')
  assert.ok(!w || !w.includes('核对完成'), String(w))
  assert.ok(!String(w).includes('今天续聊的小结'), '今天的条目不进回顾')
  for (const extra of [{ summaryCollapseAcrossDays: false }, { summaryIncremental: false }]) {
    const w2 = idx.buildWeekSection(dir, { ...base, ...extra }, '2026-11-29')
    assert.ok(w2.includes('核对完成，用户确认保活') && !w2.includes('jobs.json 与 history'), JSON.stringify(extra))
  }
  const w3 = idx.buildWeekSection(dir, { ...base, summaryCollapse: false }, '2026-11-29')
  assert.ok(w3.includes('jobs.json 与 history') && w3.includes('核对完成') && !hasSessionTags(w3), '关闭折叠：两条都在，仍去标签')
})
await test('20 近 N 日回顾预算不够：先截正文，未竟行保住', () => {
  const dir = mkdtempSync(join(root, 'week20-'))
  writeFileSync(join(dir, '2026-11-28.md'), ['# y', S('09:00', TA, '长'.repeat(600), '关键待办Z'), ''].join('\n'))
  const w = idx.buildWeekSection(dir, { weekWindowDays: 6, weekMaxChars: 200, weekSummaryDailyChars: 400 }, '2026-11-29')
  assert.ok(w.length <= 200 && w.includes('未竟：关键待办Z'), w)
})
await test('21 今日日志 L3：同一会话只留最新小结，看不到标签；关闭折叠时原样（去标签）', () => {
  writeFileSync(join(memA, today + '.md'), D1123.replace('2026-11-23', today))
  const cwd = join(wsroot, 'A')
  const block = idx.buildMemoryBlock(cwd, { messages: [] }, icfg)
  const l3 = block.split('### 今日日志')[1].split('\n### ')[0]
  assert.ok(l3.includes('核对完成，用户确认保活已由新环境接手。\n未竟：无') && l3.includes('16:10【自动】最后确认一下'), l3)
  assert.ok(!l3.includes('jobs.json 与 history') && !l3.includes('15:50【自动】'))
  assert.ok(!block.includes('[session:') && !block.includes('<!--s:'))
  const off = idx.buildMemoryBlock(cwd, { messages: [] }, { ...icfg, summaryCollapse: false })
  assert.ok(off.includes('jobs.json 与 history') && !off.includes('[session:') && !off.includes('<!--s:'))
})
await test('22 memory_search：被覆盖的小结不返回，最新小结带之后流水，输出无标签', async () => {
  writeFileSync(join(memA, today + '.md'), ['# t',
    S('09:00', TA, '核对理财收尾，jobs.json 待查。', 'jobs.json 与 history 待查'),
    F('09:10', TA, '保活由新环境处理 → 好'),
    S('09:20', TA, '核对理财收尾完成，jobs.json 不动。', '无'),
    F('09:30', TA, '收尾确认 → 好'), ''].join('\n'))
  const q = '核对理财收尾'
  const qt = tokenize(q)
  let m = 0
  for (const t of qt) if (tokenize('核对理财收尾，jobs.json 待查。').has(t)) m++
  assert.ok(m >= 2, '旧小结本身能命中这个查询')
  const r = await idx.searchWorkspaceMemory({ q, workspace: 'A' })
  assert.equal(r.ok, true)
  const logHits = r.hits.filter((h) => String(h.source).startsWith('日志'))
  assert.ok(logHits.some((h) => h.snippet.includes('核对理财收尾完成') && h.snippet.includes('↳ 之后：09:30【自动】收尾确认')), JSON.stringify(logHits))
  assert.ok(!logHits.some((h) => h.snippet.includes('待查')))
  assert.ok(!r.text.includes('[session:') && !r.text.includes('<!--s:'))
})
await test('22b memory_search 同日两会话：被覆盖的流水不返回，同分时最新小结排第一', async () => {
  writeFileSync(join(memA, today + '.md'), ['# t',
    F('09:05', TA, '整理春香湖出行清单 → 已列出'),
    S('09:15', TA, '整理了春香湖两天一夜出行清单。', '订民宿'),
    S('14:18', TB, '重新整理春香湖清单初稿。', '确认朋友能否请假'),
    F('14:54', TB, '春香湖朋友可以请假 → 记下了'),
    S('15:04', TB, '春香湖清单更新：朋友已确认请假。', '订民宿'), ''].join('\n'))
  const r = await idx.searchWorkspaceMemory({ q: '春香湖', workspace: 'A' })
  assert.equal(r.ok, true)
  const logHits = r.hits.filter((h) => String(h.source).startsWith('日志'))
  assert.equal(logHits.length, 2, JSON.stringify(logHits))
  assert.ok(logHits[0].snippet.includes('朋友已确认请假'), JSON.stringify(logHits))
  assert.ok(logHits[1].snippet.includes('两天一夜出行清单'), JSON.stringify(logHits))
  assert.ok(!logHits.some((h) => h.snippet.includes('【自动】') || h.snippet.includes('清单初稿')), JSON.stringify(logHits))
})
await test('22c memory_search 无标签旧日志：先比命中数，再比日期，同日同分后写的在前', async () => {
  const q = '蓝鲸计划排期'
  writeFileSync(join(memA, today + '.md'), ['# t',
    '- 08:00【自动】蓝鲸计划排期 → 早',
    '- 12:00【自动】蓝鲸 → 只命中一部分计划',
    '- 18:00【自动】蓝鲸计划排期 → 晚', ''].join('\n'))
  const r = await idx.searchWorkspaceMemory({ q, workspace: 'A' })
  const logHits = r.hits.filter((h) => String(h.source).startsWith('日志'))
  assert.deepEqual(logHits.map((h) => h.snippet), ['- 18:00【自动】蓝鲸计划排期 → 晚', '- 08:00【自动】蓝鲸计划排期 → 早'])
})
await test('23 流水行尾写入会话标签', async () => {
  const handlers = []
  idx.apply({ inject: () => {}, effect: (fn, label) => { if (String(label || '').includes('auto-digest')) fn() }, on: (name, h) => { handlers.push(h); return () => {} } })
  assert.equal(handlers.length, 1)
  const session = { id: 'sess-digest', header: { cwd: join(wsroot, 'B') } }
  const emit = (type, data) => handlers[0](session, { type, data, time: Date.now() })
  emit('user/message', { role: 'user', source: { kind: 'user' }, content: '请检查流水行是否带会话标签' })
  emit('assistant/message', { message: { content: '已检查。' } })
  emit('turn/end', { reason: { kind: 'completed' } })
  const lines = readFileSync(join(memB, today + '.md'), 'utf8').trim().split('\n')
  const last = lines[lines.length - 1]
  assert.ok(/^- \d{2}:\d{2}【自动】请检查流水行/.test(last))
  assert.ok(last.endsWith(' → 已检查。 ' + flowMarker(sessionTag('sess-digest'))), last)
  const [e] = parseLogDay(last, today).filter((x) => x.kind === 'flow')
  assert.equal(e.session, sessionTag('sess-digest'))
})

console.log('summary-collapse-v015: ' + passes + ' passed / ' + failures + ' failed')
if (failures) process.exitCode = 1
