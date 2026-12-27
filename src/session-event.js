/**
 * 兼容两种 session/event 回调形态：
 * - 真实 DSH（Cordis）契约：ctx.on('session/event', (session, event) => ...)
 * - 旧单对象 payload / mock：ctx.on('session/event', ({ session, event }) => ...)
 * - 部分 mock 直接回调事件对象：ctx.on('session/event', (event) => ...)
 *
 * 返回 { session, event }；无法识别时 event=null。
 */
export function normalizeSessionEvent(sessionOrPayload, maybeEvent) {
  if (maybeEvent && typeof maybeEvent === 'object') {
    return { session: sessionOrPayload ?? null, event: maybeEvent }
  }
  if (sessionOrPayload && typeof sessionOrPayload === 'object') {
    const payload = sessionOrPayload
    if (payload.event && typeof payload.event === 'object') {
      return { session: payload.session ?? null, event: payload.event }
    }
    if (typeof payload.type === 'string') {
      return { session: payload.session ?? null, event: payload }
    }
    return { session: payload.session ?? null, event: null }
  }
  return { session: sessionOrPayload ?? null, event: null }
}

/** 仅把无错误的 compaction/end 视为需要清理召回缓存的压缩完成事件。 */
export function isCompactionEndEvent(event) {
  return Boolean(event && typeof event === 'object' && event.type === 'compaction/end' && !event.data?.error)
}
