/**
 * dsh-wb-memory 日志按会话折叠（0.15.0 新增）。
 *
 * 背景：同一会话可以先后写出多条「## 会话小结」，旧小结里的未竟事项后来可能已经
 * 解决，注入时却和新小结一起出现。0.15.0 起小结标题带 [session:<12hex>]，流水行尾
 * 带 <!--s:<12hex>-->（sessionTag = sha256(sessionId) 前 12 位，见 summary-store.js）。
 * 读取时按会话折叠：同一会话只保留最新一条小结，此前的小结与流水标 superseded，
 * 此后的流水挂到这条小结的 after 上。日志文件本身只追加、从不改写。
 *
 * 没有标签的条目（0.14.4 及更早的日志）一律原样保留。
 * 纯函数，零依赖，供注入装配、memory_search 与小结生成共用。
 */

const SUM_HEAD = /^##\s*会话小结/
const SUM_TIME = /^##\s*会话小结\s+(\d{2}:\d{2})/
const SUM_BATCH = /\[batch:([0-9a-f]+)\]/
const SUM_SESSION = /\[session:([0-9a-f]{12})\]/
const FLOW = /^- (\d{2}:\d{2})【自动】/
const FLOW_TAG = /[ \t]*<!--s:([0-9a-f]{12})-->[ \t]*$/
const PENDING = /^未竟[：:]\s*/
const ANY_TAG = /\[session:[0-9a-f]{12}\]|<!--s:[0-9a-f]{12}-->/

export function hasSessionTags(raw) {
  return ANY_TAG.test(String(raw ?? ''))
}

// 去掉两种会话标签；注入、检索、提炼输入前都调用。无标签文本原样返回。
export function stripTags(s) {
  const t = String(s ?? '')
  if (!ANY_TAG.test(t)) return t
  return t.replace(/[ \t]*\[session:[0-9a-f]{12}\]/g, '').replace(/[ \t]*<!--s:[0-9a-f]{12}-->/g, '')
}

function norm(s) {
  return String(s || '').replace(/\s+/g, ' ').trim()
}

/**
 * 一天日志 → 有序条目。
 *   { kind: 'summary', date, pos, end, time, batch, session|null, body, pending|null, full }
 *   { kind: 'flow',    date, pos, end, time, session|null, text }
 *   { kind: 'head',    date, pos, end, text }
 * pos/end 是行号区间 [pos, end)（按 '\n' 切分），供今日日志按行删除被覆盖的条目。
 *
 * 小结正文的边界：
 *   - 带 [session:] 的小结（程序写入，格式固定为「标题 / 正文 / 未竟行 / 空行」）到第一个空行为止；
 *   - 没有标签的旧小结沿用 0.14.4 口径，到下一个标题为止，但不再吞掉其后的流水行
 *     （0.14.4 把紧跟小结的流水并进了小结正文，流水因此随小结一起被截断）。
 * full 是全部正文行拼成的一段（与 0.14.4 的小结文本口径一致）；body 不含末尾的「未竟：」行。
 */
export function parseLogDay(raw, date) {
  const lines = String(raw ?? '').split('\n')
  const entries = []
  let cur = null
  const close = (end) => {
    if (!cur) return
    cur.end = end
    const ls = cur.lines
    cur.full = norm(ls.join(' '))
    let pending = null
    let bodyLines = ls
    if (ls.length && PENDING.test(ls[ls.length - 1])) {
      pending = norm(ls[ls.length - 1].replace(PENDING, ''))
      bodyLines = ls.slice(0, -1)
    }
    cur.body = norm(bodyLines.join(' '))
    cur.pending = pending
    delete cur.lines
    entries.push(cur)
    cur = null
  }
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i].replace(/\r$/, '')
    if (/^##\s/.test(ln)) {
      close(i)
      if (SUM_HEAD.test(ln)) {
        cur = {
          kind: 'summary',
          date,
          pos: i,
          end: i + 1,
          time: (SUM_TIME.exec(ln) || [])[1] || null,
          batch: (SUM_BATCH.exec(ln) || [])[1] || null,
          session: (SUM_SESSION.exec(ln) || [])[1] || null,
          lines: [],
        }
      } else {
        entries.push({ kind: 'head', date, pos: i, end: i + 1, text: ln.replace(/^##\s*/, '').trim() })
      }
      continue
    }
    if (/^#\s/.test(ln)) {
      close(i)
      continue
    }
    const fm = FLOW.exec(ln)
    if (fm) {
      close(i)
      entries.push({
        kind: 'flow',
        date,
        pos: i,
        end: i + 1,
        time: fm[1],
        session: (FLOW_TAG.exec(ln) || [])[1] || null,
        text: ln.replace(FLOW_TAG, '').replace(/^- /, '').trim(),
      })
      continue
    }
    if (!cur) continue
    if (!ln.trim()) {
      // 带标签的小结：正文后的第一个空行属于它（删除时一并删掉，免得留下连续空行）
      if (cur.session && cur.lines.length) close(i + 1)
      continue
    }
    cur.lines.push(ln.trim())
  }
  close(lines.length)
  return entries
}

/**
 * 跨天折叠。days = [{ date, entries }]（任意顺序，内部按日期从旧到新排）。
 * 返回同结构的新对象（不改入参）：被覆盖的条目 superseded: true；每个会话最新的
 * 那条小结带 after: [其后同会话的流水]，这些流水 attached: true。
 * acrossDays=false 时按「日期 + 会话」分组，即只在同一天内折叠。
 */
export function collapseSessions(days, { acrossDays = true } = {}) {
  const out = (days || [])
    .filter((d) => d && d.date && Array.isArray(d.entries))
    .map((d) => ({ date: d.date, entries: d.entries.map((e) => ({ ...e })) }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  const groups = new Map()
  for (const d of out) {
    for (const e of d.entries) {
      if (!e.session || (e.kind !== 'summary' && e.kind !== 'flow')) continue
      const key = acrossDays ? e.session : d.date + '|' + e.session
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(e)
    }
  }
  for (const list of groups.values()) {
    let li = -1
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].kind === 'summary') {
        li = i
        break
      }
    }
    if (li < 0) continue // 只有流水没有小结：原样保留
    const latest = list[li]
    latest.after = []
    for (let i = 0; i < list.length; i++) {
      if (i < li) list[i].superseded = true
      else if (i > li) {
        list[i].attached = true
        latest.after.push(list[i])
      }
    }
  }
  return out
}

/**
 * 今日日志：只在当天内折叠，删掉被覆盖的小结与流水，去掉标签，其余字节不动。
 * 文本里没有任何标签时原样返回（与 0.14.4 逐字相同）。
 */
export function collapseLogText(raw, date) {
  const s = String(raw ?? '')
  if (!hasSessionTags(s)) return s
  const [day] = collapseSessions([{ date: date || '0000-00-00', entries: parseLogDay(s, date || '0000-00-00') }], { acrossDays: false })
  const drop = new Set()
  for (const e of day.entries) if (e.superseded) for (let i = e.pos; i < e.end; i++) drop.add(i)
  return s
    .split('\n')
    .filter((_, i) => !drop.has(i))
    .map((l) => stripTags(l))
    .join('\n')
}

function clip(s, n) {
  return s.length > n ? s.slice(0, n) + '…' : s
}

function afterLine(f, date) {
  return '  ↳ ' + (f.date !== date ? f.date.slice(5) + ' ' : '') + f.text
}

/**
 * 近 N 日回顾里一天的装配（已折叠的条目）。返回 { sum: 行[], rest: 行[] }：
 * sum 是小结部分（含未竟行与 after），rest 是小节标题与流水；顺序与 0.14.4 相同
 * （小结 → 小节标题 → 流水）。没有标签的小结按 0.14.4 输出「· 小结：<正文截到 sumCap>」。
 *
 * level 是装不下时的降级档位（只作用于带标签的小结）：
 *   0 正文截到 sumCap，after 保留最新、总长不超 sumCap
 *   1 正文再截到 120
 *   2 after 只留最新一条（截到 120）
 *   3 去掉 after；未竟行始终保留
 * opts.today：今天的流水已在「今日日志」里，不进 after。
 */
export function renderWeekDay(entries, { date, today, sumCap = 400, level = 0 } = {}) {
  const sum = []
  const heads = []
  const flows = []
  for (const e of entries || []) {
    if (e.superseded) continue
    if (e.kind === 'summary') {
      if (!e.session) {
        if (e.full) sum.push('· 小结：' + clip(e.full, sumCap))
        continue
      }
      if (!e.body && !e.pending) continue
      const cap = level >= 1 ? Math.min(sumCap, 120) : sumCap
      sum.push('· 小结：' + clip(e.body || '', cap))
      if (e.pending) sum.push('  未竟：' + e.pending)
      const after = (e.after || []).filter((f) => f.date !== today)
      if (!after.length || level >= 3) continue
      if (level >= 2) {
        sum.push(clip(afterLine(after[after.length - 1], date), 120))
        continue
      }
      const kept = []
      let used = 0
      for (let i = after.length - 1; i >= 0; i--) {
        const line = afterLine(after[i], date)
        if (kept.length && used + line.length + 1 > sumCap) break
        kept.unshift(kept.length ? line : clip(line, sumCap))
        used += line.length + 1
      }
      if (kept.length < after.length) sum.push('  ↳ …(更早 ' + (after.length - kept.length) + ' 条略)')
      sum.push(...kept)
      continue
    }
    if (e.kind === 'head') heads.push('· 段落：' + e.text)
    else if (e.kind === 'flow' && !e.attached) flows.push(e.text)
  }
  return { sum, rest: [...heads, ...flows] }
}

/** 一天的完整文本（不截断），没有内容时返回 null。 */
export function weekDayText(entries, opts) {
  const { sum, rest } = renderWeekDay(entries, opts)
  const body = [...sum, ...rest]
  return body.length ? body.join('\n') : null
}

/**
 * 预算不够装整天时的截断：room 为可用字符数。
 * 没有标签的日子保持 0.14.4 行为（整块从尾部截掉）。
 * 带标签的日子先截尾部的流水；小结部分本身装不下时按 level 降级
 * （先截正文，再截 after，未竟行最后才截）。
 */
export function fitWeekDay(entries, opts, room) {
  const tagged = (entries || []).some((e) => e.session && !e.superseded)
  if (!tagged) {
    const full = weekDayText(entries, { ...opts, level: 0 })
    return full ? full.slice(0, Math.max(0, room)) : ''
  }
  for (let level = 0; level <= 3; level++) {
    const { sum, rest } = renderWeekDay(entries, { ...opts, level })
    const s = sum.join('\n')
    if (s.length <= room) return [s, ...rest].filter(Boolean).join('\n').slice(0, Math.max(0, room))
  }
  return renderWeekDay(entries, { ...opts, level: 3 }).sum.join('\n').slice(0, Math.max(0, room))
}
