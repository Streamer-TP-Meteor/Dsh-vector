// GET /tiers 的体积卷 provider（M1-T2）：把「扫盘」从 DSH 宿主事件循环里搬出去。
//
// 旧链路（实测）：GET /tiers → memory-tiers.estimateSourceVolume → register-policy.surveyDirectory
// 对 52–53 个源逐个 readdirSync/statSync，宿主主线程同步卡 2,300–2,800ms；缓存 60s 过期后复现。
//
// 现在的分工：
//   · routes.js 只调 volumesFor(config) —— 纯内存读缓存，**不碰磁盘**（亚毫秒）；
//   · 缓存按「配置指纹」分组：sources + project_sources 的 name/root/enabled/exts/maxFiles/
//     excludeDirs 任何一项变了，指纹就变，旧卷立即作废，不会拿上一份配置的块数判档；
//   · 冷启动 / 过期：先把旧卷（没有就空占位，error='扫描中'）立刻返回，同时后台起
//     tier-volume-worker 线程把这一批源扫一遍，扫完写回缓存；
//   · worker 起不来 / 提前退出：自动降级为「同进程异步扫」（仍不卡宿主，只是跑在微任务里）；
//     两条路都失败才记错误，且错误进 15s 负缓存，不会每请求重试一次。
//
// 对外契约：
//   volumesFor(config, { now, waitMs }) -> { volumes: Map<name,volume>, warming: boolean, fingerprint, sources }
//     waitMs > 0 时最多等这么久（工具层/试跑要现成数字时用），默认 0 = 立刻返回，绝不阻塞。
//     warming=false 表示报告里每个源都来自新鲜缓存，没有旧值/占位。
import { Worker } from 'node:worker_threads'

import { FULL_CHARS_PER_CHUNK, cachedVolumeFor, rememberVolume, sourceList, volumeFingerprint } from './memory-tiers.js'

/** 卷缓存 TTL：与旧 estimateSourceVolume 的 60s 对齐（设置页动作不要求实时）。 */
export const TIERS_VOLUME_TTL_MS = 60 * 1000
/** worker 自报死掉的兜底上限；正常扫一遍本机 2–3s。 */
const WORKER_TIMEOUT_MS = 120 * 1000

const WORKER_URL = new URL('./tiers-volume-worker.js', import.meta.url)

/** 后台任务表：key → Promise。并发的 GET /tiers 共用同一个任务，不重复 Fork。 */
const JOBS = new Map()

function workerPayloadOf(specs) {
  // worker 只认扫描参数；key 是主线程缓存用的，不传。
  return specs.map((spec) => ({
    name: spec.name,
    root: spec.root,
    extensions: spec.extensions,
    maxFiles: spec.maxFiles,
    maxFileKb: spec.maxFileKb,
    excludeDirs: spec.excludeDirs,
  }))
}

function blankVolume(spec) {
  return {
    docs: 0,
    docsIndexed: 0,
    bytes: 0,
    bytesIndexed: 0,
    estFullChunks: null,
    estDigestChunks: 0,
    estCatalogChunks: 1,
    source: 'none',
    truncated: false,
    error: spec?.root ? '扫描中' : '没有 root',
    bytesPerChunk: FULL_CHARS_PER_CHUNK,
  }
}

/** 后台任务：先用 worker，失败降级为同进程异步扫，结果按 spec 写回缓存。 */
async function runJob(jobKey, specs) {
  const payload = workerPayloadOf(specs)
  let via = 'worker'
  let scanned = null
  let firstError = ''
  try {
    scanned = await scanInWorker(payload)
  } catch (error) {
    via = 'inline'
    firstError = String(error?.message || error)
    scanned = await scanInline(payload)
  }
  let stored = 0
  const at = Date.now()
  for (const spec of specs) {
    const hit = scanned && Object.prototype.hasOwnProperty.call(scanned, spec.name) ? scanned[spec.name] : null
    if (!hit || typeof hit !== 'object') continue
    rememberVolume(spec, hit, { now: at })
    stored += 1
  }
  return { stored, via, firstError, at }
}

function startJob(jobKey, specs) {
  const running = JOBS.get(jobKey)
  if (running) return running
  const job = (async () => {
    try {
      return await runJob(jobKey, specs)
    } catch (error) {
      // 两条路都失败：抛给 volumesFor 用 log 记一次，不在这里静默吞掉。
      const wrapped = new Error(`体积扫描失败：${String(error?.message || error)}`)
      wrapped.cause = error
      throw wrapped
    }
  })()
    .finally(() => {
      JOBS.delete(jobKey)
    })
  JOBS.set(jobKey, job)
  return job
}

/** worker 线程扫描：resolve 卷表（name → volume），失败 reject。 */
function scanInWorker(payload) {
  return new Promise((resolve, reject) => {
    let worker = null
    let settled = false
    const done = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        void worker?.terminate()
      } catch {
        // ignore
      }
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => done(new Error(`worker 超时（${WORKER_TIMEOUT_MS}ms）`)), WORKER_TIMEOUT_MS)
    timer.unref?.()
    try {
      worker = new Worker(WORKER_URL, { workerData: { id: 1, sources: payload } })
    } catch (error) {
      done(error)
      return
    }
    worker.once('message', (message) => {
      if (message && message.ok === true) done(null, message.volumes || {})
      else done(new Error(String(message?.error || 'worker 返回失败')))
    })
    worker.once('error', (error) => done(error))
    worker.once('exit', (code) => {
      if (!settled) done(new Error(`worker 提前退出（code ${code}）`))
    })
  })
}

async function scanInline(payload) {
  const mod = await import('./tiers-volume-worker.js')
  const result = await mod.scanVolumes({ sources: payload })
  return result.volumes
}

/**
 * GET /tiers 的卷入口。
 *
 * @param {object|null} config
 * @param {{now?:number, waitMs?:number, sources?:Array, log?:(message:string)=>void}} [options]
 *   waitMs>0 时最多等这么久让后台扫描完成（工具层要现成数字时用）；默认 0 = 立即返回。
 */
export async function volumesFor(config = null, { now = Date.now(), waitMs = 0, sources = null, log = null } = {}) {
  const list = Array.isArray(sources) ? sources : sourceList(config)
  const fingerprint = volumeFingerprint(list, config)
  const volumes = new Map()
  const missing = []
  let warming = false
  for (const source of list) {
    const check = cachedVolumeFor(source, config, { now })
    volumes.set(String(source.name), check.volume)
    if (check.fresh) continue
    warming = true
    // 空 root 的源永远估不出来（「没有 root」），不值得为它起 worker；其余都要重扫。
    if (check.spec.root) missing.push(check.spec)
  }
  if (!missing.length) return { volumes, warming, fingerprint, sources: list, scanned: 0 }

  // 去重键：同一份源清单、同一时刻只跑一个任务；配置指纹变了就是另一个键（旧任务的
  // 结果会写到旧 key 的缓存里，自然作废，不会污染新配置）。
  const jobKey = `${fingerprint}#${missing
    .map((spec) => spec.name)
    .sort()
    .join('\u0001')}`
  const job = startJob(jobKey, missing)

  if (waitMs > 0) {
    let timer = null
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, Math.max(0, Number(waitMs) || 0))
      timer.unref?.()
    })
    try {
      await Promise.race([job.catch(() => null), timeout])
    } finally {
      if (timer) clearTimeout(timer)
    }
    // 等过之后重读一次缓存：等到了就是新数字且 warming=false，超时就如实标 warming。
    const after = Date.now()
    let still = 0
    for (const source of list) {
      const check = cachedVolumeFor(source, config, { now: after })
      volumes.set(String(source.name), check.volume)
      if (!check.fresh) still += 1
    }
    warming = still > 0
    return { volumes, warming, fingerprint, sources: list, scanned: missing.length }
  }

  // 不等待：挂个 catch 把失败记一条日志（后台任务，不能让它变成 unhandledRejection）。
  job.catch((error) => {
    try {
      log?.(`[vector-memory] /tiers 体积后台扫描失败：${String(error?.message || error)}（60s 后重试）`)
    } catch {
      // ignore
    }
  })
  return { volumes, warming, fingerprint, sources: list, scanned: missing.length }
}

/** 仅供单测：等所有后台任务静下来（成功后返回最近一次任务的摘要）。 */
export async function __whenIdle() {
  let last = null
  while (JOBS.size) {
    const batch = [...JOBS.values()]
    const results = await Promise.allSettled(batch)
    last = results.map((item) => (item.status === 'fulfilled' ? item.value : { error: String(item.reason?.message || item.reason) }))
  }
  return last
}

/** 仅供单测：当前后台任务数。 */
export function __jobCount() {
  return JOBS.size
}

/** 仅供单测：把「扫描在 worker 里跑」变成明确的空占位（验证降级路径）。 */
export { blankVolume }
