import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'

import { PLUGIN_DIR, clone, engineDir, readConfig, writeConfig } from './config.js'
import { classifyCandidate, surveyDirectory } from './register-policy.js'

/**
 * Cross-drive project sources.
 *
 * The engine indexes `config.sources` (memory/, harness-project/) plus
 * `config.project_sources` — an array this module maintains. A session whose
 * working directory is on E:\ or F:\ therefore gets its own docs indexed and
 * retrievable, without a second code path: it is just another source.
 *
 * Two guard rails keep this safe on a machine with a nearly full C: drive and a
 * CPU-only embedding model:
 *   - only text-like extensions (project_index.extensions), with per-file and
 *     per-source caps, and noise directories skipped in the engine;
 *   - a directory that already sits *inside* an existing full source is not registered
 *     again, so the same files are never indexed twice under two labels. (A directory
 *     that merely *contains* a source — e.g. the workspace root that holds memory/ and
 *     harness-project/ — is a legitimate new source, see the covered check below.)
 */

// Never register these: system trees, other apps, and DSH's own caches. Indexing
// them would burn minutes of CPU embedding and produce noise.
// 只拦「明确的系统/缓存位置」，不写死任何一台机器的用户名或盘符：
// 其余该拦的目录（索引自己的 data_dir、引擎目录、插件目录）在运行时动态算，
// 因为它们随 config.json 变——写死的清单迟早和真实安装对不上。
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

function blockedPrefixes(config = null) {
  const list = [...SYSTEM_PREFIXES]
  for (const extra of [config?.data_dir, engineDir(), PLUGIN_DIR]) {
    if (typeof extra === 'string' && extra.trim()) list.push(norm(extra))
  }
  return list.map((item) => norm(item))
}

const norm = (p) => resolve(p).toLowerCase().replace(/[\\/]+$/, '')
const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep)

/** Serialize read-modify-write of the shared config file inside this process. */
let chain = Promise.resolve()
function serial(task) {
  const next = chain.then(task, task)
  chain = next.catch(() => {})
  return next
}

export function labelFor(root) {
  const abs = resolve(root)
  const drive = (abs.match(/^([A-Za-z]):/) || [])[1]
  // 保留 Unicode 字母数字：中文目录名会退化成 "d--" 这样的标签，既难辨认也难在搜索结果里区分
  // （历史源 proj-d-- 仍按旧 label 工作，改名只影响新登记的目录）
  const raw = basename(abs)
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}_.-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()
  const base = raw || 'root'
  return `${drive ? drive.toLowerCase() : 'x'}-${base}`
}

export function projectNameFor(root) {
  return `proj-${labelFor(root)}`
}

export async function listProjects() {
  const { config, error } = await readConfig()
  return {
    projects: Array.isArray(config.project_sources) ? config.project_sources : [],
    settings: config.project_index || {},
    error,
  }
}

/**
 * Register one directory as a project source. Idempotent by normalized path.
 * Returns { ok, added, source?, reason? } and never throws for a "not now" case.
 *
 * `auto:true`（自动登记）会先过 register-policy 的分档：none 直接跳过（skipped + why），
 * catalog 在源上写 `mode:"catalog"`（引擎只建目录卡），full 维持原样。
 * 不传 `auto`/`candidate` 的调用（设置页手动添加）保持旧行为。
 */
// 代码扩展名白名单：project_index.code_index=false 时从源里剔除，
// 这样关掉代码索引不需要用户手动改每个源。
const CODE_EXTS = new Set([
  '.py', '.pyw', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts',
  '.cs', '.gd', '.lua',
])

function pickExtensions(list, settings = {}) {
  const base = Array.isArray(list) && list.length ? list : ['.md', '.mdx', '.txt', '.rst']
  if (settings.code_index !== false) return base
  const kept = base.filter((ext) => !CODE_EXTS.has(String(ext).toLowerCase()))
  return kept.length ? kept : ['.md']
}

export async function registerProject(root, { extensions, maxFiles, maxFileKb, auto = false, candidate = null } = {}) {
  const abs = resolve(root)
  return serial(async () => {
    if (!existsSync(abs)) return { ok: false, reason: `目录不存在：${abs}` }
    const low = norm(abs)
    if (blockedPrefixes().some((prefix) => inside(low, prefix))) {
      return { ok: false, reason: `系统/缓存目录不索引：${abs}` }
    }

    const { config } = await readConfig()
    const list = Array.isArray(config.project_sources) ? config.project_sources : []
    const settings = config.project_index || {}
    const fixed = Array.isArray(config.sources) ? config.sources : []

    // 幂等返回：root 完全相同的已登记项目源。这里**不算 covered**——index.js 会把
    // entry.covered 当成「目录已在现有源里」，从而跳过自动索引，第二次进入同一项目就再也不索引。
    const found = list.find((item) => item?.root && norm(item.root) === low)
    if (found) return { ok: true, added: false, source: found }

    // covered：只认「目标目录落在某个已登记源 root 之内」这一个方向，且源真的会索引正文。
    // 反方向（目标**包含**源）不算覆盖：工作区根（如 <workspace>）必然包含 memory /
    // harness-project，旧代码把「包含」也判覆盖，工作区根就永远登记不上（S3b bug）。
    // 两类源不构成覆盖：
    //   - catalog 模式（引擎只建目录卡、不索引正文，盖不住目标目录的内容）；
    //   - enabled:false（引擎本来就不索引它，不该遮住真正要用的子目录）。
    // 固定源没有 mode，按 full 算。catalog 这一条有单测守着（vm-scope-unit.mjs ⑧）。
    for (const source of [...fixed, ...list]) {
      if (!source?.root) continue
      if (source.mode === 'catalog' || source.enabled === false) continue
      const rootLow = norm(source.root)
      if (!inside(low, rootLow)) continue
      return { ok: true, added: false, covered: true, source: { name: source.name, root: source.root } }
    }

    // S3a-3：自动登记先按内容量 / 会话质量分档（D5 阈值见 register-policy.js）。
    // 手动登记（routes.js 里点「添加」）不传 auto，行为与以前完全一致：用户点名要加就加。
    let verdict = null
    if (auto || candidate) {
      const stats = surveyDirectory(abs, {
        extensions: pickExtensions(extensions || settings.extensions, settings),
        maxFiles: maxFiles || settings.max_files || 200,
        maxFileKb: maxFileKb || settings.max_file_kb || 512,
        excludeDirs: settings.exclude_dirs,
      })
      verdict = classifyCandidate({
        docs: stats.docs,
        chunks: stats.chunks,
        sessions: candidate?.sessions ?? 1,
        humanChars: candidate?.humanChars ?? 0,
        path: abs,
      })
      if (verdict.tier === 'none') {
        // 不写 config：空源/受保护路径登记进来只会白花索引时间（Downloads 那种）。
        return {
          ok: true,
          added: false,
          skipped: true,
          tier: 'none',
          why: verdict.why,
          estimatedChunks: verdict.estimatedChunks,
          files: stats.docs,
        }
      }
    }

    const baseLabel = labelFor(abs)
    let label = baseLabel
    for (let i = 2; list.some((item) => item.label === label); i += 1) label = `${baseLabel}-${i}`
    const source = {
      name: `proj-${label}`,
      label,
      root: abs,
      globs: ['**/*'],
      extensions: pickExtensions(extensions || settings.extensions, settings),
      max_files: maxFiles || settings.max_files || 200,
      max_file_kb: maxFileKb || settings.max_file_kb || 512,
      enabled: true,
      added_at: new Date().toISOString(),
    }
    // catalog 档：只登记目录卡（引擎侧冷源模式，正文不切块）。
    if (verdict?.tier === 'catalog') source.mode = 'catalog'

    const next = clone(config)
    next.project_sources = [...list, source]
    await writeConfig(next)
    return { ok: true, added: true, source, tier: verdict?.tier, why: verdict?.why, estimatedChunks: verdict?.estimatedChunks }
  })
}

export async function removeProject(name) {
  return serial(async () => {
    const { config } = await readConfig()
    const list = Array.isArray(config.project_sources) ? config.project_sources : []
    const kept = list.filter((item) => item?.name !== name)
    if (kept.length === list.length) return { ok: false, reason: `没有这个项目源：${name}` }
    const next = clone(config)
    next.project_sources = kept
    await writeConfig(next)
    return { ok: true, removed: name, remaining: kept.length }
  })
}

/** Source names that a recall in this directory may search. `null` = no filter. */
export async function recallScopeFor(root, { scoped = true, config: preset = null } = {}) {
  if (!scoped) return null
  const config = preset || (await readConfig()).config
  const scope = ['memory']
  // 会话卡片（旧会话压缩摘要）走同一个向量库，跨会话也靠它：默认一直参与
  if (Array.isArray(config.sources) && config.sources.some((item) => item && item.name === 'cards')) scope.push('cards')
  if (!root) return scope
  const low = norm(root)
  // ① 项目源：只认「cwd 落在源 root 之内」，多个命中取 root 最长（嵌套时子源优先），
  // 并且跳过 enabled:false —— 否则工作区根会被「位于它下面」的兄弟项目反向命中（Math0 事故），
  // 而一个已禁用的父目录会遮住真正该用的子源（DSK / 机器视觉）。
  const projects = (Array.isArray(config.project_sources) ? config.project_sources : []).filter(
    (item) => item?.root && item.enabled !== false,
  )
  let hit = null
  let hitLen = -1
  for (const item of projects) {
    const rootLow = norm(item.root)
    if (!inside(low, rootLow)) continue
    if (rootLow.length > hitLen) {
      hit = item
      hitLen = rootLow.length
    }
  }
  if (hit) {
    scope.push(hit.name)
    // 并集：root 落在命中源 root 之内、且会索引正文的固定源（memory / harness-project …）。
    // 工作区根一旦登记成项目源，notes 库就成了它的子目录；只返回命中源的话，在根目录
    // 开会就搜不到自己的笔记库（S3b 作用域 bug）。只并「在它之内」这一个方向——反方向
    // 会让任意项目都把无关的 notes 库全带上；enabled:false 的源照旧跳过。
    const hitLow = norm(hit.root)
    for (const source of Array.isArray(config.sources) ? config.sources : []) {
      if (!source?.root || source.enabled === false) continue
      if (inside(norm(source.root), hitLow)) scope.push(source.name)
    }
    return [...new Set(scope)]
  }
  // ② 没被任何项目源覆盖时，回退到固定源（memory / harness-project / cards）：双向包含都算，
  // 保持「工作区根也能搜到笔记库」的语义。此处同样跳过 enabled:false 的源。
  for (const source of Array.isArray(config.sources) ? config.sources : []) {
    if (!source?.root || source.enabled === false) continue
    const rootLow = norm(source.root)
    if (inside(low, rootLow) || inside(rootLow, low)) scope.push(source.name)
  }
  return [...new Set(scope)]
}

/** Normalized absolute path, exported for the session-prefs layer and the routes. */
export function normalizeRoot(root) {
  return norm(root)
}

/**
 * 选「这个目录属于哪个项目源」，三层优先级（命中口径与 recallScopeFor 一致）：
 *   ① root 完全相同 → 精确命中优先：工作区根 / 项目根都走这条，不会被列表里排在前面、
 *      根目录在它下面的子源（proj-*-math0 之类）抢走；
 *   ② 无精确源时，找「root 落在这个源目录之内」的源，取 root 最长（路径最深）的一个 →
 *      嵌套子目录归最近的父源，不会误挂到更外层的工作区根；
 *   ③ 都没有时才回退到「这个源目录在 root 之内」的源，取最外层（路径最短）那个 →
 *      父目录还没登记成源时（如工作区根已登记前的中间态），结果稳定落在最上层项目上，
 *      而不是随列表顺序随机命中某个孙目录。
 *   三档都只挑 enabled !== false 的源（与 recallScopeFor 口径一致）：禁用的历史重复源
 *   （如同一 root 的 proj-d-dsk 已停用、proj-d-dsk-root 在启用）不许抢走精确命中。
 */
export function projectSourceFor(config, root) {
  if (!root) return null
  let low
  try {
    low = norm(root)
  } catch {
    return null
  }
  const list = (Array.isArray(config?.project_sources) ? config.project_sources : []).filter((item) => item?.root && item?.enabled !== false)
  const exact = list.find((item) => norm(item.root) === low)
  if (exact) return exact
  let nearest = null // ② 源目录包含 root：取 root 最长（最近）的那个
  let nearestLow = ''
  let outermost = null // ③ root 包含源目录：取路径最短（最外层）的那个
  let outermostLow = null
  for (const item of list) {
    const rootLow = norm(item.root)
    if (inside(low, rootLow)) {
      if (rootLow.length > nearestLow.length) {
        nearest = item
        nearestLow = rootLow
      }
    } else if (inside(rootLow, low) && (outermostLow === null || rootLow.length < outermostLow.length)) {
      outermost = item
      outermostLow = rootLow
    }
  }
  return nearest || outermost
}

/**
 * Scope for 「仅本项目」: the project source alone, never memory/.
 * When the directory is covered by fixed sources instead (the shared notes repo and its
 * subdirectories), its own docs are those fixed sources minus `memory` — so the
 * main workspace still gets a meaningful "project only" answer.
 * An empty array is meaningful: "this directory has no project docs yet", and the
 * caller must skip the search instead of falling back to a global one.
 */
export async function projectScopeOnly(root, { config: preset = null } = {}) {
  const config = preset || (await readConfig()).config
  const source = projectSourceFor(config, root)
  if (source) return [source.name]
  if (!root) return []
  const low = norm(root)
  const names = []
  for (const item of Array.isArray(config.sources) ? config.sources : []) {
    if (!item?.root || item.name === 'memory') continue
    const rootLow = norm(item.root)
    if (inside(low, rootLow) || inside(rootLow, low)) names.push(item.name)
  }
  return [...new Set(names)]
}

/** Flip one project source's `enabled` flag (the engine skips disabled sources). */
export async function setProjectEnabled(name, enabled = true) {
  return serial(async () => {
    const { config } = await readConfig()
    const list = Array.isArray(config.project_sources) ? config.project_sources : []
    const index = list.findIndex((item) => item?.name === name)
    if (index < 0) return { ok: false, reason: `没有这个项目源：${name}` }
    const flag = enabled !== false
    const next = clone(config)
    next.project_sources = list.map((item, i) => (i === index ? { ...item, enabled: flag } : item))
    await writeConfig(next)
    return { ok: true, name, enabled: flag, source: next.project_sources[index] }
  })
}
