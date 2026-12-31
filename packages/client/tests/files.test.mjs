import assert from 'node:assert/strict'
import test from 'node:test'
import { createForgeClient, ForgeApiError } from '../dist/index.js'

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

test('encodes file identity and uses current token and tenant for each resolution', async t => {
  let token = 'synthetic-a', tenant = 'Organization:alpha'
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, init) => { requests.push({ url, init }); return json({ url: 'https://files.example.test/report.pdf?signature=synthetic', key: 'not-returned' }) })
  const client = createForgeClient({ baseUrl: 'https://api.example.test', getToken: () => token, getActiveTenant: () => tenant })
  const signal = new AbortController().signal
  assert.equal(await client.getPresignedFileUrl('Report/Archive', 'id?#', 'pdf/file', { signal }), 'https://files.example.test/report.pdf?signature=synthetic')
  assert.equal(requests[0].url, 'https://api.example.test/api/v1/forge/schemas/Report%2FArchive/entities/id%3F%23/fields/pdf%2Ffile?redirect=false')
  assert.equal(requests[0].init.headers.Authorization, 'Bearer synthetic-a')
  assert.equal(requests[0].init.headers['X-Active-Tenant'], tenant)
  assert.equal(requests[0].init.headers.Accept, 'application/json')
  assert.equal(requests[0].init.signal, signal)
  assert.equal(requests[0].init.redirect, 'error')
  assert.equal(requests[0].init.cache, 'no-store')
  token = 'synthetic-b'; tenant = 'Organization:beta'
  await client.getPresignedFileUrl('Report', 'id', 'pdf')
  assert.equal(requests.length, 2)
  assert.equal(requests[1].init.headers.Authorization, 'Bearer synthetic-b')
  assert.equal(requests[1].init.headers['X-Active-Tenant'], tenant)
})

test('refreshes once through the existing host callback and rereads providers', async t => {
  let token = 'expired', refreshes = 0
  const tokens = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => { tokens.push(init.headers.Authorization); return tokens.length === 1 ? json({}, 401) : json({ url: 'https://files.example.test/ready.pdf' }) })
  const client = createForgeClient({ getToken: () => token, onUnauthorized: async () => { refreshes++; token = 'renewed'; return token } })
  await client.getPresignedFileUrl('Report', 'id', 'pdf')
  assert.deepEqual(tokens, ['Bearer expired', 'Bearer renewed']); assert.equal(refreshes, 1)
})

test('denied result access rejects without renewal', async t => {
  let refreshes = 0
  t.mock.method(globalThis, 'fetch', async () => json({ url: 'https://files.example.test/denied.pdf' }, 403))
  const client = createForgeClient({ getToken: () => 'synthetic', onUnauthorized: async () => { refreshes++; return 'renewed' } })
  await assert.rejects(client.getPresignedFileUrl('Report', 'id', 'pdf'), error => error instanceof ForgeApiError && error.status === 403)
  assert.equal(refreshes, 0)
})

test('rejects malformed or unsafe metadata without echoing its contents', async t => {
  let body
  t.mock.method(globalThis, 'fetch', async () => json(body))
  const client = createForgeClient({ getToken: () => null })
  for (body of [null, {}, { url: 1 }, { url: '/relative.pdf' }, { url: 'javascript:alert(1)' }, { url: 'data:text/plain,private' }, { url: 'https://user:password@files.example.test/a' }, { url: 'https://files.example.test/a\nprivate' }, { url: 'https://files.example.test/' + 'a'.repeat(8192) }]) {
    await assert.rejects(client.getPresignedFileUrl('Report', 'id', 'pdf'), { message: 'Invalid presigned file URL response' })
  }
})

test('refuses a proxied file response before buffering it as metadata', async t => {
  let cancelled = false
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({ cancel() { cancelled = true } }), { headers: { 'Content-Type': 'application/pdf' } }))
  const client = createForgeClient({ getToken: () => 'synthetic' })
  await assert.rejects(client.getPresignedFileUrl('Report', 'id', 'pdf'), { message: 'Expected a presigned file URL response' })
  assert.equal(cancelled, true)
})

test('passes cancellation to transport without returning a late result', async t => {
  const controller = new AbortController()
  t.mock.method(globalThis, 'fetch', (_url, init) => new Promise((_resolve, reject) => { init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }) }))
  const client = createForgeClient({ getToken: () => 'synthetic' })
  const pending = client.getPresignedFileUrl('Report', 'id', 'pdf', { signal: controller.signal })
  controller.abort(new Error('Synthetic cancellation'))
  await assert.rejects(pending, { message: 'Synthetic cancellation' })
})


test('malformed JSON does not echo server content', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('private malformed metadata', { headers: { 'Content-Type': 'application/json' } }))
  const client = createForgeClient({ getToken: () => 'synthetic' })
  await assert.rejects(client.getPresignedFileUrl('Report', 'id', 'pdf'), { message: 'Invalid presigned file URL response' })
})
