/**
 * 服务 token 读取（SEC-03）。
 *
 * 服务端（vecserve.py）启动时在 <data_dir>/service.token 里生成/复用一个 48 位 hex 令牌，
 * 除 `GET /health` 外的所有端点都要求请求头 `X-Vector-Token` 与之匹配。
 *
 * 兼容性（必须同时升级）：
 *  - 新服务 + 老客户端：老客户端不带 header → 除 /health 外全部 401（失败是「显式失败」，
 *    不会静默降级成没鉴权）。
 *  - 老服务 + 新客户端：服务端不校验，多带一个 header 无副作用。
 * 所以插件和服务要一起更新；回滚时两边一起回滚（或者只回滚服务并把 service.auth 设 false）。
 *
 * 令牌只从文件读：环境变量 VECTOR_MEMORY_TOKEN 是服务端侧的只读覆盖，客户端不猜它，
 * 免得「客户端以为有 token、服务端其实用的是文件里那个」。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { defaultDataDir } from './config.js'

export const TOKEN_FILE = 'service.token'

function tokenPath(cfg) {
  const dataDir = String((cfg && cfg.data_dir) || '').trim() || defaultDataDir()
  return join(dataDir, TOKEN_FILE)
}

function readToken(cfg) {
  const path = tokenPath(cfg)
  try {
    if (!existsSync(path)) return { token: '', path }
    const raw = readFileSync(path, 'utf8').trim()
    return { token: raw, path }
  } catch {
    return { token: '', path }
  }
}

/**
 * 读服务 token。默认直接读（~0.1ms），不阻塞调用方。
 *
 * 「服务刚拉起、token 还没写完」的情形交给调用的 HTTP 层处理：收到 401 后重读一次再重试
 * （见 engine.js httpJson）。这样正常请求不会白白多等 retryDelayMs。
 *
 * 永远不抛：读不到就返回空串，调用方据此不带 header（老服务照常工作，新服务会 401）。
 */
export async function serviceToken(cfg, { retryDelayMs = 0 } = {}) {
  const first = readToken(cfg)
  if (first.token) return first.token
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(retryDelayMs) || 0)))
  return readToken(cfg).token
}
