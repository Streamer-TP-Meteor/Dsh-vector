// 展开①：直接在本机读「源内原文」（不 spawn CLI、不碰嵌入服务，毫秒级）。
//
// 围栏口径照引擎 read_source_file（vindex.py:3603 起）抄：
//   · 只允许读「已配置源的 root」或 data_dir 之内的文件；
//   · realpath + normcase 之后做前缀校验（防符号链接逃逸、Windows 大小写差异）；
//   · 扩展名白名单 .md/.mdx/.txt/.rst，单文件 ≤5MB；
//   · 错误码与引擎同名：not_found / not_configured_root / not_text / too_large。
// 三级展开：
//   ① readSourceFile → 直接读原文（本文件上半部）；
//   ② expandFiles    → 只重建指定文件/目录（引擎 --files，整体一次构建）；
//   ③ expandSource   → 整源升档：写意图档 mode=full + 起单源索引任务 + 写展开痕迹。
// ②③ 只在内存里改 config 副本，写盘/起任务走 config.js 与 supervisor.js 的既有入口。
import { copyFileSync, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'

import { writeConfig } from './config.js'
import { activeJob } from './jobs.js'
import {
  estimateSourceVolume,
  flushTierState,
  noteExplicit,
  setSourceMode,
  sourceList,
  tierSettings,
} from './memory-tiers.js'
import { startIndexTask } from './supervisor.js'

export const READ_TEXT_EXTS = ['.md', '.mdx', '.txt', '.rst']
export const DEFAULT_MAX_BYTES = 40000
export const HARD_MAX_BYTES = 200000
export const MAX_FILE_BYTES = 5 * 1024 * 1024
export const MAX_RANGE_LINES = 800
export const DEFAULT_WINDOW_LINES = 400
/** 展开②一次最多点名多少个文件/目录。 */
export const MAX_FILES_TARGETS = 50

const IS_WINDOWS = process.platform === 'win32'
const LOWERCASE = (value) => (IS_WINDOWS ? String(value).toLowerCase() : String(value))
const stripTrailingSep = (value) => String(value).replace(/[\\/]+$/, '')

function realPathOf(target) {
  try {
    return realpathSync.native(target)
  } catch {
    try {
      return realpathSync(target)
    } catch {
      return target
    }
  }
}

function fail(code, path, message, extra = {}) {
  return { ok: false, error: code, code, path: String(path ?? ''), message, ...extra }
}

/**
 * 可读 root 清单：sources + project_sources + data_dir。
 * label 口径与引擎 rel() 一致（label → name → basename），用来拼展示路径与解析「标签/相对路径」。
 */
export function sourceRoots(config = {}) {
  const roots = []
  const add = (entry, kind) => {
    if (!entry || typeof entry !== 'object' || entry.enabled === false) return
    const rawRoot = String(entry.root || '').trim()
    if (!rawRoot) return
    const root = realPathOf(resolve(rawRoot))
    const label = String(entry.label || entry.name || basename(root) || '').trim() || basename(root)
    roots.push({ name: String(entry.name || label), label, kind, root, key: LOWERCASE(stripTrailingSep(root)) })
  }
  for (const entry of Array.isArray(config.sources) ? config.sources : []) add(entry, 'source')
  for (const entry of Array.isArray(config.project_sources) ? config.project_sources : []) add(entry, 'project')
  const dataDir = String(config.data_dir || '').trim()
  if (dataDir) add({ name: 'data', label: basename(stripTrailingSep(resolve(dataDir))) || 'data', root: dataDir }, 'data')
  return roots
}

/** 相对路径按「源标签/相对路径」和「相对各源 root」两种口径依次试；绝对路径直接用。 */
function candidatePaths(roots, raw) {
  if (isAbsolute(raw)) return [resolve(raw)]
  const cleaned = raw.replace(/^[\\/]+/, '')
  const [first, ...restParts] = cleaned.split(/[\\/]/)
  const rest = restParts.join('/')
  const out = []
  const named = roots.filter(
    (root) =>
      (root.label && LOWERCASE(root.label) === LOWERCASE(first)) ||
      (root.name && LOWERCASE(root.name) === LOWERCASE(first)),
  )
  for (const root of named) out.push(rest ? join(root.root, rest) : root.root)
  for (const root of roots) out.push(join(root.root, cleaned))
  return out
}

/**
 * 路径 → 命中 root 的绝对路径。越界一律 not_configured_root（先 realpath，再判前缀）。
 * 返回 { ok:true, abs, root, label, name, kind, rel, display } 或 { ok:false, code, message }。
 */
export function resolveSourcePath(config, rawPath) {
  const raw = String(rawPath ?? '').trim()
  if (!raw) return fail('not_found', raw, '路径为空：需要源内文件的路径（绝对路径、源标签/相对路径，或相对源 root 的路径）')
  const roots = sourceRoots(config)
  const candidates = candidatePaths(roots, raw)
  let abs = ''
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      abs = candidate
      break
    }
  }
  if (!abs) abs = candidates[0] || raw
  const real = realPathOf(abs)
  const key = LOWERCASE(stripTrailingSep(real))
  let hit = null
  for (const root of roots) {
    if (key === root.key || key.startsWith(root.key + sep) || key.startsWith(`${root.key}/`)) {
      if (!hit || root.key.length > hit.key.length) hit = root
    }
  }
  if (!hit) return fail('not_configured_root', raw, '路径不在任何已配置源的 root 之内（拒绝越界读取）')
  const rel = stripTrailingSep(real).slice(hit.root.length).replace(/^[\\/]+/, '').replace(/\\/g, '/')
  return {
    ok: true,
    abs: real,
    root: hit.root,
    label: hit.label,
    name: hit.name,
    kind: hit.kind,
    rel,
    display: rel ? `${hit.label}/${rel}` : hit.label,
  }
}

/**
 * lines="A-B"（1 起、含两端）。兼容 ～ / — / – / ~ 分隔符，与 vsearch.py 的 _parse_lines 同口径。
 * 返回 null（没给 lines）或 { start, end } 或 { error, code }。
 */
export function parseLines(spec) {
  const raw = String(spec ?? '').trim()
  if (!raw) return null
  const text = raw.replace(/[～–—~]/g, '-')
  if (!text.includes('-')) return { error: `lines 需要 A-B 形式（例如 1-40），收到：${raw}`, code: 'not_text' }
  const [rawA, rawB] = text.split('-', 2)
  const start = Number(rawA)
  const end = Number(rawB)
  if (!Number.isInteger(start) || !Number.isInteger(end)) {
    return { error: `lines 的行号必须是整数（例如 1-40），收到：${raw}`, code: 'not_text' }
  }
  if (start < 1 || end < start) {
    return { error: `lines 需满足 1 <= 起行 <= 止行（收到 ${start}-${end}）`, code: 'not_text' }
  }
  if (end - start + 1 > MAX_RANGE_LINES) {
    return {
      error: `单次最多读 ${MAX_RANGE_LINES} 行（收到 ${start}-${end} 共 ${end - start + 1} 行），请缩小 lines 分几次读`,
      code: 'too_large',
    }
  }
  return { start, end }
}

function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(String(text), 'utf8')
  if (buf.length <= maxBytes) return String(text)
  let cut = Math.max(0, maxBytes)
  while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut -= 1
  return buf.subarray(0, cut).toString('utf8')
}

/**
 * 读源内文本文件。
 * @param {object} config  readConfig().config
 * @param {object} options { path, lines, max_bytes }
 * @returns 成功：{ ok:true, mode:'read', kind:'body', path, abs, root, src, linesTotal,
 *                  startLine, endLine, returnedLines, bytes, size, truncated, next, text }
 *          失败：{ ok:false, code, error, path, message }
 */
export function readSourceFile(config, { path: rawPath, lines: rawLines, max_bytes: rawMaxBytes } = {}) {
  let want = Number(rawMaxBytes)
  if (!Number.isFinite(want) || want <= 0) want = DEFAULT_MAX_BYTES
  want = Math.floor(want)
  if (want > HARD_MAX_BYTES) {
    return fail(
      'too_large',
      rawPath,
      `max_bytes=${want} 超过硬上限 ${HARD_MAX_BYTES}（需要更大范围时请缩小 lines 分几次读）`,
    )
  }

  const resolved = resolveSourcePath(config, rawPath)
  if (!resolved.ok) return resolved
  if (!existsSync(resolved.abs)) return fail('not_found', resolved.display, `文件不存在：${resolved.display}`)

  let st
  try {
    st = statSync(resolved.abs)
  } catch (error) {
    return fail('not_found', resolved.display, `取文件大小失败：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!st.isFile()) return fail('not_text', resolved.display, '不是普通文件（目录/设备）')
  const ext = (/\.[^./\\]+$/.exec(resolved.abs) || [''])[0].toLowerCase()
  if (!READ_TEXT_EXTS.includes(ext)) {
    return fail('not_text', resolved.display, `只允许读文本文件 ${READ_TEXT_EXTS.join('/')}，当前是 ${ext || '无扩展名'}`)
  }
  if (st.size > MAX_FILE_BYTES) {
    return fail('too_large', resolved.display, `文件 ${(st.size / 1024 / 1024).toFixed(1)}MB 超过 ${MAX_FILE_BYTES / 1024 / 1024}MB 读取上限`)
  }

  const parsed = parseLines(rawLines)
  if (parsed && parsed.error) return fail(parsed.code || 'not_text', resolved.display, parsed.error)

  let text
  try {
    text = readFileSync(resolved.abs, 'utf8')
  } catch (error) {
    return fail('not_found', resolved.display, `读取失败：${error instanceof Error ? error.message : String(error)}`)
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  const all = text === '' ? [] : text.split(/\r?\n/)
  if (all.length && all[all.length - 1] === '') all.pop()
  const linesTotal = all.length

  const base = {
    ok: true,
    mode: 'read',
    kind: 'body',
    path: resolved.display,
    abs: resolved.abs,
    root: resolved.root,
    src: resolved.label,
    size: st.size,
    linesTotal,
  }

  if (parsed && parsed.start > linesTotal) {
    return fail('not_text', resolved.display, `文件只有 ${linesTotal} 行，请求的 ${parsed.start}-${parsed.end} 超出末尾`)
  }
  if (!linesTotal) {
    return { ...base, startLine: 0, endLine: 0, returnedLines: 0, bytes: 0, truncated: false, next: null, text: '' }
  }

  const windowStart = parsed ? parsed.start : 1
  const windowEnd = parsed ? parsed.end : Math.min(linesTotal, DEFAULT_WINDOW_LINES)
  const picked = all.slice(windowStart - 1, Math.min(windowEnd, linesTotal))
  const prefix = (lineNo) => `${String(lineNo).padStart(4, ' ')}| `
  const numbered = []
  let used = 0
  let hitByteLimit = false
  for (let i = 0; i < picked.length; i += 1) {
    const line = prefix(windowStart + i) + picked[i]
    const lineBytes = Buffer.byteLength(line, 'utf8')
    const separator = numbered.length ? 1 : 0
    if (used + separator + lineBytes > want) {
      // 单行就超预算时也要给点内容（截断这一行），否则模型拿不到任何线索。
      if (!numbered.length) {
        numbered.push(truncateUtf8(line, want))
        used = Buffer.byteLength(numbered[0], 'utf8')
      }
      hitByteLimit = true
      break
    }
    numbered.push(line)
    used += separator + lineBytes
  }

  const startLine = windowStart
  const endLine = numbered.length ? windowStart + numbered.length - 1 : startLine - 1
  const truncated = hitByteLimit || (!parsed && windowEnd < linesTotal)
  let next = null
  if (truncated && endLine < linesTotal && endLine >= 0) {
    const nextStart = endLine + 1
    const width = Math.max(1, numbered.length)
    next = { lines: `${nextStart}-${Math.min(linesTotal, nextStart + width - 1)}` }
  }
  return {
    ...base,
    startLine,
    endLine,
    returnedLines: numbered.length,
    bytes: used,
    truncated,
    next,
    text: numbered.join('\n'),
  }
}

/** 把 readSourceFile 的结果渲染成给模型看的文本（tools.js 的 render 直接用）。 */
export function renderExpandedRead(value = {}) {
  if (value?.ok === false) {
    const code = value.code || value.error || 'unknown'
    const where = value.path ? `（path=${value.path}）` : ''
    return `【展开失败】code=${code} · ${value.message || '未知错误'}${where}`
  }
  const bytes = Number(value.bytes || 0)
  const kb = bytes >= 10240 ? `${Math.round(bytes / 1024)}` : `${(bytes / 1024).toFixed(1)}`
  const lines = [`【原文】${value.path}（行 ${value.startLine}–${value.endLine} / 共 ${value.linesTotal}）· 读 ${kb} KB`]
  if (value.text) lines.push(String(value.text))
  if (value.truncated) {
    const safePath = String(value.path || '').replace(/"/g, "'")
    const hint = value.next?.lines
      ? `vmemory_expand(path="${safePath}", lines="${value.next.lines}")`
      : '缩小 lines 再读'
    lines.push(`（已截断；继续：${hint}）`)
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// 展开②：按文件（子集）重建索引
// 走引擎 index --files（supervisor.startIndexTask 的 files 形参），整体一次构建；
// 不经过 per_source 分组，也不改意图档。catalog 源在这里没有意义（按文件本来
// 就不需要先切 full），但产品口径上仍拒绝并提示改走整源展开。
// ---------------------------------------------------------------------------

function lastLineText(value) {
  const text = String(value instanceof Error ? value.message : value ?? '')
  const parts = text.split(/\r?\n/).filter((line) => line.trim())
  return parts.length ? parts[parts.length - 1].trim() : ''
}

function pathExt(target) {
  const hit = /\.[^./\\]+$/.exec(String(target || ''))
  return hit ? hit[0].toLowerCase() : ''
}

/**
 * 把 paths 解析成「同一源内的绝对文件/目录清单」。
 * 复用展开①的围栏（resolveSourcePath），额外要求：都落在同一个源、catalog 源拒绝。
 */
export function resolveExpandTargets(config, rawPaths) {
  const list = Array.isArray(rawPaths) ? rawPaths : rawPaths ? [rawPaths] : []
  const cleaned = list.map((item) => String(item ?? '').trim()).filter(Boolean)
  if (!cleaned.length) {
    return fail('bad_request', '', `paths 为空：需要同一源内的文件或目录（最多 ${MAX_FILES_TARGETS} 项）`)
  }
  if (cleaned.length > MAX_FILES_TARGETS) {
    return fail(
      'too_many_files',
      '',
      `paths 最多 ${MAX_FILES_TARGETS} 项（收到 ${cleaned.length}）；请分几次展开，或改走 scope="source"`,
    )
  }
  const seen = new Set()
  const targets = []
  for (const raw of cleaned) {
    const resolved = resolveSourcePath(config, raw)
    if (!resolved.ok) return resolved
    let info
    try {
      info = statSync(resolved.abs)
    } catch {
      return fail('not_found', resolved.display, `文件不存在：${resolved.display}`)
    }
    const isDir = info.isDirectory()
    if (!isDir) {
      const ext = pathExt(resolved.abs)
      if (!READ_TEXT_EXTS.includes(ext)) {
        return fail('not_text', resolved.display, `只允许 ${READ_TEXT_EXTS.join(' / ')} 文件或目录，当前是 ${ext || '无扩展名'}`)
      }
      if (info.size > MAX_FILE_BYTES) {
        return fail('too_large', resolved.display, `单个文件 ${info.size} 字节超过 ${MAX_FILE_BYTES} 字节上限`)
      }
    }
    const key = LOWERCASE(stripTrailingSep(resolved.abs))
    if (seen.has(key)) continue
    seen.add(key)
    targets.push({ ...resolved, isDir, bytes: isDir ? 0 : info.size })
  }
  const srcNames = [...new Set(targets.map((item) => item.name))]
  if (srcNames.length > 1) {
    return fail(
      'mixed_sources',
      '',
      `paths 必须都在同一个源内（收到 ${srcNames.join('、')}）；请按源分成几次展开`,
      { sources: srcNames },
    )
  }
  if (targets[0].kind === 'data') {
    return fail('not_source', targets[0].display, '数据目录（卡片/归档）不是索引源，请用 path 读原文')
  }
  const source = sourceList(config).find((item) => item.name === targets[0].name) || null
  const src = source?.label || targets[0].label
  if (source && source.intentMode === 'catalog') {
    return fail(
      'catalog_source',
      targets[0].display,
      `源「${src}」当前是目录卡档（catalog），按文件重建不适用；请改走整源展开 vmemory_expand(scope="source", name="${source.name}")`,
      { name: source.name, src },
    )
  }
  return { ok: true, src, source, targets, files: targets.map((item) => item.abs) }
}

/**
 * 展开②：按文件重建索引。
 * @param {object} config 插件配置
 * @param {{paths?:string[]|string, path?:string}} args
 * @param {object} [deps] 单测注入（startIndexTask）
 */
export async function expandFiles(config, args = {}, deps = {}) {
  const startTask = typeof deps.startIndexTask === 'function' ? deps.startIndexTask : startIndexTask
  const note = typeof deps.noteExplicit === 'function' ? deps.noteExplicit : noteExplicit
  const resolved = resolveExpandTargets(config, args.paths ?? args.path)
  if (!resolved.ok) return resolved
  const src = resolved.src
  const name = resolved.source?.name || resolved.targets[0].name
  const label = `展开索引：${src}（${resolved.targets.length} 项）`
  const started = startTask(config, {
    force: false,
    only: [],
    files: resolved.files,
    label,
    scope: 'manual',
    reason: 'expand',
  })
  if (!started || started.ok !== true) {
    return {
      ok: false,
      code: started?.code || 'job_running',
      error: 'job_running',
      path: '',
      name,
      src,
      jobId: started?.job?.id || null,
      jobLabel: started?.job?.label || null,
      message: lastLineText(started?.error) || '已有任务在运行；等它结束后再展开',
    }
  }
  try {
    note(config, name, 'expand', { flush: true })
  } catch {
    // 痕迹写失败不影响索引任务本身
  }
  return {
    ok: true,
    mode: 'index_files',
    level: 2,
    name,
    src,
    files: resolved.files,
    fileCount: resolved.files.length,
    dirCount: resolved.targets.filter((item) => item.isDir).length,
    jobId: started.job?.id || null,
    jobLabel: started.job?.label || label,
    jobStatus: started.job?.status || 'running',
    next: {
      hint: `索引完成后用 vmemory_search 重查；进度看任务条或 vmemory_status（任务 ${started.job?.id || '?'}）`,
    },
  }
}

// ---------------------------------------------------------------------------
// 展开③：整源升档（目录卡 → 正文）
// 顺序照 plan §5：sourceList → estimateSourceVolume → 体积闸 → setSourceMode
// → writeConfig → startIndexTask(only:[name]) → noteExplicit(...,'expand')。
// v1 不提供 allow_huge：超过 hot_max_chunks 直接拒绝，让用户按需按文件展开。
// ---------------------------------------------------------------------------

function stampNow() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** 写 config 之前留一份带时间戳的备份（返回备份路径；不覆盖已有备份）。 */
function backupConfigFile(configPath) {
  const path = String(configPath || '').trim()
  if (!path || !existsSync(path)) return null
  const target = `${path}.bak-${stampNow()}`
  try {
    copyFileSync(path, target)
    return target
  } catch {
    return null
  }
}

function findSource(config, rawName) {
  const key = String(rawName || '').trim()
  const sources = sourceList(config)
  const lower = key.toLowerCase()
  return (
    sources.find((item) => item.name === key) ||
    sources.find((item) => item.label === key) ||
    sources.find((item) => String(item.name).toLowerCase() === lower || String(item.label).toLowerCase() === lower) ||
    null
  )
}

/**
 * 展开③：把 catalog/文件卡档的源升到 full，并起单源索引任务。
 * @param {object} config 插件配置（只读；写盘用 writeConfig 的副本）
 * @param {{name?:string, source?:string}} args
 * @param {object} [deps] 单测注入（startIndexTask/estimateSourceVolume/writeConfig/noteExplicit/flushTierState/sourceList/activeJob）
 */
export async function expandSource(config, args = {}, deps = {}) {
  const startTask = typeof deps.startIndexTask === 'function' ? deps.startIndexTask : startIndexTask
  const estimate = typeof deps.estimateSourceVolume === 'function' ? deps.estimateSourceVolume : estimateSourceVolume
  const write = typeof deps.writeConfig === 'function' ? deps.writeConfig : writeConfig
  const note = typeof deps.noteExplicit === 'function' ? deps.noteExplicit : noteExplicit
  const flush = typeof deps.flushTierState === 'function' ? deps.flushTierState : flushTierState
  const running = typeof deps.activeJob === 'function' ? deps.activeJob : activeJob

  const rawName = String(args.name ?? args.source ?? '').trim()
  if (!rawName) return fail('bad_request', '', '整源展开需要 name（源名或标签）')
  const hit = findSource(config, rawName)
  if (!hit) {
    const available = sourceList(config).map((item) => `${item.label}（${item.name}）`).join('、') || '无'
    return fail('no_matching_source', rawName, `没有匹配的源：${rawName}（可用的源：${available}）`)
  }
  if (hit.enabled === false) {
    return fail('source_disabled', hit.label, `源「${hit.label}」已禁用：请先在设置里启用再展开`)
  }
  const hotMax = tierSettings(config).hot_max_chunks
  const volume = estimate(hit, config)
  const rawChunks = volume?.estFullChunks
  const estFullChunks =
    rawChunks === null || rawChunks === undefined || !Number.isFinite(Number(rawChunks)) ? null : Number(rawChunks)
  if (estFullChunks !== null && estFullChunks > hotMax) {
    return {
      ok: false,
      code: 'volume_gate',
      error: 'volume_gate',
      path: '',
      name: hit.name,
      src: hit.label,
      chunks: estFullChunks,
      hotMax,
      message: `预计 ${estFullChunks} 块 > 体积闸 ${hotMax}：这个源太大，v1 不提供越权放行；建议保持目录卡/文件卡，用 vmemory_expand(path=…) 按需读原文`,
    }
  }
  const busy = running()
  if (busy) {
    return {
      ok: false,
      code: 'job_running',
      error: 'job_running',
      path: '',
      name: hit.name,
      src: hit.label,
      jobId: busy.id || null,
      jobLabel: busy.label || null,
      message: `已有任务在运行：${busy.label || busy.kind || 'index'}；等它结束后再展开，不重复起任务`,
    }
  }
  const applied = setSourceMode(config, hit.name, 'full')
  if (!applied.ok) return fail(applied.code || 'error', hit.label, applied.message)
  let wrote = false
  let backupPath = null
  if (applied.changed) {
    try {
      backupPath =
        typeof deps.backupConfig === 'function' ? deps.backupConfig(applied.next) : backupConfigFile(deps.configPath)
      await write(applied.next)
      flush(applied.next)
      wrote = true
    } catch (error) {
      return fail('error', hit.label, `写配置失败：${lastLineText(error)}`)
    }
  }
  const label = `展开索引：${hit.label}`
  const started = startTask(applied.next, {
    force: false,
    only: [hit.name],
    label,
    scope: 'manual',
    reason: 'expand',
  })
  if (!started || started.ok !== true) {
    // 任务没起来（多为抢跑：刚查过没任务、起任务时已有任务）。此时意图档还没真正
    // 生效，回滚成原档，避免留下「标了 full 却没有任务」的半态。
    // 任务一旦起来，后续失败/取消**不回滚** —— 意图=full、实际=catalog，设置页显示待重建。
    if (wrote) {
      try {
        await write(config)
        flush(config)
      } catch {
        // 回滚失败也不影响返回结果
      }
    }
    return {
      ok: false,
      code: started?.code || 'job_running',
      error: 'job_running',
      path: '',
      name: hit.name,
      src: hit.label,
      jobId: started?.job?.id || null,
      message: lastLineText(started?.error) || '任务没起来（可能已有任务在运行）',
    }
  }
  try {
    note(applied.next, hit.name, 'expand', { flush: true })
  } catch {
    // ignore
  }
  const chunks = estFullChunks
  const minutesLow = chunks ? Math.max(1, Math.ceil(chunks / 400)) : null
  const minutesHigh = chunks ? Math.max(1, Math.ceil(chunks / 70)) : null
  return {
    ok: true,
    mode: 'index_source',
    level: 3,
    name: hit.name,
    src: hit.label,
    prevMode: applied.prevMode,
    newMode: 'full',
    changed: applied.changed,
    backupPath,
    est: {
      files: Number(volume?.docsIndexed ?? volume?.docs) || 0,
      bytes: Number(volume?.bytesIndexed ?? volume?.bytes) || 0,
      chunks: chunks,
      minutesLow,
      minutesHigh,
    },
    warning: estFullChunks === null ? '体积未知（扫描失败或源为空）：已直接按整源展开' : '',
    jobId: started.job?.id || null,
    jobLabel: started.job?.label || label,
    jobStatus: started.job?.status || 'running',
    rebuildHint:
      '意图档已写入配置；索引任务在后台跑（失败/取消时意图保留，设置页会显示待重建）。旧索引在任务完成前继续可用。',
    next: {
      hint: `进度看任务条或 vmemory_status（任务 ${started.job?.id || '?'}）；完成后用 vmemory_search 重查正文`,
    },
  }
}

/** ②③ 的结果渲染；①/失败仍交给 renderExpandedRead，保证格式统一。 */
export function renderExpandedIndex(value = {}) {
  if (!value || value.ok === false) return renderExpandedRead(value)
  if (value.mode !== 'index_files' && value.mode !== 'index_source') return renderExpandedRead(value)
  if (value.mode === 'index_files') {
    const files = Array.isArray(value.files) ? value.files : []
    const shown = files.slice(0, 10)
    const lines = [
      `【展开②】${value.src} · 已启动按文件索引：${value.fileCount ?? files.length} 项（任务 ${value.jobId || '?'} · ${value.jobStatus || 'running'}）`,
      ...shown.map((item) => `  ${item}`),
    ]
    if (files.length > shown.length) lines.push(`  …其余 ${files.length - shown.length} 项已提交`)
    lines.push('（进度看任务条或 vmemory_status；完成后用 vmemory_search 重查。）')
    return lines.join('\n')
  }
  const est = value.est || {}
  const chunks = Number(est.chunks)
  const chunksText = Number.isFinite(chunks) && chunks > 0 ? `${chunks} 块` : '块数未知'
  const minutesKnown = est.minutesLow !== null && est.minutesLow !== undefined && Number.isFinite(Number(est.minutesLow))
  const minutesText = minutesKnown
    ? `约 ${est.minutesLow}–${est.minutesHigh} 分钟（以任务条 ETA 为准）`
    : (value.warning || '时长未知')
  const modeLabel = { full: '正文', digest: '文件卡', catalog: '目录卡' }
  const prev = modeLabel[value.prevMode] || value.prevMode || '目录卡'
  const lines = [`【展开③】${value.src}（${value.name}）：${prev} → 正文`]
  if (value.warning) lines.push(`注意：${value.warning}`)
  lines.push(`预计 ${chunksText} · ${minutesText} · 任务 ${value.jobId || '?'}（${value.jobStatus || 'running'}）`)
  if (value.rebuildHint) lines.push(value.rebuildHint)
  lines.push('（进度看任务条或 vmemory_status；完成后用 vmemory_search 重查。）')
  return lines.join('\n')
}
