import {formatError} from '../errors.js'
import {SessionError} from '../web-session.js'

// 回读按 ID 过滤，分块同时限制了请求体与查询串长度
const CHUNK_SIZE = 100

async function readStrings(client, projectId, ids) {
  const data = await client.get(`/projects/${projectId}/strings`, {id: ids, pageSize: CHUNK_SIZE})
  const rows = Array.isArray(data) ? data : data.results
  return new Map(rows.map(row => [row.id, row]))
}

function addToReport(report, items, before, after) {
  for (const {id, translation} of items) {
    const row = after.get(id)
    if (!row || (translation !== undefined && row.translation !== translation)) {
      report.mismatched.push(id)
    } else if (translation === undefined || before.get(id)?.translation === translation) {
      // 译文没有变化时服务端不产生编辑记录，不能据此判断署名
      report.translationUnchanged += 1
    } else if (row.uid) {
      report.recordedAsEditBy[row.uid] = (report.recordedAsEditBy[row.uid] || 0) + 1
    } else {
      report.notRecordedAsEdit.push(id)
    }
  }
}

function describeFailure({err, start, end, total, sent}) {
  const range = (from, to) => (from + 1 === to ? `item ${to}` : `items ${from + 1}-${to}`)
  const lines = [`Stopped at ${range(start, end)} of ${total}: ${formatError(err)}`]
  if (start > 0) {
    lines.push(`Written: ${range(0, start)}.`)
  }
  lines.push(sent
    ? `Unknown, read them back before retrying: ${range(start, end)}.`
    : `Not sent: ${range(start, end)}.`)
  if (end < total) {
    lines.push(`Not sent: ${range(end, total)}.`)
  }
  return lines.join('\n')
}

// 以用户身份写入，并回读确认每条是否真的记为编辑
export async function editAsUser(client, projectId, items, write) {
  const report = {
    written: 0,
    recordedAsEditBy: {},
    notRecordedAsEdit: [],
    translationUnchanged: 0,
    mismatched: [],
    unverified: []
  }

  for (let start = 0; start < items.length; start += CHUNK_SIZE) {
    const chunk = items.slice(start, start + CHUNK_SIZE)
    const ids = chunk.map(item => item.id)
    let before
    try {
      before = await readStrings(client, projectId, ids)
      await write(chunk)
    } catch (err) {
      const rejected = err instanceof SessionError || (err.status >= 400 && err.status < 500)
      throw new Error(describeFailure({
        err, start, end: start + chunk.length, total: items.length, sent: Boolean(before) && !rejected
      }), {cause: err})
    }
    report.written += chunk.length

    // 写入已经成功，回读失败只能算“未核对”，不能报成写入失败
    try {
      addToReport(report, chunk, before, await readStrings(client, projectId, ids))
    } catch {
      report.unverified.push(...ids)
    }
  }
  return report
}
