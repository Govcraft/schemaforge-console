import assert from 'node:assert/strict'
import test from 'node:test'
import { createForgeClient, ForgeApiError, ForgeUnauthorizedError, ForgeRecordRevisionError } from '../dist/index.js'

const revision = 'revision_' + '0'.repeat(25) + '1'
const newer = 'revision_' + '0'.repeat(25) + '2'
const envelope = (id = 'one', fields = { name: 'Synthetic record' }) => ({ id, fields, permissions: { update: true } })
const json = (body, status = 200, token = revision) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...(token ? { 'Entity-Revision': token } : {}) } })
const configured = extras => createForgeClient({ baseUrl: 'https://api.example.test', getToken: () => 'synthetic', getActiveTenant: () => 'Organization:alpha', ...extras })

test('reads an opaque fresh baseline with encoded identity, current auth and cancellation', async t => {
  let call
  t.mock.method(globalThis, 'fetch', async (url, init) => { call = { url, init }; return json(envelope('id?#')) })
  const signal = new AbortController().signal
  const result = await configured().getVersionedEntity('Example/Archive', 'id?#', { signal })
  assert.deepEqual(result, { row: { id: 'id?#', name: 'Synthetic record', __permissions: { update: true } }, revision })
  assert.equal(call.url, 'https://api.example.test/api/v1/forge/schemas/Example%2FArchive/entities/id%3F%23')
  assert.equal(call.init.headers.Authorization, 'Bearer synthetic')
  assert.equal(call.init.headers['X-Active-Tenant'], 'Organization:alpha')
  assert.equal(call.init.cache, 'no-store'); assert.equal(call.init.redirect, 'error'); assert.equal(call.init.signal, signal)
})

test('PATCH and PUT snapshot fields and use the observed condition after a fresh preflight', async t => {
  let calls = [], body = { id: 'ignored', name: 'Original input' }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, init })
    if (!init.method) { body.name = 'Changed after submission'; return json(envelope()) }
    return json(envelope('one', { name: 'Original input' }), 200, newer)
  })
  const client = configured()
  for (const [method, verb] of [['updateEntityIfRevision', 'PATCH'], ['replaceEntityIfRevision', 'PUT']]) {
    calls = []; body = { id: 'ignored', name: 'Original input' }
    const result = await client[method]('Example', 'one', body, revision)
    assert.equal(result.revision, newer); assert.equal(result.row.name, 'Original input')
    assert.equal(calls.length, 2); assert.equal(calls[1].init.method, verb)
    assert.equal(calls[1].init.headers['If-Entity-Revision'], revision)
    assert.deepEqual(JSON.parse(calls[1].init.body), { fields: { name: 'Original input' } })
    assert.equal(calls[1].init.cache, 'no-store'); assert.equal(calls[1].init.redirect, 'error')
  }
})

test('conditional delete requires a fresh supported baseline and preserves 204 behavior', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => { calls.push(init); return init.method === 'DELETE' ? new Response(null, { status: 204 }) : json(envelope()) })
  assert.equal(await configured().deleteEntityIfRevision('Example', 'one', revision), undefined)
  assert.equal(calls.length, 2); assert.equal(calls[1].headers['If-Entity-Revision'], revision)
})

test('an older or unprepared backend cannot receive a conditional mutation', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => { calls.push(init); return json(envelope(), 200, null) })
  await assert.rejects(configured().updateEntityIfRevision('Example', 'one', {}, revision), error => error instanceof ForgeRecordRevisionError && error.code === 'unavailable')
  assert.equal(calls.length, 1); assert.equal(calls[0].method, undefined)
})

test('invalid input or a changed baseline causes no mutation', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => { calls.push(init); return json(envelope(), 200, newer) })
  const client = configured()
  for (const invalid of ['', 'private-token', revision + ', ' + newer]) await assert.rejects(client.deleteEntityIfRevision('Example', 'one', invalid), error => error.code === 'invalid_revision')
  assert.equal(calls.length, 0)
  await assert.rejects(client.deleteEntityIfRevision('Example', 'one', revision), error => error.code === 'conflict')
  assert.equal(calls.length, 1); assert.equal(calls[0].method, undefined)
})

test('server conflicts are returned once without renewal or a mutation retry', async t => {
  let calls = 0, refreshes = 0
  t.mock.method(globalThis, 'fetch', async (_url, init) => { calls++; return init.method ? json({ error: 'conflict', reason: 'revision_conflict' }, 409, null) : json(envelope()) })
  await assert.rejects(configured({ onUnauthorized: async () => { refreshes++; return 'renewed' } }).updateEntityIfRevision('Example', 'one', {}, revision), error => error instanceof ForgeApiError && error.status === 409)
  assert.equal(calls, 2); assert.equal(refreshes, 0)
})

test('a mutation 401 is not automatically retried under renewed credentials', async t => {
  let calls = 0, refreshes = 0
  t.mock.method(globalThis, 'fetch', async (_url, init) => { calls++; return init.method ? json({}, 401, null) : json(envelope()) })
  await assert.rejects(configured({ onUnauthorized: async () => { refreshes++; return 'renewed' } }).deleteEntityIfRevision('Example', 'one', revision), ForgeUnauthorizedError)
  assert.equal(calls, 2); assert.equal(refreshes, 0)
})

test('account or selected-program changes during preflight prevent the write', async t => {
  let token = 'first', tenant = 'Organization:alpha', calls = 0, change
  t.mock.method(globalThis, 'fetch', async () => { calls++; change(); return json(envelope()) })
  const client = configured({ getToken: () => token, getActiveTenant: () => tenant })
  for (change of [() => { token = 'second' }, () => { tenant = 'Organization:beta' }]) {
    await assert.rejects(client.updateEntityIfRevision('Example', 'one', {}, revision), error => error.code === 'context_changed')
  }
  assert.equal(calls, 2)
})

test('malformed versioned metadata is rejected without echoing private content', async t => {
  let response
  t.mock.method(globalThis, 'fetch', async () => response)
  const client = configured()
  for (response of [json(envelope(), 200, 'private-malformed-revision'), json(envelope('different')), json({ id: 'one', fields: [] }), new Response('private-json-error', { headers: { 'Entity-Revision': revision, 'Content-Type': 'application/json' } })]) {
    await assert.rejects(client.getVersionedEntity('Example', 'one'), error => error.code === 'invalid_response' && !error.message.includes('private'))
  }
})

test('non-JSON revision responses are cancelled before body buffering', async t => {
  let cancelled = false
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({ cancel() { cancelled = true } }), { headers: { 'Entity-Revision': revision, 'Content-Type': 'text/plain' } }))
  await assert.rejects(configured().getVersionedEntity('Example', 'one'), error => error.code === 'invalid_response')
  assert.equal(cancelled, true)
})

test('cancellation during preflight prevents the mutation', async t => {
  const controller = new AbortController(); let calls = 0
  t.mock.method(globalThis, 'fetch', async () => { calls++; controller.abort(new Error('Synthetic cancellation')); return json(envelope()) })
  await assert.rejects(configured().deleteEntityIfRevision('Example', 'one', revision, { signal: controller.signal }), { message: 'Synthetic cancellation' })
  assert.equal(calls, 1)
})

test('a failed mutation response does not initiate another write', async t => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (_url, init) => { calls++; if (init.method) throw new Error('Synthetic response lost'); return json(envelope()) })
  await assert.rejects(configured().updateEntityIfRevision('Example', 'one', {}, revision), { message: 'Synthetic response lost' })
  assert.equal(calls, 2)
})


test('preserves cancellation while reading the versioned response body', async t => {
  const controller = new AbortController()
  let ready
  const received = new Promise(resolve => { ready = resolve })
  t.mock.method(globalThis, 'fetch', async (_url, init) => new Response(new ReadableStream({
    start(stream) {
      init.signal.addEventListener('abort', () => stream.error(init.signal.reason), { once: true })
      ready()
    },
  }), { headers: { 'Entity-Revision': revision, 'Content-Type': 'application/json' } }))
  const pending = configured().getVersionedEntity('Example', 'one', { signal: controller.signal })
  await received
  controller.abort(new Error('Synthetic body cancellation'))
  await assert.rejects(pending, { message: 'Synthetic body cancellation' })
})
