import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'

import { readConfig } from './config.js'
import { buildIndex, ensureService, health, lastSearchAt, startService, stopService, waitServiceDown, warmSnapshot } from './engine.js'
import { pushEvent } from './events.js'
import { startJob, waitIdle } from './jobs.js'

/**
 * Keeps the base layer warm without ever getting in the user's way.
 *
 * Rules:
 *  - At startup (after a delay that lets DSH finish booting): optionally start
 *    the embedding service, then optionally run one incremental index pass.
 *  - Every TICK: if the service died and prewarm is on, start it again; if a
 *    periodic index interval is configured and it is due, run it.
 *  - Nothing here throws into DSH: every failure is logged, remembered, and
 *    retried on a later tick.
 *
 * 2026-11 调度层改造（task-3）+ 复审修复（task-8）：
 *  - 任务仍然只有一个（jobs.js 的单飞队列不变），但任务内部按源逐个跑，
 *    进度写成「源 i/N · 标签 · 已算 x/y 块」，一个源失败不连坐。
 *  - 启动自动索引分成两档：只对「已建成且最近有变化」的源做增量；未建成的源
 *    不自动首建（全新安装是例外，见 F20）；预计要算的块数超过 auto_max_chunks
 *    时整批不跑，只把「待索引 N 块」交给设置页由用户手动点。
 *  - 索引状态（进度/待索引量）只留在任务日志与 /state.supervisor 里，不进对话、
 *    不进上下文注入（sources.js 的【本机向量记忆】块不读这些字段）。
 *
 * F2：启动/定时的待索引估算不再同步全盘扫。扫描改成异步分片（每片 ≤8ms 就让出
 *     事件循环），结果按配置指纹 + manifest/stats 指纹缓存 15 分钟；tick 路径只读
 *     缓存，命中时耗时是亚毫秒级。缓存过期时 tick 先用旧结果做判定，再在后台重算。
 * F3：估算枚举与 vindex.py:iter_source_files 对齐：Python glob 的隐藏文件规则、
 *     源级 extensions/exclude_dirs/max_file_kb 与嵌套源最长前缀归属、候选排序后
 *     再按 max_files 截断——否则会出现假新增/假删除，把估算撑过上限。
 * F20：manifest 完全不存在 = 全新安装，估算块数不超过上限时允许一次自动首建。
 * F25：手动索引结束（含 /index、工具、项目路由）后清空 pendingIndex。
 */

const TICK_MS = 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
/** F2：估算缓存有效期；过期后 tick 先用旧结果判定，并在后台重算。 */
const PLAN_CACHE_TTL_MS = 15 * 60 * 1000
/** F2：异步扫描每片最多占用事件循环多久，超过就让出一次（复审实测回退路径 13.7ms，收到 4ms）。 */
const SCAN_SLICE_MS = 4
/** F2：worker 枚举的看门狗。卡住就 terminate + reject，否则 siteCache.computing 永远为真、自动索引静默停摆。 */
const SCAN_TIMEOUT_MS = 30000
/** F1：catalog 冷源只出一张 1..5 块的目录卡；估算按上限 5 块计（绝不是几千块）。 */
const CATALOG_CHUNKS_ESTIMATE = 5
/** F1：已建成 catalog 源的刷新成本（卡片不变时靠 hash 复用，实际几乎不花时间）。 */
const CATALOG_REFRESH_CHUNKS = 1

const DEFAULT_MAX_FILES = 200
const DEFAULT_MAX_FILE_KB = 512
const DEFAULT_MAX_PDF_KB = 8192
const DEFAULT_AVG_CHUNKS_PER_FILE = 8
const DEFAULT_AUTO_MAX_CHUNKS = 2000
/** S2-10：大源跑得久（math0 532 块约 425s），30 秒一条心跳，让任务日志一直有动静。 */
const HEARTBEAT_MS = 30 * 1000

/** 与 vindex.py 的 _DEFAULT_EXCLUDE_DIRS 保持一致（估算时跳过同一批噪音目录）。 */
const DEFAULT_EXCLUDE_DIRS = [
  'node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'out', 'target',
  'venv', '.venv', 'env', '__pycache__', '.idea', '.vscode', '.next', '.nuxt',
  'vendor', 'coverage', '.pytest_cache', '.mypy_cache', 'site-packages',
  '.cache', 'bin', 'obj', 'deps',
  'addons', '3rd_party', 'third_party', 'external',
]
const DEFAULT_INDEX_GLOBS = ['**/*.md']
const DEFAULT_EXTENSIONS = ['.md']
const DOC_EXTENSIONS = ['.md', '.mdx', '.txt', '.rst', '.docx', '.pdf']

/**
 * 纯判断：这次要不要重启服务回收内存（不碰任何 IO，方便单测）。
 * - limitMb <= 0 表示用户关掉了回收
 * - idleMin > 0 时要求「距上次检索超过 idleMin 分钟」，避免在用户正在用时重启
 */
export function shouldRecycle({ rssMb, limitMb, idleMin = 0, lastSearchAt = 0, now = Date.now() }) {
  const rss = Number(rssMb || 0)
  const limit = Number(limitMb || 0)
  if (!(limit > 0) || !(rss > limit)) return false
  const idle = Number(idleMin || 0)
  if (idle > 0 && now - Number(lastSearchAt || 0) < idle * 60 * 1000) return false
  return true
}
/**
 * 服务到底空闲了多久（毫秒）。
 * 优先用服务自己上报的 last_req_age_s——它看得到所有客户端（宿主、CLI、索引、另一个 DSH 实例）；
 * 老版本服务没有这个字段时，退回宿主内存里的 lastSearchAt。
 */
export function serviceIdleMs(running, hostLastSearchAt = 0, now = Date.now()) {
  const age = running?.last_req_age_s
  if (typeof age === 'number' && Number.isFinite(age)) return Math.max(0, age * 1000)
  return Math.max(0, now - (Number(hostLastSearchAt) || 0))
}

// ------------------------------------------------------------------ 纯函数层
// 这一层不碰服务、不跑索引，全部可单测（test/vm-index-scope-smoke.mjs）。

function intOr(...candidates) {
  for (const value of candidates) {
    const n = Number(value)
    if (Number.isFinite(n) && n > 0) return n
  }
  return 0
}

/** 引擎 stats 里的目录卡活动时间是 "YYYY-MM-DD"（本地日期）；统一转成毫秒便于比较（F6）。 */
function activityMs(...values) {
  let best = 0
  for (const value of values) {
    if (value == null) continue
    const text = String(value).trim()
    if (!text) continue
    const ms = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T00:00:00`).getTime() : Date.parse(text)
    if (Number.isFinite(ms) && ms > best) best = ms
  }
  return best
}

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function fileExists(path) {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

function realpathSafe(path) {
  try {
    return realpathSync(path)
  } catch {
    return ''
  }
}

/** 源级 catalog 模式（vindex.py:_src_mode）：正文不切块，只出目录卡，估算时跳过。 */
export function isCatalogSource(raw) {
  const mode = String(raw?.mode || '').trim().toLowerCase()
  if (['catalog', 'cold', 'card', 'catalog_card'].includes(mode)) return true
  const tier = String(raw?.tier || '').trim().toLowerCase()
  return ['cold', 'catalog'].includes(tier)
}

/**
 * 源级 digest 模式（引擎 S2-6）：每个文件只出 1 块「文件卡」，不再按段落切块。
 * 估算器必须按「文件数」算，不能套每文件平均块数的启发式，否则 151 个文件会被算成 6211 块。
 */
export function isDigestSource(raw) {
  const mode = String(raw?.mode || '').trim().toLowerCase()
  if (mode === 'digest') return true
  const tier = String(raw?.tier || '').trim().toLowerCase()
  if (tier === 'digest') return true
  return raw?.digest === true
}

/**
 * digest 源「已建成」判定：优先看引擎 stats.by_src 的 digest_files / digest_chunks，
 * 老版本 stats 没有这两个字段时退回 files > 0。manifest 一侧由调用方另行判断。
 * 传入的是异步/缓存快照（可能缺字段或不是对象）时只返回 false，绝不抛错。
 */
function digestBuiltOf(statRow) {
  const row = statRow && typeof statRow === 'object' ? statRow : {}
  const digestFiles = Number(row.digest_files) || 0
  const digestChunks = Number(row.digest_chunks) || 0
  if (digestFiles > 0 || digestChunks > 0) return true
  return Number(row.files) > 0
}


/**
 * 配置里所有「有效源」= sources + project_sources（兼容旧键 projects），
 * 跳过 enabled === false、root 不是现存目录的条目。口径对齐 vindex.py:all_sources()。
 */
export function collectSources(config) {
  const out = []
  const seen = new Set()
  const push = (source) => {
    if (!source || typeof source !== 'object') return
    if (source.enabled === false) return
    const root = String(source.root || '').trim()
    if (!root) return
    let abs
    try {
      abs = resolve(root)
    } catch {
      return
    }
    try {
      if (!statSync(abs).isDirectory()) return
    } catch {
      return
    }
    const fallback = abs.split(/[\\/]/).filter(Boolean).pop() || abs.slice(0, 2)
    const name = String(source.name || '').trim() || fallback
    if (seen.has(name)) return
    seen.add(name)
    out.push({
      name,
      label: String(source.label || '').trim() || fallback,
      root: abs,
      raw: source,
    })
  }
  for (const source of Array.isArray(config?.sources) ? config.sources : []) push(source)
  for (const source of Array.isArray(config?.project_sources) ? config.project_sources : []) push(source)
  for (const source of Array.isArray(config?.projects) ? config.projects : []) push(source)
  return out
}

/**
 * manifest.json 的顶层键是绝对文件路径，值形如
 * { mtime_ns, size, hashes:[hash...], src, rel }。
 * 这里把它汇总成「按源」和「按路径」两个视图，供启动判定与估算用。
 */
/** 把 root 规整成可比较的形式（大小写不敏感、统一斜杠、去尾斜杠）。 */
function normaliseRoot(value) {
  return String(value || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

/**
 * S2-8：项目自动索引只能碰「这个目录对应的那一条源」。
 * 精确匹配优先；否则取最长的祖先源（子目录归到它的项目源里）。
 */
export function findSourceForRoot(sources = [], root = '') {
  const target = normaliseRoot(root)
  if (!target) return null
  let best = null
  let bestLen = -1
  for (const source of sources) {
    const base = normaliseRoot(source?.root)
    if (!base) continue
    if (target === base || target.startsWith(base + '/')) {
      if (base.length > bestLen) {
        best = source
        bestLen = base.length
      }
    }
  }
  return best
}

export function summariseManifest(raw) {
  const bySrc = new Map()
  const byPath = new Map()
  const byPathLower = new Map()
  const entries = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  for (const [path, entry] of Object.entries(entries)) {
    if (!entry || typeof entry !== 'object') continue
    const name = String(entry.src || '').trim()
    if (!name) continue
    const chunks = Array.isArray(entry.hashes) ? entry.hashes.length : 0
    const row = bySrc.get(name) || { name, files: 0, chunks: 0, lastMtimeMs: 0 }
    row.files += 1
    row.chunks += chunks
    const mtimeMs = Number(entry.mtime_ns) / 1e6
    if (Number.isFinite(mtimeMs) && mtimeMs > row.lastMtimeMs) row.lastMtimeMs = mtimeMs
    bySrc.set(name, row)
    byPath.set(String(path), entry)
    byPathLower.set(String(path).toLowerCase(), entry)
  }
  return { bySrc, byPath, byPathLower }
}

// ---------------------------------------------------------------- glob 匹配
// 只支持 Python glob 的常用子集：*、?、[…]，以及递归的 **。语义要点（与 Python
// glob 默认 include_hidden=False 一致）：
//  - 名字以 . 开头的文件/目录，只有模式对应段也以 . 开头才匹配；
//  - ** 可以匹配零个或多个目录，但不会进入隐藏目录。

function escapeRegExpChar(ch) {
  return '\\^$.|+(){}'.includes(ch) ? `\\${ch}` : ch
}

function segmentRegExp(segment) {
  let out = ''
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]
    if (ch === '*') {
      out += '.*'
    } else if (ch === '?') {
      out += '.'
    } else if (ch === '[') {
      const close = segment.indexOf(']', i + 1)
      if (close < 0) {
        out += '\\['
      } else {
        let body = segment.slice(i + 1, close)
        if (body.startsWith('!')) body = `^${body.slice(1)}`
        out += `[${body}]`
        i = close
      }
    } else {
      out += escapeRegExpChar(ch)
    }
  }
  try {
    return new RegExp(`^${out}$`)
  } catch {
    return null
  }
}

function compileGlob(pattern) {
  const text = String(pattern || '').replace(/\\/g, '/').trim()
  if (!text) return null
  const parts = text.split('/').filter(Boolean)
  if (!parts.length) return null
  const segments = []
  for (const raw of parts) {
    if (raw === '**') {
      segments.push({ globstar: true, raw })
      continue
    }
    const re = segmentRegExp(raw)
    if (!re) return null
    segments.push({ globstar: false, raw, re })
  }
  return segments
}

function segmentMatch(segment, name) {
  if (name.startsWith('.') && !segment.raw.startsWith('.')) return false
  return segment.re.test(name)
}

/** 递归匹配：parts = 目录段 + 文件名。 */
function partsMatch(segments, index, parts, partIndex) {
  if (index >= segments.length) return partIndex >= parts.length
  const segment = segments[index]
  if (segment.globstar) {
    if (partsMatch(segments, index + 1, parts, partIndex)) return true
    if (partIndex < parts.length && !String(parts[partIndex]).startsWith('.')) {
      return partsMatch(segments, index, parts, partIndex + 1)
    }
    return false
  }
  if (partIndex >= parts.length) return false
  if (!segmentMatch(segment, parts[partIndex])) return false
  return partsMatch(segments, index + 1, parts, partIndex + 1)
}

/** 兼容旧导出：把整个 glob 转成一个正则（近似实现，内部枚举已改用分片匹配）。 */
export function globToRegExp(glob) {
  const text = String(glob || '').replace(/\\/g, '/').trim()
  if (!text) return null
  if (/[{}\[\]]/.test(text)) return null
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '*') {
      if (text[i + 1] === '*') {
        if (text[i + 2] === '/') {
          out += '(?:[^/]+/)*'
          i += 2
        } else {
          out += '.*'
          i += 1
        }
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else if ('\\^$.|+()'.includes(ch)) {
      out += `\\${ch}`
    } else {
      out += ch
    }
  }
  try {
    return new RegExp(`^${out}$`)
  } catch {
    return null
  }
}

// ---------------------------------------------------------------- 源文件枚举
// 口径必须与 vindex.py:iter_source_files 一致（F3）：源级 extensions /
// exclude_dirs / max_file_kb / max_pdf_kb；嵌套源按「最长 root 前缀 + 该根接受
// 这种扩展名」归属；候选按（目录深度、文档优先、rel 字典序）排序后取前 max_files。

/** 单个源的枚举规则；返回 null 表示这个源的 glob 估算不了。 */
function sourceRules(source, config = {}) {
  // 兼容两种输入：collectSources() 的 {name,label,root,raw}，以及测试里直接给的源对象本身
  const raw = source.raw || source || {}
  const projectIndex = config?.project_index || {}
  const globs = Array.isArray(raw.globs) && raw.globs.length ? raw.globs : DEFAULT_INDEX_GLOBS
  const patterns = []
  for (const pattern of globs) {
    const segments = compileGlob(pattern)
    if (!segments) return null
    patterns.push(segments)
  }
  const exts = (Array.isArray(raw.extensions) && raw.extensions.length ? raw.extensions : DEFAULT_EXTENSIONS)
    .map((ext) => String(ext).toLowerCase())
    .filter(Boolean)
  // 只合并「默认噪音目录 + 该源自己的 exclude_dirs」：vindex.py 不读 project_index.exclude_dirs
  const exclude = new Set(DEFAULT_EXCLUDE_DIRS.map((dir) => dir.toLowerCase()))
  for (const dir of Array.isArray(raw.exclude_dirs) ? raw.exclude_dirs : []) {
    exclude.add(String(dir).toLowerCase())
  }
  const maxFiles = intOr(raw.max_files, projectIndex.max_files, DEFAULT_MAX_FILES) || DEFAULT_MAX_FILES
  const maxKb = intOr(raw.max_file_kb, projectIndex.max_file_kb, DEFAULT_MAX_FILE_KB) || DEFAULT_MAX_FILE_KB
  const maxPdfKb = intOr(raw.max_pdf_kb, projectIndex.max_pdf_kb, DEFAULT_MAX_PDF_KB) || DEFAULT_MAX_PDF_KB
  const allowHidden = patterns.some((segments) => segments.some((segment) => segment.raw.startsWith('.')))
  return {
    root: source.root,
    patterns,
    exts,
    exclude,
    maxFiles,
    maxKb,
    maxPdfKb,
    allowHidden,
    catalog: isCatalogSource(raw),
    digest: isDigestSource(raw),
  }
}

function buildOwnership(sources) {
  const roots = []
  const names = new Map()
  const accept = new Map()
  for (const source of sources) {
    const raw = source.raw || source || {}
    const exts = (Array.isArray(raw.extensions) && raw.extensions.length ? raw.extensions : DEFAULT_EXTENSIONS)
      .map((ext) => String(ext).toLowerCase())
      .filter(Boolean)
    roots.push(source.root)
    names.set(source.root, source.name)
    accept.set(source.root, exts)
  }
  return { roots, names, accept }
}

/** 嵌套源归属：最长前缀、且该根接受这种扩展名（vindex.py:749-766）。 */
function ownerOf(absPath, info) {
  const low = absPath.toLowerCase()
  let owner = null
  let ownerLen = -1
  for (const root of info.roots) {
    const rl = root.toLowerCase()
    const prefix = rl.endsWith('\\') || rl.endsWith('/') ? rl : `${rl}\\`
    const matched = low === rl || low.startsWith(prefix) || low.startsWith(`${rl}/`)
    if (!matched) continue
    const exts = info.accept.get(root) || DEFAULT_EXTENSIONS
    if (!exts.some((ext) => low.endsWith(ext))) continue
    if (rl.length > ownerLen) {
      ownerLen = rl.length
      owner = info.names.get(root)
    }
  }
  return owner
}

function isDocPath(low) {
  return DOC_EXTENSIONS.some((ext) => low.endsWith(ext))
}

function compareCandidate(a, b) {
  if (a.depth !== b.depth) return a.depth - b.depth
  if (a.docFirst !== b.docFirst) return a.docFirst - b.docFirst
  if (a.relLower < b.relLower) return -1
  if (a.relLower > b.relLower) return 1
  if (a.path < b.path) return -1
  if (a.path > b.path) return 1
  return 0
}

/** 把某个源收集到的原始文件按引擎规则过滤、排序、截断，并写进全局 seen。 */
function finaliseSourceFiles(source, rules, info, rawFiles, seen) {
  const candidates = []
  for (const file of rawFiles) {
    const low = file.path.toLowerCase()
    if (!rules.exts.some((ext) => low.endsWith(ext))) continue
    const dirs = file.rel.split('/').slice(0, -1)
    if (dirs.some((segment) => rules.exclude.has(segment.toLowerCase()))) continue
    let st
    try {
      st = statSync(file.path)
    } catch {
      continue
    }
    if (!st.isFile()) continue
    const size = Number(st.size) || 0
    if (size > rules.maxKb * 1024) {
      if (!(low.endsWith('.pdf') && size <= rules.maxPdfKb * 1024)) continue
    }
    const abs = file.path
    if (seen.has(abs)) continue
    const owner = ownerOf(abs, info)
    if (owner !== null && owner !== source.name) continue
    candidates.push({
      depth: dirs.length,
      docFirst: isDocPath(low) ? 0 : 1,
      relLower: file.rel.toLowerCase(),
      path: abs,
      size,
      mtimeMs: Number(st.mtimeMs) || 0,
    })
  }
  candidates.sort(compareCandidate)
  const out = []
  for (const candidate of candidates) {
    if (out.length >= rules.maxFiles) break
    seen.add(candidate.path)
    out.push({ path: candidate.path, rel: candidate.relLower, size: candidate.size, mtimeMs: candidate.mtimeMs })
  }
  return out
}

/** 异步版 finalise（F2）：过滤顺序与同步版一致，只把 stat 分摊到多个事件循环切片里。 */
async function finaliseSourceFilesAsync(source, rules, info, rawFiles, seen, maybeYield) {
  const candidates = []
  let visited = 0
  for (const file of rawFiles) {
    if (++visited % 128 === 0) await maybeYield()
    const low = file.path.toLowerCase()
    if (!rules.exts.some((ext) => low.endsWith(ext))) continue
    const dirs = file.rel.split('/').slice(0, -1)
    if (dirs.some((segment) => rules.exclude.has(segment.toLowerCase()))) continue
    let st
    try {
      st = await stat(file.path)
    } catch {
      continue
    }
    if (!st.isFile()) continue
    const size = Number(st.size) || 0
    if (size > rules.maxKb * 1024) {
      if (!(low.endsWith('.pdf') && size <= rules.maxPdfKb * 1024)) continue
    }
    const abs = file.path
    if (seen.has(abs)) continue
    const owner = ownerOf(abs, info)
    if (owner !== null && owner !== source.name) continue
    candidates.push({
      depth: dirs.length,
      docFirst: isDocPath(low) ? 0 : 1,
      relLower: file.rel.toLowerCase(),
      path: abs,
      size,
      mtimeMs: Number(st.mtimeMs) || 0,
    })
    if (candidates.length % 24 === 0) await maybeYield()
  }
  candidates.sort(compareCandidate)
  const out = []
  for (const candidate of candidates) {
    if (out.length >= rules.maxFiles) break
    seen.add(candidate.path)
    out.push({ path: candidate.path, rel: candidate.relLower, size: candidate.size, mtimeMs: candidate.mtimeMs })
  }
  return out
}

function collectGlobSync(dirAbs, dirRel, index, segments, rules, out, visited) {
  const segment = segments[index]
  if (!segment) return
  if (segment.globstar) {
    collectGlobSync(dirAbs, dirRel, index + 1, segments, rules, out, visited)
    let entries
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const name = entry.name
      const abs = join(dirAbs, name)
      let isDir = entry.isDirectory()
      let real = ''
      if (entry.isSymbolicLink()) {
        real = realpathSafe(abs)
        if (!real || visited.has(real)) continue
        try {
          isDir = statSync(abs).isDirectory()
        } catch {
          isDir = false
        }
      }
      if (!isDir) continue
      if (name.startsWith('.')) continue
      if (rules.exclude.has(name.toLowerCase())) continue
      if (real) visited.add(real)
      collectGlobSync(abs, dirRel ? `${dirRel}/${name}` : name, index, segments, rules, out, visited)
    }
    return
  }
  const isLast = index === segments.length - 1
  let entries
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const name = entry.name
    if (!segmentMatch(segment, name)) continue
    const abs = join(dirAbs, name)
    const rel = dirRel ? `${dirRel}/${name}` : name
    if (isLast) {
      let isFile = entry.isFile()
      if (!isFile && entry.isSymbolicLink()) {
        try {
          isFile = statSync(abs).isFile()
        } catch {
          isFile = false
        }
      }
      if (isFile) out.push({ path: abs, rel })
      continue
    }
    let isDir = entry.isDirectory()
    let real = ''
    if (entry.isSymbolicLink()) {
      real = realpathSafe(abs)
      if (!real || visited.has(real)) continue
      try {
        isDir = statSync(abs).isDirectory()
      } catch {
        isDir = false
      }
    }
    if (!isDir) continue
    if (rules.exclude.has(name.toLowerCase())) continue
    if (real) visited.add(real)
    collectGlobSync(abs, rel, index + 1, segments, rules, out, visited)
  }
}

/**
 * 同步枚举全部源（测试 / 兼容入口用；调度器本身走异步分片版本）。
 * 返回 { bySrc: Map<name, files|null>, unknown, catalog }。
 */
export function scanSourcesSync(sources, config = {}) {
  const info = buildOwnership(sources)
  const bySrc = new Map()
  const unknown = []
  const catalog = []
  const seen = new Set()
  for (const source of sources) {
    const rules = sourceRules(source, config)
    if (!rules) {
      unknown.push(source.name)
      bySrc.set(source.name, null)
      continue
    }
    if (rules.catalog) {
      catalog.push(source.name)
      bySrc.set(source.name, null)
      continue
    }
    const rawFiles = []
    for (const segments of rules.patterns) {
      collectGlobSync(rules.root, '', 0, segments, rules, rawFiles, new Set())
    }
    bySrc.set(source.name, finaliseSourceFiles(source, rules, info, rawFiles, seen))
  }
  return { bySrc, unknown, catalog }
}

/** 兼容旧导出：单源同步枚举（嵌套归属只按这个源自己的 root 算）。 */
export function listSourceFiles(source, config = {}) {
  const scan = scanSourcesSync([source], config)
  return scan.bySrc.get(source.name) || []
}

/**
 * S2-10 空增量预筛用的「目录卡指纹」。
 *
 * 与 vindex.py:_card_scan 同口径（globs / extensions / exclude_dirs，不截 max_files），
 * 但不读文件头：只数文件个数和最新 mtime——这两项正好是引擎写进 stats.by_src 的
 * catalog_files / catalog_last_activity。返回 Map<name, {count, indexable, maxMtimeMs}>。
 */
export function catalogFingerprints(sources, config = {}) {
  const out = new Map()
  for (const source of sources) {
    const rules = sourceRules(source, config)
    if (!rules || !rules.catalog) continue
    const seen = new Set()
    let count = 0
    let indexable = 0
    let maxMtimeMs = 0
    for (const segments of rules.patterns) {
      const rawFiles = []
      collectGlobSync(rules.root, '', 0, segments, rules, rawFiles, new Set())
      for (const file of rawFiles) {
        const abs = file.path
        if (seen.has(abs)) continue
        const low = abs.toLowerCase()
        if (!rules.exts.some((ext) => low.endsWith(ext))) continue
        const dirs = file.rel.split('/').slice(0, -1)
        if (dirs.some((segment) => rules.exclude.has(segment.toLowerCase()))) continue
        let st
        try {
          st = statSync(abs)
        } catch {
          continue
        }
        if (!st.isFile()) continue
        seen.add(abs)
        count += 1
        const size = Number(st.size) || 0
        const oversize = size > rules.maxKb * 1024 && !(low.endsWith('.pdf') && size <= rules.maxPdfKb * 1024)
        if (!oversize) indexable += 1
        const mtime = Number(st.mtimeMs) || 0
        if (mtime > maxMtimeMs) maxMtimeMs = mtime
      }
    }
    out.set(source.name, { count, indexable, maxMtimeMs })
  }
  return out
}

async function collectGlobAsync(dirAbs, dirRel, index, segments, rules, out, visited, maybeYield) {
  const segment = segments[index]
  if (!segment) return
  await maybeYield()
  if (segment.globstar) {
    await collectGlobAsync(dirAbs, dirRel, index + 1, segments, rules, out, visited, maybeYield)
    let entries
    try {
      entries = await readdir(dirAbs, { withFileTypes: true })
    } catch {
      return
    }
    let scanned = 0
    for (const entry of entries) {
      if (++scanned % 64 === 0) await maybeYield()
      const name = entry.name
      const abs = join(dirAbs, name)
      let isDir = entry.isDirectory()
      let real = ''
      if (entry.isSymbolicLink()) {
        real = realpathSafe(abs)
        if (!real || visited.has(real)) continue
        try {
          isDir = statSync(abs).isDirectory()
        } catch {
          isDir = false
        }
      }
      if (!isDir) continue
      if (name.startsWith('.')) continue
      if (rules.exclude.has(name.toLowerCase())) continue
      if (real) visited.add(real)
      await collectGlobAsync(abs, dirRel ? `${dirRel}/${name}` : name, index, segments, rules, out, visited, maybeYield)
    }
    return
  }
  const isLast = index === segments.length - 1
  let entries
  try {
    entries = await readdir(dirAbs, { withFileTypes: true })
  } catch {
    return
  }
  let scanned = 0
  for (const entry of entries) {
    if (++scanned % 64 === 0) await maybeYield()
    const name = entry.name
    if (!segmentMatch(segment, name)) continue
    const abs = join(dirAbs, name)
    const rel = dirRel ? `${dirRel}/${name}` : name
    if (isLast) {
      let isFile = entry.isFile()
      if (!isFile && entry.isSymbolicLink()) {
        try {
          isFile = statSync(abs).isFile()
        } catch {
          isFile = false
        }
      }
      if (isFile) out.push({ path: abs, rel })
      continue
    }
    let isDir = entry.isDirectory()
    let real = ''
    if (entry.isSymbolicLink()) {
      real = realpathSafe(abs)
      if (!real || visited.has(real)) continue
      try {
        isDir = statSync(abs).isDirectory()
      } catch {
        isDir = false
      }
    }
    if (!isDir) continue
    if (rules.exclude.has(name.toLowerCase())) continue
    if (real) visited.add(real)
    await collectGlobAsync(abs, rel, index + 1, segments, rules, out, visited, maybeYield)
  }
}

/**
 * 异步分片枚举（F2）：每个源按同一套引擎规则枚举；每做 ≤SCAN_SLICE_MS 的工作就
 * await 一次 setImmediate，把事件循环还回去，避免启动/定时判定卡住宿主。
 */
export async function scanSourcesAsync(sources, config = {}, { sliceMs = SCAN_SLICE_MS } = {}) {
  const info = buildOwnership(sources)
  const bySrc = new Map()
  const unknown = []
  const catalog = []
  const seen = new Set()
  let sliceStartedAt = Date.now()
  const maybeYield = async () => {
    if (Date.now() - sliceStartedAt < sliceMs) return
    await new Promise((resolvePromise) => setImmediate(resolvePromise))
    sliceStartedAt = Date.now()
  }
  for (const source of sources) {
    const rules = sourceRules(source, config)
    if (!rules) {
      unknown.push(source.name)
      bySrc.set(source.name, null)
      continue
    }
    if (rules.catalog) {
      catalog.push(source.name)
      bySrc.set(source.name, null)
      continue
    }
    const rawFiles = []
    for (const segments of rules.patterns) {
      await collectGlobAsync(rules.root, '', 0, segments, rules, rawFiles, new Set(), maybeYield)
    }
    bySrc.set(source.name, await finaliseSourceFilesAsync(source, rules, info, rawFiles, seen, maybeYield))
    await maybeYield()
  }
  // S2-10：目录卡指纹（catalog 源很少，主线程算也够快；这条是 worker 不可用时的回退路径）
  let catalogPrints = new Map()
  try {
    catalogPrints = catalogFingerprints(sources, config)
  } catch {
    catalogPrints = new Map()
  }
  return { bySrc, unknown, catalog, catalogPrints }
}

/** worker 线程里执行的枚举代码（CJS eval，动态 import 本模块后跑同步枚举）。 */
const SCAN_WORKER_CODE = `
const { parentPort, workerData } = require('node:worker_threads')
import(workerData.moduleUrl).then((mod) => {
  try {
    const scan = mod.scanSourcesSync(workerData.sources, workerData.config)
    const bySrc = {}
    for (const [name, files] of scan.bySrc) bySrc[name] = files === null ? null : files
    const catalogPrints = {}
    for (const [name, print] of mod.catalogFingerprints(workerData.sources, workerData.config)) {
      catalogPrints[name] = print
    }
    parentPort.postMessage({ ok: true, bySrc, unknown: scan.unknown || [], catalog: scan.catalog || [], catalogPrints })
  } catch (error) {
    parentPort.postMessage({ ok: false, error: String((error && error.stack) || error) })
  }
}).catch((error) => {
  parentPort.postMessage({ ok: false, error: String((error && error.stack) || error) })
})
`

/**
 * F2 的最终形态：把整段磁盘枚举搬进 worker 线程，主线程一次都不碰文件系统。
 * 同步枚举在 worker 里更快；主线程只等一条消息，阻塞≈0。
 */
/** 在飞枚举 worker：stop()、看门狗超时、测试清理时都要能强制收掉，否则 MessagePort 会一直吊着。 */
const inflightScans = new Set()

/** 强制收掉所有在飞枚举 worker（守护进程停止 / 估算超时）。返回收掉的数量。 */
export function terminateInflightScans(reason = '已终止') {
  const entries = Array.from(inflightScans)
  inflightScans.clear()
  for (const entry of entries) {
    try {
      entry.worker.terminate().catch(() => {})
    } catch {
      // terminate 失败也没别的办法了，下面照常 reject
    }
    try {
      entry.abort(new Error(reason))
    } catch {
      // 已经 settle 过
    }
  }
  return entries.length
}

export function scanSourcesInWorker(sources, config = {}, { timeoutMs = SCAN_TIMEOUT_MS } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    let worker
    try {
      worker = new Worker(SCAN_WORKER_CODE, {
        eval: true,
        workerData: { moduleUrl: new URL('./supervisor.js', import.meta.url).href, sources, config },
      })
    } catch (error) {
      rejectPromise(error)
      return
    }
    let settled = false
    let timer = null
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      inflightScans.delete(entry)
      worker.terminate().catch(() => {})
      fn(value)
    }
    const entry = { worker, abort: (error) => finish(rejectPromise, error) }
    inflightScans.add(entry)
    const limitMs = Number(timeoutMs)
    if (Number.isFinite(limitMs) && limitMs > 0) {
      timer = setTimeout(() => {
        finish(rejectPromise, new Error(`枚举 worker 超时（${Math.max(1, Math.round(limitMs / 1000))}s），已终止本轮扫描`))
      }, Math.max(50, limitMs))
      // C2（task-19）：worker 看门狗 timer 统一「不 unref」，与 withWatchdog 一致。
      // 它必须能兜住进程退出前的挂死；正常路径在 finish() 里 clearTimeout，不会拖住事件循环。
    }
    worker.once('message', (message) => {
      if (!message || !message.ok) {
        finish(rejectPromise, new Error((message && message.error) || '枚举 worker 失败'))
        return
      }
      const bySrc = new Map()
      for (const [name, files] of Object.entries(message.bySrc || {})) bySrc.set(name, files)
      const catalogPrints = new Map()
      for (const [name, print] of Object.entries(message.catalogPrints || {})) catalogPrints.set(name, print)
      finish(resolvePromise, { bySrc, unknown: message.unknown || [], catalog: message.catalog || [], catalogPrints })
    })
    worker.once('error', (error) => finish(rejectPromise, error))
    worker.once('exit', (code) => {
      if (!settled) finish(rejectPromise, new Error(`枚举 worker 提前退出（code ${code}）`))
    })
  })
}

/**
 * 用「已经枚举好的文件清单」估算待算块数（纯计算，不碰文件系统）。
 * listFiles 注入模式（旧测试）与全局枚举模式都汇总到这里。
 */
export function estimateFromFiles({
  sources = [],
  manifest = null,
  stats = {},
  filesBySource = null,
  unknown = [],
  catalog = [],
  freshInstall = false,
} = {}) {
  const bySrc = manifest?.bySrc instanceof Map ? manifest.bySrc : new Map()
  const byPath = manifest?.byPath instanceof Map ? manifest.byPath : new Map()
  const byPathLower = manifest?.byPathLower instanceof Map ? manifest.byPathLower : new Map()
  const statsBySrc = stats?.by_src && typeof stats.by_src === 'object' ? stats.by_src : {}
  const globalFiles = Number(stats?.files) || 0
  const globalChunks = Number(stats?.chunks) || 0
  const globalAvg = globalFiles > 0 && globalChunks > 0 ? globalChunks / globalFiles : DEFAULT_AVG_CHUNKS_PER_FILE
  const catalogSet = new Set(catalog)
  const unknownSet = new Set(unknown)
  // S2-6：digest 源每文件只出 1 块文件卡，估算按「文件数」而不是平均块数。
  const digestSet = new Set(
    sources.filter((source) => isDigestSource(source.raw || source)).map((source) => source.name),
  )
  // A（task-19）：引擎逐源 `--only` 跑时会把其它源的 catalog 字段抹掉（另一路 agent 在引擎侧修），
  // 这里必须有兜底，否则已建成的目录卡会被判成「未建成」→ pendingIndex 永远显示 10 块。
  const catalogSourcesAll = new Set(
    Array.isArray(stats?.catalog_sources)
      ? stats.catalog_sources.map((item) => (typeof item === 'string' ? item : String(item?.name || ''))).filter(Boolean)
      : stats?.catalog_sources && typeof stats.catalog_sources === 'object'
        ? Object.keys(stats.catalog_sources)
        : [],
  )
  const rows = []
  let total = 0
  for (const source of sources) {
    const built = bySrc.get(source.name)
    const statRow = statsBySrc[source.name] || {}
    const avgFiles = Number(statRow.files) || 0
    const avgChunks = Number(statRow.chunks) || 0
    const avg = avgFiles > 0 && avgChunks > 0
      ? avgChunks / avgFiles
      : built && built.files > 0 && built.chunks > 0
        ? built.chunks / built.files
        : globalAvg
    if (catalogSet.has(source.name)) {
      // F1：catalog 源的正文不进索引，只有一张 1..5 块的目录卡，而且引擎只在 --only
      // 点名它时才重建（vindex.py 的 cat_sources）。所以这里必须把它当「可调度源」：
      // 未建成 → 估 1..5 块（默认 5，绝不当几千块）；已建成 → 0（启动档顺手刷新 1 块）。
      const catalogBuilt =
        Number(statRow.catalog_chunks) > 0
        || String(statRow.mode) === 'catalog'
        || catalogSourcesAll.has(source.name)
        // 目录卡也会计入 files：引擎别名/旧 stats 只剩 files 时也能判定已建成
        || Number(statRow.files) > 0
      const catalogChunks = catalogBuilt ? 0 : CATALOG_CHUNKS_ESTIMATE
      total += catalogChunks
      rows.push({
        name: source.name,
        label: source.label,
        chunks: catalogChunks,
        newFiles: 0,
        changedFiles: 0,
        deletedFiles: 0,
        catalog: true,
        catalogBuilt,
        catalogChunks: Number(statRow.catalog_chunks) || 0,
        lastMtimeMs: activityMs(statRow.catalog_last_activity, statRow.card_last_activity),
      })
      continue
    }
    const files = filesBySource && typeof filesBySource.get === 'function' ? filesBySource.get(source.name) : null
    if (digestSet.has(source.name)) {
      // S2-6：digest 源与普通源同构（manifest/meta 在就算建成），只是「每文件 1 块」。
      // 已建成的 digest 源只算新文件 + 改动文件（各 1 块），删除文件不计块但要跑一次清理。
      const digestBuilt = digestBuiltOf(statRow) || Boolean(built && Number(built.files) > 0)
      const lastMtimeMs = Number(built?.lastMtimeMs) || activityMs(statRow.catalog_last_activity, statRow.card_last_activity)
      if (unknownSet.has(source.name) || !Array.isArray(files)) {
        rows.push({
          name: source.name,
          label: source.label,
          chunks: 0,
          newFiles: 0,
          changedFiles: 0,
          deletedFiles: 0,
          unknown: true,
          digest: true,
          digestBuilt,
          digestFiles: 0,
          digestChunks: Number(statRow.digest_chunks) || Number(built?.chunks) || 0,
          lastMtimeMs,
        })
        continue
      }
      let chunks = 0
      let newFiles = 0
      let changedFiles = 0
      const seen = new Set()
      for (const file of files) {
        const abs = String(file?.path || '')
        if (!abs) continue
        seen.add(abs.toLowerCase())
        const prev = byPath.get(abs) || byPathLower.get(abs.toLowerCase())
        if (!prev) {
          newFiles += 1
          chunks += 1
          continue
        }
        const prevMtimeMs = Number(prev.mtime_ns) / 1e6
        const sameSize = Number(prev.size) === Number(file.size)
        const sameMtime = Number.isFinite(prevMtimeMs) && Math.abs(prevMtimeMs - Number(file.mtimeMs || 0)) < 1
        if (sameSize && sameMtime) continue
        changedFiles += 1
        chunks += 1
      }
      let deletedFiles = 0
      for (const [path, entry] of byPath) {
        if (String(entry?.src || '') !== source.name) continue
        if (!seen.has(path.toLowerCase())) deletedFiles += 1
      }
      total += chunks
      rows.push({
        name: source.name,
        label: source.label,
        chunks,
        newFiles,
        changedFiles,
        deletedFiles,
        unknown: false,
        digest: true,
        digestBuilt,
        digestFiles: files.length,
        digestChunks: Number(statRow.digest_chunks) || Number(built?.chunks) || 0,
        lastMtimeMs,
      })
      continue
    }
    if (unknownSet.has(source.name) || !Array.isArray(files)) {
      rows.push({
        name: source.name,
        label: source.label,
        chunks: 0,
        newFiles: 0,
        changedFiles: 0,
        deletedFiles: 0,
        unknown: true,
        lastMtimeMs: Number(built?.lastMtimeMs) || activityMs(statRow.catalog_last_activity, statRow.card_last_activity),
      })
      continue
    }
    let chunks = 0
    let newFiles = 0
    let changedFiles = 0
    const seen = new Set()
    for (const file of files) {
      const abs = String(file?.path || '')
      if (!abs) continue
      seen.add(abs.toLowerCase())
      const prev = byPath.get(abs) || byPathLower.get(abs.toLowerCase())
      if (!prev) {
        newFiles += 1
        chunks += avg
        continue
      }
      const prevMtimeMs = Number(prev.mtime_ns) / 1e6
      const sameSize = Number(prev.size) === Number(file.size)
      // mtime_ns 经过 JSON 双精度会掉几十纳秒，比较时给 1ms 容差即可
      const sameMtime = Number.isFinite(prevMtimeMs) && Math.abs(prevMtimeMs - Number(file.mtimeMs || 0)) < 1
      if (sameSize && sameMtime) continue
      changedFiles += 1
      const hashes = Array.isArray(prev.hashes) ? prev.hashes.length : 0
      chunks += hashes > 0 ? hashes : avg
    }
    let deletedFiles = 0
    for (const [path, entry] of byPath) {
      if (String(entry?.src || '') !== source.name) continue
      if (!seen.has(path.toLowerCase())) deletedFiles += 1
    }
    const rounded = Math.ceil(chunks)
    total += rounded
    rows.push({
      name: source.name,
      label: source.label,
      chunks: rounded,
      newFiles,
      changedFiles,
      deletedFiles,
      unknown: false,
      lastMtimeMs: Number(built?.lastMtimeMs) || 0,
    })
  }
  return { chunks: total, sources: rows, unknown: Array.from(unknownSet), catalog: Array.from(catalogSet), freshInstall: Boolean(freshInstall) }
}

/**
 * 估算「现在跑一次要新算多少块」：
 *  - 新文件按该源历史平均块数/文件估；
 *  - 改动过的文件按它上次的块数估（内容变了要重切重算）；
 *  - 删除的文件不计块数，但记在 deletedFiles 里（要跑一次该源才能把旧块摘掉）。
 * listFiles 可注入（测试用）；默认走与引擎同口径的全局枚举。
 */
export function estimatePendingChunks({
  sources = [],
  manifest = null,
  stats = {},
  listFiles = listSourceFiles,
  config = {},
  freshInstall = false,
} = {}) {
  let filesBySource = new Map()
  let unknown = []
  let catalog = []
  if (listFiles === listSourceFiles) {
    const scan = scanSourcesSync(sources, config)
    filesBySource = scan.bySrc
    unknown = scan.unknown
    catalog = scan.catalog
  } else {
    for (const source of sources) {
      let files = null
      try {
        files = listFiles(source, config)
      } catch {
        files = null
      }
      if (Array.isArray(files)) filesBySource.set(source.name, files)
      else unknown.push(source.name)
    }
  }
  return estimateFromFiles({ sources, manifest, stats, filesBySource, unknown, catalog, freshInstall })
}

/**
 * 启动/定时自动索引的判定（纯函数，不碰 IO；manifest/stats/estimate 都由调用方准备好）。
 *
 * 判定顺序：
 *  1) index.auto === false，或（启动档）index.on_startup === false → skip；
 *  2) 全新安装（manifest 完全不存在）：估算块数 ≤ auto_max_chunks → run（首次建库）；
 *     超过上限 → hint（F20）；
 *  3) 「已建成源」= manifest 里有该源且 hashes 总块数 > 0；
 *  4) index.startup_recent_days > 0 → 只留最近 N 天内有文件的已建成源；
 *  5) 一个已建成源都没有 → idle；
 *  6) 已建成源都有变化才跑：本次要算的块数 = Σ（有变化源的块数）；预计超过
 *     index.auto_max_chunks（0=不限）→ hint（整批不跑，设置页显示待索引量）；
 *  7) 估算不了（glob 语法不支持）就不自动跑 → hint；
 *  8) 全部没变化 → idle；否则 run（只跑这些源，源名交给 runIndex 的 only）。
 *
 * pending 无论哪种 mode 都会带回：它是「手动点一下要处理多少」的总量
 * （含未建成源），供设置页显示「待索引 N 块 · 点此开始」。
 */
export function planStartup({
  config = {},
  sources = [],
  manifest = null,
  stats = {},
  listFiles = listSourceFiles,
  now = Date.now(),
  scope = 'startup',
  estimate = null,
} = {}) {
  const index = config?.index || {}
  // S2-7：上限先算出来，skip / idle / hint / run 每个分支都把 (estimated, limit) 带回去，
  // status().lastPlan 里就能直接看到「这次估算多少块、上限多少、最后怎么定的」。
  const rawLimit = index.auto_max_chunks
  const limit = rawLimit == null ? DEFAULT_AUTO_MAX_CHUNKS : Number(rawLimit)
  const limited = Number.isFinite(limit) && limit > 0
  const limitOut = limited ? limit : null
  if (index.auto === false || (scope === 'startup' && index.on_startup === false)) {
    return { mode: 'skip', estimated: null, limit: limitOut, reason: index.auto === false ? '自动增量索引已关闭' : '启动时索引已关闭', sources: [], pending: null }
  }
  const info = manifest && manifest.bySrc instanceof Map ? manifest : { bySrc: new Map(), byPath: new Map(), byPathLower: new Map() }
  const pendingEstimate = estimate || estimatePendingChunks({ sources, manifest: info, stats, listFiles, config })
  const statsBySrc = stats && typeof stats.by_src === 'object' && stats.by_src ? stats.by_src : {}
  // F6：源「最近活动」= manifest 里该源文件 mtime 的最大值，和引擎目录卡/卡片活动时间取 max。
  const lastActivityOf = (name) => {
    const row = info.bySrc.get(name)
    const statRow = statsBySrc[name] || {}
    return Math.max(
      Number(row?.lastMtimeMs) || 0,
      activityMs(statRow.catalog_last_activity, statRow.card_last_activity),
    )
  }
  // F1：catalog 源也要进 pending（未建成的目录卡要算 1..5 块），否则用户永远看不到它待建。
  const pendingRows = pendingEstimate.sources.filter((row) => row.chunks > 0 || row.deletedFiles > 0)
  const pending = pendingRows.length || pendingEstimate.unknown.length
    ? {
        chunks: pendingEstimate.chunks,
        estimated: true,
        unknown: pendingEstimate.unknown.slice(),
        sources: pendingRows.map((row) => ({
          name: row.name,
          label: row.label,
          chunks: row.chunks,
          newFiles: row.newFiles,
          changedFiles: row.changedFiles,
          deletedFiles: row.deletedFiles,
          catalog: row.catalog === true,
          digest: row.digest === true,
          digestFiles: row.digest === true ? row.digestFiles : undefined,
        })),
      }
    : null
  // F1：catalog 源不再被排除——它是引擎里唯一「只靠 --only 点名才建」的源，排除掉就永远不建。
  const buildable = sources.slice()

  // F20：manifest 完全不存在 = 全新安装（不是「有 manifest 但某个大源还没建成」）
  if (pendingEstimate.freshInstall && buildable.length) {
    const total = pendingEstimate.chunks
    if (limited && total > limit) {
      return { mode: 'hint', estimated: total, limit: limitOut, reason: `全新安装：预计要算 ${total} 块，超过自动上限 ${limit}`, sources: [], pending }
    }
    return { mode: 'run', estimated: total, limit: limitOut, reason: `全新安装：首次建库（${buildable.length} 个源）`, sources: buildable.map((source) => source.name), pending }
  }

  const built = new Set()
  const digestNames = new Set(pendingEstimate.sources.filter((row) => row.digest === true).map((row) => row.name))
  for (const [name, row] of info.bySrc) if (Number(row?.chunks) > 0) built.add(name)
  // F1：目录卡不进 manifest（引擎只把它写进 meta/vectors），所以要看 stats.by_src 认「已建成」。
  // S2-6：digest 源同理——manifest 可能还没写（旧版本建的），但 stats 里有 digest_files/digest_chunks 也算建成。
  for (const source of buildable) {
    const statRow = statsBySrc[source.name] || {}
    if (Number(statRow.catalog_chunks) > 0 || String(statRow.mode) === 'catalog') built.add(source.name)
    if (digestNames.has(source.name) && digestBuiltOf(statRow)) built.add(source.name)
  }
  const recentDays = Number(index.startup_recent_days)
  const cutoff = Number.isFinite(recentDays) && recentDays > 0 ? now - recentDays * DAY_MS : 0
  const catalogNames = new Set(pendingEstimate.catalog)
  const eligible = buildable.filter((source) => {
    if (!built.has(source.name)) {
      // F1：未建成的 catalog 源很便宜（1..5 块目录卡），允许自动首建；普通大源仍不首建（F20）。
      // S2-6：digest 源每个文件 1 块、又被 max_files 封顶（默认 200），同属「便宜」一侧，允许自动首建。
      return catalogNames.has(source.name) || digestNames.has(source.name)
    }
    if (!cutoff) return true
    // F6：双信号取 max（manifest mtime + 目录卡活动日期），只看 manifest 会漏掉冷源。
    return lastActivityOf(source.name) >= cutoff
  })
  if (!eligible.length) {
    const reason = cutoff
      ? `最近 ${Math.round(recentDays)} 天没有已建成的源有变动`
      : '没有已建成的源（未建成的源不自动首建）'
    return { mode: 'idle', estimated: 0, limit: limitOut, reason, sources: [], pending }
  }
  const eligibleNames = new Set(eligible.map((source) => source.name))
  const eligibleRows = pendingEstimate.sources.filter((row) => eligibleNames.has(row.name))
  const unknownEligible = eligibleRows.filter((row) => row.unknown).map((row) => row.name)
  if (unknownEligible.length) {
    return { mode: 'hint', estimated: pending ? pending.chunks : null, limit: limitOut, reason: `无法估算待索引块数（${unknownEligible.join('、')}），改为手动开始`, sources: [], pending }
  }
  const work = eligibleRows.filter(
    (row) => row.chunks > 0 || row.deletedFiles > 0 || (row.catalog === true && row.catalogBuilt === true),
  )
  if (!work.length) {
    return { mode: 'idle', estimated: 0, limit: limitOut, reason: '已建成的源都没有变化', sources: [], pending }
  }
  // 目录卡刷新按 1 块计（卡片没变时 hash 复用，实际几乎不花时间）；删除文件不计新块。
  const workCost = (row) => (row.chunks > 0 ? row.chunks : row.deletedFiles > 0 ? 0 : CATALOG_REFRESH_CHUNKS)
  const autoChunks = work.reduce((sum, row) => sum + workCost(row), 0)
  // S2-6：digest 源的 chunks 就是「待处理文件数」（每文件 1 块），文案里按文件数标注。
  const digestNoteOf = (rows) => {
    const digestRows = rows.filter((row) => row.digest === true)
    if (!digestRows.length) return ''
    const parts = digestRows.map((row) => `${row.label} (digest ${row.chunks} 文件)`)
    return `；其中 digest 源：${parts.join('、')}`
  }
  // S2-7：启动/定时档的体量闸门——预估这次要算的块数超过 index.auto_max_chunks 就只提示、
  // 不自动跑（实测一次重启可能静默烧 20 分钟）。手动「立即增量索引」走 startIndexTask，不受这个上限约束。
  if (limited && autoChunks > limit) {
    const when = scope === 'startup' ? '启动增量预计' : '定时增量预计'
    return {
      mode: 'hint',
      estimated: autoChunks,
      limit: limitOut,
      reason: `${when} ${autoChunks} 块 > 上限 ${limit}，等你点「立即增量索引」开始${digestNoteOf(work)}`,
      sources: [],
      pending,
    }
  }
  const catalogCount = work.filter((row) => row.catalog === true).length
  const reason = catalogCount
    ? `逐源增量 ${work.length} 个已建成源（含 ${catalogCount} 个目录卡）${digestNoteOf(work)}`
    : `逐源增量 ${work.length} 个已建成源${digestNoteOf(work)}`
  return { mode: 'run', estimated: autoChunks, limit: limitOut, reason, sources: work.map((row) => row.name), pending }
}

function statsLine(stats) {
  const files = Number(stats?.files) || 0
  const chunks = Number(stats?.chunks) || 0
  const fresh = Number(stats?.new) || 0
  const reused = Number(stats?.reused) || 0
  const seconds = Number(stats?.seconds)
  return `${files} 个文件 / ${chunks} 块（新增 ${fresh} / 复用 ${reused}）${Number.isFinite(seconds) ? ` ${seconds}s` : ''}`
}

/** S2-7：当前配置的自动上限（null = 不限）。 */
function autoChunkLimit(config) {
  const raw = config?.index?.auto_max_chunks
  const limit = raw == null ? DEFAULT_AUTO_MAX_CHUNKS : Number(raw)
  return Number.isFinite(limit) && limit > 0 ? limit : null
}

/**
 * S2-7：可观测性——把「这次估算多少块、上限多少、准备怎么走、为什么」统一记进 lastPlan，
 * 设置页读 supervisor.status().lastPlan 就能看到启动档到底做了什么决定。
 */
function planRecord(plan, { extra = {} } = {}) {
  return {
    at: new Date().toISOString(),
    mode: plan.mode,
    decision: plan.mode,
    // S2-8：scope 区分「谁触发的这次判定」——startup | timer | project | manual，
    // 事故取证时一眼能看出这趟是重启、定时、打开项目还是人手点的。
    scope: extra.scope || plan.scope || null,
    estimated: plan.estimated ?? null,
    limit: plan.limit ?? null,
    reason: plan.reason,
    sources: Array.isArray(plan.sources) ? plan.sources.slice() : [],
    ...extra,
  }
}

/**
 * B（task-19）：逐源跑时整单 totals 含别的源（`--only` 会保留其它源的块），
 * 所以「完成」行必须取 `by_src[本源]`；拿不到就退化为「本来源本轮新算 N 块」。
 */
function sourceStatsLine(stats, sourceName, needTotal) {
  const own = stats?.by_src && typeof stats.by_src === 'object' ? stats.by_src[sourceName] : null
  const files = Number(own?.files)
  const chunks = Number(own?.chunks)
  if (Number.isFinite(files) && Number.isFinite(chunks)) return `${files} 个文件 / ${chunks} 块`
  const fresh = Number(stats?.new) || 0
  const reused = Number(stats?.reused) || 0
  const chunksThisRun = Number(needTotal) > 0 ? Number(needTotal) : fresh + reused
  return `本来源本轮新算 ${chunksThisRun} 块`
}

// ------------------------------------------------------------------ 共享索引任务
// F1：POST /index、vmemory_index 工具、项目级索引路由、启动/定时档统一走这里，
// 保证「按钮」和「工具」走同一条逐源路径（单飞队列语义仍由 jobs.js 提供）。

const indexFinishListeners = new Set()
// S2-8：索引「决策」广播。手动入口（routes/tools）不经过 computePlan，但 status().lastPlan
// 要能区分 scope=manual；守护进程订阅后把它记下来，其它 scope（startup/timer/project）自己记。
const indexDecisionListeners = new Set()

export function onIndexDecision(listener) {
  if (typeof listener !== 'function') return () => {}
  indexDecisionListeners.add(listener)
  return () => indexDecisionListeners.delete(listener)
}

function fireIndexDecision(record) {
  for (const listener of indexDecisionListeners) {
    try {
      listener(record)
    } catch {
      // listeners must never break the job
    }
  }
}

/** 订阅「索引任务结束」（用于清空 pendingIndex、失效估算缓存）。返回取消函数。 */
export function onIndexFinished(listener) {
  if (typeof listener !== 'function') return () => {}
  indexFinishListeners.add(listener)
  return () => indexFinishListeners.delete(listener)
}

function fireIndexFinished(payload) {
  for (const listener of indexFinishListeners) {
    try {
      listener(payload)
    } catch {
      // listeners must never break the job
    }
  }
}

function indexSummaryLine(summary) {
  const skipped = Array.isArray(summary.skipped) ? summary.skipped.length : 0
  const suffix = skipped ? `，跳过 ${skipped} 个无变化源` : ''
  return `逐源索引完成：${summary.files} 个文件 / ${summary.chunks} 块（本次新增 ${summary.new} / 复用 ${summary.reused}${suffix}）`
}

// ------------------------------------------------------------------ S2-10 空增量预筛
// 逐源跑时，每个源都要付一次「起引擎进程」的固定开销（实测 7.4–7.8s/源，33 源约 4 分钟）。
// 索引几乎总是「大部分源零变化」，所以先只读 manifest/stats + 枚举磁盘，估算出每个源
// 待算块数为 0 就直接跳过、连子进程都不起。
//
// fail-open 是铁律：force、manifest 缺条目/为空、枚举失败或超时、估算不确定、digest 未建成、
// 目录卡指纹缺失——任何一种都照旧跑那个源。宁可慢，不可漏。

/** config.data_dir → <data_dir>/index（模块级：预筛在 startIndexTask 里，不在 createSupervisor 内）。 */
function indexDirOf(config) {
  const dir = String(config?.data_dir || '').trim()
  return dir ? join(dir, 'index') : ''
}

/** 毫秒 → 本地日期 "YYYY-MM-DD"（引擎 catalog_last_activity 的口径）。 */
function dateOf(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 本地「今天 0 点」的毫秒数。 */
function startOfToday() {
  const now = new Date()
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
}

/**
 * 估算每个源「能不能安全跳过」。返回 Map<name, {skip, reason, chunks, changed}> 或 null。
 * null / 缺项 / skip=false 一律按「照旧跑」处理（fail-open）。
 * @param {{ scanImpl?: Function|null, timeoutMs?: number }} options
 */
async function buildSkipPlan(config, sources, { scanImpl = null, timeoutMs = SCAN_TIMEOUT_MS } = {}) {
  try {
    const dir = indexDirOf(config)
    if (!dir) return null
    const manifestPath = join(dir, 'manifest.json')
    if (!fileExists(manifestPath)) return null // 全新安装 / 未建成 → 全部照旧跑
    const manifestRaw = readJsonFile(manifestPath)
    if (!manifestRaw || typeof manifestRaw !== 'object') return null
    const manifest = summariseManifest(manifestRaw)
    if (!manifest.bySrc.size) return null // manifest 是 {}（--only 被抹过）→ 不猜，全跑
    const stats = readJsonFile(join(dir, 'stats.json')) || {}
    const scanRun = typeof scanImpl === 'function' ? scanImpl(sources, config) : scanSourcesInWorker(sources, config)
    const scan = await withWatchdog(scanRun, timeoutMs, () => {
      terminateInflightScans('预筛超时')
    })
    if (!scan || !(scan.bySrc instanceof Map)) return null
    const estimate = estimateFromFiles({
      sources,
      manifest,
      stats,
      filesBySource: scan.bySrc,
      unknown: scan.unknown,
      catalog: scan.catalog,
      freshInstall: false,
    })
    if (!estimate || !Array.isArray(estimate.sources)) return null
    const catalogPrints = scan.catalogPrints instanceof Map ? scan.catalogPrints : new Map()
    const statRows = stats?.by_src && typeof stats.by_src === 'object' ? stats.by_src : {}
    const today = startOfToday()
    const plan = new Map()
    for (const row of estimate.sources) {
      const name = row?.name
      if (!name) continue
      const built = manifest.bySrc.get(name)
      // 不确定优先：任何一条都可能让「跳过」漏掉真实变化
      if (row.unknown) {
        plan.set(name, { skip: false, reason: '估算无法确定该源的文件清单' })
        continue
      }
      // catalog 源的「建成」不在 manifest 里（引擎只把目录卡写进 meta/vectors），先判它
      if (row.catalog) {
        const statRow = statRows[name] && typeof statRows[name] === 'object' ? statRows[name] : {}
        const print = catalogPrints.get(name)
        if (!row.catalogBuilt || !print) {
          plan.set(name, { skip: false, reason: '目录卡指纹缺失' })
          continue
        }
        const sameCount = Number(statRow.catalog_files) === Number(print.count)
        const lastDay = dateOf(Number(print.maxMtimeMs) || 0)
        const statDay = String(statRow.catalog_last_activity || '').trim()
        const sameDay = Boolean(lastDay) && lastDay === statDay
        // 今天还在动的目录不跳：引擎写的是「截止跑那一刻」的日期，今天改过就必然要重刷
        const olderThanToday = (Number(print.maxMtimeMs) || 0) < today
        const skip = Boolean(sameCount && sameDay && olderThanToday)
        plan.set(name, {
          skip,
          chunks: Number(statRow.catalog_chunks) || 0,
          catalogChunks: Number(statRow.catalog_chunks) || 0,
          reason: skip ? '目录卡无变化' : '目录卡有变化',
        })
        continue
      }
      if (!built || !(Number(built.files) > 0)) {
        plan.set(name, { skip: false, reason: 'manifest 里没有该源' })
        continue
      }
      if (row.digest && !row.digestBuilt) {
        plan.set(name, { skip: false, reason: 'digest 源尚未建成' })
        continue
      }
      const changed = Number(row.newFiles || 0) + Number(row.changedFiles || 0) + Number(row.deletedFiles || 0)
      const skip = changed === 0 && Number(built.chunks) > 0
      plan.set(name, { skip, chunks: Number(built.chunks) || 0, changed })
    }
    return plan
  } catch {
    return null // 估算器自己不争气 → 全跑
  }
}

/**
 * 粗粒度 ETA：只按「处理完的源数 × 平均每源耗时」外推，取整到分钟；样本不足就只说进行中。
 * 严禁秒级——引擎每源耗时波动很大（小源 1s、math0 425s），精确数字是假的。
 */
function etaText({ doneSources, totalSources, doneChunks = 0, knownChunks = 0, startedAt, now = Date.now() }) {
  const done = Number(doneSources) || 0
  const total = Number(totalSources) || 0
  if (done <= 0 || total <= 0 || done >= total) return ''
  const elapsed = Math.max(0, now - (Number(startedAt) || now))
  if (elapsed < 1000) return ''
  const dch = Number(doneChunks) || 0
  const kch = Number(knownChunks) || 0
  // 优先按「块/秒」外推（引擎速度主要由块数决定）；块数样本不够时才退回「按源数」。
  let remainMs = 0
  if (kch > 0 && dch > 0 && dch < kch) {
    remainMs = ((kch - dch) / (dch / elapsed)) || 0
  } else {
    remainMs = (elapsed / done) * (total - done)
  }
  const minutes = Math.max(1, Math.round(remainMs / 60000))
  return ` · 预计还需 ~${minutes} 分钟（粗略）`
}

/**
 * 统一入口：起一个 index 任务（单飞队列），内部按源逐个索引。
 * - per_source=false 或 force=true → 整体一次（不逐源）；force 不能逐源，见下方注释。
 * - files（S3b 展开②）→ 只重建这些文件/目录，必须整体一次，且与 force/only 互斥。
 * - S2-10：逐源前先做空增量预筛，零变化的源不起子进程；预筛失败一律照旧跑。
 * - 返回 { ok:true, job, done, mode } 或 { ok:false, error, job }（job 是撞车时正在跑的那个任务）。
 * - afterRun 在任务体内、返回结果前调用（给 routes 复用「索引后回收服务内存」）。
 * - 3.2.1：warmAfterIndex=true 时，在 afterRun 之后（仍在本任务内）对已运行的服务
 *   主动预热检索快照，避免索引换代后首查遇到 503；服务未运行/模型未就绪则跳过，
 *   预热失败也只记日志、不影响索引成功。测试可注入 warmAfterIndexImpl。
 */
function hasExplicitServicePort(config) {
  // readConfig() 会补默认 8479；它用不可枚举的 __explicitServicePort 记录“原文件是否显式写了端口”。
  // 有该标记时以标记为准（缺失端口 => false），手工构造且无标记的 config 才退回数值检查。
  if (config && Object.prototype.hasOwnProperty.call(config, '__explicitServicePort')) {
    return config.__explicitServicePort === true
  }
  const port = Number(config?.service?.port)
  return Number.isFinite(port) && port > 0
}

export async function warmAfterIndexSnapshot(config, { log = () => {}, signal = null, healthFn = health, warmFn = warmSnapshot } = {}) {
  // 安全闸：没有显式配置 service.port 时绝不探测（engine 默认 8479 是生产端口，
  // 测试夹具/缺省配置可能误连生产服务）；自动预热只对明确配置的服务生效。
  if (!hasExplicitServicePort(config)) return { ok: true, skipped: true, reason: 'no_explicit_port' }
  let current = null
  try {
    current = await healthFn(config)
  } catch {
    current = null
  }
  // 只对已经运行且模型就绪的服务预热；不在索引后拉起新服务（自动索引不应偷偷启动 2GB 模型）。
  if (!current || !current.embed) return { ok: true, skipped: true, reason: 'service_not_ready' }
  const snapTimeoutMs = Math.max(30000, Number(config?.service?.start_timeout_sec || 90) * 1000)
  try {
    const ready = await warmFn(config, { timeoutMs: snapTimeoutMs, signal })
    if (!ready.ok) {
      return { ok: false, error: ready.error || '检索快照预热失败', snapshot: ready.snapshot || null, launched: Boolean(ready.launched) }
    }
    if (ready.legacy) return { ok: true, legacy: true, skipped: true }
    log('检索快照已预热就绪：build_ms=' + (ready.snapshot?.last_build_ms ?? 0) + ' trigger=' + (ready.snapshot?.last_build_trigger || 'after_index'))
    return { ok: true, legacy: false, snapshot: ready.snapshot || null, launched: Boolean(ready.launched) }
  } catch (error) {
    if (signal?.aborted) return { ok: false, cancelled: true, error: '已取消' }
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export function startIndexTask(config, { force = false, only = null, files = null, label = null, buildIndexImpl = null, afterRun = null, warmAfterIndex = false, warmAfterIndexImpl = null, scope = 'manual', reason = null, scanImpl = null, heartbeatMs = HEARTBEAT_MS } = {}) {
  const indexCfg = config?.index || {}
  const fileList = Array.isArray(files) ? files.map((item) => String(item)).filter(Boolean) : files ? [String(files)] : []
  // 全量重建必须整体一次：逐源 --force 会把其它源的向量清掉（vindex.py 的 force 先清空旧索引）。
  // 按文件重建同理：逐源跑会变成整源重建，等于把「只重算几个文件」放大成整源，所以也走整体一次。
  const perSource = indexCfg.per_source !== false && force !== true && fileList.length === 0
  const wanted = Array.isArray(only) && only.length ? new Set(only.map((item) => String(item))) : null
  const all = collectSources(config)
  const matched = wanted ? all.filter((source) => wanted.has(source.name) || wanted.has(source.label)) : null
  // F3：only 一个都没命中就地报错（不启动 job、不打引擎）。否则引擎会抛「没有匹配的源」，
  // 在项目级入口上表现为整个任务 failed，用户只看到一条看不懂的引擎错误。
  if (wanted && !matched.length) {
    const available = all.map((source) => `${source.label}（${source.name}）`).join('、') || '无'
    return {
      ok: false,
      code: 'no_matching_source',
      error: `没有匹配的源：${Array.from(wanted).join('、')}（可用的源：${available}）`,
    }
  }
  const planned = perSource ? matched || all : null
  // 逐源跑时 only 只在单源循环里传；整体回退时把命中的源名传下去（别把 label 或未命中的名字传给引擎）。
  const effectiveOnly = matched ? matched.map((source) => source.name) : undefined
  const jobLabel = label || (fileList.length ? '按文件重建索引' : force ? '全量重建索引' : '增量索引')
  const started = startJob({
    kind: 'index',
    label: jobLabel,
    runner: async ({ log: jobLog, signal, job }) => {
      const build = typeof buildIndexImpl === 'function' ? buildIndexImpl : buildIndex
      try {
        let result
        if (!perSource || !planned) {
          // 回退路径（per_source=false / force 全量重建 / only 没匹配上）：整体一次
          jobLog('整体索引（不逐源）…')
          let needTotal = 0
          const stats = await build(config, {
            force,
            // --files 与 --only/--force 互斥（引擎侧会拒绝），按文件重建时以 files 为准。
            only: fileList.length ? undefined : effectiveOnly,
            files: fileList.length ? fileList : undefined,
            signal,
            onLine: (line) => {
              const need = /^\[vec\] 需要新算向量：(\d+) 块/.exec(line)
              if (need) {
                needTotal = Number(need[1]) || 0
                return
              }
              const embed = /^\[vec\] embed (\d+)\/(\d+)/.exec(line)
              if (embed) {
                const done = Number(embed[1]) || 0
                const all = Number(embed[2]) || needTotal
                const step = Math.max(1, Math.ceil((needTotal || 1) / 10))
                if (all > 0 && (done >= all || done % step === 0)) jobLog(`整体索引 · 已算 ${done}/${all} 块`)
                return
              }
              const card = /^\[vec\] 冷源 (.+?)：正文不切块，只建目录卡（(\d+) 个文件 → (\d+) 块）/.exec(line)
              if (card) {
                jobLog(`整体索引 · ${card[1]} 目录卡 ${card[3]} 块（${card[2]} 个文件）`)
                return
              }
              jobLog(line)
            },
          })
          jobLog(`整体索引完成：${statsLine(stats)}`)
          result = { mode: 'single', ...stats }
        } else {
          const total = planned.length
          const summary = {
            mode: 'per_source',
            sources: total,
            ok: 0,
            failed: [],
            ran: [],
            skipped: [],
            files: 0,
            files_changed: 0,
            chunks: 0,
            reused: 0,
            new: 0,
            seconds: 0,
            dim: 0,
            by_src: {},
          }
          // S2-10 空增量预筛：只读 manifest/stats + 枚举，零变化的源不起子进程。
          // 失败（返回 null）就整批照旧跑——预筛是加速手段，不是正确性前提。
          const skipPlan = force ? null : await buildSkipPlan(config, planned, { scanImpl })
          if (skipPlan) {
            const skippedCount = planned.filter((source) => skipPlan.get(source.name)?.skip).length
            if (skippedCount) jobLog(`空增量预筛：${skippedCount}/${total} 个源无变化，将直接跳过（不启动引擎）`)
          }
          // 粗 ETA 的分母：manifest 里这些源的块数之和（用户心里有「全库多大」的参照）
          let knownChunks = 0
          if (skipPlan) {
            for (const source of planned) knownChunks += Number(skipPlan.get(source.name)?.chunks) || 0
          }
          let doneChunks = 0
          const loopStartedAt = Date.now()
          const beatMs = Number(heartbeatMs) > 0 ? Number(heartbeatMs) : HEARTBEAT_MS
          // 取消时也要留下可读的终态：job.result 带 {ran, skipped, failed}，卡片才能显示「已取消（已完成 x/N 源）」
          const markCancelled = () => {
            summary.files = Object.values(summary.by_src).reduce((sum, row) => sum + row.files, 0)
            summary.chunks = Object.values(summary.by_src).reduce((sum, row) => sum + row.chunks, 0)
            const done = summary.ok + summary.skipped.length
            jobLog(`已取消：已完成 ${done}/${total} 源（执行 ${summary.ok}、跳过 ${summary.skipped.length}）`)
            job.result = summary
          }
          for (let i = 0; i < total; i += 1) {
            if (signal?.aborted) {
              markCancelled()
              throw new Error('已取消')
            }
            const source = planned[i]
            const tag = `源 ${i + 1}/${total} · ${source.label}`
            const decision = skipPlan ? skipPlan.get(source.name) : null
            if (decision?.skip) {
              const reused = Number(decision.chunks) || 0
              jobLog(`${tag} · 无变化，跳过（复用 ${reused} 块）`)
              doneChunks += reused
              summary.skipped.push({ name: source.name, label: source.label, chunks: reused })
              const eta = etaText({ doneSources: i + 1, totalSources: total, doneChunks, knownChunks, startedAt: loopStartedAt })
              const chunkText = knownChunks > 0 ? ` · 约 ${doneChunks}/${knownChunks} 块` : ''
              if (eta) jobLog(`已完成 ${i + 1}/${total} 源${chunkText}${eta}`)
              continue
            }
            jobLog(`${tag} · 开始`)
            let needTotal = 0
            let lastEmitted = 0
            let emitted = 0
            let lastBeatAt = Date.now()
            try {
              const stats = await build(config, {
                force: false,
                only: [source.name],
                signal,
                onLine: (line) => {
                  const need = /^\[vec\] 需要新算向量：(\d+) 块/.exec(line)
                  if (need) {
                    needTotal = Number(need[1]) || 0
                    if (needTotal === 0) jobLog(`${tag} · 无需重算（全部复用）`)
                    return
                  }
                  const embed = /^\[vec\] embed (\d+)\/(\d+)/.exec(line)
                  if (embed) {
                    const done = Number(embed[1]) || 0
                    const all = Number(embed[2]) || needTotal
                    if (all > 0) needTotal = all
                    const step = Math.max(1, Math.ceil((needTotal || 1) / 10))
                    // 每个源最多约 10 条进度行（任务日志上限 200 条，逐源逐批打印会把它冲垮）
                    if (emitted === 0 || done >= needTotal || done - lastEmitted >= step) {
                      jobLog(`${tag} · 已算 ${done}/${needTotal || done} 块`)
                      lastEmitted = done
                      emitted += 1
                    }
                    // S2-10 心跳：大源（math0 532 块 ≈ 425s）期间也必须一直有输出，
                    // 否则界面上看起来就是卡死。30 秒一条，用引擎的「已算 x/y」推导。
                    const now = Date.now()
                    if (now - lastBeatAt >= beatMs) {
                      lastBeatAt = now
                      jobLog(`仍在算：${tag} · 已算 ${done}/${needTotal || done} 块`)
                    }
                    return
                  }
                  const card = /^\[vec\] 冷源 (.+?)：正文不切块，只建目录卡（(\d+) 个文件 → (\d+) 块）/.exec(line)
                  if (card) {
                    jobLog(`${tag} · 目录卡 ${card[3]} 块（${card[2]} 个文件）`)
                    return
                  }
                  if (/^\[vec\] 只更新源：/.test(line)) return
                  jobLog(line)
                },
              })
              jobLog(`${tag} · 完成：${sourceStatsLine(stats, source.name, needTotal)}`)
              summary.ok += 1
              summary.ran.push({ name: source.name, label: source.label })
              summary.files_changed += Number(stats?.files_changed) || 0
              summary.reused += Number(stats?.reused) || 0
              summary.new += Number(stats?.new) || 0
              summary.seconds += Number(stats?.seconds) || 0
              summary.dim = Number(stats?.dim) || summary.dim || 0
              // B（task-19）：逐源跑只记本源这一行；整单 by_src 含被保留的其它源，不能整体并入，
              // 否则三源跑完 summary.files/chunks 会翻几倍（单源跑也会把别的源的块算进来）。
              const own = stats?.by_src?.[source.name]
              summary.by_src[source.name] = own
                ? { files: Number(own.files) || 0, chunks: Number(own.chunks) || 0 }
                : { files: Number(stats?.files) || 0, chunks: Number(stats?.chunks) || 0 }
              const ownChunks = Number(summary.by_src[source.name].chunks) || 0
              doneChunks += Math.max(ownChunks, needTotal)
              const eta = etaText({ doneSources: i + 1, totalSources: total, doneChunks, knownChunks, startedAt: loopStartedAt })
              if (eta) {
                const chunkText = knownChunks > 0 ? ` · 约 ${doneChunks}/${knownChunks} 块` : ''
                jobLog(`已完成 ${i + 1}/${total} 源${chunkText}${eta}`)
              }
            } catch (error) {
              if (signal?.aborted) {
                markCancelled()
                throw error
              }
              const message = error instanceof Error ? error.message : String(error)
              summary.failed.push({ name: source.name, label: source.label, error: message })
              jobLog(`${tag} · 失败：${message}（继续下一个源）`)
            }
          }
          summary.files = Object.values(summary.by_src).reduce((sum, row) => sum + row.files, 0)
          summary.chunks = Object.values(summary.by_src).reduce((sum, row) => sum + row.chunks, 0)
          const skippedCount = summary.skipped.length
          if (summary.failed.length || skippedCount) {
            const parts = [`执行 ${summary.ok}`, `跳过 ${skippedCount}（无变化）`, `失败 ${summary.failed.length}`]
            const failedText = summary.failed.length ? `（${summary.failed.map((item) => item.label).join('、')}）` : ''
            jobLog(`共 ${total} 个源：${parts.join('、')}${failedText} · 用时 ${((Date.now() - loopStartedAt) / 1000).toFixed(1)}s`)
          }
          if (summary.failed.length === total) {
            const first = summary.failed[0]
            throw new Error(`全部 ${total} 个源都失败：${first ? first.error : '未知错误'}`)
          }
          jobLog(indexSummaryLine(summary))
          result = summary
        }
        if (typeof afterRun === 'function') {
          await afterRun({ config, job, log: jobLog, signal, result })
        }
        // 复核二轮 L3：取消发生在 afterRun 期间/进入预热前也要如实取消；不能直接跳过预热块后
        // 正常 return 让 jobs.js 记为 done。
        if (signal?.aborted) throw new Error('已取消')
        if (warmAfterIndex) {
          let warmed = null
          let warmFailure = null
          try {
            const warmFn = typeof warmAfterIndexImpl === 'function' ? warmAfterIndexImpl : warmAfterIndexSnapshot
            warmed = await warmFn(config, { log: jobLog, signal })
          } catch (error) {
            warmFailure = error
          }
          // 复核低-2：索引主体已完成，但用户在“等预热”阶段取消时任务必须如实标 cancelled，
          // 不能因预热帮助函数吞掉取消而把任务记成 done。这里抛出让 jobs.js 统一置 cancelled。
          if (signal?.aborted || (warmed && warmed.cancelled)) throw new Error('已取消')
          if (warmFailure) {
            jobLog('索引已完成，但检索快照预热异常（不影响索引结果）：' + (warmFailure instanceof Error ? warmFailure.message : String(warmFailure)))
          } else if (warmed && warmed.ok === false) {
            jobLog('索引已完成，但检索快照预热未成功（不影响索引结果）：' + (warmed.error || '未知原因'))
          }
        }
        return result
      } catch (error) {
        throw error
      } finally {
        fireIndexFinished({ config, job })
      }
    },
  })
  if (!started.ok) return { ok: false, error: started.error, job: started.job || null }
  // S2-8：只有手动入口（默认 scope）在这里广播；startup/timer/project 由各自判定处记录 lastPlan，
  // 免得「已经 hint 过又因为开始任务而被覆盖成 run」。
  if (scope === 'manual') {
    fireIndexDecision({
      at: new Date().toISOString(),
      mode: 'run',
      decision: 'run',
      scope: 'manual',
      estimated: null,
      limit: autoChunkLimit(config),
      reason: reason || jobLabel,
      sources: matched ? matched.map((source) => source.name) : planned ? planned.map((source) => source.name) : [],
    })
  }
  return { ok: true, job: started.job, done: started.done, mode: perSource && planned ? 'per_source' : 'single' }
}

// ------------------------------------------------------------------ 守护进程

/** F2：给任意 promise 套一个硬超时；超时会被标记 code='watchdog_timeout'，调用方据此不回落主线程重扫。 */
function withWatchdog(promise, timeoutMs, onTimeout) {
  const limitMs = Number(timeoutMs)
  if (!Number.isFinite(limitMs) || limitMs <= 0) return promise
  return new Promise((resolvePromise, rejectPromise) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try {
        onTimeout?.()
      } catch {
        // 超时处理本身不能抛
      }
      const error = new Error(`待索引量估算超时（${Math.max(1, Math.round(limitMs / 1000))}s）`)
      error.code = 'watchdog_timeout'
      rejectPromise(error)
    }, Math.max(50, limitMs))
    // 注意：这里刻意不 unref。若把它 unref 掉，在没有其它 ref 句柄的场景（单测/CLI）里
    // 事件循环会直接排空退出，看门狗永远不会触发，反而表现为「挂住」。
    promise.then(
      (value) => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolvePromise(value)
      },
      (error) => {
        if (done) return
        done = true
        clearTimeout(timer)
        rejectPromise(error)
      },
    )
  })
}

export function createSupervisor({
  log = () => {},
  getVersion = () => '0.0.0',
  readConfigImpl = readConfig,
  buildIndexImpl = null,
  listFiles = listSourceFiles,
  scanImpl = null,
  healthImpl = health,
  scanWatchdogMs = SCAN_TIMEOUT_MS,
} = {}) {
  let started = false
  let startupTimer = null
  let tickTimer = null
  let lastWarmAt = null
  let lastWarmError = null
  let lastIndexAt = null
  let lastIndexError = null
  let nextIndexAt = null
  let lastTickAt = null
  let wasRunning = false
  let ticks = 0
  // 待索引提示（给设置页用；不进对话/上下文注入）
  let pendingIndex = null
  let lastPlan = null
  // F2：估算缓存。key = 配置指纹 + manifest/stats 指纹；tick 命中缓存时不做任何扫盘。
  let siteCache = { key: null, at: 0, data: null, computing: false, pending: null }

  const note = (level, message) => {
    try {
      pushEvent(level, message)
      log(message)
    } catch {
      // logging must never break the supervisor
    }
  }

  function offIndexFinished() {
    return onIndexFinished(() => {
      // F25：任何入口（按钮/工具/项目路由/自动）的索引结束后都把待索引提示清掉，
      // 以后台重算为准，不让设置页一直显示旧的「待索引 N 块」。
      pendingIndex = null
      siteCache.key = null
      siteCache.at = 0
      siteCache.data = null
      void (async () => {
        try {
          const { config } = await readConfigImpl()
          const sources = collectSources(config)
          await refreshSiteCache(config, sources, siteKey(config, sources))
        } catch {
          // 后台刷新失败不影响任务结果
        }
      })()
    })
  }
  // F4：stop() 后要能重新 start()（宿主热重载会这么干），所以订阅句柄要可变、可重订。
  let finishOff = offIndexFinished()
  // S2-8：手动入口（routes/tools）的索引决策也记进 lastPlan，scope=manual。
  function subscribeDecisions() {
    return onIndexDecision((record) => {
      try {
        lastPlan = planRecord(record, { extra: { scope: record.scope || 'manual' } })
      } catch {
        // 记录失败绝不影响索引
      }
    })
  }
  let decisionOff = subscribeDecisions()

  async function warmService(config) {
    const current = await healthImpl(config)
    const snapTimeoutMs = Math.max(30000, Number(config?.service?.start_timeout_sec || 90) * 1000)
    if (current && current.embed) {
      wasRunning = true
      // 服务/模型已在运行，但快照可能还在构建或上次失败；预热必须等到 snapshot=ready，
      // 不能拿 health.embed=true 当作“预热完成”。必要时 warmSnapshot 会触发重建。
      const ready = await warmSnapshot(config, { timeoutMs: snapTimeoutMs })
      if (!ready.ok) return { ok: false, error: ready.error, snapshot: ready.snapshot }
      if (ready.legacy) {
        note('info', '旧版向量服务未接管检索快照，按 embed 就绪兼容完成；显式重启服务后可启用 3.2.0 快照')
        return { ok: true, already: true, snapshot_ready: false, legacy: true, snapshot: null }
      }
      return { ok: true, already: true, snapshot_ready: true, snapshot: ready.snapshot }
    }
    note('info', '预热向量服务…')
    const job = startJob({
      kind: 'warm',
      label: '预热向量服务',
      runner: async ({ log: jobLog }) => {
        const h = await startService(config, { onLine: () => {} })
        jobLog(`服务就绪：embed=${Boolean(h?.embed)} rerank=${Boolean(h?.rerank)}`)
        const ready = await warmSnapshot(config, { timeoutMs: snapTimeoutMs })
        if (!ready.ok) throw new Error(ready.error || '检索快照预热失败')
        if (ready.legacy) {
          jobLog('检测到旧版向量服务（未接管检索快照），按 embed 就绪兼容完成；显式重启服务后可启用 3.2.0 快照')
          return { embed: Boolean(h?.embed), rerank: Boolean(h?.rerank), snapshot_ready: false, legacy: true, snapshot: null }
        }
        jobLog(`检索快照就绪：build_ms=${ready.snapshot?.last_build_ms ?? 0} state=${ready.snapshot?.state}`)
        return { embed: Boolean(h?.embed), rerank: Boolean(h?.rerank), snapshot_ready: true, snapshot: ready.snapshot }
      },
    })
    if (!job.ok) return { ok: false, error: job.error }
    lastWarmAt = new Date().toISOString()
    wasRunning = true
    return { ok: true, job: job.job }
  }

  function indexDir(config) {
    const dir = String(config?.data_dir || '').trim()
    return dir ? join(dir, 'index') : ''
  }

  /** F2：配置 + 源定义 + manifest/stats 指纹；任何一项变了缓存就失效。 */
  function siteKey(config, sources) {
    const rows = sources.map((source) => {
      const raw = source.raw || {}
      return {
        n: source.name,
        r: source.root,
        l: raw.label || '',
        g: raw.globs || null,
        e: raw.extensions || null,
        x: raw.exclude_dirs || null,
        m: raw.max_files || null,
        k: raw.max_file_kb || null,
        p: raw.max_pdf_kb || null,
        md: raw.mode || null,
        t: raw.tier || null,
      }
    })
    const projectIndex = config?.project_index || {}
    const dir = indexDir(config)
    let stamp = ''
    if (dir) {
      for (const name of ['manifest.json', 'stats.json']) {
        try {
          const st = statSync(join(dir, name))
          stamp += `${name}:${st.size}:${st.mtimeMs};`
        } catch {
          stamp += `${name}:missing;`
        }
      }
    }
    return JSON.stringify({
      d: String(config?.data_dir || ''),
      rows,
      pi: { f: projectIndex.max_files || 0, k: projectIndex.max_file_kb || 0, p: projectIndex.max_pdf_kb || 0 },
      stamp,
    })
  }

  /** 读 manifest/stats + 异步分片枚举，产出一份可缓存的「现场快照」。 */
  async function buildSiteData(config, sources) {
    const dir = indexDir(config)
    let manifestExists = false
    if (dir) manifestExists = fileExists(join(dir, 'manifest.json'))
    const manifest = summariseManifest(manifestExists ? readJsonFile(join(dir, 'manifest.json')) || {} : {})
    const stats = dir ? readJsonFile(join(dir, 'stats.json')) || {} : {}
    let scan
    try {
      // F2：估算走 worker（或注入的实现）都要有硬超时，worker 卡死时不能把 tick 拖住；
      // 超时先 terminate 在飞的 worker 再抛错，绝不回落主线程重扫（那会再卡一次）。
      const scanRun = typeof scanImpl === 'function' ? scanImpl(sources, config) : scanSourcesInWorker(sources, config)
      scan = await withWatchdog(scanRun, scanWatchdogMs, () => {
        terminateInflightScans('估算超时')
        note('warn', `待索引量估算超过 ${Math.round(scanWatchdogMs / 1000)}s，已终止本轮扫描（下一轮重试）`)
      })
    } catch (error) {
      if (error?.code === 'watchdog_timeout') throw error
      if (typeof scanImpl === 'function') throw error
      log(`枚举线程不可用，改用主线程分片扫描：${error instanceof Error ? error.message : String(error)}`)
      scan = await scanSourcesAsync(sources, config)
    }
    const estimate = estimateFromFiles({
      sources,
      manifest,
      stats,
      filesBySource: scan.bySrc,
      unknown: scan.unknown,
      catalog: scan.catalog,
      freshInstall: !manifestExists,
    })
    return { at: Date.now(), manifest, stats, estimate, freshInstall: !manifestExists, catalog: scan.catalog }
  }

  async function refreshSiteCache(config, sources, key) {
    if (siteCache.computing) return siteCache.pending
    siteCache.computing = true
    const pending = (async () => {
      const data = await buildSiteData(config, sources)
      siteCache.key = key
      siteCache.at = Date.now()
      siteCache.data = data
      return data
    })()
    siteCache.pending = pending
    try {
      return await pending
    } finally {
      siteCache.computing = false
      siteCache.pending = null
    }
  }

  /**
   * F2 的核心：tick 路径只读缓存。
   * - 缓存命中（key 一致 + 未过期）→ 直接返回，耗时亚毫秒级；
   * - 启动档或缓存为空 → 等着分片扫描完成（每片 ≤8ms，不长时间阻塞）；
   * - tick 遇到过期缓存 → 立刻用旧结果判定，同时后台重算，绝不在这里同步扫盘。
   */
  async function ensureSiteData(config, sources, scope) {
    const key = siteKey(config, sources)
    const fresh = siteCache.data && siteCache.key === key && Date.now() - siteCache.at < PLAN_CACHE_TTL_MS
    if (fresh) return siteCache.data
    if (scope === 'startup') {
      return await refreshSiteCache(config, sources, key)
    }
    if (siteCache.data) {
      void refreshSiteCache(config, sources, key).catch(() => {})
      return siteCache.data
    }
    void refreshSiteCache(config, sources, key).catch(() => {})
    return null
  }

  /** 读现场 → 出计划；顺带刷新 pendingIndex/lastPlan（设置页读 status() 就能看到）。 */
  async function computePlan(config, scope = 'startup') {
    const sources = collectSources(config)
    const indexCfg = config?.index || {}
    // 对外只认 startup|timer|project|manual 四种 scope；内部 tick 就是定时档。
    const planScope = scope === 'tick' ? 'timer' : scope
    // F2 补充：自动索引关掉时连扫盘都不该做，先短路再谈估算。
    if (indexCfg.auto === false || (scope === 'startup' && indexCfg.on_startup === false)) {
      const reason = indexCfg.auto === false ? '自动增量索引已关闭' : '启动时索引已关闭'
      pendingIndex = null
      const skipped = { mode: 'skip', estimated: null, limit: autoChunkLimit(config), reason, sources: [], pending: null }
      lastPlan = planRecord(skipped, { extra: { scope: planScope } })
      return skipped
    }
    let data = null
    try {
      data = await ensureSiteData(config, sources, scope)
    } catch (error) {
      const failed = {
        mode: 'skip',
        estimated: pendingIndex ? pendingIndex.chunks : null,
        limit: autoChunkLimit(config),
        reason: `估算待索引量失败：${error instanceof Error ? error.message : String(error)}`,
        sources: [],
      }
      lastPlan = planRecord(failed, { extra: { scope: planScope } })
      return { ...failed, pending: pendingIndex, deferred: true }
    }
    if (!data) {
      const reason = '正在后台估算待索引量…'
      const waiting = {
        mode: 'skip',
        estimated: pendingIndex ? pendingIndex.chunks : null,
        limit: autoChunkLimit(config),
        reason,
        sources: [],
      }
      lastPlan = planRecord(waiting, { extra: { scope: planScope } })
      return { ...waiting, pending: pendingIndex, deferred: true }
    }
    const plan = planStartup({
      config,
      sources,
      manifest: data.manifest,
      stats: data.stats,
      listFiles,
      now: Date.now(),
      scope,
      estimate: data.estimate,
    })
    pendingIndex = plan.pending || null
    lastPlan = planRecord(plan, { extra: { scope: planScope } })
    return plan
  }

  /**
   * 一个任务内按源逐个索引（逐源可关；force 全量重建走整体一次）。
   * 进度行固定格式：`源 i/N · <标签> · 已算 x/y 块`；某源失败只记一行并继续。
   */
  async function runIndex(config, { force = false, reason = 'manual', only = null, scope = 'manual' } = {}) {
    const startedTask = startIndexTask(config, {
      force,
      only,
      label: force ? '全量重建索引' : '增量索引',
      scope,
      reason,
      buildIndexImpl,
      warmAfterIndex: healthImpl === health && hasExplicitServicePort(config),
      warmAfterIndexImpl: warmAfterIndexSnapshot,
    })
    if (!startedTask.ok) return { ok: false, error: startedTask.error }
    pendingIndex = null
    note('info', `${force ? '全量' : '增量'}索引已开始（${reason}）`)
    lastIndexAt = new Date().toISOString()
    lastIndexError = null
    return startedTask
  }

  /**
   * S2-8：项目自动索引的判定（纯读，不发索引）。
   *
   * 背景：以前 `scheduleIndex(root)` 直接 buildIndex 整单——打开一个新项目目录就等于全库重算一遍，
   * 实测一次非手动触发跑了 1306 秒。现在只碰这个 root 对应的那一条源，并按启动档同口径体量闸门。
   *
   * 返回 { ok, decision: 'run'|'hint'|'idle'|'skip', source?, plan, code? }；
   * 任何分支都写 status().lastPlan（scope='project'），事故取证时能看到是谁、为什么没跑。
   */
  async function decideProjectIndex(config, root) {
    const sources = collectSources(config)
    const limit = autoChunkLimit(config)
    const source = findSourceForRoot(sources, root)
    const record = (plan) => {
      lastPlan = planRecord(plan, { extra: { scope: 'project' } })
      return lastPlan
    }
    if (!source) {
      const plan = {
        mode: 'skip',
        estimated: null,
        limit,
        reason: `项目目录不在任何索引源里：${root}`,
        sources: [],
      }
      note('warn', `项目自动索引跳过：${plan.reason}`)
      return { ok: false, code: 'no_matching_source', decision: 'skip', plan, lastPlan: record(plan) }
    }
    let row = null
    try {
      const key = siteKey(config, sources)
      let data = siteCache.data && siteCache.key === key ? siteCache.data : null
      if (!data) data = await buildSiteData(config, sources)
      row = data.estimate.sources.find((item) => item.name === source.name) || null
    } catch (error) {
      // 估算失败：保守放行（宁可跑一次这条源，也不因为算不出来就永远不索引），但把原因记下来。
      note('warn', `项目自动索引估算失败（按放行处理）：${error instanceof Error ? error.message : String(error)}`)
    }
    const chunks = row ? Number(row.chunks) || 0 : null
    const deleted = row ? Number(row.deletedFiles) || 0 : 0
    const catalogRefresh = row && row.catalog === true ? CATALOG_REFRESH_CHUNKS : 0
    const need = row ? (chunks > 0 ? chunks : deleted > 0 ? 0 : catalogRefresh) : null
    if (row && chunks <= 0 && deleted <= 0 && catalogRefresh <= 0) {
      const plan = { mode: 'idle', estimated: 0, limit, reason: `项目源没有变化：${source.label}`, sources: [] }
      note('info', `项目自动索引跳过：${plan.reason}`)
      return { ok: false, code: 'no_changes', decision: 'idle', source, plan, lastPlan: record(plan) }
    }
    if (limit != null && need != null && need > limit) {
      const plan = {
        mode: 'hint',
        estimated: need,
        limit,
        reason: `项目自动索引预计 ${need} 块 > 上限 ${limit}，等你点「立即增量索引」开始（${source.label}）`,
        sources: [],
      }
      note('info', `项目自动索引暂缓：${plan.reason}`)
      return { ok: false, code: 'over_limit', decision: 'hint', source, plan, lastPlan: record(plan) }
    }
    const plan = {
      mode: 'run',
      estimated: need,
      limit,
      reason: `项目自动索引：${source.label}`,
      sources: [source.name],
    }
    record(plan)
    return { ok: true, decision: 'run', source, plan }
  }

  /** S2-8：项目自动索引的执行入口——判定通过后只对这 1 个源发 `--only`。 */
  async function indexProjectRoot(config, root, { label = null } = {}) {
    const decided = await decideProjectIndex(config, root)
    if (!decided.ok) return decided
    const started = startIndexTask(config, {
      only: [decided.source.name],
      label: label || `索引项目 ${root}`,
      scope: 'project',
      reason: '项目自动索引',
      buildIndexImpl,
      warmAfterIndex: healthImpl === health && hasExplicitServicePort(config),
      warmAfterIndexImpl: warmAfterIndexSnapshot,
    })
    if (!started.ok) return { ...decided, ok: false, code: started.code || 'busy', error: started.error, started }
    pendingIndex = null
    lastIndexAt = new Date().toISOString()
    lastIndexError = null
    note('info', `项目自动索引已开始：${decided.source.label}（仅该源）`)
    return { ...decided, ok: true, started }
  }

  /**
   * 内存看守：0.6B 模型在 CPU 上每处理一次嵌入，RSS 会缓慢上涨（实测约 +2.2MB/块，且不回落）。
   * 空闲够久、内存又超阈值时，重启一次服务把内存收回到 ~1.7GB。
   * 走 startJob 是为了跟索引任务串行：索引在跑时本轮直接跳过，不会把索引打断。
   */
  async function recycleIfBloated(config, running) {
    const limitMb = Number(config.service?.recycle_rss_mb || 0)
    const rss = Number(running?.rss_mb || 0)
    const idleMin = Number(config.service?.recycle_idle_min ?? 10)
    // 空闲判定优先用「服务自己看到的最后一次请求」（/health 的 last_req_age_s）：
    // 宿主内存里的 lastSearchAt() 只记录本进程发起的检索，CLI / 索引 / 另一个 DSH 实例
    // 打过来的请求它看不见，会出现「明明在忙着却在空闲窗口被重启」。
    const idleMs = serviceIdleMs(running, lastSearchAt())
    const lastActiveAt = Date.now() - idleMs
    if (!shouldRecycle({ rssMb: rss, limitMb, idleMin, lastSearchAt: lastActiveAt, now: Date.now() })) return
    const job = startJob({
      kind: 'recycle',
      label: `回收向量服务内存（RSS ${Math.round(rss)}MB）`,
      runner: async ({ log: jobLog }) => {
        await stopService(config)
        await waitServiceDown(config)
        const h = await ensureService(config, { attempts: 3, log: jobLog })
        jobLog(`服务已重启：rss ${Math.round(Number(h?.rss_mb || 0))}MB`)
        return { before_mb: Math.round(rss), after_mb: Math.round(Number(h?.rss_mb || 0)) }
      },
    })
    if (!job.ok) return
    note('info', `向量服务内存 ${Math.round(rss)}MB 超过 ${limitMb}MB 且空闲 ${Math.round(idleMs / 60000)} 分钟，已排队重启回收`)
  }

  /** F7：启动档如果没算（关着启动索引 / 无变化），后台先把估算缓存热起来，
   *  这样 interval_min 到期第一轮就能直接判定，而不是先 skip 一轮再等下一轮。 */
  function prewarmSiteCache(config) {
    const indexCfg = config?.index || {}
    if (indexCfg.auto === false || Number(indexCfg.interval_min || 0) <= 0) return
    if (siteCache.data) return
    try {
      const sources = collectSources(config)
      void refreshSiteCache(config, sources, siteKey(config, sources)).catch(() => {})
    } catch {
      // 预热失败不影响启动
    }
  }

  async function startupPass() {
    try {
      const { config } = await readConfigImpl()
      const prewarm = config.service?.prewarm !== false
      if (prewarm) {
        try {
          await warmService(config)
        } catch (error) {
          lastWarmError = error instanceof Error ? error.message : String(error)
          note('warn', `预热服务失败：${lastWarmError}`)
        }
      }
      // F2：启动档允许等待分片扫描完成（每片 ≤8ms），这样首轮判定就是准的。
      const plan = await computePlan(config, 'startup')
      if (plan.mode === 'skip' || plan.mode === 'idle') {
        if (plan.reason) note('info', `启动索引：${plan.reason}`)
        prewarmSiteCache(config)
        return
      }
      if (plan.mode === 'hint') {
        // 整批不跑，只把「待索引 N 块」留给设置页，由用户手动点「立即增量索引」
        note('info', `启动索引暂缓：${plan.reason}（可在设置 → 维护里点「立即增量索引」）`)
        prewarmSiteCache(config)
        return
      }
      try {
        // wait for the warm job, so the startup index is not rejected as
        // "another job is running" on a cold start
        await waitIdle(180000)
        await runIndex(config, { reason: `DSH 启动（${plan.reason}）`, only: plan.sources, scope: 'startup' })
      } catch (error) {
        lastIndexError = error instanceof Error ? error.message : String(error)
        note('warn', `启动索引失败：${lastIndexError}`)
      }
    } catch (error) {
      note('warn', `启动自检失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async function tick() {
    ticks += 1
    lastTickAt = new Date().toISOString()
    try {
      const { config } = await readConfigImpl()
      const running = await healthImpl(config)
      if (running?.embed) {
        wasRunning = true
      } else if (wasRunning && config.service?.restart_on_crash !== false) {
        note('warn', '检测到向量服务已退出，准备重新拉起')
        wasRunning = false
      }
      if (running?.embed) await recycleIfBloated(config, running).catch(() => {})
      if (!running?.embed && config.service?.prewarm !== false) {
        await ensureService(config, { attempts: 2, log: (line) => note('info', line) }).catch((error) => {
          lastWarmError = error instanceof Error ? error.message : String(error)
          note('warn', `自动拉起服务失败：${lastWarmError}`)
        })
      }
      const interval = Number(config.index?.interval_min || 0)
      if (config.index?.auto !== false && interval > 0) {
        const due = !nextIndexAt || Date.now() >= nextIndexAt
        if (due) {
          try {
            // 定时档和启动档用同一套判定：只碰已建成源，块数过大就只提示，不自动烧。
            // F2：这里走缓存命中路径，不在这里同步扫盘。
            const plan = await computePlan(config, 'tick')
            if (plan.deferred) {
              // 后台估算还没出来 / 刚失败：下一轮 tick 立刻重试，别白等一个 interval
              nextIndexAt = Date.now()
              return
            }
            nextIndexAt = Date.now() + interval * 60 * 1000
            if (plan.mode === 'run') {
              await waitIdle(60000)
              await runIndex(config, { reason: `定时（${interval} 分钟）`, only: plan.sources, scope: 'timer' })
            } else if (plan.mode === 'hint') {
              note('info', `定时索引暂缓：${plan.reason}`)
            }
          } catch (error) {
            lastIndexError = error instanceof Error ? error.message : String(error)
            nextIndexAt = Date.now() + interval * 60 * 1000
          }
        }
      } else {
        nextIndexAt = null
      }
    } catch (error) {
      note('warn', `守护进程本轮失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function start() {
    if (started) return
    started = true
    // F4：stop() 会把订阅退掉；重新 start() 时必须重新订阅，否则索引跑完 pendingIndex 永远不清。
    if (!finishOff) finishOff = offIndexFinished()
    if (!decisionOff) decisionOff = subscribeDecisions()
    void (async () => {
      let delaySec = 12
      try {
        const { config } = await readConfigImpl()
        delaySec = Math.max(2, Number(config.index?.startup_delay_sec || 12))
      } catch {
        // default delay is fine
      }
      note('info', `基础层守护已启动（v${getVersion()}），${delaySec}s 后自检`)
      startupTimer = setTimeout(() => {
        startupTimer = null
        void startupPass()
      }, delaySec * 1000)
      startupTimer.unref?.()
      tickTimer = setInterval(() => void tick(), TICK_MS)
      tickTimer.unref?.()
    })()
  }

  function stop() {
    started = false
    if (startupTimer) clearTimeout(startupTimer)
    if (tickTimer) clearInterval(tickTimer)
    startupTimer = null
    tickTimer = null
    if (finishOff) {
      finishOff()
      finishOff = null
    }
    if (decisionOff) {
      decisionOff()
      decisionOff = null
    }
    // F2：在飞的枚举 worker 必须一起收掉，否则会吊着事件循环，热重载后还会读到旧配置的扫描结果。
    terminateInflightScans('守护进程已停止')
  }

  function status() {
    return {
      enabled: started,
      lastWarmAt,
      lastWarmError,
      lastIndexAt,
      lastIndexError,
      nextIndexAt: nextIndexAt ? new Date(nextIndexAt).toISOString() : null,
      lastTickAt,
      ticks,
      wasRunning,
      tickMs: TICK_MS,
      // 给设置页：待索引提示（null = 没有待办）。沿用现有 POST /index 手动开始。
      pendingIndex,
      lastPlan,
    }
  }

  return { start, stop, status, warmService, runIndex, tick, startupPass, decideProjectIndex, indexProjectRoot }
}
