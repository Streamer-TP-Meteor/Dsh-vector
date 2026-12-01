/**
 * S3a：分级记忆的「使用痕迹 + 档位判定 + 建议模式」。
 *
 * 设计稿见 harness-project/stage4-S3-design-v06.md §5 / §9 / §10-S3a。三条原则写死在这里：
 *  1) 命中分档：自动召回命中的分数再高也**不升温**（只记 last_auto_hit_at / hit_count）——
 *     只有显式动作（用户点开/展开/标星/显式检索）才写 last_explicit_at。
 *  2) 降档只建议、不自动：本模块只产出清单，写 config 的动作在 routes 的「批准」接口里，
 *     且写完不自动起索引（用户在维护页手动触发）。
 *  3) 坏时间戳不静默丢：1985 这类值 clamp 成「未知」，按冷处理但在 why 里写明。
 *
 * 痕迹存在 `<data_dir>/tier-state.json`（数据目录根，不在 index/ 里，避免被引擎的
 * atomic_write_group 牵连）。写入 = 内存累加 + 30s 节流 + 退出/主动 flush，原子写（tmp+rename）。
 *
 * 本模块只依赖 node 内置与 config.js 的小工具，刻意不 import supervisor/engine，
 * 避免和 engine.js 的挂钩形成循环依赖。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'

import { REG_CHARS_PER_CHUNK, surveyDirectory } from './register-policy.js'

export const TIER_STATE_VERSION = 1
export const TIER_MODES = ['full', 'digest', 'catalog']
export const TIER_LABELS = { full: '正文', digest: '文件卡', catalog: '目录卡', unknown: '未知' }
export const MEMORY_TIERS_DEFAULTS = {
  enabled: false,
  hot_days: 30,
  auto_demote: false,
  trace_file: 'tier-state.json',
  suggest_top: 10,
  // S3a-4 体积闸：热/温源估正文块数超过这个值就改建议「文件卡」，避免把省下来的块请回来。
  hot_max_chunks: 3000,
}

const DAY_MS = 24 * 60 * 60 * 1000
// 痕迹保留 240 天（约 8 个月）；更老的条目在落盘时裁剪，避免无限增长。
const TRACE_RETENTION_MS = 240 * DAY_MS
// 早于 2001-01-01 的时间戳一律视为「坏值」（1985-10-26 这类占位时间）。
const MIN_VALID_MS = Date.UTC(2001, 0, 1)
const MAX_FUTURE_MS = 365 * DAY_MS

/** 读 memory_tiers 配置并补齐默认值；auto_demote 永远是 false（设计原则 D3）。 */
export function tierSettings(config = null) {
  const raw = config?.memory_tiers && typeof config.memory_tiers === 'object' ? config.memory_tiers : {}
  const days = Number(raw.hot_days)
  const top = Number(raw.suggest_top)
  const hotMax = Number(raw.hot_max_chunks)
  return {
    enabled: raw.enabled === true,
    hot_days: Number.isFinite(days) && days > 0 ? Math.min(3650, Math.round(days)) : MEMORY_TIERS_DEFAULTS.hot_days,
    // 保留键位但不允许开启：即便有人把 config 改成 true，这里也强制 false。
    auto_demote: false,
    trace_file: sanitiseFileName(raw.trace_file) || MEMORY_TIERS_DEFAULTS.trace_file,
    suggest_top: Number.isFinite(top) && top > 0 ? Math.min(200, Math.round(top)) : MEMORY_TIERS_DEFAULTS.suggest_top,
    hot_max_chunks:
      Number.isFinite(hotMax) && hotMax > 0
        ? Math.min(200000, Math.round(hotMax))
        : MEMORY_TIERS_DEFAULTS.hot_max_chunks,
  }
}

function sanitiseFileName(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) return ''
  const base = text.split(/[\\/]/).pop() || ''
  if (!base || base === '.' || base === '..') return ''
  return /\.json$/i.test(base) ? base : `${base}.json`
}

/** 痕迹文件路径；没有 data_dir 时返回 null（调用方据此跳过持久化）。 */
export function tierStatePath(config = null) {
  const dir = typeof config?.data_dir === 'string' ? config.data_dir.trim() : ''
  if (!dir) return null
  return join(dir, tierSettings(config).trace_file)
}

/** 把任意时间戳/ISO 字符串/YYYY-MM-DD clamp 成毫秒；坏值返回 null 并给出原因。 */
export function clampTimestamp(value, now = Date.now()) {
  if (value == null || value === '') return { ms: null, reason: 'missing' }
  let ms = NaN
  if (value instanceof Date) ms = value.getTime()
  else if (typeof value === 'number') ms = value
  else if (typeof value === 'string') {
    const text = value.trim()
    const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
    ms = day ? new Date(`${text}T00:00:00`).getTime() : Date.parse(text)
  }
  if (!Number.isFinite(ms)) return { ms: null, reason: 'unparsable' }
  if (ms < MIN_VALID_MS) return { ms: null, reason: 'too-old' }
  if (ms > now + MAX_FUTURE_MS) return { ms: null, reason: 'future' }
  // 小幅超前（时钟漂移）按 now 处理，不判坏值。
  return { ms: Math.min(ms, now), reason: '' }
}

export function toIso(ms) {
  if (!Number.isFinite(ms)) return null
  return new Date(ms).toISOString()
}

function parseIso(value, now = Date.now()) {
  return clampTimestamp(value, now).ms
}

function emptyState() {
  return { version: TIER_STATE_VERSION, sources: {} }
}

function normaliseState(raw) {
  const out = emptyState()
  const sources = raw && typeof raw.sources === 'object' && raw.sources ? raw.sources : {}
  for (const [name, row] of Object.entries(sources)) {
    if (!row || typeof row !== 'object') continue
    out.sources[name] = normaliseTraceRow(row, name)
  }
  return out
}

function normaliseTraceRow(row = {}, name = '') {
  return {
    name,
    last_auto_hit_at: row.last_auto_hit_at || null,
    last_explicit_at: row.last_explicit_at || null,
    last_expand_at: row.last_expand_at || null,
    last_pin_at: row.last_pin_at || null,
    hit_count: Number.isFinite(Number(row.hit_count)) ? Math.max(0, Math.round(Number(row.hit_count))) : 0,
    pinned: row.pinned === true,
    tier_intent: TIER_MODES.includes(row.tier_intent) ? row.tier_intent : null,
    last_judged_at: row.last_judged_at || null,
    why: typeof row.why === 'string' ? row.why : '',
  }
}

/** 读痕迹文件；坏文件/坏版本一律退回空状态（痕迹丢了不影响检索）。 */
export function readTierState(path, { fs = { existsSync, readFileSync } } = {}) {
  if (!path || !fs.existsSync(path)) return emptyState()
  try {
    const raw = JSON.parse(fs.readFileSync(path, 'utf8'))
    if (!raw || typeof raw !== 'object') return emptyState()
    return normaliseState(raw)
  } catch {
    return emptyState()
  }
}

function writeJsonAtomicSync(path, value, fs = { writeFileSync, renameSync, mkdirSync, unlinkSync }) {
  const dir = dirname(path)
  try {
    fs.mkdirSync(dir, { recursive: true })
  } catch {
    // 目录已存在/并发创建都不算错
  }
  const tmp = `${path}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, path)
    return true
  } catch (error) {
    try {
      fs.unlinkSync(tmp)
    } catch {
      // ignore
    }
    throw error
  }
}

/** 痕迹裁剪：240 天内没有任何活动、且未标星的条目直接丢掉。 */
export function pruneTraceState(state, now = Date.now(), retentionMs = TRACE_RETENTION_MS) {
  const next = { version: TIER_STATE_VERSION, sources: {} }
  for (const [name, row] of Object.entries(state?.sources || {})) {
    if (row?.pinned) {
      next.sources[name] = row
      continue
    }
    const stamps = ['last_auto_hit_at', 'last_explicit_at', 'last_expand_at', 'last_pin_at']
      .map((key) => parseIso(row?.[key], now))
      .filter((ms) => Number.isFinite(ms))
    const newest = stamps.length ? Math.max(...stamps) : 0
    if (newest && now - newest <= retentionMs) next.sources[name] = row
  }
  return next
}

function mergeIso(previous, at) {
  const prev = parseIso(previous)
  const next = Number.isFinite(at) ? Math.min(Math.max(at, MIN_VALID_MS), Number.MAX_SAFE_INTEGER) : null
  if (!Number.isFinite(next)) return previous || null
  if (!Number.isFinite(prev) || next > prev) return toIso(next)
  return previous
}

/**
 * 痕迹仓库：内存累加 + 节流落盘。
 *
 * - `noteAutoHit(names, at)` 只动 last_auto_hit_at / hit_count（不升温）；
 * - `mark(name, action, at)` 处理显式动作：explicit / expand / pin / unpin；
 * - `flushNow()` 原子写；`dispose()` 清定时器并 flush。
 */
export function createTraceStore({
  config = null,
  path = tierStatePath(config),
  now = () => Date.now(),
  flushIntervalMs = 30_000,
  persist = true,
  exitFlush = true,
  fs = null,
} = {}) {
  const fsImpl = fs || { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, unlinkSync }
  let state = persist ? readTierState(path, { fs: fsImpl }) : emptyState()
  let dirty = false
  let timer = null
  let writes = 0
  let lastFlushAt = now()
  let closed = false

  function schedule() {
    if (!persist || !path || closed) return
    dirty = true
    if (timer) return
    if (!(flushIntervalMs > 0)) {
      flushNow()
      return
    }
    timer = setTimeout(() => {
      timer = null
      try {
        flushNow()
      } catch {
        // 落盘失败不能让宿主崩：下次再试
      }
    }, flushIntervalMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  function flushNow() {
    if (!persist || !path || !dirty) return false
    state = pruneTraceState(state, now())
    writeJsonAtomicSync(path, state, fsImpl)
    dirty = false
    lastFlushAt = now()
    writes += 1
    return true
  }

  function touch(name, mutate) {
    const key = String(name || '').trim()
    if (!key) return null
    const row = state.sources[key] || normaliseTraceRow({}, key)
    mutate(row, now())
    state.sources[key] = row
    schedule()
    return row
  }

  function noteAutoHit(names, at = now()) {
    const list = Array.isArray(names) ? names : [names]
    const touched = []
    for (const raw of list) {
      const key = String(raw || '').trim()
      if (!key) continue
      touch(key, (row) => {
        row.last_auto_hit_at = mergeIso(row.last_auto_hit_at, at)
        row.hit_count += 1
      })
      touched.push(key)
    }
    return touched
  }

  function mark(name, action, at = now()) {
    const kind = String(action || '').trim()
    return touch(name, (row) => {
      if (kind === 'pin') {
        row.pinned = true
        row.last_pin_at = mergeIso(row.last_pin_at, at)
      } else if (kind === 'unpin') {
        row.pinned = false
        row.last_pin_at = mergeIso(row.last_pin_at, at)
      } else if (kind === 'expand') {
        row.last_expand_at = mergeIso(row.last_expand_at, at)
        row.last_explicit_at = mergeIso(row.last_explicit_at, at)
      } else if (kind === 'explicit' || kind === 'hit') {
        row.last_explicit_at = mergeIso(row.last_explicit_at, at)
      } else if (kind === 'tier') {
        row.tier_intent = TIER_MODES.includes(String(at)) ? String(at) : row.tier_intent
      }
    })
  }

  function judgeWrite(name, { tierIntent = null, why = '' } = {}) {
    return touch(name, (row) => {
      row.last_judged_at = toIso(now())
      row.why = String(why || '')
      if (tierIntent) row.tier_intent = tierIntent
    })
  }

  function snapshot() {
    return JSON.parse(JSON.stringify(state))
  }

  function dispose() {
    if (closed) return
    closed = true
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    try {
      flushNow()
    } catch {
      // ignore
    }
    liveStores.delete(store)
  }

  const store = {
    path,
    persist,
    get state() {
      return state
    },
    get writes() {
      return writes
    },
    get dirty() {
      return dirty
    },
    get lastFlushAt() {
      return lastFlushAt
    },
    noteAutoHit,
    mark,
    judgeWrite,
    flushNow,
    snapshot,
    dispose,
    reload() {
      state = persist ? readTierState(path, { fs: fsImpl }) : emptyState()
      dirty = false
      return state
    },
  }
  if (persist && exitFlush) liveStores.add(store)
  return store
}

// 退出时统一 flush 一次（进程被 kill 时可能来不及，30s 节流已经把这个风险压到最小）。
const liveStores = new Set()
let exitHookInstalled = false

function installExitHook() {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.once('exit', () => {
    for (const store of liveStores) {
      try {
        store.flushNow()
      } catch {
        // ignore
      }
    }
  })
}

const storeCache = new Map()

/** 按痕迹文件路径复用同一个 store（engine 的检索挂钩每回合都会调）。 */
export function getTraceStore(config, options = {}) {
  const path = tierStatePath(config) || ''
  const key = `${path}|${options.persist === false ? 'mem' : 'disk'}|${options.flushIntervalMs ?? 30_000}`
  let store = storeCache.get(key)
  if (!store) {
    store = createTraceStore({ config, ...options, path: path || undefined })
    if (store.persist) installExitHook()
    if (options.persist === false) {
      // 内存态不缓存：每次 dry-run 用一份干净快照
      return store
    }
    storeCache.set(key, store)
  }
  return store
}

/** 测试用：丢掉缓存的 store（不会自动 flush）。 */
export function __resetTraceStores() {
  for (const store of storeCache.values()) store.dispose()
  storeCache.clear()
}

/**
 * engine.js 的检索挂钩入口：按源聚合命中，只记自动痕迹。
 * 任何异常都在这里吞掉——痕迹是旁路，绝不能影响检索本身。
 */
export function recordAutoHits(config, hits, { now = Date.now() } = {}) {
  try {
    // 总开关默认关：关着就一个字节都不写（不提前污染用户数据目录）。
    // 打开后才开始攒「自动命中」痕迹，供判档用。
    if (!tierSettings(config).enabled) return 0
    const list = Array.isArray(hits) ? hits : []
    if (!list.length) return 0
    const names = new Set()
    for (const hit of list) {
      const src = hit && typeof hit === 'object' ? hit.src ?? hit.source : null
      if (typeof src === 'string' && src.trim()) names.add(src.trim())
    }
    if (!names.size) return 0
    const store = getTraceStore(config)
    if (!store.persist) return 0
    store.noteAutoHit([...names], now)
    return names.size
  } catch {
    return 0
  }
}

/** 显式使用痕迹（routes 的 /tiers/mark 走这里）。 */
export function noteExplicit(config, name, action, { now = Date.now(), flush = false } = {}) {
  const store = getTraceStore(config)
  const row = store.mark(name, action, now)
  if (flush) {
    try {
      store.flushNow()
    } catch {
      // ignore
    }
  }
  return row
}

/** 把内存里的痕迹立刻写盘（退出前/设置页操作后调用）。 */
export function flushTierState(config = null) {
  try {
    const store = getTraceStore(config || {})
    return store.flushNow()
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// 判档：双信号（文件 / 会话）+ 痕迹，取最近者。
// ---------------------------------------------------------------------------

function normalisePath(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

function insidePath(child, root) {
  const c = normalisePath(child)
  const r = normalisePath(root)
  if (!c || !r) return false
  return c === r || c.startsWith(`${r}/`)
}

/**
 * 判档。所有输入都来自统计快照（不 walk 磁盘），因此可在毫秒级跑完 32 个源。
 *
 * @returns {{tier:'hot'|'warm'|'cold'|'unknown', lastActivityAt:number|null,
 *   lastActivityKind:string|null, pinned:boolean, why:string, badSignals:string[]}}
 */
export function judgeTier({
  source = null,
  statsRow = null,
  manifestRow = null,
  sessionLastAt = null,
  traceRow = null,
  now = Date.now(),
  hotDays = MEMORY_TIERS_DEFAULTS.hot_days,
} = {}) {
  const badSignals = []
  const signals = []

  const fileCandidates = []
  if (manifestRow && Number.isFinite(Number(manifestRow.lastMtimeMs))) {
    fileCandidates.push({ kind: 'file', raw: Number(manifestRow.lastMtimeMs) })
  }
  if (statsRow && statsRow.catalog_last_activity) {
    fileCandidates.push({ kind: 'catalog', raw: statsRow.catalog_last_activity })
  }
  for (const item of fileCandidates) {
    const parsed = clampTimestamp(item.raw, now)
    if (Number.isFinite(parsed.ms)) signals.push({ kind: item.kind, at: parsed.ms, raw: item.raw })
    else if (parsed.reason !== 'missing') badSignals.push(`${item.kind}=${String(item.raw)}(${parsed.reason})`)
  }

  if (sessionLastAt != null) {
    const parsed = clampTimestamp(sessionLastAt, now)
    if (Number.isFinite(parsed.ms)) signals.push({ kind: 'session', at: parsed.ms, raw: sessionLastAt })
    else if (parsed.reason !== 'missing') badSignals.push(`session=${String(sessionLastAt)}(${parsed.reason})`)
  }

  // 只用显式痕迹；last_auto_hit_at 刻意不参与判档（原则 3）。
  if (traceRow) {
    for (const [key, kind] of [
      ['last_explicit_at', 'explicit'],
      ['last_expand_at', 'expand'],
      ['last_pin_at', 'pin'],
    ]) {
      if (!traceRow[key]) continue
      const parsed = clampTimestamp(traceRow[key], now)
      if (Number.isFinite(parsed.ms)) signals.push({ kind, at: parsed.ms, raw: traceRow[key] })
      else if (parsed.reason !== 'missing') badSignals.push(`${key}=${String(traceRow[key])}(${parsed.reason})`)
    }
  }

  const pinned = traceRow?.pinned === true
  const newest = signals.length ? signals.reduce((a, b) => (b.at > a.at ? b : a)) : null
  const hotMs = Math.max(1, Number(hotDays) || 30) * DAY_MS
  const kindLabel = { file: '文件', catalog: '目录', session: '会话', explicit: '显式命中', expand: '展开', pin: '标星' }

  if (pinned) {
    return {
      tier: 'hot',
      lastActivityAt: newest?.at ?? null,
      lastActivityKind: newest?.kind ?? 'pin',
      pinned: true,
      why: '已标星，保持正文',
      badSignals,
    }
  }
  if (!newest) {
    const why = badSignals.length
      ? `没有可信的活动时间（${badSignals.join('、')}），按冷处理`
      : '没有文件 / 会话 / 使用痕迹，按冷处理'
    return { tier: 'unknown', lastActivityAt: null, lastActivityKind: null, pinned: false, why, badSignals }
  }

  const age = Math.max(0, now - newest.at)
  const ageDays = Math.floor(age / DAY_MS)
  const label = kindLabel[newest.kind] || newest.kind
  if (age <= hotMs) {
    return {
      tier: 'hot',
      lastActivityAt: newest.at,
      lastActivityKind: newest.kind,
      pinned: false,
      why: `${ageDays} 天内有活动（${label}）`,
      badSignals,
    }
  }
  if (age <= hotMs * 2) {
    return {
      tier: 'warm',
      lastActivityAt: newest.at,
      lastActivityKind: newest.kind,
      pinned: false,
      why: `${ageDays} 天前有活动（${label}），已超过 ${hotDays} 天分界`,
      badSignals,
    }
  }
  return {
    tier: 'cold',
    lastActivityAt: newest.at,
    lastActivityKind: newest.kind,
    pinned: false,
    why: `${ageDays} 天没有活动（${kindLabel[newest.kind] || newest.kind}）`,
    badSignals,
  }
}

/** 会话 manifest 条目 → [{project, at}]（只读 handoff 用的那份 manifest）。 */
export function sessionsActivity(sessions = [], now = Date.now()) {
  const list = Array.isArray(sessions) ? sessions : []
  const out = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const project = item.project || item.cwd || ''
    const parsed = clampTimestamp(item.updatedAt ?? item.updated_at ?? item.createdAt ?? item.mtime ?? null, now)
    if (!project || !Number.isFinite(parsed.ms)) continue
    out.push({ project, at: parsed.ms })
  }
  return out
}

export function latestSessionForRoot(entries = [], root = '') {
  let best = null
  for (const item of entries) {
    if (!insidePath(item.project, root)) continue
    if (!best || item.at > best) best = item.at
  }
  return best
}

/** 读 `<data_dir>/index/{stats,manifest}.json` 与会话 manifest；任何文件缺失都不抛。 */
export function readTierInputs(config = null, { now = Date.now() } = {}) {
  const dir = typeof config?.data_dir === 'string' ? config.data_dir.trim() : ''
  const indexDir = dir ? join(dir, 'index') : ''
  let stats = {}
  let manifest = { bySrc: new Map(), entries: 0 }
  if (indexDir) {
    try {
      if (existsSync(join(indexDir, 'stats.json'))) stats = JSON.parse(readFileSync(join(indexDir, 'stats.json'), 'utf8')) || {}
    } catch {
      stats = {}
    }
    try {
      const file = join(indexDir, 'manifest.json')
      if (existsSync(file)) {
        const raw = JSON.parse(readFileSync(file, 'utf8')) || {}
        const bySrc = new Map()
        let entries = 0
        for (const [path, row] of Object.entries(raw)) {
          if (!row || typeof row !== 'object') continue
          const src = row.src
          if (!src) continue
          entries += 1
          const prev = bySrc.get(src) || { files: 0, chunks: 0, lastMtimeMs: 0, modes: new Set() }
          prev.files += 1
          prev.chunks += Array.isArray(row.hashes) ? row.hashes.length : 0
          const ms = Number(row.mtime_ns)
          if (Number.isFinite(ms) && ms > 0) prev.lastMtimeMs = Math.max(prev.lastMtimeMs, ms / 1e6)
          if (row.mode) prev.modes.add(String(row.mode))
          bySrc.set(src, prev)
        }
        manifest = { bySrc, entries }
      }
    } catch {
      manifest = { bySrc: new Map(), entries: 0 }
    }
  }
  const sessions = readSessionsManifest(config)
  return {
    stats,
    statsBySrc: stats?.by_src && typeof stats.by_src === 'object' ? stats.by_src : {},
    manifest,
    manifestBySrc: manifest.bySrc,
    sessions: sessionsActivity(sessions, now),
    builtAt: stats?.built_at || null,
  }
}

function transcriptsManifestPath(config = null) {
  const env = process.env.DSH_VECTOR_MEMORY_TRANSCRIPTS
  const configured = typeof config?.handoff?.transcripts_dir === 'string' ? config.handoff.transcripts_dir.trim() : ''
  const dataDir = typeof config?.data_dir === 'string' ? config.data_dir.trim() : ''
  const dir = env || configured || (dataDir ? join(dataDir, 'transcripts') : '')
  return dir ? join(dir, 'manifest.json') : ''
}

function readSessionsManifest(config = null) {
  try {
    const file = transcriptsManifestPath(config)
    if (!file || !existsSync(file)) return []
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    const sessions = raw?.sessions && typeof raw.sessions === 'object' ? raw.sessions : {}
    return Object.values(sessions)
  } catch {
    return []
  }
}

// ---------------------------------------------------------------------------
// 三列状态 + 建议模式
// ---------------------------------------------------------------------------

export function sourceList(config = null) {
  const fixed = Array.isArray(config?.sources) ? config.sources : []
  const projects = Array.isArray(config?.project_sources) ? config.project_sources : []
  const out = []
  const seen = new Set()
  for (const [kind, item] of [
    ...fixed.map((entry) => ['source', entry]),
    ...projects.map((entry) => ['project', entry]),
  ]) {
    if (!item || typeof item !== 'object' || !item.name) continue
    const name = String(item.name)
    if (seen.has(name)) continue
    seen.add(name)
    out.push({
      name,
      label: String(item.label || name),
      root: String(item.root || ''),
      kind,
      enabled: item.enabled !== false,
      intentMode: TIER_MODES.includes(item.mode) ? item.mode : 'full',
      raw: item,
    })
  }
  return out
}

/**
 * 改某个源的意图档（只改内存里的 config 副本，**不写盘**；写盘由调用方决定）。
 *
 * S3b 展开③「整源升档」要用：先算出新 config，再 writeConfig(next) 起索引任务。
 * 逻辑与 routes.js 的 /tiers/approve 里 apply() 同源（name 同时匹配 sources 与
 * project_sources），区别是这里返回完整 next、并保留 label 匹配与 prevMode，方便
 * 工具层回报「目录卡 → 正文」。
 *
 * @returns {{ok:true, name, changed, prevMode, mode, next, row}|{ok:false, code, message}}
 */
export function setSourceMode(config, name, mode) {
  const key = String(name ?? '').trim()
  const wanted = String(mode ?? '').trim()
  if (!key) return { ok: false, code: 'bad_request', message: '缺少源名（name）' }
  if (!TIER_MODES.includes(wanted)) {
    return { ok: false, code: 'bad_request', message: `意图档只能是 ${TIER_MODES.join(' / ')}（收到 ${wanted || '空'}）` }
  }
  const fixed = Array.isArray(config?.sources) ? config.sources : []
  const projects = Array.isArray(config?.project_sources) ? config.project_sources : []
  const matches = (item) => Boolean(item) && (item.name === key || item.label === key)
  const apply = (list) => list.map((item) => (matches(item) ? { ...item, mode: wanted } : item))
  const next = { ...(config || {}), sources: apply(fixed), project_sources: apply(projects) }
  const row = [...fixed, ...projects].find(matches) || null
  if (!row) return { ok: false, code: 'no_matching_source', message: `找不到源：${key}` }
  const prevMode = TIER_MODES.includes(row.mode) ? row.mode : 'full'
  return { ok: true, name: key, changed: prevMode !== wanted, prevMode, mode: wanted, next, row }
}

function statsKeyCandidates(source) {
  const keys = [source.label, source.name].filter(Boolean)
  return [...new Set(keys)]
}

// ---------------------------------------------------------------------------
// 体积估算（S3a-4）
//
// 判档原来只看冷热，结果会把「热但巨大」的源建议升回正文（机器视觉全量 6,201 块、
// 卫/文/赛博史官等目录卡源全量 4,189/3,428/… 块），等于把 S2 省下来的块又请回来。
// 体积闸需要「这个源建成正文大概要多少块」，唯一靠谱的口径是：
//   源内可索引文档总字节 ÷ 533（与登记策略 register-policy.js 同源常量 REG_CHARS_PER_CHUNK），
// 直接复用那边的只读扫描 surveyDirectory（引擎口径：扩展名过滤、≤512KB、max_files 截断换算）。
//
// 扫描有 60s 内存缓存：GET /tiers 是设置页动作，不要求实时；单测可注入 volumes 绕过磁盘。
// ---------------------------------------------------------------------------

/** 正文估块的字节/块，与 register-policy 同源（本机实测 533 B/块）。 */
export const FULL_CHARS_PER_CHUNK = REG_CHARS_PER_CHUNK

const VOLUME_CACHE_TTL_MS = 60 * 1000
const volumeCache = new Map()
// 扫描失败也进缓存（M1-T2）：否则一个不可读的源（不存在 / 权限不足）会让每次 GET /tiers
// 都去异步 worker 重扫一遍，界面一直 warming、worker 反复 Fork。失败缓存短得多（15s）。
const VOLUME_ERROR_TTL_MS = 15 * 1000

/** 仅供单测：清掉体积扫描缓存。 */
export function __resetVolumeCache() {
  volumeCache.clear()
}

/** 目录卡的成本：1–4 块封顶（与设计稿「目录卡 1–5 块」一致，取更保守的 4 上限）。 */
export function estimateCatalogChunks(files = 0) {
  const count = Number(files) || 0
  if (count <= 0) return 1
  return Math.min(4, Math.max(1, Math.ceil(count / 400)))
}

function sourceExtensionList(source, config) {
  const own = Array.isArray(source?.raw?.extensions) ? source.raw.extensions : null
  if (own && own.length) return own.map((ext) => String(ext))
  const projectIndex = config?.project_index
  if (source?.kind === 'project' && Array.isArray(projectIndex?.extensions) && projectIndex.extensions.length) {
    return projectIndex.extensions.map((ext) => String(ext))
  }
  return ['.md']
}

function sourceScanLimits(source, config) {
  const raw = source?.raw || {}
  // worker 回传的是 volumeScanSpec（已解析好的扫描口径），别再按 raw/config 重推一遍：
  // raw 里的 max_file_kb=0 这类「显式 0」在重推时会被 || 逻辑吃掉，导致缓存键与扫描口径不一致。
  if (raw.__scanned === true) {
    return {
      extensions: Array.isArray(raw.extensions) && raw.extensions.length ? raw.extensions : ['.md'],
      maxFiles: Number(raw.maxFiles) > 0 ? Number(raw.maxFiles) : 200,
      maxFileKb: Number(raw.maxFileKb) > 0 ? Number(raw.maxFileKb) : 512,
      excludeDirs: Array.isArray(raw.excludeDirs) ? raw.excludeDirs.map((dir) => String(dir)) : [],
    }
  }
  const projectIndex = config?.project_index || {}
  const maxFiles = Number(raw.max_files || projectIndex.max_files || 200)
  const maxFileKb = Number(raw.max_file_kb || projectIndex.max_file_kb || 512)
  const excludeDirs = Array.isArray(raw.exclude_dirs) ? raw.exclude_dirs.map((dir) => String(dir)) : []
  return {
    extensions: sourceExtensionList(source, config),
    maxFiles: Number.isFinite(maxFiles) && maxFiles > 0 ? Math.round(maxFiles) : 200,
    maxFileKb: Number.isFinite(maxFileKb) && maxFileKb > 0 ? Math.round(maxFileKb) : 512,
    excludeDirs,
  }
}

/**
 * 体积扫描的「输入」：把源配置压成 worker 与缓存键都需要的最小对象。
 * 序列化要能过 JSON（worker 只是扫描参数，不传函数）。
 *
 * @returns {{name:string, root:string, extensions:string[], maxFiles:number, maxFileKb:number, excludeDirs:string[], key:string}}
 */
export function volumeScanSpec(source, config = null) {
  const limits = sourceScanLimits(source, config)
  const root = String(source?.root || '')
  return {
    name: String(source?.name || ''),
    root,
    extensions: limits.extensions,
    maxFiles: limits.maxFiles,
    maxFileKb: limits.maxFileKb,
    excludeDirs: limits.excludeDirs,
    // 与旧 estimateSourceVolume 的缓存键同口径，多一个 name（同 root 不同名要分开记）。
    key: [root, limits.extensions.join(','), limits.maxFiles, limits.maxFileKb, limits.excludeDirs.join(',')].join('|'),
  }
}

/**
 * 纯函数：扫一个源得到体积记录（无缓存、无 Date.now 之外的副作用）。
 *
 * `survey` 注入时完全不起缓存（单测每次都要真的被调用）；默认走 60s 缓存。
 * 扫盘异常不抛，落到 error 字段里——与旧 estimateSourceVolume 的 try/catch 同口径。
 */
/**
 * 纯函数：扫一个源得到体积记录（无 Date.now 之外的副作用）。
 *
 * `survey` 注入时完全不起缓存（单测每次都要真的被调用）；默认走 60s 缓存。
 * 扫盘异常不抛，落到 error 字段里——与旧 estimateSourceVolume 的 try/catch 同口径。
 *
 * `config` **必须传**：项目源的扩展名清单来自 config.project_index.extensions
 * （memory 源是 .md，项目源可能是 .md/.txt/.rst…）。漏传会让扫描口径悄悄变窄，
 * 体积闸算出偏小的 estFullChunks，进而把该升正文的源误判成文件卡。
 */
export function scanSourceVolume(source, { now = Date.now(), survey = surveyDirectory, config = null } = {}) {
  const bytesPerChunk = Math.max(1, Number(FULL_CHARS_PER_CHUNK) || 533)
  const root = String(source?.root || '')
  const empty = {
    docs: 0,
    docsIndexed: 0,
    bytes: 0,
    bytesIndexed: 0,
    estFullChunks: null,
    estDigestChunks: 0,
    estCatalogChunks: 1,
    source: 'none',
    truncated: false,
    error: root ? '扫描失败' : '没有 root',
    bytesPerChunk,
  }
  if (!root) return empty
  const limits = volumeScanSpec(source, config)
  const key = limits.key
  // 只有默认扫描器才走缓存（单测注入的 survey 每次都要真的被调用）。
  if (survey === surveyDirectory) {
    const hit = volumeCache.get(key)
    const ttl = hit?.value?.error ? VOLUME_ERROR_TTL_MS : VOLUME_CACHE_TTL_MS
    if (hit && now - hit.at < ttl) return hit.value
  }
  try {
    const surveyed = survey(root, {
      extensions: limits.extensions,
      maxFiles: limits.maxFiles,
      maxFileKb: limits.maxFileKb,
      excludeDirs: limits.excludeDirs,
      cap: null,
    })
    const value = finishVolume(surveyed, bytesPerChunk)
    if (survey === surveyDirectory) volumeCache.set(key, { at: now, value })
    return value
  } catch (error) {
    return { ...empty, error: String(error?.message || error) }
  }
}

/**
 * 估一个源「建成正文」要多少块（以及文件卡 / 目录卡的成本）。
 *
 * 同步版：**会扫盘**，宿主主线程上请别直接调它（GET /tiers 走 volumeScanSpec +
 * cachedVolumeFor，必要时再异步 worker）。这里保留给单测、工具层与 makeRoutes 的注入。
 *
 * @returns {{docs:number, docsIndexed:number, bytes:number, bytesIndexed:number,
 *   estFullChunks:number|null, estDigestChunks:number, estCatalogChunks:number,
 *   source:'scan'|'none', truncated:boolean, error:string, bytesPerChunk:number}}
 */
export function estimateSourceVolume(source, config = null, { now = Date.now(), survey = surveyDirectory, ttlMs = VOLUME_CACHE_TTL_MS } = {}) {
  if (survey === surveyDirectory && ttlMs === VOLUME_CACHE_TTL_MS) return scanSourceVolume(source, { now, survey, config })
  // 注入 survey / 自定义 ttl：走老路径，保持调用方给的 ttl 语义不变。
  const bytesPerChunk = Math.max(1, Number(FULL_CHARS_PER_CHUNK) || 533)
  const empty = {
    docs: 0,
    docsIndexed: 0,
    bytes: 0,
    bytesIndexed: 0,
    estFullChunks: null,
    estDigestChunks: 0,
    estCatalogChunks: 1,
    source: 'none',
    truncated: false,
    error: String(source?.root || '') ? '扫描失败' : '没有 root',
    bytesPerChunk,
  }
  if (!String(source?.root || '')) return empty
  const limits = sourceScanLimits(source, config)
  const key = [String(source?.root || ''), limits.extensions.join(','), limits.maxFiles, limits.maxFileKb, limits.excludeDirs.join(',')].join('|')
  if (survey === surveyDirectory) {
    const hit = volumeCache.get(key)
    if (hit && now - hit.at < ttlMs) return hit.value
  }
  try {
    const surveyed = survey(String(source?.root || ''), { ...limits, cap: null })
    return finishVolume(surveyed, bytesPerChunk)
  } catch (error) {
    return { ...empty, error: String(error?.message || error) }
  }
}

/** survey 输出 → 体积记录（scanSourceVolume 与老路径共用，保证两处口径不会走偏）。 */
function finishVolume(surveyed, bytesPerChunk) {
  const docs = Number(surveyed?.docs) || 0
  const docsIndexed = Number(surveyed?.docsIndexed) || 0
  const estFullChunks = Number(surveyed?.chunks) > 0 ? Number(surveyed.chunks) : null
  return {
    docs,
    docsIndexed,
    bytes: Number(surveyed?.bytes) || 0,
    bytesIndexed: Number(surveyed?.bytesIndexed) || 0,
    estFullChunks,
    estDigestChunks: docsIndexed > 0 ? docsIndexed : docs > 0 ? 1 : 0,
    estCatalogChunks: estimateCatalogChunks(docsIndexed || docs),
    source: 'scan',
    truncated: surveyed?.truncated === true,
    error: '',
    bytesPerChunk,
  }
}

/**
 * 扫盘前的「缓存体检」：只读缓存，绝不碰磁盘、绝不阻塞。
 *
 * 返回单个源的体检结果：
 *   fresh=true   缓存还新鲜，直接用 volume；
 *   stale=true   有旧值但过期：**先用旧值**，同时要把 spec 交给后台重扫；
 *   stale=false 且没有旧值：用空占位（error='扫描中'），后台重扫。
 *
 * @returns {{spec:object, volume:object, fresh:boolean, stale:boolean}}
 */
export function cachedVolumeFor(source, config = null, { now = Date.now(), ttlMs = VOLUME_CACHE_TTL_MS } = {}) {
  const spec = volumeScanSpec(source, config)
  const hit = volumeCache.get(spec.key)
  if (hit) {
    const ttl = hit.value?.error ? Math.min(ttlMs, VOLUME_ERROR_TTL_MS) : ttlMs
    if (now - hit.at < ttl) return { spec, volume: hit.value, fresh: true, stale: false }
    return { spec, volume: hit.value, fresh: false, stale: true }
  }
  return {
    spec,
    volume: {
      docs: 0,
      docsIndexed: 0,
      bytes: 0,
      bytesIndexed: 0,
      estFullChunks: null,
      estDigestChunks: 0,
      estCatalogChunks: 1,
      source: 'none',
      truncated: false,
      // 「没有 root」与「还没扫」必须分开：前者永远估不出来，后者只是等一次后台刷新。
      error: spec.root ? '扫描中' : '没有 root',
      bytesPerChunk: Math.max(1, Number(FULL_CHARS_PER_CHUNK) || 533),
    },
    fresh: false,
    stale: false,
  }
}

/**
 * 源清单的配置指纹（M1-T2）：name + root + 扫描口径 + extensions 都进哈希。
 *
 * 目的不是「防碰撞」而是「改了配置必须重扫」：换 root、加排除目录、改 max_files，
 * 指纹就变，旧卷立刻作废，不会拿上一份配置的块数判档。
 */
export function volumeFingerprint(sources = [], config = null) {
  const parts = (Array.isArray(sources) ? sources : []).map((source) => {
    const spec = volumeScanSpec(source, config)
    const raw = source?.raw || {}
    const own = Array.isArray(raw.extensions) ? raw.extensions.join('/') : ''
    const enabled = source?.enabled === false ? '0' : '1'
    return [source?.kind || '', source?.name || '', spec.key, own, enabled].join('\u0001')
  })
  parts.sort()
  // 不依赖 node:crypto 以外的任何东西；针对「配置变化」做 53 行字符串哈希足够。
  return `${parts.length}:${createHash('sha1').update(parts.join('\u0002')).digest('hex').slice(0, 16)}`
}

/**
 * 用 worker 产出的卷记录（按 name）建「给 buildTierRows 的 volumes Map」。
 *
 * worker 序列化会把数字 name 变字符串，所以这里反查源；另外把扫描器用的
 * bytesPerChunk 统一补成当前常量（与 estimateSourceVolume 一致）。
 */
export function volumesFromScanned(sources = [], scanned = {}) {
  const out = new Map()
  const list = Array.isArray(sources) ? sources : []
  for (const source of list) {
    const name = String(source?.name ?? '')
    const hit = scanned && typeof scanned === 'object' ? scanned[name] : null
    if (!hit || typeof hit !== 'object') continue
    out.set(name, { ...hit, bytesPerChunk: Number(hit.bytesPerChunk) || FULL_CHARS_PER_CHUNK })
  }
  return out
}

/**
 * 判档侧的「本地同步扫」（M1-T2 之后只给 makeRoutes 注入用）。
 *
 * GET /tiers 不再走这里：routes 改调 tier-volumes.provider，由 worker 异步扫、
 * 结果按 config 指纹缓存。保留它是因为 buildTierRows 的 volumeSurvey 注入面要兼容，
 * 以及工具层/试跑还想要「一次同步拿全量」。
 *
 * @returns {{volumes: Map<string,object>, warming: false, scanned: number}}
 */
export function scanTierVolumes(config = null, { now = Date.now(), sources = null, survey = surveyDirectory } = {}) {
  const list = Array.isArray(sources) ? sources : sourceList(config)
  const volumes = new Map()
  for (const source of list) {
    volumes.set(String(source.name), estimateSourceVolume(source, config, { now, survey }))
  }
  return { volumes, warming: false, scanned: volumes.size }
}

/** worker 只给「扫描结果」；写回缓存要在主线程做，断言来源与当前 spec 一致。 */
export function rememberVolume(spec, value, { now = Date.now() } = {}) {
  if (!spec || !value) return
  volumeCache.set(spec.key, { at: now, value })
}

/**
 * 仅供单测（M1-T2）：清空体积缓存。
 *
 * 为什么要它：单测要验证「冷启动首响应不扫盘」和「缓存命中 0ms」两条互斥路径，
 * 而进程内缓存是模块级驻留的 —— 不清就会让先跑的用例把后跑用例变成热态。
 * 只删本次进程内的内存缓存，不碰任何磁盘文件。
 */
export function __clearVolumeCache() {
  volumeCache.clear()
}

/**
 * 体积闸后的理想档：
 *  - 冷 / 未知 → catalog
 *  - 热 / 温 且 estFullChunks ≤ hot_max_chunks → full
 *  - 热 / 温 且 estFullChunks > hot_max_chunks → digest（体积太大，用文件卡 + 按需展开）
 * estFullChunks 拿不到（源不可读）时保守给 digest：宁可先建文件卡，也不贸然升正文。
 */
export function idealModeFor(tier, estFullChunks, hotMaxChunks = MEMORY_TIERS_DEFAULTS.hot_max_chunks) {
  if (tier === 'cold' || tier === 'unknown') return 'catalog'
  const limit = Number(hotMaxChunks) > 0 ? Number(hotMaxChunks) : MEMORY_TIERS_DEFAULTS.hot_max_chunks
  if (!Number.isFinite(estFullChunks)) return 'digest'
  return estFullChunks <= limit ? 'full' : 'digest'
}

/** 某档在当前快照下的体积（块）；算不出时返回 null（并在理由里说明）。 */
function volumeCostOf(mode, { chunks = 0, estFullChunks = null, estDigestChunks = 0, estCatalogChunks = 1, catalogChunks = 0, digestFiles = 0, files = 0, actualMode = 'unknown' } = {}) {
  if (mode === 'full') {
    if (actualMode === 'full' && Number(chunks) > 0) return Number(chunks)
    return Number.isFinite(estFullChunks) ? Number(estFullChunks) : null
  }
  if (mode === 'digest') {
    const known = Number(estDigestChunks) || Number(digestFiles) || Number(files)
    return known > 0 ? known : 1
  }
  if (mode === 'catalog') {
    const known = Number(catalogChunks)
    if (known > 0) return known
    return Number(estCatalogChunks) || 1
  }
  return null
}

function actualModeOf(statsRow) {
  if (!statsRow) return 'unknown'
  const mode = String(statsRow.mode || '').trim()
  if (TIER_MODES.includes(mode)) return mode
  return Number(statsRow.chunks) > 0 || Number(statsRow.files) > 0 ? 'full' : 'unknown'
}

/**
 * 每源一行：意图 / 实际 / 待重建 / 最后活动 / 命中 / 标星 / 判档 / 体积。
 * 纯函数：所有输入都可注入，方便单测与「只读试跑」。
 *
 * `volumes`：name → estimateSourceVolume 结果；给了就不扫盘（单测/试跑可用）。
 */
export function buildTierRows({
  config = null,
  statsBySrc = {},
  manifestBySrc = new Map(),
  sessions = [],
  trace = null,
  now = Date.now(),
  volumes = null,
  volumeSurvey = surveyDirectory,
  volumeTtlMs = VOLUME_CACHE_TTL_MS,
} = {}) {
  const settings = tierSettings(config)
  const traceSources = trace?.sources || {}
  const rows = []
  for (const source of sourceList(config)) {
    let statsRow = null
    for (const key of statsKeyCandidates(source)) {
      if (statsBySrc && statsBySrc[key]) {
        statsRow = statsBySrc[key]
        break
      }
    }
    const manifestRow = manifestBySrc instanceof Map ? manifestBySrc.get(source.name) : manifestBySrc?.[source.name]
    const traceRow = traceSources[source.name] || traceSources[source.label] || null
    const sessionLastAt = latestSessionForRoot(sessions, source.root)
    const judged = judgeTier({
      source,
      statsRow,
      manifestRow,
      sessionLastAt,
      traceRow,
      now,
      hotDays: settings.hot_days,
    })
    const actualMode = actualModeOf(statsRow)
    const built = Boolean(statsRow) && (Number(statsRow.chunks) > 0 || Number(statsRow.files) > 0 || actualMode !== 'unknown')
    const rebuildNeeded = built && actualMode !== 'unknown' && actualMode !== source.intentMode
    const injected = volumes ? (volumes instanceof Map ? volumes.get(source.name) : volumes[source.name]) : null
    const volume =
      injected && typeof injected === 'object'
        ? { ...injected, bytesPerChunk: Number(injected.bytesPerChunk) || FULL_CHARS_PER_CHUNK }
        : estimateSourceVolume(source, config, { now, survey: volumeSurvey, ttlMs: volumeTtlMs })
    const hotMaxChunks = settings.hot_max_chunks
    const suggestedMode = idealModeFor(judged.tier, volume?.estFullChunks, hotMaxChunks)
    // 理由里写清楚体积：热但巨大的源要让人明白为什么建议文件卡而不是正文。
    let why = judged.why
    if ((judged.tier === 'hot' || judged.tier === 'warm') && Number.isFinite(volume?.estFullChunks)) {
      why +=
        volume.estFullChunks > hotMaxChunks
          ? `；热但体积大（估正文 ${volume.estFullChunks} 块 > 上限 ${hotMaxChunks}），用文件卡 + 展开`
          : `；体积适中（估正文 ${volume.estFullChunks} 块 ≤ 上限 ${hotMaxChunks}）`
    } else if (judged.tier === 'hot' || judged.tier === 'warm') {
      why += `；体积估不出来（${volume?.error || '源不可读'}），保守用文件卡`
    }
    rows.push({
      name: source.name,
      label: source.label,
      root: source.root,
      kind: source.kind,
      enabled: source.enabled,
      intentMode: source.intentMode,
      actualMode,
      rebuildNeeded,
      built,
      chunks: Number(statsRow?.chunks) || 0,
      files: Number(statsRow?.files) || 0,
      catalogFiles: Number(statsRow?.catalog_files) || 0,
      catalogChunks: Number(statsRow?.catalog_chunks) || 0,
      digestFiles: Number(statsRow?.digest_files) || 0,
      docs: Number(volume?.docs) || 0,
      estFullChunks: Number.isFinite(volume?.estFullChunks) ? Number(volume.estFullChunks) : null,
      estDigestChunks: Number(volume?.estDigestChunks) || 0,
      estCatalogChunks: Number(volume?.estCatalogChunks) || 1,
      volumeBytes: Number(volume?.bytesIndexed) || Number(volume?.bytes) || 0,
      volumeError: volume?.error || '',
      hotMaxChunks,
      tier: judged.tier,
      suggestedMode,
      lastActivityAt: judged.lastActivityAt,
      lastActivityKind: judged.lastActivityKind,
      lastAutoHitAt: parseIso(traceRow?.last_auto_hit_at, now),
      lastExplicitAt: parseIso(traceRow?.last_explicit_at, now),
      hits: Number(traceRow?.hit_count) || 0,
      pinned: traceRow?.pinned === true,
      why,
      badSignals: judged.badSignals,
    })
  }
  return rows
}

/**
 * 建议模式（dry-run）：给出「建议档 + 体积变化 + 理由」，只排序不执行。
 *
 * 体积口径（S3a-4）：当前体积 = stats 里实际建成的块数；目标体积按
 * full≈源内文档字节/533、digest≈文件数、catalog≈1–4 块。两档都有数字后才算
 * 净变化（正=省、负=多花），排序按净变化降序；只有真的估不出来时才是 null，
 * 并在理由里写明原因。
 */
export function planTierSuggestions({ config = null, rows = [], now = Date.now(), trace = null } = {}) {
  const settings = tierSettings(config)
  const traceSources = trace?.sources || {}
  const list = []
  for (const row of rows) {
    if (!row.built || !row.suggestedMode || row.suggestedMode === row.intentMode) continue
    const currentChunks = Number(row.chunks) || 0
    const targetChunks = volumeCostOf(row.suggestedMode, {
      chunks: currentChunks,
      estFullChunks: row.estFullChunks,
      estDigestChunks: row.estDigestChunks,
      estCatalogChunks: row.estCatalogChunks,
      catalogChunks: row.catalogChunks,
      digestFiles: row.digestFiles,
      files: row.files,
      actualMode: row.actualMode,
    })
    const known = Number.isFinite(targetChunks)
    const delta = known ? currentChunks - targetChunks : null
    const direction = !known ? 'down' : delta > 0 ? 'down' : delta < 0 ? 'up' : 'none'
    let reason = row.why
    if (!known) {
      const whyUnknown = row.volumeError ? `体积估不出来（${row.volumeError}）` : '体积估不出来'
      reason = `${reason}；${whyUnknown}，按 ${TIER_LABELS[row.suggestedMode] || row.suggestedMode} 估`
    }
    list.push({
      name: row.name,
      label: row.label,
      root: row.root,
      currentMode: row.intentMode,
      actualMode: row.actualMode,
      suggestedMode: row.suggestedMode,
      tier: row.tier,
      currentChunks,
      targetChunks: known ? targetChunks : null,
      savedChunks: delta,
      estimated: known,
      direction,
      hotMaxChunks: Number(row.hotMaxChunks) || settings.hot_max_chunks,
      estFullChunks: Number.isFinite(row.estFullChunks) ? row.estFullChunks : null,
      rebuildNeeded: row.intentMode !== row.actualMode,
      reason,
      lastActivityAt: row.lastActivityAt,
      bytesPerChunk: FULL_CHARS_PER_CHUNK,
    })
  }
  // 按换档后的体积变化降序：省得最多的在前，持平居中，要多花的排最后。
  list.sort((a, b) => {
    const left = Number.isFinite(a.savedChunks) ? a.savedChunks : -Infinity
    const right = Number.isFinite(b.savedChunks) ? b.savedChunks : -Infinity
    if (right !== left) return right - left
    return String(a.name).localeCompare(String(b.name))
  })
  const top = list.slice(0, settings.suggest_top)
  const totalSaved = top.reduce((sum, item) => sum + (Number.isFinite(item.savedChunks) ? Math.max(0, item.savedChunks) : 0), 0)
  return {
    enabled: settings.enabled,
    autoDemote: settings.auto_demote,
    hotDays: settings.hot_days,
    hotMaxChunks: settings.hot_max_chunks,
    suggestTop: settings.suggest_top,
    rows: top,
    totalSavedChunks: totalSaved,
    candidateCount: list.length,
    // 体积变化的两种方向计数，UI 顶部一句话就能说清。
    downCount: list.filter((item) => item.direction === 'down').length,
    upCount: list.filter((item) => item.direction === 'up').length,
  }
}

/** 组合报告：读快照 → 判档 → 出建议（GET /tiers 与真实数据试跑共用）。 */
export function buildTierReport({ config = null, inputs = null, trace = null, now = Date.now(), volumes = null } = {}) {
  const data = inputs || readTierInputs(config, { now })
  const settings = tierSettings(config)
  const traceSources = trace?.sources || {}
  // volumes 既可以走 inputs.volumes（老调用方），也可以直接当顶层参数给（GET /tiers 的新链路：
  // 体积由 worker 后台刷好，别的输入照常现读）。两者都没给才退回「无卷」。
  const volumeInput = volumes || data.volumes || null
  const rows = buildTierRows({
    config,
    statsBySrc: data.statsBySrc || {},
    manifestBySrc: data.manifestBySrc || data.manifest?.bySrc || new Map(),
    sessions: data.sessions || [],
    trace: { sources: traceSources },
    now,
    volumes: volumeInput,
  })
  for (const row of rows) {
    if (traceSources[row.name]) {
      traceSources[row.name].tier_intent = row.intentMode
      traceSources[row.name].last_judged_at = toIso(now)
      traceSources[row.name].why = row.why
    }
  }
  const suggestions = planTierSuggestions({ config, rows, now, trace: { sources: traceSources } })
  const summary = {
    total: rows.length,
    built: rows.filter((row) => row.built).length,
    rebuild: rows.filter((row) => row.rebuildNeeded).length,
    full: rows.filter((row) => row.actualMode === 'full').length,
    digest: rows.filter((row) => row.actualMode === 'digest').length,
    catalog: rows.filter((row) => row.actualMode === 'catalog').length,
    chunks: rows.reduce((sum, row) => sum + (row.chunks || 0), 0),
  }
  return {
    ok: true,
    enabled: settings.enabled,
    settings,
    builtAt: data.builtAt || null,
    rows,
    suggestions,
    summary,
  }
}
