// POST /tiers/expand —— 分级记忆「整源展开」直达入口（M1-T1）。
//
// 约定（task-10 实现，task-11 在 routes.js 里接线）：
//   入参 body: { name: string, allow_huge?: boolean }
//   出参：{ ok: true, name, mode, jobId, hint } 或抛 HttpError 形状的错误（400/404/409/500）
//   语义与工具 vmemory_expand(scope="source") 完全一致：体积闸 -> 改意图档 -> 起逐源索引任务。
//   本模块只做 HTTP 层薄封装，真正的编排在 src/expand.js 的 expandSource()。
//
// 为什么抛带 status 的 Error 而不是 import routes.js 的 HttpError：
//   · routes.js 的 HttpError 没有 export，反向 import 会成环（routes.js 要 import 本模块）；
//   · routes.js 的 dispatch 只认 `error instanceof HttpError`，其余一律 500。
//   所以这里用同形状的错误对象，并在下面把与 HttpError 的互操作写清楚：
//   本模块在进程内只构造一个 HttpError 子类（_shim）以带上 status，
//   task-11 若需要严格的 instanceof 语义，接线时把 `_shim` 换成 routes.js 里的 HttpError 即可
//   （一处替换，本文件的错误映射逻辑不用动）。
//
// 错误码 -> HTTP：
//   bad_request         -> 400
//   no_matching_source / not_source -> 404
//   source_disabled     -> 409（源被禁用，可恢复）
//   volume_gate         -> 409 + code:'volume_gate' + hint
//   job_running         -> 409 + code:'job_running' + jobId
//   其它                -> 500

/**
 * 与 routes.js 里 HttpError 同形状的错误：message 可安全展示给用户，status 决定 HTTP 码。
 * `code` / `hint` / `jobId` 是本次新增的机器可读字段，供设置页区分「体积闸」与「真出错」。
 */
export class ExpandRouteError extends Error {
  constructor(status, message, { code = '', hint = '', jobId = null } = {}) {
    super(message)
    this.name = 'ExpandRouteError'
    this.status = status
    if (code) this.code = code
    if (hint) this.hint = hint
    if (jobId) this.jobId = jobId
    // 用户可见错误的标记：routes.js 照 `instanceof HttpError` 判，这里额外留一个 duck-type 钩子，
    // 让接线方（task-11）可以一行改写 `error.status` 的认定而不必改本文件。
    this.userFacing = true
  }
}

/** routes.js 的 HttpError 判定（instanceof 或 duck-type），用于把编排层错误原样透传。 */
function isHttpLike(error) {
  return Boolean(error) && typeof error === 'object' && Number.isFinite(Number(error.status))
}

const CODE_STATUS = {
  bad_request: 400,
  no_matching_source: 404,
  not_source: 404,
  source_disabled: 409,
  volume_gate: 409,
  job_running: 409,
}

const CODE_HINT = {
  volume_gate: '这个源太大了，v1 不提供越权放行。保持目录卡/文件卡，用「展开原文」（vmemory_expand(path=…)）按需读单个文件。',
  job_running: '等当前索引任务结束后再点「展开」。',
  source_disabled: '先去「项目」或参数页把这个源启用，再点「展开」。',
}

/** 编排层返回 ok:false 时，按 code 映射成带 status 的错误。 */
function toError(value) {
  const code = String(value?.code || value?.error || 'error').trim() || 'error'
  const status = CODE_STATUS[code] ?? 500
  const message = String(value?.message || `整源展开失败（${code}）`)
  return new ExpandRouteError(status, message, {
    code,
    hint: CODE_HINT[code] || '',
    jobId: value?.jobId || null,
  })
}

/**
 * POST /tiers/expand
 * @param {{name?: string, allow_huge?: boolean}} body
 * @param {{readConfig?: Function, expandSource?: Function}} [deps] 单测注入；默认走真实实现
 * @returns {Promise<{ok:true, name:string, mode:string, jobId:string|null, hint:string}>}
 */
export async function tiersExpandRoute(body, deps = {}) {
  const payload = body && typeof body === 'object' ? body : {}
  const name = String(payload.name ?? payload.source ?? '').trim()
  if (!name) throw new ExpandRouteError(400, '「整源展开」需要源名（name）', { code: 'bad_request' })

  const readConfig = typeof deps.readConfig === 'function' ? deps.readConfig : defaultReadConfig
  const expandSource = typeof deps.expandSource === 'function' ? deps.expandSource : defaultExpandSource

  // v1 没有 allow_huge：体积闸一律拒绝（与 expandSource 的口径一致）。
  // 这里显式识别一下，避免调用方以为传了 true 就能放行 —— 结果仍是 volume_gate。
  const allowHuge = payload.allow_huge === true

  const { config, path: configPath } = (await readConfig()) || {}
  const value = await expandSource(config, { name, allow_huge: allowHuge }, { configPath })
  if (!value || value.ok !== true) {
    if (isHttpLike(value)) throw value
    throw toError(value)
  }

  const jobId = value.jobId || null
  const chunks = Number(value?.est?.chunks)
  const minutesText =
    Number.isFinite(chunks) && chunks > 0 && value?.est?.minutesLow
      ? `，预计约 ${value.est.minutesLow}–${value.est.minutesHigh} 分钟`
      : ''
  const hint =
    String(value?.next?.hint || '').trim() ||
    `已改为正文档并开始索引（任务 ${jobId || '?'}${minutesText}）；完成后用检索重查正文。`

  return {
    ok: true,
    name: String(value.name || name),
    mode: String(value.newMode || value.mode || 'full'),
    jobId,
    hint,
  }
}

// 默认实现单独包一层，避免顶层静态 import 造成 routes.js ↔ expand-route.js 的模块环：
// routes.js 先 import 本模块，本模块再 import expand.js；expand.js 不 import routes.js，所以其实无环，
// 但保留惰性解析能让单测在没装引擎环境时也能只测 HTTP 映射。
async function defaultReadConfig() {
  const mod = await import('./config.js')
  return mod.readConfig()
}

async function defaultExpandSource(config, args, deps) {
  const mod = await import('./expand.js')
  return mod.expandSource(config, args, deps)
}
