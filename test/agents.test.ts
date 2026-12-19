// The module in a server, against the Docker Postgres and terminals over the fake herdr-core, whose terminals hold
// finished ACP agents (as herdr-core keeps them). The database may be the operator's own: each test's profiles and
// agents have names and ids of their own, deleted after.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, test } from 'node:test'

import type { FastifyInstance } from 'fastify'

import { buildServer } from '../../../src/server.ts'
import { auth, get, needStores, onlyModules, status, testConfig, TOKEN, withStores } from '../../../test/helpers.ts'
import { fakeHc } from '../../terminals/test/fake-hc.ts'
import type { FakeHc } from '../../terminals/test/fake-hc.ts'
import { keepProfile, putRole } from '../db.ts'

const TMP = path.join(import.meta.dirname, '.tmp')
let apps: FastifyInstance[] = []
let fakes: FakeHc[] = []
let cleanup: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const step of cleanup) await step()
  cleanup = []
  for (const app of apps) await app.close()
  apps = []
  for (const fake of fakes) await fake.close()
  fakes = []
})

const lines = (messages: object[]) => messages.map((m) => `${JSON.stringify(m)}\n`).join('')

// A finished ACP agent as herdr-core keeps it: a terminal with the agents' labels, and its two files.
function finishedAgent(fake: FakeHc, id: string, name: string): void {
  const dir = fs.mkdtempSync(path.join(TMP, 'agent-'))
  fs.writeFileSync(
    path.join(dir, 'in.jsonl'),
    lines([
      { jsonrpc: '2.0', id: 'r.1', method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 'r.2', method: 'session/new', params: { cwd: '/w' } },
    ]),
  )
  fs.writeFileSync(
    path.join(dir, 'out.jsonl'),
    lines([
      {
        jsonrpc: '2.0',
        id: 'r.1',
        result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { acp: true } } },
      },
      { jsonrpc: '2.0', id: 'r.2', result: { sessionId: 's1' } },
    ]),
  )
  fake.terminals.push({
    address: `t${String(fake.terminals.length + 1)}`,
    name,
    argv: ['sh'],
    labels: { 'argus.agent': id, 'argus.kind': 'claude', 'argus.dir': dir, 'argus.name': name },
    state: 'finished',
    cwd: '/w',
  })
}

async function start() {
  fs.mkdirSync(TMP, { recursive: true })
  const fake = await fakeHc(path.join(fs.mkdtempSync(path.join(TMP, 'hc-')), 'hc.sock'))
  fakes.push(fake)
  const suffix = crypto.randomUUID().slice(0, 8)
  const ids = { lead: `l${suffix}`, builder: `b${suffix}` }
  finishedAgent(fake, ids.lead, `lead ${suffix}`)
  finishedAgent(fake, ids.builder, `builder ${suffix}`)
  const app = await buildServer({
    config: testConfig({
      modulesDir: path.join(import.meta.dirname, '..', '..'),
      postgres: withStores.postgres,
      modules: onlyModules(path.join(import.meta.dirname, '..', '..'), {
        terminals: { socket: fake.socket, reconnectMs: 100 },
        agents: { mcpPort: 0, tend: false },
      }),
    }),
    token: TOKEN,
  })
  apps.push(app)
  const names = { lead: `lead-${suffix}`, builder: `builder-${suffix}` }
  // The database may be the operator's: their default profile is put back after the test.
  const before = await app.pg.query<{ name: string }>('select name from agents.profiles where is_default')
  const theirs = before.rows[0]?.name ?? null
  cleanup.push(async () => {
    await app.pg.query('update agents.profiles set is_default = coalesce(name = $1, false)', [theirs])
    await app.pg.query('delete from agents.profiles where name = any($1)', [Object.values(names)])
    await app.pg.query('delete from agents.assignments where agent = any($1)', [Object.values(ids)])
    await app.pg.query('delete from agents.audit where agent = any($1)', [Object.values(ids)])
  })
  // The agents herdr-core keeps are found again once terminals has connected.
  for (let tries = 0; tries < 100; tries += 1) {
    const listed = (await get(app, '/api/agents/agents')).json().agents as { id: string }[]
    if (listed.some((a) => a.id === ids.builder)) break
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return { app, ids, names }
}

const send = (app: FastifyInstance, method: 'PUT' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url: `/api/agents${url}`, headers: auth, ...(payload !== undefined && { payload }) })

test('profiles are made, listed, given to agents, and what an agent may do is answered', needStores, async () => {
  const { app, ids, names } = await start()
  assert.deepEqual((await status(app)).agents, ['running', undefined])

  const made = await send(app, 'PUT', `/profiles/${names.lead}`, {
    description: 'Leads.',
    modules: { usage: 'read' },
    peers: {
      read: [`profile:${names.builder}`],
      prompt: [`profile:${names.builder}`],
      readableBy: [],
      promptableBy: [],
    },
  })
  assert.equal(made.statusCode, 200, made.body)
  assert.equal(made.json().name, names.lead)
  await send(app, 'PUT', `/profiles/${names.builder}`, {
    modules: {},
    peers: { read: [], prompt: [], readableBy: [`profile:${names.lead}`], promptableBy: [] },
  })
  const listed = (await get(app, '/api/agents/profiles')).json().profiles as { name: string }[]
  assert.ok(listed.some((p) => p.name === names.lead) && listed.some((p) => p.name === names.builder))
  assert.equal((await send(app, 'PUT', '/profiles/Bad Name', { modules: {} })).statusCode, 400)
  assert.equal((await send(app, 'PUT', `/profiles/${names.lead}`, { modules: { usage: 'admin' } })).statusCode, 400)

  assert.equal((await send(app, 'PUT', `/agents/${ids.lead}`, { profile: 'no-such-profile' })).statusCode, 404)
  assert.equal((await send(app, 'PUT', `/agents/${ids.lead}`, { profile: names.lead })).statusCode, 200)
  assert.equal(
    (
      await send(app, 'PUT', `/agents/${ids.builder}`, {
        profile: names.builder,
        overrides: { modules: { usage: 'read' } },
      })
    ).statusCode,
    200,
  )
  const agents = (await get(app, '/api/agents/agents')).json().agents as {
    id: string
    profile: string | null
    assigned: boolean
    mcp: boolean
    overrides: object
  }[]
  const lead = agents.find((a) => a.id === ids.lead)
  const builder = agents.find((a) => a.id === ids.builder)
  assert.deepEqual([lead?.profile, lead?.assigned], [names.lead, true])
  assert.deepEqual(builder?.overrides, { modules: { usage: 'read' } })

  const rights = (await get(app, `/api/agents/agents/${ids.lead}/rights`)).json()
  assert.equal(rights.profile, names.lead)
  assert.deepEqual(rights.modules, { usage: 'read' })
  assert.deepEqual(rights.canRead, [ids.builder], 'the builder lets the lead read it')
  assert.deepEqual(rights.canPrompt, [], 'the builder lets no one prompt it')
  assert.deepEqual(rights.routes, [], 'usage does not run in this server: no route to reach')
  const theirs = (await get(app, `/api/agents/agents/${ids.builder}/rights`)).json()
  assert.deepEqual(theirs.canRead, [])

  // The default profile: one at most, set and cleared by hand.
  assert.equal((await send(app, 'PUT', '/default', { profile: 'no-such-profile' })).statusCode, 404)
  const set = await send(app, 'PUT', '/default', { profile: names.builder })
  assert.deepEqual(set.json(), { profile: names.builder })
  const marked = (await get(app, '/api/agents/profiles')).json().profiles as { name: string; default: boolean }[]
  assert.deepEqual(
    marked.filter((p) => p.default).map((p) => p.name),
    [names.builder],
  )
  await send(app, 'PUT', '/default', { profile: names.lead })
  const moved = (await get(app, '/api/agents/profiles')).json().profiles as { name: string; default: boolean }[]
  assert.deepEqual(
    moved.filter((p) => p.default).map((p) => p.name),
    [names.lead],
  )
  assert.deepEqual((await send(app, 'PUT', '/default', { profile: null })).json(), { profile: null })
  assert.equal(
    ((await get(app, '/api/agents/profiles')).json().profiles as { default: boolean }[]).some((p) => p.default),
    false,
  )

  assert.equal((await send(app, 'DELETE', `/agents/${ids.builder}`)).statusCode, 204)
  assert.equal((await send(app, 'DELETE', `/agents/${ids.builder}`)).statusCode, 404)
  assert.equal((await get(app, `/api/agents/agents/${ids.builder}/rights`)).json().profile, null)
  assert.equal((await send(app, 'DELETE', `/profiles/${names.builder}`)).statusCode, 204)
  assert.equal((await send(app, 'DELETE', `/profiles/${names.builder}`)).statusCode, 404)
  assert.deepEqual((await get(app, `/api/agents/audit?agent=${ids.lead}`)).json().entries, [])
  assert.equal((await app.inject({ method: 'GET', url: '/api/agents/profiles' })).statusCode, 401)
})

test('roles are made, listed, kept as the operator changed them, and deleted', needStores, async () => {
  const { app, names } = await start()
  const roleName = `digester-${names.lead.slice(5)}`
  cleanup.push(async () => {
    await app.pg.query('delete from agents.roles where name = $1', [roleName])
    await app.pg.query('delete from agents.profiles where name = $1', [roleName])
  })

  const refused = await send(app, 'PUT', `/roles/${roleName}`, { kind: 'claude', profile: roleName })
  assert.equal(refused.statusCode, 404, 'a role names a profile that is there')

  // A module makes its role, and the role's profile, when they are not there (what keepRole does).
  const spec = {
    description: 'Digests the journal.',
    kind: 'claude',
    cwd: null,
    mode: null,
    workspace: null,
    keep: null,
    options: { model: 'haiku' },
    profile: roleName,
    instructions: 'Digest.',
  }
  const none = { read: [], prompt: [], readableBy: [], promptableBy: [] }
  await keepProfile(app.pg, roleName, spec.description, { modules: { memory: 'write' }, peers: none, actions: {} })
  const kept = await putRole(app.pg, roleName, spec, true)
  assert.equal(kept.kind, 'claude')
  assert.equal(kept.cwd, null)
  assert.deepEqual(kept.options, { model: 'haiku' })
  const profilesNow = (await get(app, '/api/agents/profiles')).json().profiles as { name: string; modules: unknown }[]
  assert.deepEqual(profilesNow.find((p) => p.name === roleName)?.modules, { memory: 'write' })

  // The operator changes the model and the rights; the module's next start puts neither back.
  const changed = await send(app, 'PUT', `/roles/${roleName}`, {
    kind: 'claude',
    options: { model: 'sonnet' },
    profile: roleName,
    instructions: 'Digest well.',
  })
  assert.equal(changed.statusCode, 200)
  await send(app, 'PUT', `/profiles/${roleName}`, { modules: { memory: 'read' } })
  await keepProfile(app.pg, roleName, spec.description, { modules: { memory: 'write' }, peers: none, actions: {} })
  const again = await putRole(app.pg, roleName, spec, true)
  assert.deepEqual(again.options, { model: 'sonnet' })
  assert.equal(again.instructions, 'Digest well.')
  const profilesThen = (await get(app, '/api/agents/profiles')).json().profiles as { name: string; modules: unknown }[]
  assert.deepEqual(profilesThen.find((p) => p.name === roleName)?.modules, { memory: 'read' })

  const one = await get(app, `/api/agents/roles/${roleName}`)
  assert.deepEqual([one.statusCode, one.json().options, one.json().name], [200, { model: 'sonnet' }, roleName])
  assert.equal((await get(app, '/api/agents/roles/no-such-role')).statusCode, 404)
  const listed = (await get(app, '/api/agents/roles')).json().roles as { name: string }[]
  assert.ok(listed.some((r) => r.name === roleName))
  assert.equal((await send(app, 'DELETE', `/roles/${roleName}`)).statusCode, 204)
  assert.equal((await send(app, 'DELETE', `/roles/${roleName}`)).statusCode, 404)
})
