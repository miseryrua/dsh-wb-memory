/** Named WebServer routes under /api carry their own admission contract; this wrapper
 * adapts to both host generations. No credential parsing, Host allowlist, or
 * authentication cache lives here.
 *
 * DSH 0.2.3 changed host auth: webServer.register routes default to auth 'required',
 * the host admits or refuses (401/403/503) before dispatch, and calls
 * handler(req, res, peer) with the admitted Peer. connection.requestRejection is gone
 * (replaced by connection.admit, which the host itself consumes).
 *
 * Three branches:
 *   1. peer present (not undefined/null): the host already admitted this request under
 *      the 'required' policy -> dispatch handler(req, res, peer).
 *   2. no peer, connection.requestRejection is a function (older hosts): delegate to its
 *      synchronous undefined | 401 | 403 contract; anything else or a throw -> 503.
 *   3. neither: 503. Never admit without a host verdict.
 */
export function protectRoute(handler, getConnection) {
  return async function protectedRoute(req, res, peer) {
    if (peer !== undefined && peer !== null) return handler(req, res, peer)
    let rejection
    try {
      const connection = getConnection()
      if (typeof connection?.requestRejection !== 'function') return refuse(res, 503)
      rejection = connection.requestRejection(req)
      // The documented synchronous contract is undefined | 401 | 403.
      if (rejection !== undefined && rejection !== 401 && rejection !== 403) {
        // Consume a non-contract promise rejection without admitting the request.
        if (typeof rejection?.then === 'function') Promise.resolve(rejection).catch(() => {})
        return refuse(res, 503)
      }
    } catch { return refuse(res, 503) }
    if (rejection !== undefined) return refuse(res, rejection)
    return handler(req, res)
  }
}
function refuse(res, status) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify({ error: status === 503 ? '宿主鉴权不可用，接口已安全停用' : status === 401 ? '请通过DSH启动地址登录后重试' : '请求未通过宿主信任检查' }))
}
