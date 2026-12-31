import assert from 'node:assert/strict'
import test from 'node:test'
import { createForgeClient, ForgeApiError, ForgeUnauthorizedError, ForgeCreateRecoveryError } from '../dist/index.js'
const intent = 'createintent_' + '0'.repeat(25) + '1'
const revision = 'revision_' + '0'.repeat(25) + '1'
const receipt = (state = 'pending') => ({ id: intent, state, expires_at: '2026-09-06T01:15:00Z', recover_until: '2026-09-07T01:00:00Z', entity_id: state === 'committed' ? 'example_one' : null })
const prepared = () => Object.freeze({ schema: 'Example', receipt: Object.freeze(receipt()), fields: Object.freeze({ name: 'Synthetic' }) })
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', ...headers } })
const committed = (status = 201, id = 'example_one') => json({ id, fields: { name: 'Current authorized value' } }, status, { 'Create-Intent': intent, 'Entity-Revision': revision })
const configured = extras => createForgeClient({ baseUrl: 'https://api.example.test', getToken: () => 'synthetic', getActiveTenant: () => 'Organization:alpha', ...extras })

test('preparation freezes an independent JSON snapshot and commitment sends those exact fields', async t => {
  const fields = { id: 'ignored', name: 'Synthetic', nested: { choices: ['original'] } }, calls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, init })
    if (url.endsWith('/create-intents')) { fields.nested.choices[0] = 'changed externally'; return json(receipt(), 201) }
    return init.method === 'POST' ? committed() : json(receipt())
  })
  const client = configured(), signal = new AbortController().signal
  const operation = await client.prepareCreate('Example/Archive', fields, { signal })
  assert.equal(operation.fields.nested.choices[0], 'original')
  assert.throws(() => { operation.fields.nested.choices[0] = 'mutation' }, TypeError)
  assert.ok(Object.isFrozen(operation.receipt))
  const result = await client.commitPreparedCreate(operation, { signal })
  assert.equal(result.outcome, 'created'); assert.equal(result.revision, revision)
  assert.equal(calls[0].init.body, calls[2].init.body)
  assert.ok(calls[0].url.includes('Example%2FArchive'))
  for (const { init } of calls) {
    assert.equal(init.cache, 'no-store'); assert.equal(init.redirect, 'error'); assert.equal(init.signal, signal)
    assert.equal(init.headers.Authorization, 'Bearer synthetic'); assert.equal(init.headers['X-Active-Tenant'], 'Organization:alpha')
  }
  assert.equal(calls[2].init.headers['Create-Intent'], intent)
  assert.ok(!JSON.stringify(operation).includes('synthetic'))
})

test('a lost commit response never causes an automatic replacement and explicit recovery reuses identity', async t => {
  let committedOnce = false, posts = 0
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    if (init.method !== 'POST') return json(receipt(committedOnce ? 'committed' : 'pending'))
    posts++
    if (!committedOnce) { committedOnce = true; throw new TypeError('Synthetic response loss') }
    return committed(200)
  })
  const client = configured(), operation = prepared()
  await assert.rejects(client.commitPreparedCreate(operation), TypeError)
  assert.equal(posts, 1)
  assert.equal((await client.getCreateReceipt('Example', intent)).state, 'committed')
  assert.equal((await client.commitPreparedCreate(operation)).outcome, 'reconciled')
  assert.equal(posts, 2)
})

test('reservation and commit authorization failures do not refresh or retry', async t => {
  let posts = 0, renewals = 0
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    if (init.method === 'POST') { posts++; return json({}, 401) }
    return json(receipt())
  })
  const client = configured({ onUnauthorized: async () => { renewals++; return 'renewed' } })
  await assert.rejects(client.prepareCreate('Example', {}), ForgeUnauthorizedError)
  await assert.rejects(client.commitPreparedCreate(prepared()), ForgeUnauthorizedError)
  assert.equal(posts, 2); assert.equal(renewals, 0)
})

test('context changes during preparation discard the reservation response and during preflight prevent commitment', async t => {
  let tenant = 'Organization:alpha', calls = 0, mode = 'reserve'
  t.mock.method(globalThis, 'fetch', async () => { calls++; tenant = 'Organization:beta'; return json(receipt(), mode === 'reserve' ? 201 : 200) })
  const client = configured({ getActiveTenant: () => tenant })
  await assert.rejects(client.prepareCreate('Example', {}), error => error.code === 'context_changed')
  tenant = 'Organization:alpha'; mode = 'commit'
  await assert.rejects(client.commitPreparedCreate(prepared()), error => error.code === 'context_changed')
  assert.equal(calls, 2)
})

test('renewal during receipt preflight cannot silently retarget a commitment', async t => {
  let token = 'old', calls = 0
  t.mock.method(globalThis, 'fetch', async () => ++calls === 1 ? json({}, 401) : json(receipt()))
  const client = configured({ getToken: () => token, onUnauthorized: async () => { token = 'renewed'; return token } })
  await assert.rejects(client.commitPreparedCreate(prepared()), error => error.code === 'context_changed')
  assert.equal(calls, 2)
})

test('deleted committed results and expired or denied receipts never dispatch a commit', async t => {
  let response, calls = 0
  t.mock.method(globalThis, 'fetch', async (_url, init) => { calls++; assert.notEqual(init.method, 'POST'); return response })
  const client = configured()
  response = json(receipt('committed_unavailable'))
  await assert.rejects(client.commitPreparedCreate(prepared()), error => error.code === 'result_unavailable')
  for (const status of [403, 404, 409, 503]) {
    response = json({ error: 'conflict', reason: 'create_intent_unavailable' }, status)
    await assert.rejects(client.commitPreparedCreate(prepared()), error => error instanceof ForgeApiError && error.status === status)
  }
  assert.equal(calls, 5)
})

test('invalid intent input never reaches transport and malformed receipts never become prepared operations', async t => {
  let calls = 0, response
  t.mock.method(globalThis, 'fetch', async () => { calls++; return response })
  const client = configured()
  for (const id of ['', 'private-invalid', intent + ', ' + intent]) await assert.rejects(client.getCreateReceipt('Example', id), error => error.code === 'invalid_request')
  assert.equal(calls, 0)
  for (const value of [null, {}, { ...receipt(), id: 'private-invalid' }, { ...receipt(), state: 'other' }, { ...receipt(), entity_id: 'leaked' }, { ...receipt(), recover_until: receipt().expires_at }, { ...receipt('committed'), entity_id: null }]) {
    response = json(value, 201)
    await assert.rejects(client.prepareCreate('Example', {}), error => error instanceof ForgeCreateRecoveryError && error.code === 'invalid_response' && !error.message.includes('private-invalid'))
  }
})

test('malformed commit responses remain uncertain and do not cause another request', async t => {
  let result, calls = 0
  t.mock.method(globalThis, 'fetch', async (_url, init) => { calls++; return init.method === 'POST' ? result : json(receipt('committed')) })
  for (result of [json({ id: 'example_one', fields: {} }), committed(200, 'different'), json({ id: 'example_one', fields: [] }, 200, { 'Create-Intent': intent }), new Response('private-invalid-json', { status: 201, headers: { 'Content-Type': 'application/json', 'Create-Intent': intent } })]) {
    await assert.rejects(configured().commitPreparedCreate(prepared()), error => error.code === 'invalid_response' && !error.message.includes('private-invalid-json'))
  }
  assert.equal(calls, 8)
})

test('cancellation during receipt preflight prevents commitment', async t => {
  const controller = new AbortController(); let calls = 0
  t.mock.method(globalThis, 'fetch', async () => { calls++; controller.abort(new Error('Synthetic cancellation')); return json(receipt()) })
  await assert.rejects(configured().commitPreparedCreate(prepared(), { signal: controller.signal }), { message: 'Synthetic cancellation' })
  assert.equal(calls, 1)
})

test('a conflict after preflight is preserved without retry or interpreting its message', async t => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (_url, init) => { calls++; return init.method === 'POST' ? json({ error: 'conflict', reason: 'create_intent_content_conflict' }, 409) : json(receipt()) })
  await assert.rejects(configured().commitPreparedCreate(prepared()), error => error instanceof ForgeApiError && error.status === 409 && JSON.parse(error.body).reason === 'create_intent_content_conflict')
  assert.equal(calls, 2)
})

test('unprepared revision support is explicit and body cancellation stays cancellation', async t => {
  let result, mode = 'commit'
  t.mock.method(globalThis, 'fetch', async (_url, init) => mode === 'read' || init.method === 'POST' ? result : json(receipt()))
  result = json({ id: 'example_one', fields: { name: 'Synthetic' } }, 201, { 'Create-Intent': intent })
  const committed = await configured().commitPreparedCreate(prepared())
  assert.equal(committed.revision, undefined)
  mode = 'read'
  result = new Response(new ReadableStream({ start(controller) { controller.error(new DOMException('Synthetic cancellation', 'AbortError')) } }), { headers: { 'Content-Type': 'application/json' } })
  await assert.rejects(configured().getCreateReceipt('Example', intent), { name: 'AbortError' })
})
