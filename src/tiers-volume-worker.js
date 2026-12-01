// tier-volumes 的扫描 worker（M1-T2）：把「同步扫盘」搬出 DSH 宿主事件循环。
//
// 为什么要有它：GET /tiers 的体积闸要算每个源「建成正文大概多少块」，唯一靠谱的口径是
// 真扫一遍目录（register-policy.surveyDirectory 全是 readdirSync/statSync）。52 个源在宿主
// 主线程里同步扫一遍 = 2,300–2,800ms 级阻塞，设置页每开一次、缓存每 60s 过一遍就卡一次。
// worker_threads 有自己的事件循环与堆，同步 IO 在里面跑不影响宿主。
//
// 本文件有两个身份：
//  1) worker_threads 入口：被 tier-volumes.js Fork 时（parentPort 非空）挂监听；
//  2) 纯函数库：scanVolumes() 可被单测直接 await（同线程跑，用来验证口径一致）。
//
// 协议（与 tier-volumes.js 对齐）：
//   收 { id, sources: [{ name, root, extensions, maxFiles, maxFileKb, excludeDirs }] }
//   发 { id, ok: true, ms, volumes: { [name]: volume } }
//   发 { id, ok: false, error }
// 单个源扫盘出错只记在该源的 error 字段里，不连坐其它源（与旧逐源 try/catch 同口径）。
import { parentPort, workerData } from 'node:worker_threads'

/**
 * 在**当前线程**同步扫一遍源，返回 name → 体积记录。
 *
 * 入参是主线程给的 volumeScanSpec（已解析好的扫描口径），worker 里**不要**再按 config 重推：
 * worker 拿不到（也不该拿）整份 config，重推会让项目源的扩展名退回默认的 .md。
 * 所以这里把 spec 标成 `__scanned`，让 memory-tiers.sourceScanLimits 认它。
 *
 * record 的字段与 memory-tiers.estimateSourceVolume 的返回值一一对应（同一份 finishVolume）；
 * 这里不补任何判档字段（判档仍在主线程做）。
 *
 * @param {{sources?: Array<object>, now?: number}} options
 * @returns {Promise<{volumes: Object<string, object>, ms: number}>}
 */
export async function scanVolumes({ sources = [], now = Date.now() } = {}) {
  const started = Date.now()
  const mod = await import('./memory-tiers.js')
  const volumes = {}
  for (const source of Array.isArray(sources) ? sources : []) {
    if (!source || typeof source !== 'object') continue
    // `__scanned: true` = 「扫描口径已由主线程解析好，别再按 config 推一次」。
    const raw = { ...source, __scanned: true }
    volumes[String(source.name ?? '')] = mod.scanSourceVolume({ name: source.name, root: source.root, raw }, { now })
  }
  return { volumes, ms: Date.now() - started }
}

/** 把一条 worker 消息处理成回包（导出是为了单测不经过线程也能测协议）。 */
export async function handleMessage(message, { now = Date.now() } = {}) {
  const id = message?.id ?? null
  try {
    const result = await scanVolumes({ sources: message?.sources || [], now })
    return { id, ok: true, ms: result.ms, volumes: result.volumes }
  } catch (error) {
    return { id, ok: false, error: String(error?.message || error) }
  }
}

// ---- worker 入口 ------------------------------------------------------------
if (parentPort) {
  const boot = workerData && workerData.sources ? [workerData] : []
  for (const message of boot) {
    // 一次性调用（tier-volumes 走这种）：直接回一条就退出，不留常驻线程。
    void handleMessage(message).then((reply) => {
      try {
        parentPort.postMessage(reply)
      } finally {
        parentPort.close?.()
      }
    })
  }
  parentPort.on('message', (message) => {
    void handleMessage(message).then((reply) => parentPort.postMessage(reply))
  })
}
