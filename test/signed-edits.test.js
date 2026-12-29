import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {fileURLToPath} from 'node:url'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'

const TOKEN = 'test-token'
const UID = 42

// 模拟 ParaTranz：Bearer 写入记为 import（uid 为 null），sid 写入记为 edit
async function startSite(t, {count = 3, hooks = {}} = {}) {
  const site = {strings: new Map(), log: [], exchanges: 0, valid: new Set()}
  for (let id = 1; id <= count; id++) {
    site.strings.set(id, {id, translation: `旧${id}`, stage: 1, uid: 7, file: 1})
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    let raw = ''
    for await (const part of req) {
      raw += part
    }
    const body = raw ? JSON.parse(raw) : undefined
    const {authorization, cookie} = req.headers
    const entry = {method: req.method, path: url.pathname, authorization, cookie, body}
    site.log.push(entry)
    const json = (data, status = 200) => {
      res.writeHead(status, {'content-type': 'application/json'})
      res.end(JSON.stringify(data))
    }
    if (hooks.before?.(entry, res, site)) {
      return
    }
    if (url.pathname === '/oauth/token') {
      if (authorization === `Bearer ${TOKEN}`) {
        const sid = `s${++site.exchanges}`
        site.valid.add(sid)
        res.setHeader('set-cookie', ['user=%7B%7D; Path=/', `sid=${sid}; Path=/; Max-Age=3600; HttpOnly`])
      }
      res.writeHead(200, {'content-type': 'text/html'})
      return res.end('<!DOCTYPE html>')
    }
    const bearer = authorization === `Bearer ${TOKEN}`
    if (!bearer && !site.valid.has(cookie?.slice(4))) {
      return json({message: 'Unauthorized'}, 401)
    }
    const apply = ({id, ...fields}) => {
      const row = site.strings.get(id)
      if (fields.translation !== undefined && fields.translation !== row.translation) {
        row.uid = bearer ? null : UID
      }
      Object.assign(row, fields)
    }
    if (req.method === 'PUT') {
      const single = url.pathname.match(/strings\/(\d+)$/)
      if (single) {
        apply({id: Number(single[1]), ...body})
        return json(site.strings.get(Number(single[1])))
      }
      body.items.forEach(apply)
      return json(body.items.map(item => item.id))
    }
    json(url.searchParams.getAll('id').map(id => site.strings.get(Number(id))).filter(Boolean))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  site.base = `http://127.0.0.1:${server.address().port}/api`
  site.puts = () => site.log.filter(entry => entry.method === 'PUT')
  return site
}

async function connect(t, site, env = {}) {
  const client = new Client({name: 'test', version: '1'})
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/index.js', import.meta.url))],
    env: {PARATRANZ_TOKEN: TOKEN, PARATRANZ_API_BASE: site.base, PARATRANZ_SIGNED_EDITS: '1', ...env},
    stderr: 'ignore'
  }))
  t.after(() => client.close())
  return async (name, args) => {
    const {isError = false, content} = await client.callTool({name, arguments: {projectId: 1, ...args}})
    return {isError, text: content[0].text, data: isError ? null : JSON.parse(content[0].text)}
  }
}

const items = (from, to) => Array.from({length: to - from + 1}, (_, i) => ({id: from + i, translation: `新${from + i}`}))

test('batch edits use the session only, and are reported as edits by the user', async t => {
  const site = await startSite(t)
  const call = await connect(t, site)
  const {data} = await call('batch_update_strings', {items: items(1, 3)})

  assert.deepEqual(data, {
    written: 3, recordedAsEditBy: {[UID]: 3}, notRecordedAsEdit: [], translationUnchanged: 0,
    mismatched: [], unverified: []
  })
  const [put] = site.puts()
  assert.equal(put.cookie, 'sid=s1')
  assert.equal(put.authorization, undefined)
  assert.ok(site.log.filter(e => e.method === 'GET').every(e => e.authorization && !e.cookie))
})

test('update_string goes through the batch endpoint, and through its own endpoint when moving files', async t => {
  const site = await startSite(t)
  const call = await connect(t, site)
  const edited = await call('update_string', {stringId: 1, translation: '新1'})
  await call('update_string', {stringId: 2, fileId: 9})

  assert.deepEqual(edited.data.recordedAsEditBy, {[UID]: 1})
  assert.deepEqual(site.puts().map(e => [e.path, e.body]), [
    ['/api/projects/1/strings', {op: 'edit', items: [{id: 1, translation: '新1'}]}],
    ['/api/projects/1/strings/2', {fileId: 9}]
  ])
  assert.equal(site.exchanges, 1)
})

test('large batches are split and every string is verified', async t => {
  const site = await startSite(t, {count: 250})
  const call = await connect(t, site)
  const {data} = await call('batch_update_strings', {items: items(1, 250)})

  assert.deepEqual(site.puts().map(e => e.body.items.length), [100, 100, 50])
  assert.equal(data.written, 250)
  assert.deepEqual(data.recordedAsEditBy, {[UID]: 250})
})

test('an expired session is renewed once and the write is retried', async t => {
  const site = await startSite(t)
  const call = await connect(t, site)
  await call('batch_update_strings', {items: items(1, 1)})
  site.valid.clear()
  const {data} = await call('batch_update_strings', {items: items(2, 2)})

  assert.deepEqual(data.recordedAsEditBy, {[UID]: 1})
  assert.deepEqual(site.puts().map(e => e.cookie), ['sid=s1', 'sid=s1', 'sid=s2'])
})

test('without a session nothing is written and the token is not used as a fallback', async t => {
  const site = await startSite(t, {
    hooks: {
      before: ({path}, res) => {
        if (path !== '/oauth/token') {
          return false
        }
        res.writeHead(200, {'content-type': 'text/html'})
        return res.end('<!DOCTYPE html>')
      }
    }
  })
  const call = await connect(t, site)
  const {isError, text} = await call('batch_update_strings', {items: items(1, 3)})

  assert.equal(isError, true)
  assert.match(text, /without a session cookie/)
  assert.match(text, /Not sent: items 1-3/)
  assert.ok(!text.includes(TOKEN))
  assert.equal(site.puts().length, 0)
})

test('strings the site did not record as edits, or changed, are listed', async t => {
  const site = await startSite(t, {
    hooks: {
      before: (entry, res, {strings}) => {
        if (entry.method !== 'PUT') {
          return false
        }
        Object.assign(strings.get(1), {translation: '新1', uid: null})
        Object.assign(strings.get(2), {translation: '别的译文', uid: UID})
        res.writeHead(200, {'content-type': 'application/json'})
        return res.end('[]')
      }
    }
  })
  const call = await connect(t, site)
  const {data} = await call('batch_update_strings', {items: [...items(1, 2), {id: 3, translation: '旧3'}]})

  assert.deepEqual(data.notRecordedAsEdit, [1])
  assert.deepEqual(data.mismatched, [2])
  assert.equal(data.translationUnchanged, 1)
})

test('a failure midway says what was written, what is unknown and what was not sent', async t => {
  let puts = 0
  const site = await startSite(t, {
    count: 250,
    hooks: {
      before: (entry, res) => {
        if (entry.method !== 'PUT' || ++puts !== 2) {
          return false
        }
        res.writeHead(502)
        return res.end()
      }
    }
  })
  const call = await connect(t, site)
  const {isError, text} = await call('batch_update_strings', {items: items(1, 250)})

  assert.equal(isError, true)
  assert.match(text, /HTTP 502/)
  assert.match(text, /Written: items 1-100\./)
  assert.match(text, /Unknown, read them back before retrying: items 101-200\./)
  assert.match(text, /Not sent: items 201-250\./)
  assert.equal(site.puts().length, 2)
})

test('a failed read-back is reported as unverified, not as a failed write', async t => {
  const site = await startSite(t, {
    hooks: {
      before: (entry, res, {log}) => {
        if (entry.method !== 'GET' || !log.some(e => e.method === 'PUT')) {
          return false
        }
        res.writeHead(503)
        return res.end()
      }
    }
  })
  const call = await connect(t, site)
  const {isError, data} = await call('batch_update_strings', {items: items(1, 2)})

  assert.equal(isError, false)
  assert.equal(data.written, 2)
  assert.deepEqual(data.unverified, [1, 2])
})

test('without PARATRANZ_SIGNED_EDITS strings are still written with the token', async t => {
  const site = await startSite(t)
  const call = await connect(t, site, {PARATRANZ_SIGNED_EDITS: ''})
  const {data} = await call('batch_update_strings', {items: items(1, 3)})

  assert.deepEqual(data, [1, 2, 3])
  assert.equal(site.exchanges, 0)
  assert.equal(site.puts()[0].authorization, `Bearer ${TOKEN}`)
  assert.equal(site.strings.get(1).uid, null)
})
