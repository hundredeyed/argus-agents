// AI agents' access to Argus: profiles of rights (a level on each module, and rights towards other agents, both sides
// needing to agree), which profile each agent has, an audit of everything agents did, and the tools that give agents
// that access over MCP-over-ACP (served through the terminals module, so a remote agent needs no network path to
// Argus and never holds its token). None of this module's routes is open to agents: an agent cannot change its rights.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Type, type Static, type TSchema } from '@fastify/type-provider-typebox'
import type { ArgusModule } from 'argus'

import type { AgentView } from '../terminals/index.ts'
import {
  agentOfKey,
  assignment,
  assignments,
  audit,
  deleteAssignment,
  defaultProfile,
  deleteProfile,
  deleteRole,
  keepProfile,
  keptFor,
  keyOf,
  prepare,
  profile,
  profiles,
  putAssignment,
  putProfile,
  putRole,
  record,
  role,
  roles,
  serviceAgents,
  serviceEnded,
  serviceStarted,
  setDefault,
  setKept,
  spawnedAdd,
  spawnedForget,
  spawnedList,
} from './db.ts'
import type { AuditEntry, Profile, Role, RoleSpec } from './db.ts'
import { onNewAgents } from './fresh.ts'
import { gateway } from './gateway.ts'
import type { RemotePeer, RemotePeers } from './gateway.ts'
import { serveMcpHttp } from './http.ts'
import type { McpHttp } from './http.ts'
import { sshAgents } from './remote.ts'
import { ACTIONS, mayPrompt, mayRead, merge } from './rights.ts'
import type { Level, Party, Rights } from './rights.ts'
import { startWorker } from './worker.ts'
import type { Worker } from './worker.ts'

export type { Role, RoleSpec } from './db.ts'
export type { TurnResult, Worker } from './worker.ts'

const NAME = '^[a-z][a-z0-9_-]{0,63}$'
const SELECTOR = '^(\\*|agent:.{1,200}|id:.{1,200}|profile:[a-z][a-z0-9_-]{0,63})$'

export const settings = Type.Object(
  {
    maxResponseBytes: Type.Integer({
      minimum: 1024,
      maximum: 4 << 20,
      default: 64 << 10,
      description: "The most of a route's answer argus_call gives an agent, in characters; past it the answer is cut.",
    }),
    historyLimit: Type.Integer({
      minimum: 1,
      maximum: 10_000,
      default: 200,
      description: "The most entries of another agent's conversation peer_history gives in one call.",
    }),
    promptsPerMinute: Type.Integer({
      minimum: 1,
      maximum: 600,
      default: 6,
      description: 'How many prompts one agent may send other agents a minute (peer_prompt), against loops of agents.',
    }),
    catalogSeconds: Type.Integer({
      minimum: 1,
      maximum: 3600,
      default: 30,
      description:
        "How long the list of the routes open to agents (the modules' schema.agent) is kept before it is read again.",
    }),
    mcpPort: Type.Integer({
      minimum: 0,
      maximum: 65_535,
      default: 7701,
      description:
        "The port, on the loopback address, where Argus's tools are served over HTTP for the agents whose adapter takes MCP servers only so (pi, Grok Build). 0: any free port, which changes at each start, so an agent that outlives a restart loses its tools until its session is opened again.",
      examples: [7701],
    }),
    remotes: Type.Array(
      Type.Object(
        {
          name: Type.String({
            pattern: '^[a-z][a-z0-9-]{0,31}$',
            description: 'What the other server is called here: its agents are named <name>/<id> in the peer tools.',
          }),
          ssh: Type.String({
            pattern: '^[A-Za-z0-9][A-Za-z0-9._-]*(@[A-Za-z0-9][A-Za-z0-9._-]*)?$',
            maxLength: 200,
            description:
              "How this server's user reaches the other server's machine with ssh, without a password: user@host, or a host of the ssh config.",
          }),
          url: Type.String({
            pattern: '^https?://[A-Za-z0-9.:-]+$',
            maxLength: 200,
            default: 'http://127.0.0.1:7700',
            description: 'Where the other server listens on its own machine.',
          }),
          readableBy: Type.Array(Type.String({ pattern: SELECTOR }), {
            maxItems: 100,
            default: [],
            description:
              "Which of this server's agents may read the conversations of that server's agents (selectors).",
          }),
          promptableBy: Type.Array(Type.String({ pattern: SELECTOR }), {
            maxItems: 100,
            default: [],
            description: "Which of this server's agents may send that server's agents prompts (selectors).",
          }),
        },
        { additionalProperties: false },
      ),
      {
        maxItems: 10,
        default: [],
        description:
          "Other Argus servers whose agents this server's agents may read or prompt (peers_list, peer_history, peer_prompt), each over ssh to its machine, as that server's operator. Nobody may until readableBy or promptableBy says who.",
        examples: [[{ name: 'work', ssh: 'root@10.0.0.5', readableBy: ['profile:io'], promptableBy: ['profile:io'] }]],
      },
    ),
    tend: Type.Boolean({
      default: true,
      description:
        'Whether this server keeps the agents of the roles with keep running. false for a server that shares its database with the one that does (a second server for a try, a test): it would start those agents again, or write into their folders.',
      examples: [false],
    }),
    serviceDir: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 1000,
        description:
          "Where the agents of roles run when their role names no folder: each role's in a folder of its name here. Default: $XDG_STATE_HOME/argus-service, else ~/.local/state/argus-service.",
        examples: ['/var/lib/argus-service'],
      }),
    ),
  },
  { additionalProperties: false },
)

type Settings = Static<typeof settings>

const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()])
const Level = Type.Union([Type.Literal('none'), Type.Literal('read'), Type.Literal('write')])
const Selectors = (description: string) =>
  Type.Array(Type.String({ pattern: SELECTOR }), { maxItems: 100, default: [], description })

const PeersSchema = Type.Object(
  {
    read: Selectors('Whose conversations this agent may read (peer_history).'),
    prompt: Selectors('Whom this agent may send prompts (peer_prompt).'),
    readableBy: Selectors("Who may read this agent's conversation."),
    promptableBy: Selectors('Who may send this agent prompts.'),
  },
  {
    additionalProperties: false,
    description:
      'Selectors: * (any agent), agent:<name>, id:<id>, profile:<name>. A reads B only when A.read names B and B.readableBy names A; the same for prompts. Never itself.',
  },
)

const Decision = Type.Union([Type.Literal('deny'), Type.Literal('ask'), Type.Literal('allow')])
const ActionsSchema = Type.Record(Type.String({ pattern: '^[a-z_]+(:.{1,300})?$' }), Decision, {
  description: `A decision on each action an agent may take: deny, ask (the operator is asked each time, as a permission in the agent's own pending list) or allow. The actions and their defaults: ${Object.entries(
    ACTIONS,
  )
    .map(([key, action]) => `${key} (${action.does}; ${action.default})`)
    .join(
      ', ',
    )}. A key may be narrowed: peer_start:work (on the server work; local is this one), argus_call:todoist, argus_call:todoist:write, argus_call:POST /api/todoist/tasks; the narrowest key named decides. A decision never gives more than the levels and the peers lists.`,
  examples: [{ peer_start: 'ask', peer_stop: 'allow' }],
})

const ModulesSchema = Type.Record(Type.String({ pattern: '^(\\*|[a-z][a-z0-9-]*)$' }), Level, {
  description:
    "A level on each module by its name; * for every module not named; absent: none. read reaches the module's routes marked schema.agent read; write reaches those marked read or write.",
})

const profileExample = {
  name: 'reviewer',
  description: 'Reads merge requests and usage; reads the builders; prompts no one.',
  default: false,
  modules: { gitlab: 'read', usage: 'read' },
  peers: { read: ['profile:builder'], prompt: [], readableBy: [], promptableBy: ['profile:lead'] },
  actions: {},
  createdAt: '2026-11-28T10:00:00.000Z',
  updatedAt: '2026-11-28T10:00:00.000Z',
}

const ProfileSchema = Type.Object(
  {
    name: Type.String(),
    description: Type.String(),
    default: Type.Boolean({ description: 'Every agent created while it is so is given this profile.' }),
    modules: ModulesSchema,
    peers: PeersSchema,
    actions: ActionsSchema,
    createdAt: Type.String(),
    updatedAt: Type.String(),
  },
  { examples: [profileExample] },
)

const ProfileBody = Type.Object(
  {
    description: Type.String({ maxLength: 500, default: '' }),
    modules: ModulesSchema,
    peers: Type.Optional(PeersSchema),
    actions: Type.Optional(ActionsSchema),
  },
  {
    additionalProperties: false,
    examples: [
      {
        description: 'Reads merge requests and usage; reads the builders; prompts no one.',
        modules: { gitlab: 'read', usage: 'read' },
        peers: { read: ['profile:builder'], prompt: [], readableBy: [], promptableBy: ['profile:lead'] },
      },
    ],
  },
)

const OverridesSchema = Type.Object(
  {
    modules: Type.Optional(ModulesSchema),
    peers: Type.Optional(Type.Partial(PeersSchema)),
    actions: Type.Optional(ActionsSchema),
  },
  {
    additionalProperties: false,
    description: "This agent's own changes to its profile: a module's level, a peers list, an action's decision.",
  },
)

const AssignmentBody = Type.Object(
  { profile: Type.String({ pattern: NAME }), overrides: Type.Optional(OverridesSchema) },
  { additionalProperties: false, examples: [{ profile: 'reviewer', overrides: { modules: { notes: 'write' } } }] },
)

const AgentRow = Type.Object(
  {
    id: Type.String(),
    name: Nullable(Type.String({ description: 'null for an agent terminals no longer has.' })),
    state: Type.String({ description: "terminals' state of the agent, or gone." }),
    mcp: Type.Boolean({ description: "Its adapter takes MCP servers over ACP: it can be given Argus's tools." }),
    profile: Nullable(Type.String({ description: 'Its profile; null: none, so it may do nothing.' })),
    assigned: Type.Boolean({ description: 'It was given a profile (by hand, or the default one when it was made).' }),
    overrides: OverridesSchema,
    role: Nullable(
      Type.String({ description: 'The role the server started it in, for a task of its own; null: a person did.' }),
    ),
  },
  {
    examples: [
      {
        id: 'a1b2c3d4',
        name: 'billing refactor',
        state: 'live',
        mcp: true,
        profile: 'reviewer',
        assigned: true,
        overrides: {},
        role: null,
      },
    ],
  },
)

const roleExample = {
  name: 'dreaming',
  description: 'Reads new journal entries and writes what is worth keeping into the memory.',
  kind: 'claude',
  cwd: null,
  mode: 'default',
  workspace: null,
  keep: null,
  options: { model: 'haiku' },
  profile: 'dreaming',
  instructions: 'You keep the memory of this server...',
  createdAt: '2026-12-12T10:00:00.000Z',
  updatedAt: '2026-12-12T10:00:00.000Z',
}

const RoleOptions = Type.Record(
  Type.String({ minLength: 1, maxLength: 100 }),
  Type.Union([Type.String({ maxLength: 200 }), Type.Boolean()]),
  {
    default: {},
    description: "The agent's session settings by option id, as the agent offers them: model, effort, ...",
  },
)

const RoleSchema = Type.Object(
  {
    name: Type.String(),
    description: Type.String(),
    kind: Type.String({ description: "An adapter of terminals' settings: claude, codex, grok, ..." }),
    cwd: Nullable(Type.String({ description: "The folder its agents run in; null: the role's own under serviceDir." })),
    mode: Nullable(Type.String({ description: 'A mode the agent offers; null: the one terminals gives the kind.' })),
    workspace: Nullable(
      Type.String({
        description:
          "A running hvm workspace its agents run in (their cwd is then a folder of it, /tmp when none is named); null: where terminals runs the kind's agents by itself.",
      }),
    ),
    keep: Nullable(
      Type.String({
        description:
          "The name of the one agent of this role that the server keeps running, for the operator to talk to: started when it is not there, started again when it has ended. null: the role's agents are started for a task and ended after it.",
      }),
    ),
    options: RoleOptions,
    profile: Type.String({ description: 'The profile of rights its agents are given.' }),
    instructions: Type.String({ description: "Added to its agents' system prompt." }),
    createdAt: Type.String(),
    updatedAt: Type.String(),
  },
  { examples: [roleExample] },
)

const RoleBody = Type.Object(
  {
    description: Type.String({ maxLength: 500, default: '' }),
    kind: Type.String({ minLength: 1, maxLength: 50 }),
    cwd: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 4096 }))),
    mode: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 100 }))),
    workspace: Type.Optional(Nullable(Type.String({ pattern: '^[a-z0-9]([a-z0-9-]{0,29}[a-z0-9])?$' }))),
    keep: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 100 }))),
    options: RoleOptions,
    profile: Type.String({ pattern: NAME }),
    instructions: Type.String({ maxLength: 200_000, default: '' }),
  },
  {
    additionalProperties: false,
    examples: [{ kind: 'claude', options: { model: 'haiku' }, profile: 'dreaming' }],
  },
)

const Refusal = Type.Object(
  { statusCode: Type.Integer(), code: Type.String(), error: Type.String(), message: Type.String() },
  { examples: [{ statusCode: 404, code: 'AGENTS_NOT_FOUND', error: 'Not Found', message: 'no profile "reviewer"' }] },
)
const notFound = (message: string) => ({ statusCode: 404, code: 'AGENTS_NOT_FOUND', error: 'Not Found', message })

const NameParams = Type.Object({ name: Type.String({ pattern: NAME }) }, { additionalProperties: false })
const AgentParams = Type.Object(
  { agent: Type.String({ minLength: 1, maxLength: 200 }) },
  { additionalProperties: false },
)

const AuditSchema = Type.Object(
  {
    at: Type.String(),
    agent: Type.String(),
    agentName: Nullable(Type.String()),
    profile: Nullable(Type.String()),
    tool: Type.String({ description: 'argus_endpoints, argus_call, peers_list, peer_history, peer_prompt.' }),
    target: Nullable(
      Type.String({ description: 'The route (method and path), the agent, or the module it was about.' }),
    ),
    allowed: Type.Boolean({ description: 'Its rights let it; false: refused.' }),
    status: Nullable(Type.Integer({ description: "The called route's status." })),
    detail: Nullable(Type.String()),
    ms: Type.Integer(),
  },
  {
    examples: [
      {
        at: '2026-11-28T10:05:00.000Z',
        agent: 'a1b2c3d4',
        agentName: 'billing refactor',
        profile: 'reviewer',
        tool: 'argus_call',
        target: 'GET /api/gitlab/mrs',
        allowed: true,
        status: 200,
        detail: null,
        ms: 41,
      },
    ],
  },
)

const AuditParams = Type.Object(
  {
    agent: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    tool: Type.Optional(Type.String({ minLength: 1, maxLength: 50 })),
    since: Type.Optional(Type.String({ format: 'date-time' })),
    limit: Type.Integer({ minimum: 1, maximum: 5000, default: 200 }),
  },
  { additionalProperties: false },
)

/** A role and, when there is no profile of its name yet, the rights that profile is made with. */
export interface RoleDefault extends Omit<RoleSpec, 'cwd' | 'mode' | 'workspace' | 'keep'> {
  name: string
  cwd?: string | null
  mode?: string | null
  workspace?: string | null
  keep?: string | null
  modules: Record<string, Level>
}

export interface AgentsApi {
  // An agent's profile and rights (its profile's, with its overrides), by its id.
  rightsOf(agent: string): Promise<{ profile: string | null; rights: Rights }>
  profiles(): Promise<Profile[]>
  audit(query?: { agent?: string; tool?: string; since?: string; limit?: number }): Promise<AuditEntry[]>
  // The roles: the agents the server may start itself for a task.
  roles(): Promise<Role[]>
  // Makes a role, and the profile it names, when they are not there; what the operator made or changed stays.
  keepRole(role: RoleDefault): Promise<Role>
  // Starts an agent in a role and answers a worker over it: prompt() and end(). name: what the agent is called
  // (default: the role's name and six hex digits). Rejects when there is no such role or terminals refuses the start.
  start(role: string, options?: { name?: string }): Promise<Worker>
  // The role of every agent ever started in one, by the agent's id: which conversations are the server's own.
  serviceAgents(): Promise<Map<string, string>>
}

declare module 'argus' {
  interface ArgusModules {
    agents: AgentsApi
  }
}

const agentsModule: ArgusModule<AgentsApi, Settings> = async (app, config) => {
  await prepare(app.pg)
  const { terminals } = app.modules

  const profileOf = async (id: string) => {
    const given = await assignment(app.pg, id)
    const name = given?.profile ?? null
    const found = name === null ? null : await profile(app.pg, name)
    return { name: found === null ? null : name, assigned: given !== null, overrides: given?.overrides ?? {}, found }
  }
  const rightsOf = async (id: string) => {
    const { name, found, overrides } = await profileOf(id)
    return { profile: name, rights: merge(found, overrides) }
  }
  const partyOf = async (view: { id: string; name: string }): Promise<Party> => {
    const { profile: name, rights } = await rightsOf(view.id)
    return { who: { id: view.id, name: view.name, profile: name }, rights }
  }

  // The agents of the other servers of the settings. A server's list is asked over ssh, so it is kept a moment:
  // one peers_list and the peer_history after it make one ask, not two.
  const REMOTE_LIST_MS = 15_000
  const far = config.remotes.map((remote) => ({ remote, agents: sshAgents(remote.ssh, remote.url) }))
  const listed = new Map<string, { at: number; peers: RemotePeer[] }>()
  const remote: RemotePeers | undefined =
    far.length === 0
      ? undefined
      : {
          async list() {
            const peers: RemotePeer[] = []
            const unreachable: { server: string; reason: string }[] = []
            for (const { remote: there, agents: its } of far) {
              const kept = listed.get(there.name)
              if (kept !== undefined && Date.now() - kept.at < REMOTE_LIST_MS) {
                peers.push(...kept.peers)
                continue
              }
              try {
                const found = (await its.list()).map((view) => ({
                  server: there.name,
                  view,
                  // What that server's agents let this server's agents do is the settings' to say: they have no
                  // profile here, and may themselves do nothing here.
                  party: {
                    who: { id: `${there.name}/${view.id}`, name: view.name, profile: null },
                    rights: {
                      modules: {},
                      peers: { read: [], prompt: [], readableBy: there.readableBy, promptableBy: there.promptableBy },
                      actions: {},
                    },
                  },
                }))
                listed.set(there.name, { at: Date.now(), peers: found })
                peers.push(...found)
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err)
                app.log.warn({ remote: there.name, reason }, "another server's agents could not be listed")
                unreachable.push({ server: there.name, reason })
              }
            }
            return { peers, unreachable }
          },
          conversation: async (server, id, from) => {
            const its = far.find((f) => f.remote.name === server)
            if (its === undefined) throw new Error(`no server "${server}"`)
            return its.agents.conversation(id, from)
          },
          prompt: async (server, id, words) => {
            const its = far.find((f) => f.remote.name === server)
            if (its === undefined) throw new Error(`no server "${server}"`)
            return its.agents.prompt(id, words)
          },
          servers: () => far.map((f) => f.remote.name),
          start: async (server, body) => {
            const its = far.find((f) => f.remote.name === server)
            if (its === undefined) throw new Error(`no server "${server}"`)
            listed.delete(server)
            return its.agents.start(body)
          },
          kill: async (server, id) => {
            const its = far.find((f) => f.remote.name === server)
            if (its === undefined) throw new Error(`no server "${server}"`)
            listed.delete(server)
            return its.agents.kill(id)
          },
          remove: async (server, id) => {
            const its = far.find((f) => f.remote.name === server)
            if (its === undefined) throw new Error(`no server "${server}"`)
            listed.delete(server)
            return its.agents.remove(id)
          },
        }

  const tools = gateway({
    ...(remote !== undefined && { remote }),
    inject: async ({ method, url, payload, agent }) => {
      const answer = await app.argus.inject({
        method,
        url,
        ...(payload !== undefined && { payload: JSON.stringify(payload) }),
        headers: {
          ...(payload !== undefined && { 'content-type': 'application/json' }),
          ...(agent !== undefined && { 'x-argus-agent': agent }),
        },
      })
      return { statusCode: answer.statusCode, headers: answer.headers, body: answer.body, raw: answer.rawPayload }
    },
    agents: () => terminals.agents.list(),
    conversation: async (id, from) => (await terminals.agents.get(id, from)).entries,
    party: partyOf,
    audit: async ({ party, tool, target, allowed, status, detail, ms }) => {
      try {
        await record(app.pg, {
          agent: party.who.id,
          agentName: party.who.name,
          profile: party.who.profile,
          tool,
          target,
          allowed,
          status,
          detail,
          ms,
        })
      } catch (err) {
        app.log.warn({ err, agent: party.who.id, tool }, 'an agent tool call could not be audited')
      }
    },
    ask: async (agent, title, signal) =>
      terminals.agents.ask(
        agent,
        title,
        [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
        signal,
      ),
    spawned: {
      add: (row) => spawnedAdd(app.pg, row),
      list: () => spawnedList(app.pg),
      forget: (server, agent) => spawnedForget(app.pg, server, agent),
    },
    maxResponseBytes: config.maxResponseBytes,
    historyLimit: config.historyLimit,
    promptsPerMinute: config.promptsPerMinute,
    catalogMs: config.catalogSeconds * 1000,
  })

  // Every agent created from now on is given the default profile, if there is one, at once. The agents there are
  // when the module starts, and those terminals finds again after a restart, are old ones: they keep what they have.
  const watch = onNewAgents(terminals.agents, async (id) => {
    try {
      if ((await assignment(app.pg, id)) !== null) return
      const name = await defaultProfile(app.pg)
      if (name === null) return
      await putAssignment(app.pg, id, name, {})
      app.log.info({ agent: id, profile: name }, 'a new agent was given the default profile')
    } catch (err) {
      app.log.warn({ err, agent: id }, 'a new agent could not be given the default profile')
    }
  })
  // The agents being started in a role, by the name they are started under: such an agent is given its role's
  // profile at first sight, before its instructions (the modules it reaches) are read.
  const starting = new Map<string, Role>()
  // The same tools over HTTP, for the agents whose adapter takes MCP servers only so. Without the listener (its
  // port taken) those agents have no tools; the others are served as before.
  let overHttp: McpHttp | undefined
  try {
    overHttp = await serveMcpHttp(config.mcpPort, {
      agentOf: (key) => agentOfKey(app.pg, key),
      server: (agent) => tools.server(agent),
      warn: (fields, message) => {
        app.log.warn(fields, message)
      },
    })
  } catch (err) {
    app.log.warn({ err, port: config.mcpPort }, "Argus's tools cannot be served over HTTP")
  }
  const stop = terminals.agents.serveMcp(
    Object.assign(tools.serve, {
      async instructions(agent: AgentView) {
        await watch.assigned(agent.id)
        const as = starting.get(agent.name)
        if (as !== undefined) await putAssignment(app.pg, agent.id, as.profile, {})
        return tools.instructions(agent)
      },
      async http(agent: AgentView) {
        if (overHttp === undefined) return undefined
        const key = await keyOf(app.pg, agent.id, () => crypto.randomBytes(32).toString('base64url'))
        return { url: overHttp.url, headers: { Authorization: `Bearer ${key}` } }
      },
    }),
  )
  const serviceDir =
    config.serviceDir ??
    path.join(
      process.env.XDG_STATE_HOME === undefined || process.env.XDG_STATE_HOME === ''
        ? path.join(os.homedir(), '.local', 'state')
        : process.env.XDG_STATE_HOME,
      'argus-service',
    )
  const workers = new Set<Worker>()
  // POST /api/terminals/agent.<verb>, as the operator. While the server closes Fastify answers every request 503.
  const agentCall = async (verb: string, body: Record<string, unknown>) => {
    const answer = await app.argus.inject({
      method: 'POST',
      url: `/api/terminals/agent.${verb}`,
      payload: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    })
    let parsed: unknown = null
    try {
      parsed = JSON.parse(answer.body)
    } catch {
      // not JSON: the status says it
    }
    return { status: answer.statusCode, body: parsed }
  }

  // The folder a role's agent runs in. In a workspace it is the workspace's: /tmp is there in any. Here it is the one
  // the role names, else the role's own. The role's own is made in either case, with the role's instructions in
  // AGENTS.md: an adapter that takes no system prompt from its client (pi) reads its instructions there, as it would
  // a project's. For a role that names a folder, the operator links that file to where the adapter looks (pi reads
  // the AGENTS.md of every folder above the one it runs in): the named folder's own AGENTS.md is never written.
  const placeOf = (as: Role): string => {
    if (as.workspace !== null) return as.cwd ?? '/tmp'
    return as.cwd === null ? path.join(serviceDir, as.name) : path.resolve(as.cwd)
  }
  const folderOf = async (as: Role): Promise<string> => {
    if (as.workspace !== null) return placeOf(as)
    const own = path.join(serviceDir, as.name)
    fs.mkdirSync(own, { recursive: true, mode: 0o700 })
    const given = await profile(app.pg, as.profile)
    const reach = await tools.instructionsFor(merge(given, {})).catch(() => undefined)
    const words = [as.instructions, reach ?? ''].filter((part) => part !== '').join('\n\n')
    if (words !== '') fs.writeFileSync(path.join(own, 'AGENTS.md'), `${words}\n`, { mode: 0o600 })
    return placeOf(as)
  }

  // Ends an agent and has terminals forget it, which it does only once the agent has finished.
  const endAgent = async (view: { id: string; state: string }): Promise<void> => {
    if (view.state !== 'finished') await agentCall('kill', { agent: view.id })
    for (let attempt = 0; attempt < 20; attempt++) {
      const removed = await agentCall('rm', { agent: view.id })
      if (removed.status !== 409) break
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }

  const startIn = async (name: string, options: { name?: string } = {}): Promise<Worker> => {
    const as = await role(app.pg, name)
    if (as === null) throw Object.assign(new Error(`no role "${name}"`), notFound(`no role "${name}"`))
    const cwd = await folderOf(as)
    const agentName = options.name ?? `${as.name}-${crypto.randomBytes(3).toString('hex')}`
    if (starting.has(agentName)) throw new Error(`an agent named "${agentName}" is being started already`)
    starting.set(agentName, as)
    let worker: Worker
    try {
      worker = await startWorker(
        {
          call: agentCall,
          get: (id, from) => terminals.agents.get(id, from),
          subscribe: (listener) => terminals.agents.subscribe(listener),
          warn: (fields, message) => {
            app.log.warn(fields, message)
          },
        },
        {
          kind: as.kind,
          cwd,
          name: agentName,
          mode: as.mode ?? undefined,
          workspace: as.workspace ?? undefined,
          options: as.options,
          instructions: as.instructions,
        },
      )
    } finally {
      starting.delete(agentName)
    }
    // Again, for an agent whose adapter takes no tools (its instructions were never asked for).
    await putAssignment(app.pg, worker.id, as.profile, {})
    await serviceStarted(app.pg, worker.id, as.name)
    app.log.info({ agent: worker.id, role: as.name }, 'a service agent was started')
    workers.add(worker)
    return {
      id: worker.id,
      terminal: worker.terminal,
      prompt: (text, promptOptions) => worker.prompt(text, promptOptions),
      async end() {
        workers.delete(worker)
        await worker.end()
        await gone(worker.id)
      },
    }
  }

  // A service agent that is no more: its rights go with it; that it was one stays known (agents.service).
  const gone = async (id: string) => {
    await deleteAssignment(app.pg, id).catch(() => false)
    await serviceEnded(app.pg, id).catch((err: unknown) => {
      app.log.warn({ err, agent: id }, "a service agent's end could not be recorded")
    })
  }

  // Service agents a server before this one left behind (it crashed, or its stop could not end them): nobody waits
  // for them any more, so they are ended and forgotten once terminals has found its agents again.
  let sweeping = true
  const sweep = async () => {
    await terminals.agents.found()
    const service = await serviceAgents(app.pg)
    for (const view of terminals.agents.list()) {
      if (!sweeping) return
      if (!service.has(view.id) || [...workers].some((w) => w.id === view.id)) continue
      await endAgent(view)
      await gone(view.id)
      app.log.info({ agent: view.id, role: service.get(view.id) }, 'a service agent left behind was ended')
    }
  }
  sweep().catch((err: unknown) => {
    app.log.warn({ err }, 'the service agents left behind could not be ended')
  })

  // The roles with an agent to keep (keep: its name): one such agent is there at all times, for the operator to
  // talk to. Started when there is none, started again (its session loaded) when it has ended. It is an agent like
  // any other: its conversation is kept, its permissions are the operator's to answer.
  const tendOne = async (as: Role, name: string): Promise<void> => {
    const known = await keptFor(app.pg, as.name)
    let kept = known === null ? undefined : terminals.agents.list().find((a) => a.id === known)
    if (kept !== undefined && kept.cwd !== placeOf(as)) {
      // The role was given another folder: an agent stays in the one it started in, so a new one takes its place.
      // Its conversation stays in the journal.
      await endAgent(kept)
      app.log.info(
        { agent: kept.id, role: as.name },
        'the agent kept for a role was ended: the role has another folder',
      )
      kept = undefined
    }
    if (kept !== undefined && kept.state !== 'finished') return
    // The role's folder, and its instructions as the role has them now: what the agent reads when its session is
    // opened or loaded.
    const cwd = await folderOf(as)
    if (kept !== undefined) {
      const resumed = await agentCall('resume', { agent: kept.id })
      if (resumed.status === 200) {
        app.log.info({ agent: kept.id, role: as.name }, 'the agent kept for a role was started again')
        return
      }
      // It cannot be had back: a new one takes its place. Its conversation stays in the journal.
      app.log.warn({ agent: kept.id, role: as.name, status: resumed.status }, 'the kept agent could not be resumed')
      await agentCall('rm', { agent: kept.id })
    }
    if (starting.has(name)) return
    starting.set(name, as)
    try {
      const started = await agentCall('start', {
        kind: as.kind,
        cwd,
        name,
        ...(as.mode !== null && { mode: as.mode }),
        ...(as.workspace !== null && { workspace: as.workspace }),
        ...(Object.keys(as.options).length > 0 && { options: as.options }),
        ...(as.instructions !== '' && { instructions: as.instructions }),
      })
      const body = started.body
      const view =
        typeof body === 'object' && body !== null && 'agent' in body && typeof body.agent === 'object'
          ? body.agent
          : null
      const id = view !== null && 'id' in view && typeof view.id === 'string' ? view.id : undefined
      if (started.status !== 200 || id === undefined) {
        app.log.warn({ role: as.name, status: started.status, body }, 'the agent to keep for a role could not start')
        return
      }
      await putAssignment(app.pg, id, as.profile, {})
      await setKept(app.pg, as.name, id)
      app.log.info({ agent: id, role: as.name, name }, 'the agent kept for a role was started')
    } finally {
      starting.delete(name)
    }
  }
  let tending: Promise<void> | undefined
  const tend = (): Promise<void> => {
    tending ??= (async () => {
      await terminals.agents.found()
      for (const as of await roles(app.pg)) if (as.keep !== null && sweeping) await tendOne(as, as.keep)
    })()
      .catch((err: unknown) => {
        app.log.warn({ err }, 'the kept agents could not be looked after')
      })
      .finally(() => {
        tending = undefined
      })
    return tending
  }
  let tendTimer: NodeJS.Timeout | undefined
  if (config.tend) {
    tendTimer = setInterval(() => void tend(), 60_000)
    tendTimer.unref()
    void tend()
  }

  app.addHook('onClose', async () => {
    sweeping = false
    // A service agent left at work would go on with nobody to take its answer. Its program is ended through
    // herdr-core itself: the server's own routes answer 503 from the moment it closes. terminals still lists it as
    // finished; the next start forgets it (sweep).
    for (const worker of workers) {
      try {
        await terminals.call('terminal.kill', { terminal: worker.terminal })
      } catch (err) {
        app.log.warn({ err, agent: worker.id }, 'a service agent could not be ended')
      }
      await gone(worker.id)
    }
    workers.clear()
    clearInterval(tendTimer)
    await tending
    await overHttp?.close()
    stop()
    await watch.stop()
    await tools.close()
  })

  // GET /api/agents/profiles
  app.get(
    '/profiles',
    {
      schema: {
        description: 'The profiles of rights agents can be given, by name.',
        response: {
          200: Type.Object({ profiles: Type.Array(ProfileSchema) }, { examples: [{ profiles: [profileExample] }] }),
        },
      },
    },
    () => profiles(app.pg).then((found) => ({ profiles: found })),
  )

  // PUT /api/agents/profiles/:name
  app.put(
    '/profiles/:name',
    {
      schema: {
        description:
          'Makes or replaces a profile: a level on each module, and its rights towards other agents. Every agent of that profile has the new rights at its next tool call.',
        params: NameParams,
        body: ProfileBody,
        response: { 200: ProfileSchema },
      },
    },
    (request) =>
      putProfile(app.pg, request.params.name, request.body.description, {
        modules: request.body.modules,
        peers: request.body.peers ?? { read: [], prompt: [], readableBy: [], promptableBy: [] },
        actions: request.body.actions ?? {},
      }),
  )

  // PUT /api/agents/default
  app.put(
    '/default',
    {
      schema: {
        description:
          'Sets the default profile: every agent created from now on is given it at once (the agents there already keep theirs). null: none, so a new agent has no rights until it is given a profile.',
        body: Type.Object(
          { profile: Nullable(Type.String({ pattern: NAME })) },
          { additionalProperties: false, examples: [{ profile: 'reader' }, { profile: null }] },
        ),
        response: {
          200: Type.Object({ profile: Nullable(Type.String()) }, { examples: [{ profile: 'reader' }] }),
          404: Refusal,
        },
      },
    },
    async (request, reply) => {
      if (!(await setDefault(app.pg, request.body.profile)))
        return reply.code(404).send(notFound(`no profile "${String(request.body.profile)}"`))
      return reply.send({ profile: request.body.profile })
    },
  )

  // DELETE /api/agents/profiles/:name
  app.delete(
    '/profiles/:name',
    {
      schema: {
        description: 'Deletes a profile. The agents given it then have no rights until they are given another.',
        params: NameParams,
        response: { 204: Type.Null({ description: 'Deleted.', examples: [null] }), 404: Refusal },
      },
    },
    async (request, reply) => {
      if (!(await deleteProfile(app.pg, request.params.name)))
        return reply.code(404).send(notFound(`no profile "${request.params.name}"`))
      return reply.code(204).send(null)
    },
  )

  // GET /api/agents/agents
  app.get(
    '/agents',
    {
      schema: {
        description:
          "Every agent terminals runs, and every agent given a profile, with its profile, whether it was given one of its own, its overrides, and whether its adapter can take Argus's tools (mcp).",
        response: {
          200: Type.Object(
            { agents: Type.Array(AgentRow) },
            {
              examples: [
                {
                  agents: [
                    {
                      id: 'a1b2c3d4',
                      name: 'billing refactor',
                      state: 'live',
                      mcp: true,
                      profile: 'reviewer',
                      assigned: true,
                      overrides: {},
                      role: null,
                    },
                  ],
                },
              ],
            },
          ),
        },
      },
    },
    async () => {
      const live = terminals.agents.list()
      const given = await assignments(app.pg)
      const service = await serviceAgents(app.pg)
      const rows = []
      for (const view of live) {
        const { name, assigned, overrides } = await profileOf(view.id)
        rows.push({
          id: view.id,
          name: view.name,
          state: view.state,
          mcp: view.mcp,
          profile: name,
          assigned,
          overrides,
          role: service.get(view.id) ?? null,
        })
      }
      for (const a of given) {
        if (live.some((v) => v.id === a.agent)) continue
        rows.push({
          id: a.agent,
          name: null,
          state: 'gone',
          mcp: false,
          profile: a.profile,
          assigned: true,
          overrides: a.overrides,
          role: service.get(a.agent) ?? null,
        })
      }
      return { agents: rows }
    },
  )

  // PUT /api/agents/agents/:agent
  app.put(
    '/agents/:agent',
    {
      schema: {
        description:
          "Gives an agent (by its id) a profile, and its own overrides of it. It has the new rights at its next tool call; Argus's tools reach it from a session opened while this module runs.",
        params: AgentParams,
        body: AssignmentBody,
        response: {
          200: Type.Object(
            { agent: Type.String(), profile: Type.String(), overrides: OverridesSchema, updatedAt: Type.String() },
            {
              examples: [
                { agent: 'a1b2c3d4', profile: 'reviewer', overrides: {}, updatedAt: '2026-11-28T10:01:00.000Z' },
              ],
            },
          ),
          404: Refusal,
        },
      },
    },
    async (request, reply) => {
      if ((await profile(app.pg, request.body.profile)) === null)
        return reply.code(404).send(notFound(`no profile "${request.body.profile}"`))
      return putAssignment(app.pg, request.params.agent, request.body.profile, request.body.overrides ?? {})
    },
  )

  // DELETE /api/agents/agents/:agent
  app.delete(
    '/agents/:agent',
    {
      schema: {
        description: "Takes an agent's profile away: it has no rights until it is given another.",
        params: AgentParams,
        response: { 204: Type.Null({ description: 'Taken away.', examples: [null] }), 404: Refusal },
      },
    },
    async (request, reply) => {
      if (!(await deleteAssignment(app.pg, request.params.agent)))
        return reply.code(404).send(notFound(`agent "${request.params.agent}" has no profile of its own`))
      return reply.code(204).send(null)
    },
  )

  // What an agent may do now, for GET /agents/:agent/rights.
  const rightsView = async (agentId: string) => {
    const id = agentId
    const view = terminals.agents.list().find((a) => a.id === id)
    const me = await partyOf({ id, name: view?.name ?? id })
    const routes = (await tools.reachable(me.rights)).map((r) => ({
      method: r.method,
      path: r.url,
      agent: r.agent,
      description: r.description,
    }))
    const canRead: string[] = []
    const canPrompt: string[] = []
    for (const other of terminals.agents.list()) {
      const party = await partyOf(other)
      if (mayRead(me, party)) canRead.push(other.id)
      if (mayPrompt(me, party)) canPrompt.push(other.id)
    }
    if (remote !== undefined)
      for (const peer of (await remote.list()).peers) {
        if (mayRead(me, peer.party)) canRead.push(peer.party.who.id)
        if (mayPrompt(me, peer.party)) canPrompt.push(peer.party.who.id)
      }
    return { agent: id, profile: me.who.profile, ...me.rights, routes, canRead, canPrompt }
  }

  // GET /api/agents/agents/:agent/rights
  app.get(
    '/agents/:agent/rights',
    {
      schema: {
        description:
          'What an agent may do now: its profile, its rights (with its overrides), every route it may call, and the agents it may read and prompt (both sides agreeing).',
        params: AgentParams,
        response: {
          200: Type.Object(
            {
              agent: Type.String(),
              profile: Nullable(Type.String()),
              modules: ModulesSchema,
              peers: PeersSchema,
              actions: ActionsSchema,
              routes: Type.Array(
                Type.Object({
                  method: Type.String(),
                  path: Type.String(),
                  agent: Type.String(),
                  description: Type.String(),
                }),
              ),
              canRead: Type.Array(Type.String({ description: 'Agent ids.' })),
              canPrompt: Type.Array(Type.String()),
            },
            {
              examples: [
                {
                  agent: 'a1b2c3d4',
                  profile: 'reviewer',
                  modules: { gitlab: 'read' },
                  peers: { read: ['profile:builder'], prompt: [], readableBy: [], promptableBy: [] },
                  actions: {},
                  routes: [
                    { method: 'GET', path: '/api/gitlab/mrs', agent: 'read', description: 'The merge requests...' },
                  ],
                  canRead: ['e5f6a7b8'],
                  canPrompt: [],
                },
              ],
            },
          ),
        },
      },
    },
    (request) => rightsView(request.params.agent),
  )

  // GET /api/agents/audit
  app.get(
    '/audit',
    {
      schema: {
        description:
          "Every tool call agents made, newest first: which agent, which tool, on what, whether its rights let it, and the called route's status.",
        querystring: AuditParams,
        response: {
          200: Type.Object(
            { entries: Type.Array(AuditSchema) },
            {
              examples: [
                {
                  entries: [
                    {
                      at: '2026-11-28T10:05:00.000Z',
                      agent: 'a1b2c3d4',
                      agentName: 'billing refactor',
                      profile: 'reviewer',
                      tool: 'argus_call',
                      target: 'GET /api/gitlab/mrs',
                      allowed: true,
                      status: 200,
                      detail: null,
                      ms: 41,
                    },
                  ],
                },
              ],
            },
          ),
        },
      },
    },
    (request) => audit(app.pg, request.query).then((entries) => ({ entries })),
  )

  // GET /api/agents/roles
  app.get(
    '/roles',
    {
      schema: {
        description:
          'The roles: the agents the server may start itself for a task of a module (digesting the journal into the memory, say), each with its kind, its settings (the model), its profile of rights and its instructions.',
        response: { 200: Type.Object({ roles: Type.Array(RoleSchema) }, { examples: [{ roles: [roleExample] }] }) },
      },
    },
    () => roles(app.pg).then((found) => ({ roles: found })),
  )

  // GET /api/agents/roles/:name
  app.get(
    '/roles/:name',
    {
      schema: {
        description: 'One role, as GET /roles lists it.',
        params: NameParams,
        response: { 200: RoleSchema, 404: Refusal },
      },
    },
    async (request, reply) => {
      const found = await role(app.pg, request.params.name)
      return found ?? reply.code(404).send(notFound(`no role "${request.params.name}"`))
    },
  )

  // PUT /api/agents/roles/:name
  app.put(
    '/roles/:name',
    {
      schema: {
        description:
          'Makes or replaces a role: which kind of agent is started in it, with which settings (options: the model, the effort), which profile of rights and which instructions. The next agent started in the role has them.',
        params: NameParams,
        body: RoleBody,
        response: { 200: RoleSchema, 404: Refusal },
      },
    },
    async (request, reply) => {
      if ((await profile(app.pg, request.body.profile)) === null)
        return reply.code(404).send(notFound(`no profile "${request.body.profile}"`))
      const saved = await putRole(app.pg, request.params.name, {
        description: request.body.description,
        kind: request.body.kind,
        cwd: request.body.cwd ?? null,
        mode: request.body.mode ?? null,
        workspace: request.body.workspace ?? null,
        keep: request.body.keep ?? null,
        options: request.body.options,
        profile: request.body.profile,
        instructions: request.body.instructions,
      })
      // The role's own folder carries its instructions (AGENTS.md): what its next agent, or its kept one when it
      // is next started, reads.
      if (config.tend) await folderOf(saved)
      return saved
    },
  )

  // DELETE /api/agents/roles/:name
  app.delete(
    '/roles/:name',
    {
      schema: {
        description:
          'Deletes a role. A module that starts agents in it makes it again, as it first was, at its next start.',
        params: NameParams,
        response: { 204: Type.Null({ description: 'Deleted.', examples: [null] }), 404: Refusal },
      },
    },
    async (request, reply) => {
      if (!(await deleteRole(app.pg, request.params.name)))
        return reply.code(404).send(notFound(`no role "${request.params.name}"`))
      return reply.code(204).send(null)
    },
  )

  return {
    roles: () => roles(app.pg),
    async keepRole({ name, modules, cwd, mode, workspace, keep, ...spec }) {
      await keepProfile(app.pg, spec.profile, spec.description, {
        modules,
        peers: { read: [], prompt: [], readableBy: [], promptableBy: [] },
        actions: {},
      })
      return putRole(
        app.pg,
        name,
        { ...spec, cwd: cwd ?? null, mode: mode ?? null, workspace: workspace ?? null, keep: keep ?? null },
        true,
      )
    },
    start: startIn,
    serviceAgents: () => serviceAgents(app.pg),
    rightsOf,
    profiles: () => profiles(app.pg),
    audit: (query = {}) => audit(app.pg, { ...query, limit: Math.min(query.limit ?? 200, 5000) }),
  }
}

export default agentsModule
