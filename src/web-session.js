const EXPIRY_MARGIN = 60000

// 换取会话失败时，对应的写入一定没有执行
export class SessionError extends Error {}

function parseSid(setCookies) {
  for (const line of setCookies) {
    const [pair, ...attributes] = line.split(';').map(part => part.trim())
    const value = pair.startsWith('sid=') ? pair.slice(4) : ''
    if (!value) {
      continue
    }
    const attribute = name => attributes
      .find(item => item.toLowerCase().startsWith(`${name}=`))?.slice(name.length + 1)
    const maxAge = attribute('max-age')
    const expires = attribute('expires')
    let expiresAt = Infinity
    if (maxAge !== undefined) {
      expiresAt = Date.now() + Number(maxAge) * 1000
    } else if (expires !== undefined) {
      expiresAt = Date.parse(expires)
    }
    if (!(expiresAt <= Date.now())) {
      return {sid: value, expiresAt: Number.isNaN(expiresAt) ? Infinity : expiresAt}
    }
  }
  return null
}

// 服务端把 Bearer Token 写入的译文记为 import（uid 为 null），只有网站会话的写入才记为 edit。
// 这里用同一个 Token 向 /oauth/token 换取会话；会话只留在内存，不落盘、不写日志。
export class WebSession {
  #url
  #token
  #timeoutMs
  #fetch
  #sid = null
  #expiresAt = 0
  #pending = null

  constructor({baseUrl, token, timeoutMs, fetchImpl}) {
    this.#url = new URL('/oauth/token', baseUrl)
    this.#token = token
    this.#timeoutMs = timeoutMs
    this.#fetch = fetchImpl
  }

  // rejected：刚被服务端以 401 拒绝的 sid，传入后不会再次返回它
  async getSid(rejected) {
    if (this.#sid && this.#sid !== rejected && Date.now() < this.#expiresAt - EXPIRY_MARGIN) {
      return this.#sid
    }
    this.#pending ??= this.#exchange().finally(() => {
      this.#pending = null
    })
    return this.#pending
  }

  async #exchange() {
    this.#sid = null
    let response
    try {
      response = await this.#fetch(this.#url, {
        method: 'GET',
        headers: {Authorization: `Bearer ${this.#token}`},
        redirect: 'manual',
        signal: AbortSignal.timeout(this.#timeoutMs)
      })
    } catch (err) {
      throw new SessionError(`Could not open a ParaTranz web session: ${err.message}`, {cause: err.cause ?? err})
    }
    await response.body?.cancel()

    // Token 无效时这里同样返回 200（普通网页），所以只以是否拿到 sid 为准
    const session = parseSid(response.headers.getSetCookie())
    if (!session) {
      throw new SessionError(`Could not open a ParaTranz web session: HTTP ${response.status} without a session ` +
        'cookie. PARATRANZ_TOKEN may be invalid; unset PARATRANZ_SIGNED_EDITS to write with the token ' +
        'instead (recorded as imports)')
    }
    this.#sid = session.sid
    this.#expiresAt = session.expiresAt
    return session.sid
  }
}
