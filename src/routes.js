import { spawn } from 'node:child_process'
import { buildState } from './state.js'
import {
  DEFAULTS,
  clone,
  configPath,
  engineDir,
  getPath,
  readConfig,
  updateConfig,
  writeConfig,
} from './config.js'
import { health, normalizeHits, search, startService, stopService, warmSnapshot } from './engine.js'
import { pushEvent } from './events.js'
import { activeJob, cancelJob, getJob, publicJob, startJob, summariseJobs } from './jobs.js'
import {
  TIER_LABELS,
  TIER_MODES,
  buildTierReport,
  flushTierState,
  noteExplicit,
  scanTierVolumes,
  tierSettings,
} from './memory-tiers.js'
import { volumesFor } from './tier-volumes.js'
import { tiersExpandRoute } from './expand-route.js'
import { startIndexTask } from './supervisor.js'
import {
  labelFor,
  listProjects,
  projectScopeOnly,
  projectSourceFor,
  recallScopeFor,
  registerProject,
  removeProject,
  setProjectEnabled,
} from './projects.js'

/**
 * Same-origin JSON bridge for the settings page.
 *
 * Rules that keep this boring and safe:
 * - one route table (`ROUTES`) is the single source of truth for both dispatch and registration,
 *   so a declared method can never drift from the handled one;
 * - the legacy prefix is normalised onto the main prefix before matching, so the fallback channel
 *   actually works when the authenticated channel is unavailable;
 * - non-authenticated transports must come from a loopback Host (DNS-rebinding guard);
 * - user-facing errors carry a status (400/404/413/405), stacks only go to the log;
 * - long work always goes through the single-flight job queue instead of blocking the request.
 */
const PREFIX = '/api/dsh-vector-memory'
const LEGACY_PREFIX = '/api/dsh-vector-memory-legacy'
const CLIENT_HEADER_NAME = 'x-vector-memory-client'
const CLIENT_HEADER = 'vector-memory/1'
const BODY_LIMIT = 512 * 1024
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

/** An error whose message is safe to show the user, with the HTTP status it maps to. */
class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const badRequest = (message) => new HttpError(400, message)

function json(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(payload)
}

function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}

function hostOf(value) {
  const text = String(value ?? '').trim().toLowerCase()
  if (!text) return ''
  if (text.startsWith('[')) return text.slice(0, text.indexOf(']') + 1) || '[::1]'
  return text.split(':')[0]
}

function isLoopbackHost(value) {
  const host = hostOf(value)
  return Boolean(host) && LOOPBACK_HOSTS.has(host)
}

async function readJsonBody(req, limit = BODY_LIMIT) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new HttpError(413, '请求体过大')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw badRequest('请求体不是合法 JSON')
  }
}

/**
 * Reveal a folder in the OS file manager.
 *
 * `spawn` reports a missing executable as an asynchronous `'error'` event; with no listener that
 * becomes an uncaughtException and would take the whole host down. We attach the listener and
 * never use the exit code (`explorer.exe` exits 1 even when it works).
 */
function openPath(target) {
  const command =
    process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  try {
    const child = spawn(command, [target], { detached: true, stdio: 'ignore', windowsHide: true })
    child.on('error', (error) => {
      try {
        pushEvent('warn', `打开目录失败：${describeError(error)}`)
      } catch {
        // ignore
      }
    })
    child.unref()
    return { ok: true, pending: true }
  } catch (error) {
    return { ok: false, error: describeError(error) }
  }
}

export function makeRoutes({
  version,
  meta = null,
  supervisor,
  recall = null,
  projects = null,
  session = null,
  archive = null,
  cards = null,
  // /tiers 的体积卷来源（M1-T2）：默认走 worker + 指纹缓存；单测注入同步版/假 provider。
  // 把它换成 scanTierVolumes 就退回「主线程同步扫」的老行为（会卡宿主，只建议单测/调试用）。
  tierVolumes = volumesFor,
  log = () => {},
  ctx,
} = {}) {
  const note = (message) => {
    try {
      pushEvent('info', message)
      log(message)
    } catch {
      // ignore
    }
  }

  const searchSettings = (config) => config.search || {}

  async function state() {
    let cwd = ''
    try {
      cwd = ctx?.get?.('workingDirectory')?.defaultDirectory || ''
    } catch {
      cwd = ''
    }
    let projectAgents = []
    try {
      projectAgents = projects?.snapshot?.() || []
    } catch {
      projectAgents = []
    }
    return buildState({ version, meta, supervisor, recall, cwd, projects: projectAgents })
  }

  async function searchRoute(body) {
    const query = String(body?.query ?? '').trim()
    if (!query) throw badRequest('请输入查询内容')
    if (query.length > 2000) throw badRequest('查询过长（最多 2000 字）')
    const { config } = await readConfig()
    const wanted = Number(body?.k || searchSettings(config).k || 5)
    const k = Number.isFinite(wanted) ? Math.min(30, Math.max(1, Math.round(wanted))) : 5
    const started = Date.now()
    const result = await search(config, { query, k, rerank: body?.rerank === true, src: body?.src ? String(body.src) : undefined })
    const hits = normalizeHits(result?.hits)
    const info = result?.info || {}
    return {
      ok: true,
      query,
      hits,
      ms: Number(info.ms ?? Date.now() - started),
      reranked: Boolean(info.reranked),
      total: hits.length,
    }
  }

  async function configRoute(body) {
    const patch = body?.patch
    const before = (await readConfig()).config
    const result = await updateConfig(patch)
    if (result.changed) note(`参数已保存：${Object.keys(patch || {}).join(', ') || '（无变化）'}`)
    // Compare server-side instead of trusting the client's `previous` snapshot.
    const restartHint = ['service.port', 'service.threads'].some(
      (path) => getPath(before, path) !== getPath(result.config, path),
    )
    return {
      ok: true,
      changed: result.changed,
      warnings: result.warnings || [],
      config: result.config,
      restartHint,
    }
  }

  /**
   * Restore editable settings, keeping what identifies this installation: interpreter, data
   * directory, model paths, memory sources and registered cross-drive projects. (An earlier
   * version dropped `project_sources`, which silently unregistered every project.)
   */
  async function resetRoute() {
    const current = (await readConfig()).config
    const next = {
      ...clone(DEFAULTS),
      python: current.python,
      data_dir: current.data_dir,
      models: current.models,
      sources: current.sources,
      project_sources: current.project_sources || [],
    }
    const written = await writeConfig(next)
    const restartHint = ['service.port', 'service.threads'].some(
      (path) => getPath(current, path) !== getPath(next, path),
    )
    note('参数已恢复默认（保留解释器、数据目录、模型与索引源）')
    return { ok: true, changed: true, warnings: [], config: next, restartHint, path: written?.path }
  }

  /**
   * 全量重建会让服务内存一路涨（实测每块约 +2.2MB，5000 块到 ~10GB，且不回落）。
   * 重建结束后如果 RSS 超过 `service.recycle_rss_mb`，就把服务重启一次把内存还回去：
   * 代价只有下次查询的冷启动（约 10 秒），换来的是不再顶着 10GB 跑一整天。
   */
  async function recycleServiceIfBloated(config, log) {
    const threshold = Number(config?.service?.recycle_rss_mb)
    if (!Number.isFinite(threshold) || threshold <= 0) return null
    const before = await health(config)
    const rss = Number(before?.rss_mb) || 0
    if (rss < threshold) return null
    log(`服务内存 ${Math.round(rss)}MB（阈值 ${threshold}MB），重启一次服务回收内存…`)
    const stopped = await stopService(config)
    if (!stopped?.stopped) {
      log('旧服务没有停下来，跳过重启（索引结果不受影响）')
      return { before: rss, restarted: false }
    }
    // M1-watchpid：重启出来的服务必须跟原来的宿主走（watchPid 缺省是 process.pid，
    // 也就是本宿主）—— 明确写出来，避免以后有人把它改成"不绑定"而留下孤儿服务。
    const started = await startService(config, { onLine: (line) => log(line), watchPid: process.pid })
    const after = Number(started?.rss_mb) || null
    log(`服务已重启：embed=${Boolean(started?.embed)} 内存 ${after ? Math.round(after) + 'MB' : '未知'}`)
    return { before: rss, restarted: true, after }
  }

  async function indexRoute(body) {
    const force = body?.force === true
    const only = Array.isArray(body?.only) ? body.only.map(String) : undefined
    const { config } = await readConfig()
    // F1：设置页按钮和 vmemory_index 工具、项目索引走同一个入口（任务内逐源；
    // per_source=false 或 force 全量重建时整体一次，见 supervisor.startIndexTask）。
    const started = startIndexTask(config, {
      force,
      only,
      label: force ? '全量重建索引' : '增量索引',
      // 3.2.1：索引成功后主动预热检索快照，尽量消除换代后首查 503 的窗口。
      warmAfterIndex: true,
      afterRun: async ({ log: jobLog, result }) => {
        try {
          // 索引后按需重启服务回收内存：仍在任务体内，进度照旧写进任务日志
          const recycled = await recycleServiceIfBloated(config, jobLog)
          if (recycled) result.recycled = recycled
        } catch (error) {
          jobLog(`重启服务失败（不影响索引结果）：${error instanceof Error ? error.message : String(error)}`)
        }
      },
    })
    // F3：only 一个源都没命中时直接给 400，而不是起一个必然 failed 的任务
    if (!started.ok && started.code === 'no_matching_source') throw badRequest(started.error)
    return started
  }

  async function cancelRoute(body) {
    const id = String(body?.id ?? '').trim()
    if (!id) throw badRequest('请指定要取消的任务')
    const cancelled = cancelJob(id)
    if (!cancelled) throw new HttpError(404, '任务不存在或已结束')
    return { ok: true, cancelled: true, id }
  }

  async function serviceRoute(body) {
    const action = String(body?.action ?? '')
    const { config } = await readConfig()
    if (action === 'stop') {
      const running = activeJob()
      if (running) throw new HttpError(409, `有任务正在运行（${running.label}），暂不能停止服务`)
      const result = await stopService(config)
      note(result?.stopped ? '向量服务已停止' : '服务停止请求已发送')
      return { ok: true, stopped: Boolean(result?.stopped) }
    }
    if (action === 'start' || action === 'warm') {
      return startJob({
        kind: 'warm',
        label: '预热向量服务',
        runner: async ({ log: jobLog, signal }) => {
          const result = await startService(config, { signal, onLine: (line) => jobLog(line) })
          jobLog(`服务就绪：embed=${Boolean(result?.embed)} rerank=${Boolean(result?.rerank)}`)
          const snapTimeoutMs = Math.max(30000, Number(config?.service?.start_timeout_sec || 90) * 1000)
          const ready = await warmSnapshot(config, { timeoutMs: snapTimeoutMs, signal })
          if (!ready.ok) throw new Error(ready.error || '检索快照预热失败')
          if (ready.legacy) {
            jobLog('检测到旧版向量服务（未接管检索快照），按 embed 就绪兼容完成；显式重启服务后可启用 3.2.0 快照')
            return { ...(result || {}), snapshot_ready: false, legacy: true, snapshot: null }
          }
          jobLog(`检索快照就绪：build_ms=${ready.snapshot?.last_build_ms ?? 0} state=${ready.snapshot?.state}`)
          return { ...(result || {}), snapshot_ready: true, snapshot: ready.snapshot }
        },
      })
    }
    if (action === 'restart') {
      return startJob({
        kind: 'warm',
        label: '重启向量服务',
        runner: async ({ log: jobLog, signal }) => {
          jobLog('停止旧进程…')
          await stopService(config)
          jobLog('重新加载模型…')
          const result = await startService(config, { signal, onLine: (line) => jobLog(line) })
          jobLog(`服务就绪：embed=${Boolean(result?.embed)} rerank=${Boolean(result?.rerank)}`)
          const snapTimeoutMs = Math.max(30000, Number(config?.service?.start_timeout_sec || 90) * 1000)
          const ready = await warmSnapshot(config, { timeoutMs: snapTimeoutMs, signal })
          if (!ready.ok) throw new Error(ready.error || '检索快照预热失败')
          if (ready.legacy) {
            jobLog('检测到旧版向量服务（未接管检索快照），按 embed 就绪兼容完成；显式重启服务后可启用 3.2.0 快照')
            return { ...(result || {}), snapshot_ready: false, legacy: true, snapshot: null }
          }
          jobLog(`检索快照就绪：build_ms=${ready.snapshot?.last_build_ms ?? 0} state=${ready.snapshot?.state}`)
          return { ...(result || {}), snapshot_ready: true, snapshot: ready.snapshot }
        },
      })
    }
    throw badRequest(`未知的服务操作：${action || '（空）'}`)
  }

  /**
   * Cross-drive project sources: add a directory, remove one, or index it right away.
   * Indexing respects `name`: only that project's files are re-embedded.
   */
  async function projectsRoute(body) {
    const action = String(body?.action ?? 'list')
    if (action === 'list') {
      const listed = await listProjects()
      return { ok: true, ...listed }
    }
    if (action === 'add') {
      const root = String(body?.root ?? '').trim()
      if (!root) throw badRequest('请填写项目目录')
      const result = await registerProject(root)
      if (result?.ok && result.added) note(`已登记项目源：${result.source.label}（${result.source.root}）`)
      return result
    }
    if (action === 'remove') {
      const name = String(body?.name ?? '').trim()
      if (!name) throw badRequest('请指定要移除的项目源')
      const result = await removeProject(name)
      if (result?.ok) note(`已移除项目源：${name}`)
      return result
    }
    if (action === 'index') {
      const name = String(body?.name ?? '').trim()
      const { config } = await readConfig()
      // F1：项目索引也走统一入口；给了 name 只索引这个源，没给就走逐源全量增量。
      const started = startIndexTask(config, {
        force: false,
        only: name ? [name] : undefined,
        label: name ? `索引项目 ${name}` : '索引全部源',
        warmAfterIndex: true,
      })
      // F3：源不存在 / 已被禁用时给 400，别起一个必然 failed 的任务
      if (!started.ok && started.code === 'no_matching_source') throw badRequest(started.error)
      return started
    }
    throw badRequest(`未知的项目操作：${action}`)
  }

  async function openRoute(body) {
    const target = String(body?.target ?? '')
    const { config } = await readConfig()
    const targets = {
      config: configPath(),
      data: config.data_dir,
      engine: engineDir(),
      logs: `${config.data_dir}/logs`,
    }
    const resolved = targets[target]
    if (!resolved) throw badRequest(`未知目录：${target || '（空）'}`)
    return openPath(resolved)
  }

  // ---- 会话/项目级向量记忆开关（会话输入区的「记忆」按钮用） ----
  // 全局 config 管「这台机器允许什么」，session-prefs.json 管「这个会话 / 这个目录现在想不想用」。
  // 这里只做读写与解析，不自己判定优先级：解析逻辑在 sessionprefs.js 里，一份实现两处用。

  const sessionRuntime = session || null

  const describePatch = (patch) => {
    if (!patch || typeof patch !== 'object') return '（无变化）'
    const parts = Object.entries(patch).map(([key, value]) => `${key}=${value === null ? '跟随上级' : String(value)}`)
    return parts.join(' ') || '（无变化）'
  }

  /**
   * Everything the in-session switch needs in one round trip: this session's
   * stored preference, the project default it inherits, the directory it resolved
   * to, and what that adds up to *effectively*.
   */
  async function sessionState(sessionId, rootHint = '') {
    const prefs = sessionRuntime?.prefs || null
    const id = String(sessionId || '').trim()
    if (!prefs) {
      return { ok: true, available: false, sessionId: id, reason: '会话级开关未启用（插件没有加载偏好层）' }
    }
    await prefs.ready()
    let root = String(rootHint || '').trim()
    if (!root) {
      try {
        root = (await sessionRuntime.rootFor?.(id)) || ''
      } catch {
        root = ''
      }
    }
    if (!root) root = prefs.sessionRoot(id) || ''

    const { config } = await readConfig()
    const resolved = prefs.resolveNow({ sessionId: id, root: root || null })
    const globalRecall = config?.recall?.enabled !== false
    const recallOn = resolved.recall === 'off' ? false : resolved.recall === 'on' ? true : globalRecall
    const awarenessOn = resolved.awareness !== 'off'
    const handoffGlobal = config?.handoff?.enabled !== false
    const handoffOn = resolved.handoff === 'off' ? false : resolved.handoff === 'on' ? true : handoffGlobal
    const scopeMode = resolved.scope || 'auto'
    const scopedSetting = config?.project_index?.recall_scoped !== false

    let brief = { enabled: handoffGlobal, sessions: 0, chars: 0, dir: '' }
    try {
      if (sessionRuntime?.handoff?.preview) brief = sessionRuntime.handoff.preview(root)
    } catch {
      /* 归档还没物化时保持空状态，不影响开关本身 */
    }

    let scope = null
    try {
      if (scopeMode === 'all') scope = null
      else if (scopeMode === 'memory') scope = ['memory']
      else if (scopeMode === 'project') scope = await projectScopeOnly(root, { config })
      else scope = root ? await recallScopeFor(root, { scoped: scopedSetting, config }) : null
    } catch {
      scope = null
    }

    const source = root ? projectSourceFor(config, root) : null
    return {
      ok: true,
      available: true,
      sessionId: id,
      root: root || null,
      project: {
        label: root ? labelFor(root) : null,
        registered: Boolean(source),
        source: source ? { name: source.name, label: source.label, enabled: source.enabled !== false } : null,
      },
      prefs: { session: resolved.session || {}, project: resolved.project?.entry || {} },
      origin: resolved.origin,
      effective: { recall: recallOn, awareness: awarenessOn, handoff: handoffOn, scopeMode, scope },
      brief,
      global: { recall: globalRecall, scoped: scopedSetting, handoff: handoffGlobal },
      modes: sessionRuntime.modes || [],
    }
  }

  async function sessionSetRoute(body) {
    const prefs = sessionRuntime?.prefs || null
    if (!prefs) throw badRequest('会话级开关未启用')
    const sessionId = String(body?.sessionId ?? '').trim()
    if (!sessionId) throw badRequest('缺少会话 id')
    const root = body?.root ? String(body.root) : null
    await prefs.updateSession(sessionId, body?.patch, { root })
    recall?.invalidateAll?.()
    note(`本会话的记忆开关已更新：${sessionId.slice(0, 8)} ${describePatch(body?.patch)}`)
    return sessionState(sessionId, root || '')
  }

  async function projectSetRoute(body) {
    const prefs = sessionRuntime?.prefs || null
    if (!prefs) throw badRequest('会话级开关未启用')
    const root = String(body?.root ?? '').trim()
    if (!root) throw badRequest('缺少项目目录')
    await prefs.updateProject(root, body?.patch)
    recall?.invalidateAll?.()
    note(`项目默认开关已更新：${labelFor(root)} ${describePatch(body?.patch)}`)
    return sessionState(body?.sessionId ?? '', root)
  }

  async function projectIndexRoute(body) {
    const root = String(body?.root ?? '').trim()
    if (!root) throw badRequest('缺少项目目录')
    const { config } = await readConfig()
    const source = projectSourceFor(config, root)
    if (!source) throw badRequest('这个目录还没有登记成项目源')
    const enabled = body?.enabled !== false
    const result = await setProjectEnabled(source.name, enabled)
    if (!result.ok) throw badRequest(result.reason)
    recall?.invalidateAll?.()
    note(`项目索引已${enabled ? '恢复' : '暂停'}：${source.label || source.name}`)
    return sessionState(body?.sessionId ?? '', root)
  }

  /** Relative path (no prefix) -> handler. Both dispatch and registration read this table. */
  // 会话归档（S0）：把 .jsonl.zstd 物化成 md + manifest，开场简报与文本检索都靠它
  const archiveStatusRoute = async () => {
    if (!archive || typeof archive.status !== 'function') {
      return { ok: true, available: false, reason: '归档层未启用（插件没有加载归档器）' }
    }
    return { ok: true, available: true, ...(await archive.status()) }
  }
  const archiveRunRoute = async (body = {}) => {
    if (!archive || typeof archive.run !== 'function') throw badRequest('归档层未启用')
    const result = await archive.run({ force: body?.force === true, reason: body?.reason || 'manual' })
    // 归档变了，开场简报的缓存必须失效，否则新会话看到的还是旧简报
    try {
      session?.handoff?.invalidate?.()
    } catch {
      // ignore
    }
    const status = await archiveStatusRoute()
    return { ok: true, archive: status, digest: result || null }
  }

  // 归档卡片（S3）：从 md 里的「压缩摘要」切卡，按字面分给本回合补一条旧会话线索
  const cardsStatusRoute = async () => {
    if (!cards || typeof cards.snapshot !== 'function') {
      return { ok: true, available: false, reason: '归档卡片未启用（插件没有加载卡片层）' }
    }
    const config = (await readConfig())?.config ?? null
    return { ok: true, available: true, ...cards.snapshot(config) }
  }

  // ---- 分级记忆（S3a）：只读判档 + 建议模式 dry-run + 显式痕迹 -----------------
  // 设计稿 stage4-S3-design-v06.md §5/§9/§10-S3a：
  //  - 判档只读 stats/manifest/会话 manifest，不 walk 磁盘、不碰引擎；
  //  - 建议模式只出清单，「批准」才写 config 的那一个 mode，写完不自动起索引；
  //  - 显式动作（pin/expand/explicit）写 tier-state.json，自动命中不升温。
  //
  // M1-T2：体积闸原来在请求线程里同步扫 52 个源（实测 2,786ms），现在挪进 worker：
  // 本函数只从缓存读卷（亚毫秒），冷/过期时后台刷新，响应顶层带 warming=true，
  // 前端据此 3 秒后静默重拉（lib/client.js 的 TiersTab 已按此实现）。
  async function tiersRoute() {
    // 体积卷和其它输入并行：读 config/stats/manifest 本身是毫秒级，别串行叠加。
    const { config } = await readConfig()
    // 卷放在 try 里：worker 起不来也不能让设置页整页报错，退回「体积估不出来」的保守行。
    let volumes = null
    let warming = false
    let volumeError = ''
    try {
      const survey = await tierVolumes(config, { log: (message) => note(message) })
      volumes = survey?.volumes || null
      warming = survey?.warming === true
    } catch (error) {
      volumeError = describeError(error)
      note(`分级记忆：体积卷获取失败（${volumeError}），本次按「体积估不出来」出报告`)
    }
    // 顶层 volumes：buildTierReport 只替换体积这一项输入，stats/manifest/会话照常现读
    // （别用 inputs 整体替换——那会把其它输入一起丢掉，行会变成 actualMode=unknown）。
    const report = buildTierReport({ config, volumes })
    return {
      ok: true,
      ...report,
      modes: TIER_MODES,
      labels: TIER_LABELS,
      // 顶层 must-have：前端只认顶层 data.warming（不塞进 jobs/summary）。
      warming: warming && volumeError === '',
      volumeError,
      job: activeJob() ? publicJob(activeJob()) : null,
    }
  }

  async function tiersApproveRoute(body) {
    const name = String(body?.name || '').trim()
    const mode = String(body?.mode || '').trim()
    if (!name) throw badRequest('缺少源名')
    if (!TIER_MODES.includes(mode)) throw badRequest(`档位只能是 ${TIER_MODES.join(' / ')}`)
    const { config } = await readConfig()
    if (!tierSettings(config).enabled) {
      throw badRequest('分级记忆未启用：先在「参数 → 分级记忆」打开总开关，再使用建议模式')
    }
    const fixed = Array.isArray(config.sources) ? config.sources : []
    const projects = Array.isArray(config.project_sources) ? config.project_sources : []
    const inFixed = fixed.some((item) => item && item.name === name)
    if (!inFixed && !projects.some((item) => item && item.name === name)) {
      throw badRequest(`找不到源：${name}`)
    }
    const apply = (list) => list.map((item) => (item && item.name === name ? { ...item, mode } : item))
    const next = { ...config, sources: apply(fixed), project_sources: apply(projects) }
    await writeConfig(next)
    note(`分级记忆：${name} 的意图档改为「${TIER_LABELS[mode] || mode}」（需要重建该源后才生效）`)
    flushTierState(next)
    return {
      ok: true,
      changed: true,
      name,
      mode,
      rebuildHint: '意图档已写入配置；该源还需要重建一次（维护页「立即增量索引」或对该源索引）才会真正换成新形态。不会自动开始索引。',
    }
  }

  async function tiersMarkRoute(body) {
    const name = String(body?.name || '').trim()
    const action = String(body?.action || '').trim()
    const allowed = { pin: '标星', unpin: '取消标星', expand: '展开', explicit: '显式使用' }
    if (!name || !allowed[action]) throw badRequest('参数不完整（name + action: pin / unpin / expand / explicit）')
    const { config } = await readConfig()
    const row = noteExplicit(config, name, action, { flush: true })
    note(`分级记忆：${name} ${allowed[action]}`)
    return {
      ok: true,
      name,
      action,
      trace: row
        ? {
            pinned: row.pinned === true,
            hit_count: row.hit_count || 0,
            last_explicit_at: row.last_explicit_at || null,
            last_expand_at: row.last_expand_at || null,
            last_pin_at: row.last_pin_at || null,
          }
        : null,
    }
  }

  const ROUTES = [
    // state() 是 async：必须先 await 再展开，否则只拿到 {archive, cards}，
    // 设置页的版本/配置/索引/项目/服务五栏会全空（外部审计 HOST-01 实测发现的回归）。
    [
      'GET',
      '/state',
      async () => ({ ...(await state()), archive: await archiveStatusRoute(), cards: await cardsStatusRoute() }),
    ],
    ['GET', '/cards', () => cardsStatusRoute()],
    ['GET', '/jobs', () => ({ ok: true, active: publicJob(activeJob()), jobs: summariseJobs() })],
    [
      'GET',
      '/job',
      ({ url }) => {
        const job = getJob(url.searchParams.get('id'))
        if (!job) throw new HttpError(404, '任务不存在')
        return { ok: true, job: publicJob(job) }
      },
    ],
    ['GET', '/health', async () => ({ ok: true, service: await health((await readConfig()).config) })],
    ['POST', '/config', ({ body }) => configRoute(body)],
    ['POST', '/config/reset', () => resetRoute()],
    ['POST', '/index', ({ body }) => indexRoute(body)],
    ['POST', '/job/cancel', ({ body }) => cancelRoute(body)],
    ['POST', '/service', ({ body }) => serviceRoute(body)],
    ['POST', '/search', ({ body }) => searchRoute(body)],
    ['POST', '/projects', ({ body }) => projectsRoute(body)],
    ['POST', '/open', ({ body }) => openRoute(body)],
    // 会话内快捷开关（GET 同时走兼容只读通道；三条写接口路径各不相同，见 BY_PATH 以 path 为键）
    ['GET', '/session', ({ url }) => sessionState(url.searchParams.get('sessionId'), url.searchParams.get('root') || '')],
    ['POST', '/session/set', ({ body }) => sessionSetRoute(body)],
    ['POST', '/project/set', ({ body }) => projectSetRoute(body)],
    ['POST', '/project/index-set', ({ body }) => projectIndexRoute(body)],
    // 会话归档：GET 走兼容只读通道，POST 手动触发一次
    ['GET', '/archive', () => archiveStatusRoute()],
    ['POST', '/archive/run', ({ body }) => archiveRunRoute(body)],
    // 分级记忆（S3a）：GET 只读判档+建议（dry-run），POST 只有「批准改档」「显式痕迹」「整源展开」。
    ['GET', '/tiers', () => tiersRoute()],
    ['POST', '/tiers/approve', ({ body }) => tiersApproveRoute(body)],
    ['POST', '/tiers/mark', ({ body }) => tiersMarkRoute(body)],
    // M1-T1：整源展开（体积闸 -> 意图档 full -> 起单源索引任务）。实现与错误映射都在 expand-route.js；
    // 这里只接线，本文件不重复实现业务逻辑。
    ['POST', '/tiers/expand', ({ body }) => tiersExpandRoute(body)],
  ]
  const BY_PATH = new Map(ROUTES.map(([method, path, handler]) => [path, { method, handler }]))

  /**
   * 路由表查找（按 path）：独立成函数是为了让 dispatch 不持有条目快照——单测可以换
   * `routes.ROUTES` 里的 handler 来验错误映射，而改前那种「闭包直接抓 handler」的写法
   * 会让替身永远不被调用（E5 曾因此假绿：打进去的 400 被真实 handler 的回包顶成 200）。
   * @param {string} path 去掉前缀后的路径
   */
  function findRoute(path) {
    return BY_PATH.get(path) || null
  }

  /**
   * @param {object} req node-style request
   * @param {object} res node-style response
   * @param {{ transport?: 'fetch' | 'webServer' | 'legacy' }} options
   *   `fetch` = host-authenticated channel; the other two are ordinary HTTP routes and must
   *   additionally prove they come from a loopback Host.
   */
  async function route(req, res, { transport = 'fetch' } = {}) {
    const raw = new URL(req.url ?? '/', 'http://localhost')
    const method = (req.method ?? 'GET').toUpperCase()
    let path = raw.pathname
    const legacy = path === LEGACY_PREFIX || path.startsWith(`${LEGACY_PREFIX}/`)
    if (legacy) path = PREFIX + path.slice(LEGACY_PREFIX.length)

    try {
      if (String(req.headers['sec-fetch-site'] ?? '') === 'cross-site') {
        return json(res, 403, { ok: false, error: '不允许跨站请求' })
      }
      if (req.headers[CLIENT_HEADER_NAME] !== CLIENT_HEADER) {
        return json(res, 403, { ok: false, error: '只接受来自「向量记忆」设置页的请求' })
      }
      if (transport !== 'fetch' && !isLoopbackHost(req.headers.host)) {
        return json(res, 403, { ok: false, error: '只接受本机地址的请求' })
      }

      const relative = path.startsWith(PREFIX) ? path.slice(PREFIX.length) : null
      const entry = relative ? findRoute(relative) : null
      if (!entry) return json(res, 404, { ok: false, error: `未知接口：${raw.pathname}` })
      if (entry.method !== method) {
        return json(res, 405, { ok: false, error: `接口只支持 ${entry.method}` })
      }
      if (legacy && entry.method !== 'GET') {
        // The legacy prefix exists only to keep the page rendering when the authenticated channel
        // is unavailable; it must never be a mutation path (it is protected by a static header).
        return json(res, 403, { ok: false, error: '兼容通道只读：当前无法执行操作，请重启 DSH 或检查认证通道' })
      }

      let body = {}
      if (method === 'POST') {
        try {
          body = await readJsonBody(req)
        } catch (error) {
          throw error instanceof HttpError ? error : badRequest(describeError(error))
        }
      }
      const value = await entry.handler({ body, url: raw, req })
      return json(res, 200, value)
    } catch (error) {
      // 错误码来源不止一个：本文件的 HttpError，以及 expand-route.js 的 ExpandRouteError
      // （它刻意不反 import 本文件以免成环，只保证带 status/code/hint/jobId）。
      // 所以这里接受「任何带有限 status 的错误对象」，其余一律 500。
      const declared = Number(error?.status)
      const status = error instanceof HttpError ? error.status : Number.isFinite(declared) && declared >= 400 ? declared : 500
      if (status >= 500) {
        try {
          log(`[vector-memory] ${method} ${raw.pathname} 失败：${describeError(error)}`)
          log(String(error?.stack ?? '').split('\n').slice(0, 6).join('\n'))
        } catch {
          // ignore
        }
      }
      // code/hint/jobId 只在有值时出现：普通错误（含 HttpError）的响应形状与改前一致，只多两个 null 键。
      const payload = {
        ok: false,
        error: describeError(error),
        code: error?.code || null,
        hint: error?.hint || null,
        jobId: error?.jobId || null,
      }
      return json(res, status, payload)
    }
  }

  return { route, findRoute, state, searchRoute, configRoute, indexRoute, serviceRoute, projectsRoute, sessionState, archiveStatusRoute, archiveRunRoute, cardsStatusRoute, tiersRoute, tiersApproveRoute, tiersMarkRoute, tiersExpandRoute, ROUTES }
}

/** Present one Fetch request as the node-style req the dispatcher already speaks. */
function nodeRequestOf(request, bodyText) {
  const url = new URL(request.url)
  const headers = {}
  for (const [key, value] of request.headers) headers[String(key).toLowerCase()] = value
  const req = {
    method: String(request.method ?? 'GET').toUpperCase(),
    url: `${url.pathname}${url.search}`,
    headers,
  }
  if (typeof bodyText === 'string') {
    const buf = Buffer.from(bodyText, 'utf8')
    req[Symbol.asyncIterator] = async function* iterate() {
      yield buf
    }
  }
  return req
}

/** Collect what the dispatcher writes so it can be returned as a Fetch Response. */
function responseSink() {
  const state = { status: 200, headers: {}, chunks: [] }
  const res = {
    get statusCode() {
      return state.status
    },
    set statusCode(value) {
      state.status = Number(value) || 200
    },
    setHeader(key, value) {
      state.headers[String(key).toLowerCase()] = String(value)
    },
    removeHeader(key) {
      delete state.headers[String(key).toLowerCase()]
    },
    writeHead(status, headers) {
      state.status = Number(status) || state.status
      if (headers && typeof headers === 'object') {
        for (const [key, value] of Object.entries(headers)) state.headers[String(key).toLowerCase()] = String(value)
      }
    },
    write(chunk) {
      if (chunk !== undefined && chunk !== null) state.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'))
      return true
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) state.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'))
      return res
    },
    on() {},
    once() {},
  }
  return {
    res,
    state,
    bodyText: () => Buffer.concat(state.chunks).toString('utf8'),
  }
}

/**
 * Register the page's API.
 *
 * Prefers the host's authenticated API channel (`connection.fetch.register`, DSH 0.2.2+).
 * When that channel is mounted a read-only legacy prefix is also exposed, so a future host that
 * stops forwarding the channel can still render the page. Older hosts use the plain prefix route.
 */
export function registerVectorMemoryRoutes(
  ctx,
  { version, meta = null, supervisor, recall = null, projects = null, session = null, archive = null, cards = null, tierVolumes, log } = {},
) {
  const note = (message) => {
    try {
      log?.(message)
    } catch {
      // ignore
    }
  }
  const routes = makeRoutes({ version, meta, supervisor, recall, projects, session, archive, cards, tierVolumes, log, ctx })
  const ENDPOINTS = routes.ROUTES.map(([method, path]) => ({ path: `${PREFIX}${path}`, methods: [method] }))

  const asFetch = async (request) => {
    const method = String(request.method ?? 'GET').toUpperCase()
    const declared = Number(request.headers.get('content-length') || 0)
    if (method === 'POST' && Number.isFinite(declared) && declared > BODY_LIMIT) {
      return new Response(JSON.stringify({ ok: false, error: '请求体过大' }), {
        status: 413,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })
    }
    let bodyText = null
    if (method === 'POST') {
      try {
        bodyText = await request.text()
      } catch {
        bodyText = ''
      }
      if (bodyText.length > BODY_LIMIT) {
        return new Response(JSON.stringify({ ok: false, error: '请求体过大' }), {
          status: 413,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        })
      }
    }
    const sink = responseSink()
    await routes.route(nodeRequestOf(request, bodyText), sink.res, { transport: 'fetch' })
    const headers = { ...sink.state.headers }
    if (!headers['content-type']) headers['content-type'] = 'application/json; charset=utf-8'
    headers['cache-control'] = 'no-store'
    return new Response(sink.bodyText() || null, { status: sink.state.status, headers })
  }

  const webServer = ctx.get?.('webServer')
  const connection = ctx.get?.('connection')
  const fetchRegistry = connection?.fetch

  if (fetchRegistry && typeof fetchRegistry.register === 'function') {
    const disposers = []
    try {
      for (const endpoint of ENDPOINTS) {
        const off = fetchRegistry.register({
          path: endpoint.path,
          methods: endpoint.methods,
          requestBody: 'buffered',
          fetch: asFetch,
        })
        disposers.push(off)
      }
      note(`设置页接口已挂载到 DSH 认证通道（${ENDPOINTS.length} 条精确路由）`)

      let legacyDispose = null
      if (webServer?.register) {
        try {
          legacyDispose = webServer.register({
            kind: 'prefix',
            path: LEGACY_PREFIX,
            handler: (req, res) => routes.route(req, res, { transport: 'legacy' }),
          })
          note(`兼容前缀已挂载（只读）：${LEGACY_PREFIX}`)
        } catch (error) {
          note(`兼容前缀挂载失败：${describeError(error)}`)
        }
      }
      return {
        transport: 'fetch',
        routes,
        endpoints: ENDPOINTS,
        legacyPrefix: legacyDispose ? LEGACY_PREFIX : null,
        dispose: async () => {
          for (const off of disposers) {
            try {
              await off?.()
            } catch {
              // ignore
            }
          }
          try {
            await legacyDispose?.()
          } catch {
            // ignore
          }
        },
      }
    } catch (error) {
      note(`认证通道路由注册失败，回退 webServer：${describeError(error)}`)
      for (const off of disposers) {
        try {
          const removing = off?.()
          if (removing && typeof removing.catch === 'function') removing.catch(() => {})
        } catch {
          // ignore
        }
      }
    }
  }

  if (!webServer?.register) {
    note('webServer 不可用，设置页不会被加载')
    return { transport: 'none', routes, endpoints: ENDPOINTS, dispose: () => {} }
  }
  const dispose = webServer.register({
    kind: 'prefix',
    path: PREFIX,
    handler: (req, res) => routes.route(req, res, { transport: 'webServer' }),
  })
  note(`设置页接口已挂载（兼容模式）：${PREFIX}`)
  return {
    transport: 'webServer',
    routes,
    endpoints: ENDPOINTS,
    dispose: async () => {
      try {
        if (typeof dispose === 'function') await dispose()
      } catch {
        // ignore
      }
    },
  }
}

export const __routesTest = { PREFIX, LEGACY_PREFIX, CLIENT_HEADER, CLIENT_HEADER_NAME, BODY_LIMIT }
