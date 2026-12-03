// 注入块按会话冻结（修复：每轮只有 wb-memory 段变化 → 宿主每轮重复注入整份 runtime-context 快照）。
// 宿主每步调用 systemPrompt 段的 text()，与上次 deep-equal 比较，任一段变化就整份重新注入。
// 记忆块里每轮都在变的两项：今日日志（每轮结束追加一条【自动】流水）与按本轮问题召回的相关条目。
// 做法：每个会话首次装配后缓存文本，同一会话之后返回同一字符串；只有「稳定输入」变了才重建。
// MEMORY.md 按容量档位（每 5% 一档）而不是内容哈希进键：记忆纪律要求模型做完实质工作就写它，同工作区
// 其他会话与提炼/整理任务也会写，按哈希会让整块反复重发，与冻结提示（INJECT_FROZEN_HINT）矛盾。
// 因此会话内的召回条目、摘要与容量行允许滞后（容量行最多一档），新记忆由模型按提示用 memory_search 取；
// 跨档才重建，保证接近上限的提醒不会失效太久。配置只取装配用到的字段（INJECT_KEY_CONFIG_FIELDS）。
// 本模块只含纯函数与一个小类，不读文件、不依赖宿主，便于隔离测试；读文件与接线在 lib/index.js。
import { createHash } from 'node:crypto'

export const INJECT_CACHE_MAX = 128

// 进冻结键的配置字段白名单：记忆块装配路径实际读取的 cfg 字段。蒸馏/整理模型等与装配无关的设置不重建。
// 维护规则：装配路径（buildMemoryBlock、injectKeyFor、resolveActiveProject 及它们调用到的任何函数/模块）
// 新读取任何 cfg 字段时，必须加入本数组，否则改该字段后已开会话不会重建；
// test/inject-key-v0151.mjs 的守护用例会扫描源码核对。
// enabled 刻意不在其中：text() 回调在算键之前单独处理（关闭时返回空串并删掉该会话的缓存）。
export const INJECT_KEY_CONFIG_FIELDS = Object.freeze([
  // 工作区解析
  'workspaceRoot', 'activeProject',
  // 逻辑日
  'dayBoundaryHour',
  // 分层预算与召回条数
  'profileMaxChars', 'pinnedMaxChars', 'summaryMaxChars', 'entryMaxChars', 'relevantTopK',
  'logMaxChars', 'weekWindowDays', 'weekMaxChars', 'weekSummaryDailyChars', 'injectionMaxChars',
  // 容量行
  'memoryCharThreshold',
  // 日志按会话折叠
  'summaryCollapse', 'summaryCollapseAcrossDays', 'summaryIncremental',
])

export function pickInjectConfig(cfg) {
  return Object.fromEntries(INJECT_KEY_CONFIG_FIELDS.map((f) => [f, cfg?.[f]]))
}

// MEMORY.md 的容量档位。口径与容量行、状态接口 memory.chars 相同：原文字符数 / 阈值。
// 用未取整的百分比分档，80% 提醒线正好落在档位边界上；超过 100% 照样继续分档。
// 文件不存在/读失败（null）用独立标记，不与 0 档混同。
export const MEMORY_BUCKET_PERCENT = 5
export const MEMORY_ABSENT = 'absent'
export function memoryCapacityBucket(text, threshold) {
  if (text === null || text === undefined) return MEMORY_ABSENT
  return Math.floor(String(text).length * (100 / MEMORY_BUCKET_PERCENT) / threshold)
}

// 稳定序列化：对象键排序，保证同一份配置无论键序如何得到同一字符串。
export function stableStringify(value) {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}'
}

// 文件内容只存哈希，不存全文。null（文件不存在/读失败）与空串区分开。
export function hashText(text) {
  if (text === null || text === undefined) return '\u2205'
  return createHash('sha256').update(String(text)).digest('hex')
}

// 稳定输入 → 缓存键。今日日志文件与当前 query 故意不在其中（它们正是每轮抖动的来源）。
//   config      装配用到的配置字段（pickInjectConfig 的结果）
//   cwd/root/resolved  会话目录、工作区根、解析出的工作区
//   user/pinned USER.md / 该工作区 PINNED.md 的内容哈希（用户主动改动，罕见，应即时生效）
//   memory      该工作区 MEMORY.md 的容量档位（memoryCapacityBucket 的结果）
//   day         logicalDayStamp(cfg)，跨逻辑日重建
//   workspaces  listWorkspaces() 列表（影响「可用工作区」段）
export function buildInjectKey({ config, cwd, root, resolved, user, pinned, memory, day, workspaces }) {
  return createHash('sha256')
    .update(stableStringify({ config, cwd: cwd ?? null, root: root ?? null, resolved: resolved ?? null, user, pinned, memory, day, workspaces: workspaces || [] }))
    .digest('hex')
}

// 按会话分桶的冻结缓存：{ sessionId -> { key, text } }；容量满逐出最旧（Map 插入序）。
export class InjectCache {
  constructor(max = INJECT_CACHE_MAX) {
    this.max = max
    this.buckets = new Map()
  }
  get size() { return this.buckets.size }
  has(sid) { return this.buckets.has(sid) }
  // 键一致返回缓存文本，否则 undefined（调用方重建）。
  get(sid, key) {
    const b = this.buckets.get(sid)
    return b && b.key === key ? b.text : undefined
  }
  set(sid, key, text) {
    this.buckets.delete(sid) // 重建后视为最新，逐出顺序按最近一次写入
    this.buckets.set(sid, { key, text })
    while (this.buckets.size > this.max) this.buckets.delete(this.buckets.keys().next().value)
  }
  delete(sid) { return this.buckets.delete(sid) }
  clear() { this.buckets.clear() }
}
