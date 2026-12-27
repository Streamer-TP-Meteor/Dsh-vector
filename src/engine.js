import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS, cliPath, configPath, configPathFor, engineDir, pythonCandidates, readConfig } from './config.js'
import { recordAutoHits } from './memory-tiers.js'
import { serviceToken } from './service-token.js'

/**
 * Thin bridge to the local Python engine.
 *
 * Two transports, on purpose:
 *  - HTTP to the resident embedding service (127.0.0.1:8479) for health/stats —
 *    milliseconds, no interpreter start.
 *  - The `vsearch.py` CLI for search/index/service control, because the BM25
 *    index and the numpy math live in Python. A CLI call costs ~0.3 s.
 *
 * Everything here is bounded: every spawn has a timeout and gets killed, every
 * HTTP call has an abort signal. Nothing may hang a DSH turn.
 */

const MAX_OUTPUT = 4 * 1024 * 1024

export function pythonPath(cfg) {
  const configured = typeof cfg?.python === 'string' ? cfg.python.trim() : ''
  if (configured && (!configured.includes('/') && !configured.includes('\\') ? true : existsSync(configured))) return configured
  // 没配过（或配的路径已经不存在）：按 paths.js 的候选顺序探测（插件 venv → 引擎 venv → PATH）。
  for (const candidate of pythonCandidates()) {
    if (candidate.includes('/') || candidate.includes('\\')) {
      if (existsSync(candidate)) return candidate
    } else {
      return candidate
    }
  }
  return 'python'
}

export function serviceUrl(cfg) {
  const host = cfg?.service?.host || '127.0.0.1'
  const port = Number(cfg?.service?.port || 8479)
  return `http://${host}:${port}`
}

export function engineStatus() {
  return {
    dir: engineDir(),
    cli: cliPath(),
    cliExists: existsSync(cliPath()),
    config: configPath(),
    configExists: existsSync(configPath()),
  }
}

function splitLines(onLine) {
  let pending = ''
  return (chunk) => {
    pending += chunk
    const lines = pending.split(/\r?\n/)
    pending = lines.pop() ?? ''
    for (const line of lines) {
      const text = line.trim()
      if (text && typeof onLine === 'function') {
        try {
          onLine(text)
        } catch {
          // a logging callback must never kill the child watcher
        }
      }
    }
  }
}

// CLI 临时配置仅保留引擎认识的顶层字段；内部路径字段/明显密钥字段一律不落盘。
const CLI_CONFIG_KEYS = new Set(Object.keys(DEFAULTS))
const SENSITIVE_CONFIG_KEY = /^(?:token|secret|password|passwd|authorization|cookie|private[_-]?key|(?:access|refresh|auth|id|session|csrf)[_-]?token|client[_-]?secret|api[_-]?key|(?:access|secret|private)[_-]?key)$/i

function sanitizeCliConfigValue(value) {
  if (Array.isArray(value)) return value.map(sanitizeCliConfigValue)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, child] of Object.entries(value)) {
      if (SENSITIVE_CONFIG_KEY.test(key)) continue
      out[key] = sanitizeCliConfigValue(child)
    }
    return out
  }
  return value
}

function cliTempConfig(cfg) {
  // 每次用独立子目录，避免并发 CLI 互相覆盖；0600 在 POSIX 生效，Windows 依赖用户临时目录 ACL。
  const dir = mkdtempSync(join(tmpdir(), `dsh-vector-cli-${process.pid}-`))
  const file = join(dir, 'config.json')
  try {
    const clean = {}
    for (const key of Object.keys(cfg)) {
      if (!CLI_CONFIG_KEYS.has(key)) continue
      if (SENSITIVE_CONFIG_KEY.test(key)) continue
      const child = cfg[key]
      if (child === undefined) continue
      clean[key] = sanitizeCliConfigValue(child)
    }
    writeFileSync(file, `${JSON.stringify(clean, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  } catch (error) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* 清理失败不掩盖原始错误 */ }
    throw error
  }
  return {
    path: file,
    temporary: true,
    cleanup: () => {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* 临时文件清理失败不影响主流程 */ }
    },
  }
}

/**
 * 决定本次 CLI 使用的配置文件：
 *  - 调用方显式 configPath 字段或 readConfig 记住的实际路径优先；
 *  - 纯内存 cfg 写只含必要字段的一次性脱敏临时 JSON，CLI 结束/异常时清理；
 *  - 未提供 cfg / 空对象才回退全局 configPath()（保持旧默认行为）。
 */
export function resolveCliConfig(cfg) {
  const known = configPathFor(cfg)
  if (known) return { path: known, temporary: false, cleanup: () => {} }
  if (cfg && typeof cfg === 'object' && Object.keys(cfg).length > 0) return cliTempConfig(cfg)
  return { path: configPath(), temporary: false, cleanup: () => {} }
}

/**
 * Run the CLI. Resolves { code, stdout, stderr, ms } and rejects on spawn error
 * or timeout (after killing the child).
 */
export function runCli(cfg, args, { timeoutMs = 180000, signal, onLine } = {}) {
  return new Promise((resolvePromise, reject) => {
    const cli = cliPath()
    if (!existsSync(cli)) {
      reject(new Error(`向量引擎不存在：${cli}（检查引擎目录）`))
      return
    }
    let resolvedConfig = null
    try {
      resolvedConfig = resolveCliConfig(cfg)
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
      return
    }
    const startedAt = Date.now()
    const full = ['--config', resolvedConfig.path, ...args]
    let child
    try {
      child = spawn(pythonPath(cfg), [cli, ...full], {
        cwd: engineDir(),
        env: {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1',
          PYTHONUNBUFFERED: '1',
          // M1-watchpid：**不再**往子进程注入 VECTOR_MEMORY_WATCH_PID。
          // 以前这里恒等于 DSH 宿主 pid，引擎侧的 ensure_service(env) 就照单全收去 /watch，
          // 索引收尾时还会把「跟随宿主」还回去 —— 于是服务生死重新绑死在一个随时会退出的
          // 进程上（hu 补索引失败、41 分钟慢跑被杀都是这条路径）。现在宿主身份只从显式的
          // startService(cfg,{watchPid}) 传下去（serve --start --watch-pid），
          // 其它任何 CLI 子进程都不带宿主 pid，服务端的自动回收靠空闲退出。
          // 顺带清掉父进程环境里可能残留的旧值，避免孙子进程继承到过期的 pid。
          VECTOR_MEMORY_WATCH_PID: '',
        },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      try { resolvedConfig.cleanup() } catch { /* ignore */ }
      reject(error instanceof Error ? error : new Error(String(error)))
      return
    }
    // 先挂一个兜底 error 监听：下面 signal 已取消时会提前 return，
    // 那时若 spawn 本身失败（python 路径不存在等），'error' 事件没人接 → 未捕获异常把宿主带走
    // （外部审计 HOST-05 指出的真实风险）。
    child.on('error', () => {})
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer = null
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort)
      try { resolvedConfig.cleanup() } catch { /* ignore */ }
      fn(value)
    }
    const kill = () => {
      try {
        child.kill()
      } catch {
        // already gone
      }
    }
    const onAbort = () => {
      kill()
      finish(reject, new Error('已取消'))
    }
    if (signal) {
      if (signal.aborted) {
        kill()
        finish(reject, new Error('已取消'))
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    // timeoutMs <= 0 表示不限（大源首次索引可能跑很久）：不设定时器，只能靠取消或进程退出收尾。
    if (Number(timeoutMs) > 0) {
      timer = setTimeout(() => {
        kill()
        finish(reject, new Error(`向量引擎超时（${Math.round(timeoutMs / 1000)}s）：${args.slice(0, 2).join(' ')}`))
      }, Math.max(5000, timeoutMs))
    }

    const stdoutLines = splitLines(onLine)
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk.toString('utf8')
      stdoutLines(chunk.toString('utf8'))
    })
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => finish(reject, error))
    child.on('close', (code) => finish(resolvePromise, { code, stdout, stderr, ms: Date.now() - startedAt }))
  })
}

/** Last JSON object in a CLI output stream (engine prints progress lines too). */
export function parseJsonOutput(text, what = 'engine') {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) throw new Error(`${what}：没有输出`)
  try {
    return JSON.parse(trimmed)
  } catch {
    const start = Math.max(trimmed.lastIndexOf('\n{'), trimmed.lastIndexOf('\n['))
    if (start >= 0) {
      try {
        return JSON.parse(trimmed.slice(start + 1))
      } catch {
        // fall through to a readable error
      }
    }
    throw new Error(`${what}：输出不是 JSON（${trimmed.slice(0, 200)}）`)
  }
}

// 并发闸门：检索请求一起涌进来时，别把 CPU 上的 0.6B 小模型压垮。
// 实测 20 路并发会让单次延迟从 0.7s 涨到十几秒，撞上顶层的 12s 预算就整批降级；
// 限流之后多出来的请求排队（最多 128 个），排不上就快速失败，让上层走归档通道。
const DEFAULT_MAX_CONCURRENT = 6
const GATE = { active: 0, waiters: [] }
function gateLimit(cfg) {
  const value = Number(cfg?.service?.max_concurrent)
  if (Number.isFinite(value) && value >= 1) return Math.min(32, Math.floor(value))
  return DEFAULT_MAX_CONCURRENT
}
function pumpGate() {
  while (GATE.waiters.length) {
    const next = GATE.waiters[0]
    if (GATE.active >= next.limit) break
    GATE.waiters.shift()
    clearTimeout(next.timer)
    GATE.active += 1
    next.resolve()
  }
}
async function acquireGate(cfg, waitMs) {
  const limit = gateLimit(cfg)
  if (GATE.active < limit) {
    GATE.active += 1
    return
  }
  if (GATE.waiters.length >= 128) throw new Error('向量服务繁忙（排队已满）')
  await new Promise((resolve, reject) => {
    const waiter = { limit, resolve, timer: null }
    waiter.timer = setTimeout(() => {
      const index = GATE.waiters.indexOf(waiter)
      if (index >= 0) GATE.waiters.splice(index, 1)
      reject(new Error(`向量服务繁忙（排队超过 ${Math.round(waitMs)}ms）`))
    }, Math.max(200, waitMs))
    GATE.waiters.push(waiter)
  })
}
function releaseGate() {
  GATE.active = Math.max(0, GATE.active - 1)
  pumpGate()
}

export async function httpJson(cfg, path, { method = 'GET', body, timeoutMs = 2500, signal = null } = {}) {
  // SEC-03：除 /health 外的端点要 header X-Vector-Token（服务端 token 在 <data_dir>/service.token）。
  // 新服务 + 老客户端会 401，必须两边一起升级；老服务不校验，多带这个 header 无副作用。
  const needsAuth = !path.startsWith('/health')
  const headers = body === undefined ? {} : { 'content-type': 'application/json' }
  if (needsAuth) {
    const token = await serviceToken(cfg)
    if (token) headers['x-vector-token'] = token
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(200, timeoutMs))
  // 外部取消也要立刻断掉请求：只靠超时的话，调用方 1500ms 的预算是摆设（审计 HOST-03）。
  const forwardAbort = () => {
    try {
      controller.abort()
    } catch {
      // ignore
    }
  }
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer)
      throw new Error('已取消')
    }
    if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', forwardAbort, { once: true })
  }
  try {
    const attempt = () =>
      fetch(`${serviceUrl(cfg)}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      })
    let response = await attempt()
    if (needsAuth && response.status === 401) {
      // 服务刚拉起/换了 token 的那一瞬间会 401：重读一次 token 再试一次（只重试一次）。
      try {
        await response.body?.cancel?.()
      } catch {
        // ignore
      }
      await new Promise((r) => setTimeout(r, 200))
      const fresh = await serviceToken(cfg, { retryDelayMs: 0 })
      if (fresh) headers['x-vector-token'] = fresh
      response = await attempt()
    }
    let data = null
    try {
      data = await response.json()
    } catch {
      data = null
    }
    if (!response.ok) {
      const err = new Error(`向量服务 HTTP ${response.status}${data?.error ? `: ${data.error}` : ''}`)
      // 调用方据此区分「索引正在更新」的可重试 503 与普通故障；不改错误消息前缀，旧断言仍兼容。
      err.status = response.status
      err.code = data?.code || null
      err.retryable = data?.retryable === true
      // no_index 终态：409（服务端无索引）或显式 code/missing_index；普通 503 index_updating 不置此标记。
      err.noIndex = data?.code === 'no_index' || data?.missing_index === true || response.status === 409
      err.serverError = typeof data?.error === 'string' ? data.error : ''
      throw err
    }
    return data
  } finally {
    clearTimeout(timer)
    if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', forwardAbort)
  }
}

/** /health returns { ok, embed, rerank, rss_mb, ... } or null when not running. */
// 正在进行的「拉起服务」流程（防并发重启把加载中的进程杀掉）
let ENSURE_INFLIGHT = null

export async function health(cfg) {
  try {
    const data = await httpJson(cfg, '/health', { timeoutMs: 1500 })
    return data && typeof data === 'object' ? data : null
  } catch {
    return null
  }
}

export async function stats(cfg) {
  try {
    return await httpJson(cfg, '/stats', { timeoutMs: 1500 })
  } catch {
    return null
  }
}

export const NO_INDEX_ERROR = '尚未建立索引，请先运行索引'

/** HTTP/错误对象是否代表 no_index 终态（不是可重试的 index_updating）。 */
export function isNoIndexError(error) {
  return Boolean(error && (error.noIndex === true || error.code === 'no_index' || error.status === 409 || error.missing_index === true))
}

/** snapshot 是否明确表示「尚未建立索引」（旧代仍在服务的 stale 快照不算）。 */
function isNoIndexSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return false
  if (snapshot.stale === true || snapshot.serving_previous === true) return false
  return snapshot.missing_index === true || snapshot.code === 'no_index' || snapshot.state === 'no_index' || snapshot.last_error_type === 'IndexMissing'
}

function noIndexFailure(snapshot, statsPayload) {
  return {
    ok: false,
    code: 'no_index',
    noIndex: true,
    launched: false,
    error: NO_INDEX_ERROR,
    snapshot: snapshot || null,
    stats: statsPayload || null,
  }
}

/**
 * 等待并（必要时）触发检索快照预热。health.embed=true 只代表模型加载完，
 * 稀疏快照可能仍在构建；服务卡/预热任务必须等到 snapshot.state=ready 才算完成。
 * 返回 {ok, snapshot, stats, launched}；失败/超时返回 ok:false 由调用方决定是否报错。
 * 无索引（snapshot.missing_index=true 或 /snapshot/warm 返回 409/code=no_index）是终态：
 * 立即返回 {ok:false, code:'no_index', noIndex:true, launched:false, error}，不重试/不轮询/不派生 CLI。
 */
export async function warmSnapshot(cfg, { timeoutMs = 90000, intervalMs = 200, retryIntervalMs = 2000, signal = null } = {}) {
  const budget = Math.max(1000, Number(timeoutMs) || 90000)
  const retryGap = Math.max(0, Number(retryIntervalMs) || 2000)
  const deadline = Date.now() + budget
  let launched = false
  let launchCount = 0
  let firstLaunchedAt = 0
  let lastLaunchAt = 0
  let sawBuilding = false
  let baselineBuildCount = 0
  let requireGrowth = false
  let last = null
  let lastStats = null
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('已取消')
    const st = await stats(cfg)
    lastStats = st
    if (st && typeof st === 'object' && !(st.snapshot && typeof st.snapshot === 'object')) {
      // /stats 顶层直接给出 no_index（部分服务版本/测试夹具）：同样是终态，无需 POST。
      if ((st.missing_index === true || st.code === 'no_index') && st.stale !== true && st.serving_previous !== true) {
        return noIndexFailure(null, st)
      }
      // 3.1 的 /stats 是合法响应，只是没有 snapshot 字段（或为 null）。按旧 health.embed
      // 口径兼容完成，不能把滚动升级窗口误判成预热失败并空转到 90 秒。
      let embedReady = st.embed_ready === true
      if (!embedReady) {
        const h = await health(cfg)
        embedReady = Boolean(h && h.embed)
      }
      if (embedReady) return { ok: true, legacy: true, snapshot: null, stats: st, launched: false }
      last = null
    } else {
      last = st && st.snapshot && typeof st.snapshot === 'object' ? st.snapshot : null
    }
    if (last) {
      // 无索引终态：显式 missing_index/code=no_index 时立即失败返回，不 POST、不轮询到超时。
      // 注意：旧的 {state:'empty'}（无 missing_index 字段）仍走下方旧路径触发 warm。
      if (isNoIndexSnapshot(last)) return noIndexFailure(last, st)
      // 看到 stale/updating 且手里还有旧 build_count：以当前计数为新基线，必须等它增长。
      if (!sawBuilding && (last.state === 'stale' || (last.state === 'updating' && Number(last.build_count) > 0))) {
        baselineBuildCount = Number(last.build_count) || 0
        requireGrowth = true
      }
      if (last.state === 'ready') {
        const grew = !requireGrowth || Number(last.build_count) > baselineBuildCount
        if (grew) return { ok: true, legacy: false, snapshot: last, stats: st, launched }
      }
      if (last.state === 'building') sawBuilding = true
      const unstable = last.state === 'fallback' || last.state === 'error'
      // 已经亲眼看到这次构建从 building 走到 fallback：它是刚发生的真实失败，
      // 必须尊重冷却，不能立刻 POST 再触发一次昂贵构建。
      if (unstable && (sawBuilding || (launched && Date.now() - firstLaunchedAt > 2000))) {
        return {
          ok: false,
          legacy: false,
          error: `检索快照预热失败：${last.last_error_type || last.state}`,
          snapshot: last,
          stats: st,
          launched,
        }
      }
      const readyButOld = last.state === 'ready' && requireGrowth && !(Number(last.build_count) > baselineBuildCount)
      const triggerable = last.state === 'stale' || last.state === 'updating' || last.state === 'empty' || readyButOld
      // stale/updating/empty 可重试，但两次 POST 至少间隔 retryGap；building 时绝不重复 POST。
      // 初始 error/fallback 只保留原有的一次显式尝试，之后观察约 2 秒并如实返回失败，不反复解除冷却。
      const shouldLaunch =
        !sawBuilding &&
        ((triggerable && (!launched || Date.now() - lastLaunchAt >= retryGap)) ||
          (!launched && unstable))
      if (shouldLaunch) {
        if (!launched) {
          baselineBuildCount = Number(last.build_count) || 0
          requireGrowth = last.state === 'stale' || (last.state === 'updating' && Number(last.build_count) > 0)
        }
        launched = true
        launchCount += 1
        lastLaunchAt = Date.now()
        if (!firstLaunchedAt) firstLaunchedAt = lastLaunchAt
        try {
          await httpJson(cfg, '/snapshot/warm', { method: 'POST', body: {}, timeoutMs: 2500, signal })
        } catch (error) {
          if (signal?.aborted) throw new Error('已取消')
          // /snapshot/warm 返回 409/code=no_index：不是瞬时网络错误，立即终态返回（POST 不重试）。
          if (isNoIndexError(error)) return noIndexFailure(last, st || lastStats)
          // 文件替换窗口/瞬时网络错误：不把 launched 当成成功，后续按 retryGap 自动补发。
        }
      }
    }
    await sleepWithSignal(intervalMs, signal)
  }
  return { ok: false, legacy: false, error: '等待检索快照预热超时', snapshot: last, stats: lastStats, launched, launchCount }
}

export async function shutdown(cfg) {
  try {
    return await httpJson(cfg, '/shutdown', { method: 'POST', timeoutMs: 4000 })
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Start the resident service and wait until the embedding model is ready.
 *
 * `watchPid` 默认为**当前进程**（DSH 宿主）：服务只跟随「明确启动它的那个宿主」。
 * 传 0 / null 表示不带绑定（--no-watch），服务只靠空闲退出回收 —— 给
 * 「不是我启动的、也不该由我负责关闭」的场景用。
 */
export async function startService(cfg, { onLine, signal, timeoutMs, watchPid } = {}) {
  const budget = Math.max(30000, Number(cfg?.service?.start_timeout_sec || 90) * 1000 + 15000)
  const pid = watchPid === undefined ? process.pid : Number(watchPid) || 0
  const args = ['serve', '--start']
  // --watch-pid 走 CLI 参数而不是环境变量：vsearch.py 里 serve --start 是**立即返回**的
  // （它只负责把守护进程拉起来），绑定随参数一起写进命令行，改一行就能改，不用碰子进程 env。
  if (pid > 0) args.push('--watch-pid', String(pid))
  else args.push('--no-watch')
  const { code, stdout, stderr } = await runCli(cfg, args, {
    timeoutMs: timeoutMs || budget,
    signal,
    onLine,
  })
  if (code !== 0) throw new Error(`服务启动失败（exit ${code}）：${(stderr || stdout).slice(-300)}`)
  const parsed = stdout.trim().startsWith('{') ? JSON.parse(stdout.trim()) : null
  return parsed || (await health(cfg))
}

export async function stopService(cfg) {
  const result = await shutdown(cfg)
  const still = await health(cfg)
  return { ...result, stopped: !still }
}

/**
 * 同步关闭服务：给进程退出钩子用（`process.once('exit')` 里不能 await）。
 * 找不到引擎或服务本来就没跑时安静返回 false。
 * 传入 cfg 时按调用方配置解析 --config（显式 configPath/readConfig 关联/纯内存临时 JSON）；
 * 不传 cfg（退出钩子默认）保持全局 configPath() 旧行为。
 */
export function stopServiceSync({ timeoutMs = 6000, cfg = null } = {}) {
  let resolvedConfig = null
  try {
    const cli = cliPath()
    if (!existsSync(cli)) return false
    const hasCallerCfg = Boolean(cfg && typeof cfg === 'object' && Object.keys(cfg).length > 0)
    resolvedConfig = hasCallerCfg ? resolveCliConfig(cfg) : { path: configPath(), temporary: false, cleanup: () => {} }
    let fileCfg = {}
    try {
      fileCfg = JSON.parse(readFileSync(resolvedConfig.path, 'utf8'))
    } catch {
      fileCfg = {}
    }
    // 调用方 cfg 的 python 优先；没有则沿用旧行为从对应配置文件里取。
    const pythonCfg = hasCallerCfg ? { ...fileCfg, ...cfg, python: cfg.python || fileCfg.python || '' } : fileCfg
    // --if-watch-pid：只关掉「自己认领的」那一个服务实例。
    // 任何导入插件的进程（测试套件、脚本、另一个宿主）退出时都不能误杀别人的服务
    // （2026-11-26 取证：测试套件靠这条路径静默杀掉现役 8479 共 6 次）。
    const result = spawnSync(pythonPath(pythonCfg), [cli, '--config', resolvedConfig.path, 'serve', '--stop', '--if-watch-pid', String(process.pid)], {
      cwd: engineDir(),
      timeout: timeoutMs,
      windowsHide: true,
      stdio: 'ignore',
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })
    return result.status === 0
  } catch {
    return false
  } finally {
    try { resolvedConfig?.cleanup?.() } catch { /* ignore */ }
  }
}

/** 等到服务端口彻底关闭（重启前用，避免新进程绑不上）。 */
export async function waitServiceDown(cfg, { timeoutMs = 8000, intervalMs = 300, healthFn = health } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const h = await healthFn(cfg)
    if (!h) return true
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return false
}

/**
 * 把服务拉回到「embed 就绪」的状态，失败会重试。
 *
 * 为什么需要它：内存看守的重启是 stop → start 两步，中间任何一步抖一下
 * （端口还没释放、python 冷启动被挤、模型加载超时）就会把服务留在「关着」的状态，
 * 而下一轮守护要等 60 秒。这里做成「健康就返回、半死就先关再起、失败退避重试」。
 */
export async function ensureService(cfg, { attempts = 3, log = () => {}, onLine, healthFn = health, startFn = startService, stopFn = stopService, waitFn = waitReady, watchPid } = {}) {
  // 同一时刻只允许一个「拉起」流程在跑：守护 tick、预热任务、内存看守都可能同时触发，
  // 并发拉起会把正在加载模型的进程反复杀掉重来（实测会陷入永远 embed=false 的循环）。
  if (ENSURE_INFLIGHT) return ENSURE_INFLIGHT
  const loadBudget = Math.max(15000, Number(cfg?.service?.start_timeout_sec || 90) * 1000)
  ENSURE_INFLIGHT = (async () => {
    let lastError = null
    for (let i = 1; i <= Math.max(1, attempts); i += 1) {
      const h = await healthFn(cfg)
      if (h?.embed) return h
      if (h && !h.embed_error) {
        // 进程活着、模型还在加载：等它，别重启（重启只会把加载进度清零）
        const ready = await waitFn(cfg, { timeoutMs: loadBudget })
        if (ready) return ready
        lastError = new Error('服务在加载但一直没就绪')
      } else {
        try {
          if (h?.embed_error) {
            await stopFn(cfg)
            await waitServiceDown(cfg, { healthFn })
          }
          const started = await startFn(cfg, watchPid === undefined ? { onLine } : { onLine, watchPid })
          if (started?.embed) return started
          const ready = await waitFn(cfg, { timeoutMs: loadBudget })
          if (ready) return ready
          lastError = new Error('服务已启动但模型未就绪')
        } catch (error) {
          lastError = error
        }
      }
      if (i < attempts) {
        log(`拉起向量服务第 ${i} 次失败，稍后重试：${lastError instanceof Error ? lastError.message : lastError}`)
        await new Promise((r) => setTimeout(r, 800 * i))
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError || '向量服务不可用'))
  })().finally(() => {
    ENSURE_INFLIGHT = null
  })
  return ENSURE_INFLIGHT
}
export async function waitReady(cfg, { timeoutMs = 20000, intervalMs = 400 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const h = await health(cfg)
    if (h && h.embed) return h
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return null
}

// 最近一次检索的时间戳：给「空闲时重启服务回收内存」用。
let LAST_SEARCH_AT = 0
export function lastSearchAt() {
  return LAST_SEARCH_AT
}

/**
 * 调用方常常没有配置对象（自动召回、统一检索、工具入口都传 null），
 * 以前直接把这个 null 透下去 → service.host/port/max_concurrent 全部走缺省值，
 * 用户改了端口/并发上限却静默不生效（外部审计 HOST-02）。这里统一兜底读配置。
 */
async function resolveConfig(cfg) {
  if (cfg && typeof cfg === 'object' && Object.keys(cfg).length) return cfg
  try {
    const read = await readConfig()
    if (read?.config) return read.config
  } catch {
    // 配置读不出来也不能让检索直接崩：退化成内置缺省值继续。
  }
  return cfg || {}
}

function sleepWithSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('已取消'))
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, Math.max(0, ms))
    const onAbort = () => {
      cleanup()
      reject(new Error('已取消'))
    }
    function cleanup() {
      clearTimeout(timer)
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort)
    }
    if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true })
  })
}

export async function search(cfg, { query, k, rerank, src, srcs, signal, timeoutMs = 60000, allowCli = true } = {}) {
  LAST_SEARCH_AT = Date.now()
  if (signal?.aborted) throw new Error('已取消')
  const conf = await resolveConfig(cfg)
  // 优先走常驻服务的 /search：省掉每次约 250ms 的 python 启动开销（每回合召回都走这条路）。
  // 服务没起来/接口异常时仅在 allowCli !== false 时回退 CLI；索引更新中的 503 绝不回退 CLI。
  const budgetMs = Math.max(500, Number(timeoutMs) || 60000)
  const deadline = Date.now() + budgetMs
  // 排队预算给到总预算的六成：20 路突发在一档 4 并发下大约要 3.5–4 秒，
  // 只给 3 秒会让排在后面的请求白等一场再失败，降级成归档反而更难解释。
  const gateWaitMs = Math.min(10000, Math.max(800, budgetMs - 2000))
  await acquireGate(conf, gateWaitMs)
  try {
    const body = { query: String(query ?? '') }
    if (k) body.k = Number(k)
    if (src) body.src = String(src)
    if (Array.isArray(srcs) && srcs.length) body.srcs = srcs.map(String)
    if (rerank === true || rerank === false) body.rerank = rerank

    let data = null
    let sawUpdating = false
    for (let attempt = 0; ; attempt += 1) {
      const remain = deadline - Date.now()
      if (remain <= 0) {
        const timeoutErr = new Error('检索预算已用尽')
        if (allowCli === false || sawUpdating) timeoutErr.noCliFallback = true
        throw timeoutErr
      }
      try {
        data = await httpJson(conf, '/search', {
          method: 'POST',
          body,
          timeoutMs: remain,
          signal,
        })
        break
      } catch (error) {
        if (signal?.aborted) throw new Error('已取消')
        // 无索引终态（409/code=no_index）：不重试、不回退慢 CLI，明确报错交给上层快速降级。
        if (isNoIndexError(error)) {
          const terminal = new Error(NO_INDEX_ERROR)
          terminal.code = 'no_index'
          terminal.noIndex = true
          terminal.status = error?.status ?? 409
          terminal.noCliFallback = true
          throw terminal
        }
        // 索引正处于原子替换窗口：只在剩余预算内做至多 2 次短退避，绝不派生慢 CLI。
        if (error?.status === 503 && error?.code === 'index_updating') {
          sawUpdating = true
          const retryDelay = attempt === 0 ? 150 : 300
          if (attempt >= 2 || deadline - Date.now() <= retryDelay) {
            const busy = new Error('向量服务索引更新中，检索预算已用尽（' + (error?.message || error) + '）')
            busy.noCliFallback = true
            throw busy
          }
          await sleepWithSignal(retryDelay, signal)
          continue
        }
        // 已经收到过 index_updating，后续重试无论超时还是断连都仍属于索引更新故障；
        // 绝不能因超时错误没有 status 就在外层误走 CLI 回退。
        if (sawUpdating) {
          const busy = new Error('向量服务索引更新中，重试未在预算内完成（' + (error?.message || error) + '）')
          busy.noCliFallback = true
          throw busy
        }
        throw error
      }
    }

    // 服务端回显 query/k：对不上说明这条请求没被正确执行，宁可回退 CLI 也不返回错结果。
    const echoed = data && typeof data.query === 'string' ? data.query === String(query ?? '') : true
    if (data && Array.isArray(data.hits) && echoed) {
      if (process.env.VM_DEBUG) console.error('[engine.search] 服务端', serviceUrl(conf), 'k=', k, 'hits=', data.hits.length, 'first=', data.hits[0]?.path, 'srvMs=', data.info?.ms)
      // S3a 使用痕迹：这里按源聚合命中，但只记「自动命中」（不升温）。
      // 显式使用（展开/点开/标星）由 routes 的 /tiers/mark 记录。
      recordAutoHits(conf, data.hits)
      return data
    }
    const bad = new Error('向量服务返回的检索结果格式或 query 回显不一致')
    if (allowCli === false) throw bad
  } catch (error) {
    if (signal?.aborted) throw new Error('已取消')
    // 索引更新重试耗尽：即使 allowCli 默认 true 也不得回退慢 CLI，直接交给调用方降级。
    if (error?.noCliFallback) throw error
    if (allowCli === false) {
      throw new Error('向量服务不可用（' + (error?.message || error) + '）')
    }
    if (process.env.VM_DEBUG) console.error('[engine.search] 服务端检索失败，回退 CLI：', error?.message || error)
  } finally {
    releaseGate()
  }
  if (signal?.aborted) throw new Error('已取消')
  const args = ['search', String(query ?? '')]
  if (k) args.push('-k', String(k))
  if (src) args.push('--src', String(src))
  if (Array.isArray(srcs) && srcs.length) args.push('--srcs', srcs.map(String).join(','))
  if (rerank === true) args.push('--rerank')
  if (rerank === false) args.push('--no-rerank')
  args.push('--json')
  // CLI 回退路径同样要有预算：给 240s 的旧值会让「几秒内必须有答案」的调用白等 4 分钟。
  const cliTimeoutMs = Math.max(5000, Math.min(240000, Number(timeoutMs) * 2 || 240000))
  const { code, stdout, stderr } = await runCli(conf, args, { timeoutMs: cliTimeoutMs, signal })
  if (code !== 0) throw new Error('检索失败（exit ' + code + '）：' + (stderr || stdout).slice(-400))
  const parsed = parseJsonOutput(stdout, '检索')
  // S3a 使用痕迹：CLI 回退路径同样只记自动命中，不升温。
  recordAutoHits(conf, parsed?.hits)
  return parsed
}


/** 索引超时的默认值（秒）：与旧版写死的 1800000ms 一致。 */
export const DEFAULT_INDEX_TIMEOUT_SEC = 1800

/**
 * 索引超时（毫秒）。配置 `index.timeoutSec`：0 = 不限（返回 0，runCli 不设定时器）。
 * 抽成纯函数是为了单测能直接断言映射，不必启动引擎。
 */
export function indexTimeoutMs(config) {
  const raw = config?.index?.timeoutSec
  const sec = raw == null ? DEFAULT_INDEX_TIMEOUT_SEC : Number(raw)
  if (!Number.isFinite(sec) || sec <= 0) return 0
  return Math.round(sec * 1000)
}

export async function buildIndex(cfg, { force = false, only = null, files = null, onLine, signal } = {}) {
  const conf = await resolveConfig(cfg)
  const args = ['index', '--json']
  if (force) args.push('--force')
  // only: 只更新这些源（项目标签或源名），其余源的块原样保留 —— 给"只索引某个项目"用。
  const onlyList = Array.isArray(only) ? only.filter(Boolean) : only ? [only] : []
  if (onlyList.length) args.push('--only', onlyList.join(','))
  // files: 只重建这些文件/目录（S3b 展开②）—— 必须整体一次构建，且与 --force/--only 互斥（引擎侧会拒绝）。
  const fileList = Array.isArray(files) ? files.filter(Boolean) : files ? [files] : []
  if (fileList.length) {
    args.push('--files')
    for (const file of fileList) args.push(String(file))
  }
  const { code, stdout, stderr } = await runCli(conf, args, { timeoutMs: indexTimeoutMs(conf), onLine, signal })
  if (code !== 0) throw new Error(`索引失败（exit ${code}）：${(stderr || stdout).slice(-600)}`)
  return parseJsonOutput(stdout, '索引')
}

/** One search hit → the shape both the tool and the settings page expose. */
export function normalizeHits(raw) {
  const list = Array.isArray(raw) ? raw : []
  return list.map((hit) => {
    const out = {}
    const score = Number(hit?.score)
    if (Number.isFinite(score)) out.score = score
    const cos = Number(hit?.cos)
    if (Number.isFinite(cos)) out.cos = cos
    const bm25 = Number(hit?.bm25)
    if (Number.isFinite(bm25)) out.bm25 = bm25
    if (hit?.src) out.source = String(hit.src)
    if (hit?.path) out.path = String(hit.path)
    // S3b C1：kind 一路带到自动召回/工具返回，否则 file_card / catalog_card 会被当成正文。
    if (hit?.kind) out.kind = String(hit.kind)
    // abs：meta 行里的绝对路径（目录卡的 abs 是源 root；展开读原文用 path=label/rel 即可，abs 只是备查）。
    if (hit?.abs) out.abs = String(hit.abs)
    const cardFiles = Number(hit?.card_files)
    if (Number.isFinite(cardFiles)) out.cardFiles = cardFiles
    if (hit?.source_mode) out.sourceMode = String(hit.source_mode)
    if (hit?.heading) out.heading = String(hit.heading)
    const line = Number(hit?.line)
    if (Number.isInteger(line)) out.line = line
    if (hit?.snippet != null) out.snippet = String(hit.snippet)
    if (hit?.date) out.date = String(hit.date)
    return out
  })
}
