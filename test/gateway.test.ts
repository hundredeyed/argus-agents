// The tools agents get, served through MCP as an agent would ask for them (mcp/message), against a server with a test
// module whose routes are marked schema.agent. Agents, their conversations and their profiles are given by the test;
// a prompt to another agent is caught, never sent.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { afterEach, test } from 'node:test'

import type { FastifyInstance } from 'fastify'

import { buildServer } from '../../../src/server.ts'
import { makeModules, testConfig, TOKEN } from '../../../test/helpers.ts'
import type { AgentView, Entry } from '../../terminals/index.ts'
import { gateway } from '../gateway.ts'
import type { Gateway, GatewayDeps, SpawnedAgent } from '../gateway.ts'
import { NO_RIGHTS } from '../rights.ts'
import type { Party, Rights } from '../rights.ts'

let apps: FastifyInstance[] = []
let gateways: Gateway[] = []
afterEach(async () => {
  for (const g of gateways) await g.close()
  gateways = []
  for (const app of apps) await app.close()
  apps = []
})

const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
}

const view = (id: string, name: string): AgentView =>
  ({
    id,
    name,
    sessionId: randomUUID(),
    kind: 'claude',
    cwd: '/w',
    terminal: 't1',
    state: 'live',
    busy: false,
    mcp: true,
  }) as unknown as AgentView

async function setup(
  profiles: Record<string, { profile: string | null; rights: Rights }>,
  promptsPerMinute = 6,
  remote?: GatewayDeps['remote'],
  // What the operator answers to each permission asked, in turn; undefined: no answer until the wait ends.
  answers: (string | undefined)[] = [],
) {
  const modulesDir = await makeModules({
    shop: {
      code: `export default async (app) => {
        app.get('/items', { schema: { description: 'Lists the items.', agent: 'read' } }, async () => ['apple'])
        app.post('/items', { schema: { description: 'Adds an item.', agent: 'write' } }, async (request, reply) => reply.code(201).send({ added: request.body.name }))
        app.delete('/items', { schema: { description: 'Deletes every item.' } }, async () => 'gone')
        app.get('/items/:id', { schema: { description: 'One item.', agent: 'read' } }, async (request) => ({ id: request.params.id }))
        app.get('/items/:id/photo', { schema: { description: 'A picture of an item.', agent: 'read' } }, async (request, reply) => reply.header('content-type', request.params.id === 'big' ? 'image/png' : request.params.id === 'pdf' ? 'application/pdf' : 'image/jpeg').send(Buffer.alloc(request.params.id === 'big' ? 4 * 1024 * 1024 : 5, 7)))
      }`,
    },
  })
  const config = testConfig({ modulesDir })
  const app = await buildServer({ config, token: TOKEN })
  apps.push(app)
  const agents = [view('lead1', 'lead'), view('build1', 'builder'), view('lone1', 'loner')]
  const prompts: { url: string; payload: unknown }[] = []
  const audits: { tool: string; target: string | null; allowed: boolean; status: number | null }[] = []
  // What was called inside the server, and for which agent.
  const calledFor: string[] = []
  // The permissions asked of the operator: on whose behalf, and what they said.
  const asked: { agent: string; title: string }[] = []
  const spawned: SpawnedAgent[] = []
  const conversation: Entry[] = [
    { kind: 'user', text: 'Pull the invoice logic out.' },
    { kind: 'tool', id: 't1', title: 'Read invoice.ts', status: 'completed' } as unknown as Entry,
    { kind: 'agent', text: 'Done: InvoiceService.' },
    { kind: 'turn', stopReason: 'end_turn' },
  ]
  const deps: GatewayDeps = {
    ...(remote !== undefined && { remote }),
    inject: async ({ method, url, payload, agent }) => {
      calledFor.push(`${agent ?? '-'} ${method} ${url}`)
      if (url.startsWith('/api/terminals/')) {
        prompts.push({ url, payload })
        const body = payload as { agent?: string; name?: string; kind?: string }
        if (url.endsWith('/agent.start')) {
          const made = view(`new${String(agents.length)}`, body.name ?? 'new')
          agents.push(made)
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent: made }),
          }
        }
        if (url.endsWith('/agent.kill')) {
          const ended = agents.find((a) => a.id === body.agent)
          if (ended !== undefined) Object.assign(ended, { state: 'finished' })
        }
        if (url.endsWith('/agent.rm')) {
          const at = agents.findIndex((a) => a.id === body.agent)
          if (at >= 0) agents.splice(at, 1)
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ removed: body.agent }),
          }
        }
        return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: '{"agent":{}}' }
      }
      const r = await app.argus.inject({
        method,
        url,
        ...(payload !== undefined && {
          payload: JSON.stringify(payload),
          headers: { 'content-type': 'application/json' },
        }),
      })
      return { statusCode: r.statusCode, headers: r.headers, body: r.body, raw: r.rawPayload }
    },
    agents: () => agents,
    conversation: async (_id, from) => conversation.slice(from),
    party: async (v): Promise<Party> => {
      const given = profiles[v.id] ?? { profile: null, rights: NO_RIGHTS }
      return { who: { id: v.id, name: v.name, profile: given.profile }, rights: given.rights }
    },
    audit: async (entry) => {
      audits.push({ tool: entry.tool, target: entry.target, allowed: entry.allowed, status: entry.status })
    },
    ask: async (agent, title, signal) => {
      asked.push({ agent, title })
      const answer = answers.shift()
      if (answer !== undefined) return answer
      // No answer: the wait ends with the signal.
      await new Promise((resolve) => {
        signal.addEventListener('abort', resolve, { once: true })
      })
      return undefined
    },
    spawned: {
      add: async (row) => {
        spawned.push(row)
      },
      list: async () => [...spawned],
      forget: async (server, agent) => {
        const at = spawned.findIndex((r) => r.server === server && r.agent === agent)
        if (at >= 0) spawned.splice(at, 1)
      },
    },
    approvalMs: 200,
    maxResponseBytes: 4096,
    historyLimit: 100,
    promptsPerMinute,
    catalogMs: 60_000,
  }
  const g = gateway(deps)
  gateways.push(g)
  let n = 0
  const ask = async (agent: string, method: string, params: Record<string, unknown> = {}, meta: object = META) => {
    n += 1
    const caller = agents.find((a) => a.id === agent)
    assert.ok(caller !== undefined)
    return g.serve({
      agent: caller,
      message: { serverId: 'argus', requestId: `r${String(n)}`, method, params: { ...params, _meta: meta } },
    }) as Promise<{
      result?: {
        content?: { type?: string; text?: string; data?: string; mimeType?: string }[]
        isError?: boolean
        tools?: { name: string }[]
      }
      error?: { code: number }
    }>
  }
  const tool = async (agent: string, name: string, args: Record<string, unknown> = {}) => {
    const outcome = await ask(agent, 'tools/call', { name, arguments: args })
    const said = outcome.result?.content?.[0]?.text ?? ''
    return { said, error: outcome.result?.isError === true, content: outcome.result?.content ?? [] }
  }
  return { ask, tool, prompts, audits, calledFor, g, agents, asked, spawned }
}

const peers = (p: Partial<Rights['peers']>): Rights['peers'] => ({
  read: [],
  prompt: [],
  readableBy: [],
  promptableBy: [],
  ...p,
})
const PROFILES = {
  lead1: {
    profile: 'lead',
    rights: {
      modules: { shop: 'write' as const },
      peers: peers({ read: ['*'], prompt: ['profile:builder'] }),
      actions: {} as Rights['actions'],
    },
  },
  build1: {
    profile: 'builder',
    rights: {
      modules: { shop: 'read' as const },
      peers: peers({ readableBy: ['profile:lead'], promptableBy: ['profile:lead'] }),
      actions: {} as Rights['actions'],
    },
  },
}

test('discovery and the five tools, over MCP 2026-07-28; another version is refused', async () => {
  const { ask } = await setup(PROFILES)
  const discover = await ask('lead1', 'server/discover')
  assert.ok(JSON.stringify(discover).includes('"supportedVersions":["2026-07-28"]'))
  const listed = await ask('lead1', 'tools/list')
  assert.deepEqual(
    listed.result?.tools?.map((t) => t.name),
    ['argus_endpoints', 'argus_call', 'peers_list', 'peer_history', 'peer_prompt', 'peer_start', 'peer_stop'],
  )
  const old = await ask(
    'lead1',
    'tools/list',
    {},
    { 'io.modelcontextprotocol/protocolVersion': '2025-06-18', 'io.modelcontextprotocol/clientCapabilities': {} },
  )
  assert.equal(old.error?.code, -32022)
})

test("an agent's session is told the modules it reaches, each with what it is; an agent without rights nothing", async () => {
  const { g, agents } = await setup(PROFILES)
  const [lead, builder, loner] = agents
  assert.ok(lead && builder && loner)
  const told = (await g.instructions(lead)) ?? ''
  assert.match(told, /argus_endpoints/)
  assert.match(told, /^- shop \(read and write\): /m)
  assert.match((await g.instructions(builder)) ?? '', /^- shop \(read only\): /m)
  assert.equal(await g.instructions(loner), undefined)
})

test('a picture a route answers goes to the agent as a picture; other files and large ones are only named', async () => {
  const { tool } = await setup(PROFILES)
  const shown = await tool('build1', 'argus_call', { method: 'GET', path: '/api/shop/items/7/photo' })
  assert.deepEqual(JSON.parse(shown.said), { status: 200, body: '(image/jpeg, 5 bytes: the picture follows)' })
  assert.deepEqual(shown.content[1], {
    type: 'image',
    data: Buffer.alloc(5, 7).toString('base64'),
    mimeType: 'image/jpeg',
  })
  const big = await tool('build1', 'argus_call', { method: 'GET', path: '/api/shop/items/big/photo' })
  assert.deepEqual(JSON.parse(big.said), { status: 200, body: '(image/png, 4194304 bytes, too large to show)' })
  assert.equal(big.content.length, 1)
  const pdf = await tool('build1', 'argus_call', { method: 'GET', path: '/api/shop/items/pdf/photo' })
  assert.deepEqual(JSON.parse(pdf.said), { status: 200, body: '(application/pdf, 5 bytes, not shown)' })
  assert.equal(pdf.content.length, 1)
})

test('argus_endpoints and argus_call give an agent only the marked routes its level reaches', async () => {
  const { tool, audits, calledFor } = await setup(PROFILES)
  const reader = JSON.parse((await tool('build1', 'argus_endpoints')).said) as { method: string; path: string }[]
  assert.deepEqual(
    reader.map((r) => `${r.method} ${r.path}`),
    ['GET /api/shop/items', 'GET /api/shop/items/:id', 'GET /api/shop/items/:id/photo'],
  )
  const writer = JSON.parse((await tool('lead1', 'argus_endpoints', { module: 'shop' })).said) as { path: string }[]
  assert.equal(writer.length, 4)
  assert.equal((await tool('lone1', 'argus_endpoints')).said, 'No Argus route is open to you.')

  const read = await tool('build1', 'argus_call', { method: 'GET', path: '/api/shop/items' })
  assert.deepEqual(JSON.parse(read.said), { status: 200, body: ['apple'] })
  // The route is told which agent it is called for; the catalog is read for nobody.
  assert.equal(calledFor.includes('build1 GET /api/shop/items'), true)
  assert.equal(calledFor.includes('- GET /core/status'), true)
  const one = await tool('build1', 'argus_call', { method: 'GET', path: '/api/shop/items/7' })
  assert.deepEqual(JSON.parse(one.said), { status: 200, body: { id: '7' } })
  const denied = await tool('build1', 'argus_call', { method: 'POST', path: '/api/shop/items', body: { name: 'pear' } })
  assert.equal(denied.error, true)
  assert.match(denied.said, /needs write on shop, and your profile gives read/)
  const added = await tool('lead1', 'argus_call', { method: 'POST', path: '/api/shop/items', body: { name: 'pear' } })
  assert.deepEqual(JSON.parse(added.said), { status: 201, body: { added: 'pear' } })
  const unmarked = await tool('lead1', 'argus_call', { method: 'DELETE', path: '/api/shop/items' })
  assert.match(unmarked.said, /DELETE \/api\/shop\/items is not open to agents/)
  const core = await tool('lead1', 'argus_call', { method: 'GET', path: '/core/status' })
  assert.match(core.said, /not a module route/)
  assert.deepEqual(
    audits.filter((a) => a.tool === 'argus_call').map((a) => [a.target, a.allowed, a.status]),
    [
      ['GET /api/shop/items', true, 200],
      ['GET /api/shop/items/7', true, 200],
      ['POST /api/shop/items', false, null],
      ['POST /api/shop/items', true, 201],
      ['DELETE /api/shop/items', false, null],
      ['GET /core/status', false, null],
    ],
  )
})

test("peer tools: only agents both sides allow; a prompt is marked as the sender's and rate limited", async () => {
  const { tool, prompts } = await setup(PROFILES, 2)
  const visible = JSON.parse((await tool('lead1', 'peers_list')).said) as {
    id: string
    canRead: boolean
    canPrompt: boolean
  }[]
  assert.deepEqual(
    visible.map((v) => [v.id, v.canRead, v.canPrompt]),
    [['build1', true, true]],
  )
  assert.equal((await tool('build1', 'peers_list')).said, 'No other agent is open to you.')

  const history = JSON.parse((await tool('lead1', 'peer_history', { agent: 'builder', from: 1 })).said) as {
    agent: string
    entries: { index: number; kind: string }[]
  }
  assert.equal(history.agent, 'builder')
  assert.deepEqual(
    history.entries.map((e) => [e.index, e.kind]),
    [
      [1, 'tool'],
      [2, 'agent'],
      [3, 'turn'],
    ],
  )
  assert.match((await tool('lead1', 'peer_history', { agent: 'lone1' })).said, /you may not read loner/)
  assert.match((await tool('build1', 'peer_history', { agent: 'lead1' })).said, /you may not read lead/)
  assert.match((await tool('lead1', 'peer_history', { agent: 'nobody' })).said, /no agent "nobody"/)

  assert.equal(
    (await tool('lead1', 'peer_prompt', { agent: 'build1', text: 'Run the tests.' })).said,
    'sent to builder',
  )
  assert.deepEqual(prompts, [
    {
      url: '/api/terminals/agent.prompt',
      payload: { agent: 'build1', text: '[from agent "lead" (lead1)]\nRun the tests.' },
    },
  ])
  assert.match((await tool('build1', 'peer_prompt', { agent: 'lead1', text: 'hi' })).said, /you may not prompt lead/)
  assert.equal((await tool('lead1', 'peer_prompt', { agent: 'build1', text: 'Again.' })).said, 'sent to builder')
  assert.match(
    (await tool('lead1', 'peer_prompt', { agent: 'build1', text: 'And again.' })).said,
    /at most 2 prompts a minute/,
  )
  assert.equal(prompts.length, 2)
})

// An agent of another server, as the settings' entry of that server makes it: readable by the profile lead,
// promptable by lead1 alone.
const far = (id: string, name: string) => ({
  server: 'work',
  view: view(id, name),
  party: {
    who: { id: `work/${id}`, name, profile: null },
    rights: { modules: {}, peers: peers({ readableBy: ['profile:lead'], promptableBy: ['id:lead1'] }), actions: {} },
  },
})

test("another server's agents: listed with their server, read and prompted only as its entry in the settings lets", async () => {
  // The work server lets agents of the profile lead read its agents, and nobody prompt them but lead1 by id.
  const sent: [string, string, string][] = []
  let down = false
  const remote: NonNullable<GatewayDeps['remote']> = {
    list: async () =>
      down
        ? { peers: [], unreachable: [{ server: 'work', reason: 'ssh timed out' }] }
        : { peers: [far('w1', 'runshield'), far('w2', 'interview')], unreachable: [] },
    conversation: async (server, id, from) =>
      [
        { kind: 'user' as const, text: `hello from ${server}/${id}` },
        { kind: 'turn' as const, stopReason: 'end_turn' },
      ].slice(from),
    prompt: async (server, id, words) => {
      sent.push([server, id, words])
      return id === 'w2' ? { status: 409, message: 'the agent is in a turn' } : { status: 200, message: null }
    },
    servers: () => ['work'],
    start: async () => ({ status: 500, agent: null, message: 'not in this test' }),
    kill: async () => ({ status: 500, message: 'not in this test' }),
    remove: async () => ({ status: 500, message: 'not in this test' }),
  }
  // Here the lead may prompt any agent that lets it.
  const profiles = {
    ...PROFILES,
    lead1: { ...PROFILES.lead1, rights: { ...PROFILES.lead1.rights, peers: peers({ read: ['*'], prompt: ['*'] }) } },
  }
  const { tool, prompts, audits } = await setup(profiles, 6, remote)

  const visible = JSON.parse((await tool('lead1', 'peers_list')).said) as {
    id: string
    server?: string
    canRead: boolean
    canPrompt: boolean
  }[]
  assert.deepEqual(
    visible.map((v) => [v.id, v.server, v.canRead, v.canPrompt]),
    [
      ['build1', undefined, true, true],
      ['work/w1', 'work', true, true],
      ['work/w2', 'work', true, true],
    ],
  )
  // An agent the entry does not name sees none of them, and may do nothing with one it names anyway.
  assert.equal((await tool('build1', 'peers_list')).said, 'No other agent is open to you.')
  assert.match((await tool('build1', 'peer_history', { agent: 'work/w1' })).said, /you may not read runshield on work/)

  const history = JSON.parse((await tool('lead1', 'peer_history', { agent: 'work/runshield' })).said) as {
    agent: string
    server: string
    entries: { kind: string; text?: string }[]
  }
  assert.deepEqual([history.agent, history.server], ['runshield', 'work'])
  assert.equal(history.entries[0]?.text, 'hello from work/w1')

  assert.equal(
    (await tool('lead1', 'peer_prompt', { agent: 'work/w1', text: 'Run the tests.' })).said,
    'sent to runshield on work',
  )
  assert.deepEqual(sent, [['work', 'w1', '[from agent "lead" (lead1) of another Argus server]\nRun the tests.']])
  assert.deepEqual(prompts, [], "nothing went to this server's own terminals")
  const busy = await tool('lead1', 'peer_prompt', { agent: 'work/interview', text: 'hi' })
  assert.deepEqual([busy.error, busy.said], [true, 'refused: the agent is in a turn'])
  assert.match((await tool('lead1', 'peer_history', { agent: 'work/nobody' })).said, /no agent "nobody" on work/)
  assert.deepEqual(
    audits.filter((a) => a.tool === 'peer_prompt').map((a) => [a.target, a.allowed, a.status]),
    [
      ['work/w1', true, 200],
      ['work/interview', true, 409],
    ],
  )

  // A server that cannot be reached is said so, in the list and when one of its agents is named.
  down = true
  const listed = JSON.parse((await tool('lead1', 'peers_list')).said) as { server?: string; unreachable?: string }[]
  assert.deepEqual(listed.at(-1), { server: 'work', unreachable: 'ssh timed out' })
  assert.match(
    (await tool('lead1', 'peer_history', { agent: 'work/w1' })).said,
    /the server "work" cannot be reached: ssh timed out/,
  )
})

test('peer_start and peer_stop: refused unless the profile says; asked of the operator; only its own agents stopped', async () => {
  const asking = {
    ...PROFILES,
    lead1: {
      ...PROFILES.lead1,
      rights: { ...PROFILES.lead1.rights, actions: { peer_start: 'ask', peer_stop: 'allow' } as Rights['actions'] },
    },
  }
  // Without a word in the profile: refused, and the operator is not asked.
  const plain = await setup(PROFILES)
  const no = await plain.tool('lead1', 'peer_start', { name: 'helper', kind: 'codex', cwd: '/w' })
  assert.deepEqual([no.error, no.said], [true, 'refused: your profile does not allow peer_start'])
  assert.deepEqual(plain.asked, [])

  // Asked: declined, then not answered, then allowed.
  const { tool, asked, spawned, prompts, agents, audits } = await setup(asking, 6, undefined, [
    'deny',
    undefined,
    'allow',
  ])
  const declined = await tool('lead1', 'peer_start', { name: 'helper', kind: 'codex', cwd: '/w' })
  assert.equal(declined.said, 'refused: the operator declined')
  assert.deepEqual(asked.at(0), {
    agent: 'lead1',
    title: 'lead asks to start an agent "helper" (codex) in /w on this server',
  })
  const silent = await tool('lead1', 'peer_start', { name: 'helper', kind: 'codex', cwd: '/w' })
  assert.match(silent.said, /^refused: the operator did not answer within 0 s/)
  const started = await tool('lead1', 'peer_start', {
    name: 'helper',
    kind: 'codex',
    cwd: '/w',
    model: 'gpt-6',
    prompt: 'Look at the tests.',
  })
  const made = JSON.parse(started.said) as { started: string; name: string }
  assert.equal(made.name, 'helper')
  assert.deepEqual(prompts.at(-1), {
    url: '/api/terminals/agent.start',
    payload: {
      kind: 'codex',
      cwd: '/w',
      name: 'helper',
      options: { model: 'gpt-6' },
      prompt: '[from agent "lead" (lead1)]\nLook at the tests.',
    },
  })
  assert.deepEqual(
    spawned.map((r) => [r.server, r.agent, r.byId]),
    [['', made.started, 'lead1']],
  )
  const listed = JSON.parse((await tool('lead1', 'peers_list')).said) as { id: string; startedByYou?: boolean }[]
  assert.equal(listed.find((v) => v.id === made.started)?.startedByYou, true)
  assert.deepEqual(
    audits.filter((a) => a.tool === 'peer_start').map((a) => a.allowed),
    [false, false, true],
  )

  // Stopping: only its own agent; another's is refused, whatever the profile says.
  assert.match((await tool('lead1', 'peer_stop', { agent: 'build1' })).said, /you may stop only the agents you started/)
  assert.equal((await tool('lead1', 'peer_stop', { agent: made.started })).said, 'stopped helper')
  assert.equal(agents.find((a) => a.id === made.started)?.state, 'finished')
  assert.equal(
    (await tool('lead1', 'peer_stop', { agent: made.started, remove: true })).said,
    'stopped and removed helper',
  )
  assert.equal(
    agents.some((a) => a.id === made.started),
    false,
  )
  assert.deepEqual(spawned, [])
  // The agent that is not allowed to stop agents cannot, even its own.
  assert.match(
    (await plain.tool('lead1', 'peer_stop', { agent: 'build1' })).said,
    /you may stop only the agents you started/,
  )
})

test('an action marked ask asks before a route is called; one marked deny refuses it; reads stay as they were', async () => {
  const marked = {
    ...PROFILES,
    lead1: {
      ...PROFILES.lead1,
      rights: {
        ...PROFILES.lead1.rights,
        actions: { 'argus_call:shop:write': 'ask', 'argus_call:GET /api/shop/items/:id': 'deny' } as Rights['actions'],
      },
    },
  }
  const { tool, asked } = await setup(marked, 6, undefined, ['allow'])
  const added = await tool('lead1', 'argus_call', { method: 'POST', path: '/api/shop/items', body: { name: 'pear' } })
  assert.deepEqual(JSON.parse(added.said), { status: 201, body: { added: 'pear' } })
  assert.deepEqual(asked, [{ agent: 'lead1', title: 'lead asks to call POST /api/shop/items' }])
  assert.deepEqual(JSON.parse((await tool('lead1', 'argus_call', { method: 'GET', path: '/api/shop/items' })).said), {
    status: 200,
    body: ['apple'],
  })
  assert.equal(asked.length, 1, 'a read is not asked')
  assert.match(
    (await tool('lead1', 'argus_call', { method: 'GET', path: '/api/shop/items/7' })).said,
    /refused: your profile does not allow/,
  )
})

test('peer_start on another server: the start and the stop go there', async () => {
  const calls: string[] = []
  const remote: NonNullable<GatewayDeps['remote']> = {
    list: async () => ({ peers: [far('w9', 'helper')], unreachable: [] }),
    conversation: async () => [],
    prompt: async () => ({ status: 200, message: null }),
    servers: () => ['work'],
    start: async (server, body) => {
      calls.push(`start ${server} ${String(body.name)} ${String(body.workspace)}`)
      return { status: 200, agent: view('w9', 'helper'), message: null }
    },
    kill: async (server, id) => {
      calls.push(`kill ${server} ${id}`)
      return { status: 200, message: null }
    },
    remove: async (server, id) => {
      calls.push(`rm ${server} ${id}`)
      return { status: 200, message: null }
    },
  }
  const allowed = {
    ...PROFILES,
    lead1: {
      ...PROFILES.lead1,
      rights: {
        ...PROFILES.lead1.rights,
        actions: { peer_start: 'allow', 'peer_stop:work': 'allow' } as Rights['actions'],
      },
    },
  }
  const { tool } = await setup(allowed, 6, remote)
  assert.match(
    (await tool('lead1', 'peer_start', { name: 'x', kind: 'codex', cwd: '/w', server: 'mars' })).said,
    /no server "mars"; the servers: work/,
  )
  const started = JSON.parse(
    (
      await tool('lead1', 'peer_start', {
        name: 'helper',
        kind: 'codex',
        cwd: '/root',
        server: 'work',
        workspace: 'codex-1',
      })
    ).said,
  ) as { started: string }
  assert.equal(started.started, 'work/w9')
  assert.equal(
    (await tool('lead1', 'peer_stop', { agent: 'work/w9', remove: true })).said,
    'stopped and removed helper',
  )
  assert.deepEqual(calls, ['start work helper codex-1', 'kill work w9', 'rm work w9'])
})
