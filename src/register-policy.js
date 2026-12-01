import { readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'

/**
 * 自动登记的分档策略（S3a-3）。
 *
 * 背景：以前只要某个目录里开过会话，`projects.js` 就把它登记成一个项目源——
 * 包括 `C:\Users\%USERNAME%\Downloads` 这种一个可索引文档都没有的目录。
 * 空源每次索引白花几秒、还永远建不成；反过来「文档很多但没登记」的历史目录
 * 又一直搜不到。这一层把 task-26 的实测阈值写成代码：登记前先看内容量与
 * 会话质量，分 none / catalog / full 三档，catalog 档只登记目录卡（1–5 块）。
 *
 * 这里只做**纯函数 + 只读扫描**：
 *   - 不读 config、不写 config（真正的写入仍由 projects.js 的 registerProject 完成）；
 *   - 阈值全部具名、可用 `DSH_VM_REG_*` 环境变量覆盖（另一任务负责接进 config 白名单）。
 *
 * 本机依据（task-26 实测，571 会话 / 53 cwd / 31 源）：
 *   - 文档数（引擎口径：project_index.extensions 里、≤512KB 的文档）在 29 个启用源上
 *     min 1 / p25 5 / 中位 11 / p75 27；≤3 个文档的源有 7 个，≤10 个的 14 个；
 *   - 正文源已建块数 p25=74，≤50 块的有 4 个（95 块 = 全库 1.1%）；
 *   - 一次会话的本人字符数 p10=104 / p25=2,392 / 中位 8,672——「只问一句就再没回来」的
 *     目录落在 p10 附近，所以 300 字以内 + 只有 1 个有消息会话 = 轻量登记；
 *   - 全库实测 533 字节/块（30 个实切源 16,513,450 B / 30,971 块），估块用它换算。
 *
 * 别人机器上这些绝对值不一定合适：调用方可以按本地分位数覆盖环境变量（见下面 ENV_KEYS），
 * `regPolicy()` 也把当前生效值暴露出来，便于设置页/报告展示「为什么这么判」。
 */

// ---- 默认阈值（具名常量；环境变量见 ENV_KEYS） -------------------------------

/** 估算块数用的字节/块（本机实测；qwen3-embedding + 中文文档）。 */
export const REG_CHARS_PER_CHUNK = 533
/** none：文档数 ≤ 这个值（0 = 目录里没有可索引文档，登记了也建不出块）。 */
export const REG_NONE_DOCS = 0
/** none：累计本人消息数 ≤ 这个值（只开了工作区、一句话没说）。 */
export const REG_NONE_HUMAN_MESSAGES = 0
/** catalog：文档数 ≤ 3（29 个启用源里 7 个落在这档）。 */
export const REG_CATALOG_MAX_DOCS = 3
/** catalog：估块数 ≤ 50（已建 ≤50 块的正文源只占全库 1.1%）。 */
export const REG_CATALOG_MAX_CHUNKS = 50
/** catalog（软档）：文档数 ≤ 10 且只有 1 个有消息会话、且本人字符 < 300。 */
export const REG_CATALOG_SOFT_DOCS = 10
export const REG_CATALOG_SOFT_CHARS = 300
/** full：文档数 > 3 且估块数 > 50。 */
export const REG_FULL_MIN_DOCS = 4
export const REG_FULL_MIN_CHUNKS = 51
/** full：出现第 2 个有消息会话，或累计本人字符 ≥ 1,000。 */
export const REG_FULL_MIN_SESSIONS = 2
export const REG_FULL_MIN_CHARS = 1000
/** 目录扫描的安全上限：超过就不再数（只读、几毫秒级，避免在巨型目录上卡住登记）。 */
export const REG_SCAN_MAX_FILES = 4000

const ENV_KEYS = {
  charsPerChunk: 'DSH_VM_REG_CHARS_PER_CHUNK',
  noneDocs: 'DSH_VM_REG_NONE_DOCS',
  noneHumanMessages: 'DSH_VM_REG_NONE_HUMAN_MESSAGES',
  catalogMaxDocs: 'DSH_VM_REG_CATALOG_MAX_DOCS',
  catalogMaxChunks: 'DSH_VM_REG_CATALOG_MAX_CHUNKS',
  catalogSoftDocs: 'DSH_VM_REG_CATALOG_SOFT_DOCS',
  catalogSoftChars: 'DSH_VM_REG_CATALOG_SOFT_CHARS',
  fullMinDocs: 'DSH_VM_REG_FULL_MIN_DOCS',
  fullMinChunks: 'DSH_VM_REG_FULL_MIN_CHUNKS',
  fullMinSessions: 'DSH_VM_REG_FULL_MIN_SESSIONS',
  fullMinChars: 'DSH_VM_REG_FULL_MIN_CHARS',
  scanMaxFiles: 'DSH_VM_REG_SCAN_MAX_FILES',
}

const DEFAULTS_BY_KEY = {
  charsPerChunk: REG_CHARS_PER_CHUNK,
  noneDocs: REG_NONE_DOCS,
  noneHumanMessages: REG_NONE_HUMAN_MESSAGES,
  catalogMaxDocs: REG_CATALOG_MAX_DOCS,
  catalogMaxChunks: REG_CATALOG_MAX_CHUNKS,
  catalogSoftDocs: REG_CATALOG_SOFT_DOCS,
  catalogSoftChars: REG_CATALOG_SOFT_CHARS,
  fullMinDocs: REG_FULL_MIN_DOCS,
  fullMinChunks: REG_FULL_MIN_CHUNKS,
  fullMinSessions: REG_FULL_MIN_SESSIONS,
  fullMinChars: REG_FULL_MIN_CHARS,
  scanMaxFiles: REG_SCAN_MAX_FILES,
}

function envNumber(name, fallback) {
  const raw = process.env[name]
  if (raw == null || raw === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

/** 当前生效的阈值（环境变量 > 常量默认值）。写日志/报告时用它，别硬编码数字。 */
export function regPolicy() {
  const policy = {}
  for (const [key, envName] of Object.entries(ENV_KEYS)) {
    policy[key] = envNumber(envName, DEFAULTS_BY_KEY[key])
  }
  return policy
}

// ---- 路径保护 ---------------------------------------------------------------

// 与 projects.js 的 SYSTEM_PREFIXES 同一口径。这里单独列一份是为了避免
// register-policy ←→ projects 的循环 import；两份都只写「明确的系统/缓存位置」。
const SYSTEM_PREFIXES = [
  'c:\\windows',
  'c:\\program files',
  'c:\\program files (x86)',
  'c:\\programdata',
  'c:\\$recycle.bin',
  join(homedir(), 'appdata'),
  join(homedir(), '.cache'),
  '/proc',
  '/sys',
  '/dev',
  '/usr',
  '/etc',
]

const norm = (p) => {
  try {
    return resolve(p).toLowerCase().replace(/[\\/]+$/, '')
  } catch {
    return ''
  }
}

const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep)

/**
 * 盘根 / 家目录 / 系统前缀：这些位置**永远**不做项目源（不是「内容少」，而是「不该索引」）。
 * 注意这里只管「分档看路径」；硬拦截仍在 projects.js 的 blockedPrefixes（含 data_dir、插件目录）。
 */
export function isProtectedPath(path) {
  if (typeof path !== 'string' || !path.trim()) return false
  const low = norm(path)
  if (!low) return false
  // Windows 盘根：d:\ 或 d:（resolve('D:') 会落到当前目录，这里按字面判）
  if (/^[a-z]:[\\/]?$/i.test(path.trim())) return true
  if (low === '/' || /^[a-z]:$/.test(low)) return true
  const home = norm(homedir())
  if (home && low === home) return true
  // 用户目录的父级（C:\Users）与 macOS/Linux 的 /Users、/home 也不该成为项目源
  const homeParent = home.slice(0, home.lastIndexOf(sep))
  if (homeParent && low === homeParent) return true
  if (low === '/users' || low === '/home' || low === '/root') return true
  return SYSTEM_PREFIXES.some((prefix) => inside(low, norm(prefix)))
}

// ---- 目录扫描（只读，引擎口径） --------------------------------------------

// 与引擎的 _DEFAULT_EXCLUDE_DIRS 同一口径：噪声目录不数。
const NOISE_DIRS = new Set([
  'node_modules',
  '.git',
  '__pycache__',
  'dist',
  'build',
  'out',
  'target',
  'venv',
  '.venv',
  '.cache',
  '.pytest_cache',
  '.next',
  '.nuxt',
  '.tox',
  'addons',
  '3rd_party',
  'third_party',
  'external',
])

const textLength = (content) => {
  if (typeof content === 'string') return content.length
  if (Array.isArray(content)) {
    let total = 0
    for (const part of content) {
      if (typeof part === 'string') total += part.length
      else if (part && typeof part.text === 'string') total += part.text.length
    }
    return total
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text.length
  return 0
}

/**
 * 只读扫一遍目录，返回引擎口径下的 { docs, bytes, chunks, skippedLarge, truncated }。
 *
 * `maxFiles` 是「引擎最多会索引多少个文件」（默认取 project_index.max_files=200）：
 * 扫描本身不截断（为了知道真实文档量），但 `chunks` 按落进上限的那部分字节估算，
 * 这样估块数与真正建出来的块数同量级。
 */
export function surveyDirectory(root, { extensions = ['.md', '.mdx', '.txt', '.rst'], maxFiles = 200, maxFileKb = 512, excludeDirs = [], cap = null } = {}) {
  const policy = regPolicy()
  const scanCap = Number.isFinite(cap) && cap > 0 ? cap : policy.scanMaxFiles
  const exts = new Set((Array.isArray(extensions) && extensions.length ? extensions : ['.md']).map((ext) => String(ext).toLowerCase()))
  const extraSkip = new Set((Array.isArray(excludeDirs) ? excludeDirs : []).map((dir) => String(dir).toLowerCase()))
  const maxBytes = Math.max(1, Number(maxFileKb) || 512) * 1024
  let docs = 0
  let bytes = 0
  let skippedLarge = 0
  let truncated = false
  const stack = [resolve(root)]
  while (stack.length) {
    if (docs >= scanCap) {
      truncated = true
      break
    }
    const dir = stack.pop()
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (docs >= scanCap) {
        truncated = true
        break
      }
      const name = entry.name
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        const low = name.toLowerCase()
        if (NOISE_DIRS.has(low) || extraSkip.has(low)) continue
        stack.push(join(dir, name))
        continue
      }
      if (!entry.isFile()) continue
      const dot = name.lastIndexOf('.')
      if (dot < 0) continue
      if (!exts.has(name.slice(dot).toLowerCase())) continue
      let size = 0
      try {
        size = statSync(join(dir, name)).size
      } catch {
        continue
      }
      if (size > maxBytes) {
        skippedLarge += 1
        continue
      }
      docs += 1
      bytes += size
    }
  }
  const perChunk = Math.max(1, policy.charsPerChunk)
  const indexedDocs = maxFiles > 0 ? Math.min(docs, maxFiles) : docs
  const indexedBytes = docs > 0 ? (bytes * indexedDocs) / docs : 0
  const chunks = indexedDocs > 0 ? Math.max(1, Math.ceil(indexedBytes / perChunk)) : 0
  return { docs, bytes, docsIndexed: indexedDocs, bytesIndexed: Math.round(indexedBytes), chunks, skippedLarge, truncated }
}

/** 从 DSH 会话消息里数「本人消息」条数与字符量（注入的运行时上下文不算）。 */
export function humanStatsFromMessages(messages = []) {
  let userTurns = 0
  let humanChars = 0
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || message.role !== 'user') continue
    const kind = message.source?.kind ?? message.data?.source?.kind ?? null
    // DSH 会把运行时上下文/技能注入成 user 角色；它们不是「用户真的说了话」。
    if (kind && kind !== 'user') continue
    userTurns += 1
    humanChars += textLength(message.content ?? message.data?.content)
  }
  return { userTurns, humanChars }
}

/**
 * 登记时机门：**首条本人消息之后**才自动登记（S3a-3 的核心行为改动）。
 * 会话创建时先只算 scope、不登记；等收到第一条真人消息，再按内容量分档登记。
 */
export function shouldAutoRegister({ userTurns = 0, autoRegister = true } = {}) {
  if (autoRegister === false) return false
  return Number(userTurns) >= 1
}

// ---- 分档 -------------------------------------------------------------------

const boundedWhy = (tier, why, estimatedChunks) => ({ tier, why, estimatedChunks })

/**
 * 把候选目录分到 none / catalog / full 三档。
 * 判定顺序：路径红线 → 一个可索引文档都没有 → 轻量档（只聊过一次且没聊几句）
 * → full（文档量+块数过线 / 第 2 个会话 / ≥1,000 字）→ catalog（文档少 / 块少）→ 兜底 catalog。
 *
 * @param {object} input
 * @param {number} [input.docs]        引擎口径的可索引文档数
 * @param {number} [input.chunks]      估块数（给了就用它；否则用 bytes/533 估）
 * @param {number} [input.bytes]       可索引文档总字节（可选，用来算 chunks）
 * @param {number} [input.sessions]    有本人消息的会话数
 * @param {number} [input.humanChars]  累计本人消息字符数
 * @param {string} [input.path]        目录路径（判盘根/家目录/系统前缀）
 * @returns {{ tier: 'none'|'catalog'|'full', why: string, estimatedChunks: number }}
 */
export function classifyCandidate({ docs = 0, chunks = null, bytes = null, sessions = 0, humanChars = 0, path = '' } = {}) {
  const policy = regPolicy()
  const docCount = Number.isFinite(docs) && docs > 0 ? docs : 0
  const sessionCount = Number.isFinite(sessions) && sessions > 0 ? sessions : 0
  const charCount = Number.isFinite(humanChars) && humanChars > 0 ? humanChars : 0
  let estimatedChunks = 0
  if (Number.isFinite(chunks) && chunks >= 0) estimatedChunks = Math.round(chunks)
  else if (Number.isFinite(bytes) && bytes > 0) estimatedChunks = Math.ceil(bytes / Math.max(1, policy.charsPerChunk))

  // ① 路径红线：盘根 / 家目录 / 系统前缀——不是「内容少」，是「不该索引」
  if (isProtectedPath(path)) {
    return boundedWhy('none', `路径受保护（盘根/家目录/系统前缀）：${path}`, estimatedChunks)
  }

  // ② 一个可索引文档都没有：登记了也建不出正文块，目录卡也只是空清单
  if (docCount <= policy.noneDocs) {
    const suffix = sessionCount > 0 ? `（有 ${sessionCount} 个有本人消息的会话、${charCount} 字，但对话内容本身不进向量库）` : '（也没有本人消息）'
    return boundedWhy('none', `目录里没有可索引文档${suffix}`, 0)
  }
  // ③ 轻量档优先：文档不算少但「只聊过一次、没聊几句」——先建目录卡，等要用再展开。
  //    这条必须在 full 的「文档量+块数」之前判，否则一次粘贴大文件就会把新项目直接升 full。
  if (docCount <= policy.catalogSoftDocs && sessionCount <= 1 && charCount < policy.catalogSoftChars) {
    return boundedWhy('catalog', `文档 ${docCount} 个但只有 ${sessionCount || 1} 个会话、${charCount} 字（<${policy.catalogSoftChars}），先建目录卡`, estimatedChunks)
  }

  // ④ full：文档量与块数都过线，或明显在用（第 2 个有消息会话 / 累计 1,000 字以上）
  if (docCount >= policy.fullMinDocs && estimatedChunks >= policy.fullMinChunks) {
    return boundedWhy('full', `文档 ${docCount} 个、估块 ${estimatedChunks} 块（超过轻量线 ${policy.fullMinDocs - 1} 文档 / ${policy.fullMinChunks - 1} 块）`, estimatedChunks)
  }
  if (sessionCount >= policy.fullMinSessions) {
    return boundedWhy('full', `有 ${sessionCount} 个有本人消息的会话（≥${policy.fullMinSessions}）`, estimatedChunks)
  }
  if (charCount >= policy.fullMinChars) {
    return boundedWhy('full', `累计本人消息 ${charCount} 字（≥${policy.fullMinChars}）`, estimatedChunks)
  }

  // ⑤ catalog：文档很少 / 块很少——先建目录卡，等要用再展开
  if (docCount <= policy.catalogMaxDocs) {
    return boundedWhy('catalog', `文档 ${docCount} 个（≤${policy.catalogMaxDocs}），先建目录卡`, estimatedChunks)
  }
  if (estimatedChunks <= policy.catalogMaxChunks) {
    return boundedWhy('catalog', `估块 ${estimatedChunks} 块（≤${policy.catalogMaxChunks}），先建目录卡`, estimatedChunks)
  }

  // ⑥ 兜底：没命中明确边界时保守起步（建目录卡几乎不花时间，升档随时可做）
  return boundedWhy('catalog', `未命中明确边界（文档 ${docCount} / 估块 ${estimatedChunks} / 会话 ${sessionCount} / ${charCount} 字），保守先建目录卡`, estimatedChunks)
}
