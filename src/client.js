import {ApiError} from './errors.js'
import {WebSession} from './web-session.js'

const DEFAULT_TIMEOUT = 60000

export class ParatranzClient {
  #baseUrl
  #token
  #timeoutMs
  #fetch
  #session = null

  constructor({baseUrl, token, timeoutMs = DEFAULT_TIMEOUT, fetchImpl = globalThis.fetch, signedEdits = false}) {
    this.#baseUrl = String(baseUrl).replace(/\/+$/, '')
    this.#token = token
    this.#timeoutMs = timeoutMs
    this.#fetch = fetchImpl
    if (signedEdits) {
      this.#session = new WebSession({baseUrl: this.#baseUrl, token, timeoutMs, fetchImpl})
    }
  }

  get signedEdits() {
    return this.#session !== null
  }

  #buildUrl(path, query) {
    const url = new URL(this.#baseUrl + path)
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null) {
          continue
        }
        for (const item of Array.isArray(value) ? value : [value]) {
          if (item === false) {
            continue
          }
          url.searchParams.append(key, String(item))
        }
      }
    }
    return url
  }

  async request(method, path, {query, body, formData, redirect = 'follow', sid} = {}) {
    // 会话与 Token 二选一，避免服务端按 Token 识别而记为导入
    const headers = sid ? {Cookie: `sid=${sid}`} : {Authorization: `Bearer ${this.#token}`}

    let payload
    if (formData) {
      payload = formData
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      payload = JSON.stringify(body)
    }

    const response = await this.#fetch(this.#buildUrl(path, query), {
      method,
      headers,
      body: payload,
      redirect,
      signal: AbortSignal.timeout(this.#timeoutMs)
    })

    if (redirect === 'manual' && response.status >= 300 && response.status < 400) {
      return {status: response.status, location: response.headers.get('location')}
    }

    if (!response.ok) {
      const error = await this.#parseError(response)
      throw error
    }

    if (response.status === 204) {
      return null
    }

    const contentType = response.headers.get('content-type') || ''
    if (contentType.includes('application/json')) {
      return response.json()
    }
    return response.text()
  }

  async #parseError(response) {
    let payload = null
    try {
      payload = await response.json()
    } catch {
      // 非 JSON 错误体，使用状态码文案
    }
    const message = payload?.message || response.statusText || 'Request failed'
    return new ApiError(message, {
      status: response.status,
      code: payload?.code,
      requestId: payload?.id
    })
  }

  get(path, query) {
    return this.request('GET', path, {query})
  }

  post(path, body, query) {
    return this.request('POST', path, {body, query})
  }

  put(path, body, query) {
    return this.request('PUT', path, {body, query})
  }

  // 以 Token 所属用户的网站会话写入，使修改记为该用户的编辑
  async putAsUser(path, body) {
    const sid = await this.#session.getSid()
    try {
      return await this.request('PUT', path, {body, sid, redirect: 'error'})
    } catch (err) {
      if (err.status !== 401) {
        throw err
      }
    }
    // 401 表示会话已失效、写入未执行，换新会话重试一次是安全的
    const fresh = await this.#session.getSid(sid)
    return this.request('PUT', path, {body, sid: fresh, redirect: 'error'})
  }

  delete(path, query) {
    return this.request('DELETE', path, {query})
  }

  getRedirect(path, query) {
    return this.request('GET', path, {query, redirect: 'manual'})
  }

  postForm(path, formData, query) {
    return this.request('POST', path, {formData, query})
  }
}
