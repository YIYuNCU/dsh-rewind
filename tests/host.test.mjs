import assert from 'node:assert/strict'
import test from 'node:test'
import { REWIND_HTTP_PATH, REWIND_MANAGE_PATH, installCapture, installRewindHttp, workspaceOf } from '../lib/host.js'

function rewindRoutes(engine = {}) {
  const routes = []
  const ctx = {
    effect(setup) {
      setup()
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
  }
  installRewindHttp(ctx, engine)
  return routes
}

function fakeResponse() {
  return {
    statusCode: 0,
    body: '',
    setHeader() {},
    end(body) {
      this.body = body ?? ''
    },
  }
}

test('readSession cwd is on the header, not under header.cwd', () => {
  const ctx = { agents: { list: () => [] } }
  assert.equal(workspaceOf(ctx, 's', { id: 's', cwd: 'G:/work' }), 'G:/work')
  assert.equal(workspaceOf(ctx, 's', { id: 's', header: { cwd: 'G:/nested' } }), 'G:/nested')
  assert.equal(workspaceOf(ctx, 's', { id: 's' }), undefined)
})

test('a live agent supplies cwd when the stored header has none', () => {
  const ctx = {
    agents: {
      list: () => [{ status: 'idle', session: { id: 's', header: { cwd: 'G:/live' } } }],
    },
  }
  assert.equal(workspaceOf(ctx, 's', { id: 's' }), 'G:/live')
})

test('rewind HTTP routes explicitly require authentication', () => {
  const routes = rewindRoutes()
  assert.deepEqual(
    routes.map(route => [route.path, route.auth]),
    [[REWIND_HTTP_PATH, 'required'], [REWIND_MANAGE_PATH, 'required']],
  )
})

test('rewind routes require an owner peer when the host supplies one', async () => {
  const route = rewindRoutes({ config: { originCheck: 'off' } }).find(candidate => candidate.path === REWIND_HTTP_PATH)
  const request = { method: 'GET', url: REWIND_HTTP_PATH, headers: {} }

  const denied = fakeResponse()
  await route.handler(request, denied, { principal: { kind: 'guest' } })
  assert.equal(denied.statusCode, 403)
  assert.equal(JSON.parse(denied.body).code, 'FORBIDDEN')

  const owner = fakeResponse()
  await route.handler(request, owner, { principal: { kind: 'owner' } })
  assert.equal(owner.statusCode, 400)
  assert.equal(JSON.parse(owner.body).code, 'INVALID_ARGUMENTS')

  const legacyHost = fakeResponse()
  await route.handler(request, legacyHost)
  assert.equal(legacyHost.statusCode, 400)
  assert.equal(JSON.parse(legacyHost.body).code, 'INVALID_ARGUMENTS')
})

test('capture correlates equal call IDs by session and ignores non-local execution', async () => {
  const listeners = new Map()
  const ctx = {
    on(name, listener) {
      listeners.set(name, listener)
      return () => {}
    },
    logger: { warn() {} },
  }
  const before = []
  const after = []
  const engine = {
    beginTurn: async () => {},
    noteUserMessage: async () => {},
    captureBefore: async record => { before.push(record) },
    captureAfter: async record => { after.push(record) },
  }
  installCapture(ctx, engine)
  const preExecute = listeners.get('tools/pre-execute')
  const sessionEvent = listeners.get('session/event')
  const sessionA = { id: 's1', header: { cwd: 'G:/a' } }
  const sessionB = { id: 's2', header: { cwd: 'G:/b' } }
  const next = async () => undefined

  await preExecute({
    callId: 'call-1', name: 'edit', arguments: { file_path: 'a.txt' },
    agent: { session: sessionA },
  }, next)
  await preExecute({
    callId: 'call-1', name: 'edit', arguments: { file_path: 'b.txt' },
    agent: { session: sessionB },
  }, next)
  await preExecute({
    callId: 'remote-call', name: 'edit', arguments: { file_path: 'a.txt' },
    agent: { session: sessionA }, host: { id: 'remote' },
  }, next)
  assert.deepEqual(before.map(record => record.sessionId), ['s1', 's2'])

  sessionEvent(sessionA, { type: 'tool/result', data: { message: { toolCallId: 'call-1' } } })
  sessionEvent(sessionB, { type: 'tool/result', data: { message: { toolCallId: 'call-1' } } })
  sessionEvent(sessionA, { type: 'tool/result', data: { message: { toolCallId: 'remote-call' } } })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(after.map(record => record.sessionId), ['s1', 's2'])
})
