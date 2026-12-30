/** Offline P0-2c audit: node scripts/verify-router-receipts.mjs <native probe output directory>.
 * Reads only the recorded JSON samples; does not launch a host or contact a running Router.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const directory = process.argv[2]
assert(directory, 'Supply the native probe output directory')
const load = name => JSON.parse(readFileSync(join(directory, `${name}.json`), 'utf8'))
const browser = load('browser'), http = load('http'), page = load('receipts'), events = load('events')
assert(!browser.error, browser.error)
const burst = rows => rows.filter(row => /^P2C-Q\d\d$/.test(row.text))
const names = Array.from({ length: 20 }, (_, i) => `P2C-Q${String(i).padStart(2, '0')}`)
const samples = burst(browser.raw), responses = burst(browser.postTimes), receipts = burst(page.receipts)
for (const rows of [samples, responses, burst(http), receipts]) assert.deepEqual(rows.map(row => row.text).sort(), names)
assert.deepEqual(receipts.map(row => row.text), names, 'admission order')
for (const field of ['requestId', 'messageId', 'answeredSeq']) assert.equal(new Set(receipts.map(row => row[field])).size, 20, field)
const unique = rows => { assert.equal(rows.length, 1); return rows[0] }
const named = (rows, text) => unique(rows.filter(row => row.text === text))
const admitted = row => row.accepted === true && row.replayed === false
const users = page.items.filter(item => item.role === 'user')
function checkAnswer(text) {
  const row = named(page.receipts, text)
  assert.equal(row.status, 'answered')
  assert.equal(row.answer, `ANSWER ${text}`)
  assert(row.inboxSeq < row.consumedSeq && row.consumedSeq < row.answeredSeq)
  assert.equal(named(users, text).messageId, row.messageId)
  const input = unique(events.router.filter(e => e.type === 'user/message' && e.id === row.messageId))
  assert.equal(input.seq, row.consumedSeq)
  assert.equal(unique(events.router.filter(e => e.type === 'assistant/message' && e.text.trim() === row.answer)).seq, row.answeredSeq)
  return row
}
for (const text of names) {
  const sample = named(samples, text), post = named(http, text), ack = named(responses, text), row = checkAnswer(text)
  assert(post.busy && admitted(post) && admitted(ack) && ack.status === 200)
  assert(sample.endSeen && sample.painted === 'waiting' && Number.isFinite(sample.dom))
  assert.equal(ack.id, sample.id); assert.equal(sample.id, row.requestId); assert.equal(post.requestId, row.requestId)
  assert.equal(post.messageId, row.messageId); assert.equal(ack.messageId, row.messageId)
}
assert.equal(browser.summary.rendered, 20); assert.equal(browser.summary.matched, 20)
function timing(values) {
  assert(values.every(value => Number.isFinite(value) && value >= 0))
  const sorted = values.toSorted((a, b) => a - b)
  return { n: sorted.length, p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted.at(-1) }
}
const local = timing(samples.map(row => row.local)), ack = timing(responses.map(row => row.ms))
const visible = timing(samples.map(row => row.visible))
assert(local.max <= 100 && ack.p95 <= 500 && visible.max <= 1000, JSON.stringify({ local, ack, visible }))
const retries = http.filter(row => row.text === 'P2C-RETRY'), original = checkAnswer('P2C-RETRY')
assert.equal(retries.length, 11); assert.equal(retries.filter(admitted).length, 1)
assert.equal(retries.filter(row => row.replayed === true).length, 10)
assert(retries.every(row => row.requestId === original.requestId && row.messageId === original.messageId))
assert.equal(browser.summary.retryBubbles, 1)
const ask = named(http, 'P2C-ASK'), answer = checkAnswer(ask.text)
assert(ask.run && ask.stall && admitted(ask)); assert.equal(ask.messageId, answer.messageId)
const inputs = events.router.filter(e => e.type === 'user/message')
const notice = unique(inputs.filter(e => e.text.includes('worker_stalled')))
assert(notice.time <= ask.at && notice.seq < answer.inboxSeq)
assert(!users.some(row => row.text.includes('worker_stalled')))
assert(!events.router.some(e => e.type === 'tool/call' && /^orchestrator_worker_(create|message|batch)$/.test(e.name)))
unique(events.worker.filter(e => e.type === 'user/message' && e.text.includes('P2C-HOLD')))
unique(inputs.filter(e => e.text.includes('ANSWER P2C-HOLD')))
assert.equal(browser.summary.stallRendered, 1); assert.equal(browser.summary.stallReplies, 1)
console.log(JSON.stringify({ local, ack, visible, firstAdmissions: 1, retries: 10, burst: names.length, stallToAskMs: ask.at - notice.time }))
