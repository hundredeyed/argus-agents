// The tools Argus gives AI agents over MCP-over-ACP: the routes they may call (schema.agent, checked against the
// caller's level on the module), and other agents' conversations and prompts (checked against both sides' rights).
// Who calls is the ACP connection the request came on (terminals tells), never something the request says.

import { fromMcpServer } from '@agentclientprotocol/sdk/experimental/mcp-server'
import type { McpServerAdapter } from '@agentclientprotocol/sdk/experimental/mcp-server'
import { McpServer } from '@modelcontextprotocol/server'
import type { ServerContext } from '@modelcontextprotocol/server'
import * as z from 'zod/v4'

import type { AgentView, Entry, McpCall } from '../terminals/index.ts'
import { decide, levelOf, matchPath, mayPrompt, mayRead, reaches } from './rights.ts'
import type { Mark, Party, Rights } from './rights.ts'

const PROTOCOL = '2026-07-28'
const META_VERSION = 'io.modelcontextprotocol/protocolVersion'
const META_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities'
const META_CLIENT = 'io.modelcontextprotocol/clientInfo'
// MCP's and ACP's own name for the metadata of a message.
const META = '_meta'

type Json = Record<string, unknown>
const isJson = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
// As much of an agent as terminals answers a start with that is checked.
const isAgentView = (value: unknown): value is AgentView =>
  isJson(value) && typeof value.id === 'string' && typeof value.name === 'string' && typeof value.kind === 'string'

/** A route an agent may be given: one marked schema.agent, as /core/skill lists it. */
export interface Marked {
  module: string
  method: string
  url: string
  description: string
  agent: Mark
  schema: Json
}

/** One answer of a route called from inside the server. */
export interface Answer {
  statusCode: number
  headers: Record<string, unknown>
  body: string
  // The answer's bytes, for one that is not text: a picture is passed on to the agent as a picture.
  raw?: Buffer
}

/** An agent of another server, with what that server's entry in the settings lets this server's agents do. */
export interface RemotePeer {
  server: string
  view: AgentView
  party: Party
}

/** The agents of the other servers this one reaches. */
export interface RemotePeers {
  // Every reachable server's agents, and the servers that could not be asked, with why.
  list(): Promise<{ peers: RemotePeer[]; unreachable: { server: string; reason: string }[] }>
  conversation(server: string, id: string, from: number): Promise<Entry[]>
  prompt(server: string, id: string, text: string): Promise<{ status: number; message: string | null }>
  // The names of the servers the settings name.
  servers(): string[]
  start(
    server: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; agent: AgentView | null; message: string | null }>
  kill(server: string, id: string): Promise<{ status: number; message: string | null }>
  remove(server: string, id: string): Promise<{ status: number; message: string | null }>
}

/** An agent an agent started (peer_start): on which server ('' is this one), by whom, under which name. */
export interface SpawnedAgent {
  server: string
  agent: string
  byId: string
  byName: string
  byProfile: string | null
  name: string
}

export interface GatewayDeps {
  // Other servers' agents, when the settings name any.
  remote?: RemotePeers
  // Calls a route as the operator (app.argus.inject). `agent` is the id of the agent a module's route is called
  // for: the route is told of it, in the header x-argus-agent, and may answer an agent less than the operator.
  inject(options: { method: string; url: string; payload?: unknown; agent?: string }): Promise<Answer>
  // The agents there are now.
  agents(): AgentView[]
  // An agent's conversation from entry `from` on.
  conversation(id: string, from: number): Promise<Entry[]>
  // An agent with its profile and its rights (its profile's, with its overrides).
  party(agent: AgentView): Promise<Party>
  // Asks the operator, on the calling agent's behalf, whether it may do what `title` says (a permission in the
  // agent's pending list, which Nuit shows): resolves with the chosen option, undefined when none was chosen.
  ask(agent: string, title: string, signal: AbortSignal): Promise<string | undefined>
  // The agents agents started, so that each may stop only its own.
  spawned: {
    add(row: SpawnedAgent): Promise<void>
    list(): Promise<SpawnedAgent[]>
    forget(server: string, agent: string): Promise<void>
  }
  // How long the operator is waited for when an action asks (default 270 s: an ACP request is given 300 s).
  approvalMs?: number
  // Keeps one tool call in the audit; its failure is the caller's to log.
  audit(entry: {
    party: Party
    tool: string
    target: string | null
    allowed: boolean
    status: number | null
    detail: string | null
    ms: number
  }): Promise<void>
  maxResponseBytes: number
  historyLimit: number
  promptsPerMinute: number
  catalogMs: number
  now?: () => number
}

// What a tool answers: text (and, for a route that answered a picture, the picture), and whether it is an error (a
// refusal, or a route that answered 4xx or 5xx).
interface ToolResult {
  [key: string]: unknown
  content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]
  isError?: boolean
}

// The kinds of picture an agent is shown, and the most bytes of one: base64 makes it a third longer, and a model
// takes a picture of a few MB at the most.
const PICTURES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
const MOST_PICTURE_BYTES = 3 * 1024 * 1024

const text = (value: unknown): ToolResult => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
})
const refused = (why: string): ToolResult => ({ ...text(`refused: ${why}`), isError: true })

// What a conversation entry says, short: the words, a tool call's title and state, a turn's end.
function summary(entry: Entry, index: number): Json | null {
  switch (entry.kind) {
    case 'user':
    case 'agent':
    case 'thought':
      return {
        index,
        kind: entry.kind,
        text: entry.text,
        ...('parent' in entry && entry.parent !== undefined && { subagent: true }),
      }
    case 'tool':
      return { index, kind: 'tool', title: entry.title, status: entry.status }
    case 'turn':
      return { index, kind: 'turn', stopReason: entry.stopReason }
    default:
      return null
  }
}

// Runs `work` while telling the client, every 15 s, that the call goes on (MCP progress, when the client asked for
// it by a progressToken): a client's own time limit (pi's is 60 s) is then counted from the last word.
async function beating<T>(ctx: ServerContext, message: string, work: () => Promise<T>): Promise<T> {
  // oxlint-disable-next-line no-underscore-dangle -- MCP's own name for a request's metadata
  const token = ctx.mcpReq._meta?.progressToken
  let beat = 0
  const timer =
    token === undefined
      ? undefined
      : setInterval(() => {
          beat += 1
          ctx.mcpReq
            .notify({ method: 'notifications/progress', params: { progressToken: token, progress: beat, message } })
            .catch(() => undefined)
        }, 15_000)
  try {
    return await work()
  } finally {
    clearInterval(timer)
  }
}

// Whether an agent was started by the caller (peer_start): by its id, or by its name and profile (a kept agent,
// such as the operator's assistant, is started anew under the same name and profile, with a new id).
const ownedBy = (row: SpawnedAgent, party: Party): boolean =>
  row.byId === party.who.id ||
  (party.who.profile !== null && row.byName === party.who.name && row.byProfile === party.who.profile)

export interface Gateway {
  // Serves one MCP request of an agent (the handler terminals calls).
  serve: (call: McpCall) => Promise<Json>
  // The routes an agent may call now, by its rights.
  reachable(rights: Rights): Promise<Marked[]>
  instructions(agent: AgentView): Promise<string | undefined>
  // The same, for rights not yet an agent's: what an agent given them would be told.
  instructionsFor(rights: Rights): Promise<string | undefined>
  // The MCP server of one calling agent, for a transport other than its ACP connection (HTTP).
  server(agent: string): McpServer
  close(): Promise<void>
}

export function gateway(deps: GatewayDeps): Gateway {
  const now = deps.now ?? Date.now

  // The marked routes of every running module, from /core/status and /core/skill/<module>, kept for catalogMs.
  // With them, what each of those modules says it is (its description), for the instructions.
  let cached: { at: number; routes: Marked[]; about: Map<string, string> } | undefined
  const read = async (): Promise<{ routes: Marked[]; about: Map<string, string> }> => {
    if (cached !== undefined && now() - cached.at < deps.catalogMs) return cached
    const status = await deps.inject({ method: 'GET', url: '/core/status' })
    const listed: unknown = JSON.parse(status.body)
    const modules = isJson(listed) && Array.isArray(listed.modules) ? listed.modules.filter(isJson) : []
    const routes: Marked[] = []
    const about = new Map<string, string>()
    for (const module of modules) {
      const name = str(module.name)
      if (name === undefined || module.state !== 'running') continue
      const skill = await deps.inject({ method: 'GET', url: `/core/skill/${encodeURIComponent(name)}` })
      const parsed: unknown = JSON.parse(skill.body)
      const endpoints = isJson(parsed) && Array.isArray(parsed.endpoints) ? parsed.endpoints.filter(isJson) : []
      about.set(name, (isJson(parsed) ? str(parsed.description) : undefined) ?? '')
      for (const e of endpoints) {
        const agent = e.agent
        if ((agent !== 'read' && agent !== 'write') || e.websocket === true) continue
        routes.push({
          module: name,
          method: str(e.method) ?? 'GET',
          url: str(e.url) ?? '',
          description: str(e.description) ?? '',
          agent,
          schema: isJson(e.schema) ? e.schema : {},
        })
      }
    }
    cached = { at: now(), routes, about }
    return cached
  }
  const catalog = async (): Promise<Marked[]> => (await read()).routes

  // What an agent can reach, a line per module, for the system prompt of its session: without it an agent asked about
  // the operator's money or tasks looks in its other connectors and in files, and never here.
  const reach = async (agent: AgentView): Promise<string | undefined> => reachFor((await deps.party(agent)).rights)
  const reachFor = async (rights: Rights): Promise<string | undefined> => {
    const { about } = await read()
    const modules = [...new Set((await reachable(rights)).map((route) => route.module))]
    if (modules.length === 0) return undefined
    const lines = modules.map((name) => {
      const says = about.get(name) ?? ''
      return `- ${name} (${levelOf(rights, name) === 'write' ? 'read and write' : 'read only'})${says === '' ? '' : `: ${says}`}`
    })
    return [
      "You are connected to Argus, the operator's own server, through the tools of the MCP server `argus` (argus_endpoints, argus_call; load them through tool search if they are not loaded). It holds the operator's own data:",
      ...lines,
      'When a request touches any of these, look here first, before other connectors, the web or local files: call argus_endpoints with the module to see its routes, then argus_call.',
    ].join('\n')
  }

  const reachable = async (rights: Rights) =>
    (await catalog()).filter((route) => reaches(levelOf(rights, route.module), route.agent))

  // The prompts each agent sent in the last minute, against promptsPerMinute.
  const sent = new Map<string, number[]>()
  const allowPrompt = (id: string): boolean => {
    const recent = (sent.get(id) ?? []).filter((at) => now() - at < 60_000)
    if (recent.length >= deps.promptsPerMinute) {
      sent.set(id, recent)
      return false
    }
    recent.push(now())
    sent.set(id, recent)
    return true
  }

  // Another agent, named by its id or its exact name (one only).
  const find = (ref: string): AgentView | string => {
    const all = deps.agents()
    const byId = all.find((a) => a.id === ref)
    if (byId !== undefined) return byId
    const named = all.filter((a) => a.name === ref)
    if (named.length === 1 && named[0] !== undefined) return named[0]
    return named.length === 0 ? `no agent "${ref}"` : `more than one agent is named "${ref}": use its id`
  }

  // An agent of another server, named `<server>/<id or exact name>`; undefined: the ref is not of that form.
  const findRemote = async (ref: string): Promise<RemotePeer | string | undefined> => {
    const slash = ref.indexOf('/')
    if (deps.remote === undefined || slash <= 0) return undefined
    const server = ref.slice(0, slash)
    const rest = ref.slice(slash + 1)
    const { peers, unreachable } = await deps.remote.list()
    const down = unreachable.find((u) => u.server === server)
    if (down !== undefined) return `the server "${server}" cannot be reached: ${down.reason}`
    const there = peers.filter((peer) => peer.server === server)
    if (there.length === 0) return undefined
    const byId = there.find((peer) => peer.view.id === rest)
    if (byId !== undefined) return byId
    const named = there.filter((peer) => peer.view.name === rest)
    if (named.length === 1 && named[0] !== undefined) return named[0]
    return named.length === 0
      ? `no agent "${rest}" on ${server}`
      : `more than one agent on ${server} is named "${rest}": use its id`
  }

  // The MCP server of one calling agent: its tools close over who it is.
  const serverFor = (callerId: string) => {
    const me = async (): Promise<Party> => {
      const view = deps.agents().find((a) => a.id === callerId)
      if (view === undefined) throw new Error('the calling agent is gone')
      return deps.party(view)
    }
    const audited = async (
      tool: string,
      target: string | null,
      run: (
        party: Party,
      ) => Promise<{ result: ToolResult; allowed: boolean; status?: number | null; detail?: string | null }>,
    ): Promise<ToolResult> => {
      const started = now()
      const party = await me()
      const { result, allowed, status = null, detail = null } = await run(party)
      await deps.audit({ party, tool, target, allowed, status, detail, ms: now() - started }).catch(() => undefined)
      return result
    }

    // Whether the caller's rights let it do an action (keys narrowest first, see ACTIONS in rights.ts): allowed,
    // refused, or asked of the operator first, as a permission in the caller's own pending list, which Nuit shows.
    const permit = async (
      party: Party,
      keys: string[],
      title: string,
      ctx: ServerContext,
    ): Promise<{ ok: true; detail: string | null } | { ok: false; why: string }> => {
      const decision = decide(party.rights, keys)
      if (decision === 'allow') return { ok: true, detail: null }
      if (decision === 'deny') return { ok: false, why: `your profile does not allow ${keys.at(-1) ?? 'it'}` }
      const limit = deps.approvalMs ?? 270_000
      const waited = AbortSignal.timeout(limit)
      const chosen = await beating(ctx, 'waiting for the operator', () =>
        deps.ask(callerId, title, AbortSignal.any([ctx.mcpReq.signal, waited])),
      )
      if (chosen === 'allow') return { ok: true, detail: 'the operator allowed it' }
      if (waited.aborted)
        return {
          ok: false,
          why: `the operator did not answer within ${String(Math.round(limit / 1000))} s; ask again when they are there`,
        }
      return { ok: false, why: 'the operator declined' }
    }

    const server = new McpServer({ name: 'argus', version: '0.1.0' })

    server.registerTool(
      'argus_endpoints',
      {
        description:
          "The routes of Argus, the operator's own server, that you may call with argus_call, by your profile: the operator's own data and tools (money, tasks, statistics and whatever else its modules hold). Look here first when asked about any of it. For each route: method, path, what each does, whether it reads or writes, and its request schema. Without module, every module's.",
        inputSchema: z.object({ module: z.string().max(100).optional() }),
      },
      async ({ module }) =>
        audited('argus_endpoints', module ?? null, async (party) => {
          const routes = (await reachable(party.rights)).filter((r) => module === undefined || r.module === module)
          const listed = routes.map((r) => ({
            method: r.method,
            path: r.url,
            does: r.description,
            agent: r.agent,
            ...(isJson(r.schema) && {
              request: Object.fromEntries(
                Object.entries(r.schema).filter(([part]) => ['params', 'querystring', 'body'].includes(part)),
              ),
            }),
          }))
          return {
            result: text(listed.length === 0 ? 'No Argus route is open to you.' : listed),
            allowed: true,
            detail: `${String(listed.length)} routes`,
          }
        }),
    )

    server.registerTool(
      'argus_call',
      {
        description:
          'Calls one Argus route that argus_endpoints lists for you, and answers its status and body. Path is the full path, such as /api/notes/ or /api/workspaces/ws/dev; query values go in query; the JSON body in body.',
        inputSchema: z.object({
          method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
          path: z.string().min(1).max(2000),
          query: z.record(z.string(), z.string().max(2000)).optional(),
          body: z.unknown().optional(),
        }),
      },
      async ({ method, path, query, body }, ctx) =>
        audited('argus_call', `${method} ${path}`, async (party) => {
          const [plain = path] = path.split('?')
          const module = plain.split('/')[2] ?? ''
          if (!plain.startsWith('/api/') || module === '')
            return { result: refused('the path is not a module route (/api/<module>/...)'), allowed: false }
          const route = (await catalog()).find(
            (r) => r.module === module && r.method === method && matchPath(r.url, plain),
          )
          if (route === undefined)
            return { result: refused(`${method} ${plain} is not open to agents`), allowed: false }
          const level = levelOf(party.rights, module)
          if (!reaches(level, route.agent))
            return {
              result: refused(`it needs ${route.agent} on ${module}, and your profile gives ${level}`),
              allowed: false,
            }
          const gate = await permit(
            party,
            [
              `argus_call:${method} ${route.url}`,
              `argus_call:${module}:${route.agent}`,
              `argus_call:${module}`,
              'argus_call',
            ],
            `${party.who.name} asks to call ${method} ${plain}`,
            ctx,
          )
          if (!gate.ok) return { result: refused(gate.why), allowed: false, detail: gate.why }
          const search = query === undefined ? '' : new URLSearchParams(query).toString()
          const url = search === '' ? path : `${path}${path.includes('?') ? '&' : '?'}${search}`
          const answer = await deps.inject({
            method,
            url,
            agent: party.who.id,
            ...(body !== undefined && { payload: body }),
          })
          const type = str(answer.headers['content-type']) ?? ''
          let shown: unknown = answer.body
          if (type.startsWith('application/json')) {
            try {
              shown = JSON.parse(answer.body) as unknown
            } catch {
              shown = answer.body
            }
          } else if (!type.startsWith('text/') && type !== '') {
            // A picture a route answered (a receipt's photo, a screenshot) goes to the agent as one, to look at.
            const mimeType = type.split(';')[0]?.trim() ?? type
            const picture =
              answer.statusCode < 300 && PICTURES.has(mimeType) && answer.raw !== undefined ? answer.raw : undefined
            if (picture !== undefined && picture.length <= MOST_PICTURE_BYTES) {
              return {
                result: {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        status: answer.statusCode,
                        body: `(${mimeType}, ${String(picture.length)} bytes: the picture follows)`,
                      }),
                    },
                    { type: 'image', data: picture.toString('base64'), mimeType },
                  ],
                },
                allowed: true,
                status: answer.statusCode,
              }
            }
            const size = answer.raw?.length ?? answer.body.length
            shown = `(${type}, ${String(size)} bytes, ${picture === undefined ? 'not shown' : 'too large to show'})`
          }
          let out = JSON.stringify({ status: answer.statusCode, body: shown }, null, 2)
          if (out.length > deps.maxResponseBytes)
            out = `${out.slice(0, deps.maxResponseBytes)}\n… cut at ${String(deps.maxResponseBytes)} characters`
          return {
            result: { ...text(out), ...(answer.statusCode >= 400 && { isError: true }) },
            allowed: true,
            status: answer.statusCode,
            detail: gate.detail,
          }
        }),
    )

    server.registerTool(
      'peers_list',
      {
        description:
          'The other agents you may read (peer_history) or prompt (peer_prompt), as their rights and yours allow: id, name, state, whether busy. An agent of another server has that server in `server` and an id of the form <server>/<id>: name it so in the other two tools.',
        inputSchema: z.object({}),
      },
      async () =>
        audited('peers_list', null, async (party) => {
          const mine = new Set(
            (await deps.spawned.list()).filter((row) => ownedBy(row, party)).map((r) => `${r.server}/${r.agent}`),
          )
          const visible: Json[] = []
          for (const view of deps.agents()) {
            if (view.id === callerId) continue
            const other = await deps.party(view)
            const canRead = mayRead(party, other)
            const canPrompt = mayPrompt(party, other)
            const own = mine.has(`/${view.id}`)
            if (!canRead && !canPrompt && !own) continue
            visible.push({
              id: view.id,
              name: view.name,
              kind: view.kind,
              state: view.state,
              busy: view.busy,
              canRead,
              canPrompt,
              ...(own && { startedByYou: true }),
            })
          }
          // The agents of other servers, named <server>/<id> everywhere.
          if (deps.remote !== undefined) {
            const { peers, unreachable } = await deps.remote.list()
            for (const peer of peers) {
              const canRead = mayRead(party, peer.party)
              const canPrompt = mayPrompt(party, peer.party)
              const own = mine.has(`${peer.server}/${peer.view.id}`)
              if (!canRead && !canPrompt && !own) continue
              visible.push({
                id: `${peer.server}/${peer.view.id}`,
                name: peer.view.name,
                server: peer.server,
                kind: peer.view.kind,
                state: peer.view.state,
                busy: peer.view.busy,
                canRead,
                canPrompt,
                ...(own && { startedByYou: true }),
              })
            }
            for (const down of unreachable) visible.push({ server: down.server, unreachable: down.reason })
          }
          return {
            result: text(visible.length === 0 ? 'No other agent is open to you.' : visible),
            allowed: true,
            detail: `${String(visible.length)} agents`,
          }
        }),
    )

    server.registerTool(
      'peer_history',
      {
        description:
          "Another agent's conversation, from entry `from` on (oldest first): its prompts, its answers, its tool calls by title. Only an agent peers_list says you may read.",
        inputSchema: z.object({
          agent: z.string().min(1).max(200),
          from: z.number().int().min(0).optional(),
          limit: z.number().int().min(1).max(1000).optional(),
        }),
      },
      async ({ agent, from = 0, limit }, ctx) =>
        audited('peer_history', agent, async (party) => {
          const far = await findRemote(agent)
          if (typeof far === 'string') return { result: refused(far), allowed: false }
          if (far !== undefined && deps.remote !== undefined) {
            if (!mayRead(party, far.party))
              return { result: refused(`you may not read ${far.view.name} on ${far.server}`), allowed: false }
            const gate = await permit(
              party,
              ['peer_history'],
              `${party.who.name} asks to read the conversation of ${far.view.name} on ${far.server}`,
              ctx,
            )
            if (!gate.ok) return { result: refused(gate.why), allowed: false, detail: gate.why }
            const entries = await deps.remote.conversation(far.server, far.view.id, from)
            const most = Math.min(limit ?? 50, deps.historyLimit)
            const shown = entries.flatMap((entry, i) => summary(entry, from + i) ?? []).slice(0, most)
            const last = shown.at(-1)
            const next = isJson(last) && typeof last.index === 'number' && shown.length === most ? last.index + 1 : null
            return {
              result: text({ agent: far.view.name, server: far.server, entries: shown, next }),
              allowed: true,
            }
          }
          const found = find(agent)
          if (typeof found === 'string') return { result: refused(found), allowed: false }
          if (!mayRead(party, await deps.party(found)))
            return { result: refused(`you may not read ${found.name}`), allowed: false }
          const gate = await permit(
            party,
            ['peer_history'],
            `${party.who.name} asks to read the conversation of ${found.name}`,
            ctx,
          )
          if (!gate.ok) return { result: refused(gate.why), allowed: false, detail: gate.why }
          const entries = await deps.conversation(found.id, from)
          const most = Math.min(limit ?? 50, deps.historyLimit)
          const shown = entries.flatMap((entry, i) => summary(entry, from + i) ?? []).slice(0, most)
          const last = shown.at(-1)
          const next = isJson(last) && typeof last.index === 'number' && shown.length === most ? last.index + 1 : null
          return { result: text({ agent: found.name, entries: shown, next }), allowed: true }
        }),
    )

    server.registerTool(
      'peer_prompt',
      {
        description:
          'Sends another agent a prompt, marked as from you. Only an agent peers_list says you may prompt. A busy agent takes it into its turn when it can, else it is refused: try again later.',
        inputSchema: z.object({ agent: z.string().min(1).max(200), text: z.string().min(1).max(100_000) }),
      },
      async ({ agent, text: words }, ctx) =>
        audited('peer_prompt', agent, async (party) => {
          const far = await findRemote(agent)
          if (typeof far === 'string') return { result: refused(far), allowed: false }
          if (far !== undefined && deps.remote !== undefined) {
            if (!mayPrompt(party, far.party))
              return { result: refused(`you may not prompt ${far.view.name} on ${far.server}`), allowed: false }
            const gate = await permit(
              party,
              ['peer_prompt'],
              `${party.who.name} asks to send a prompt to ${far.view.name} on ${far.server}`,
              ctx,
            )
            if (!gate.ok) return { result: refused(gate.why), allowed: false, detail: gate.why }
            if (!allowPrompt(callerId))
              return {
                result: refused(`at most ${String(deps.promptsPerMinute)} prompts a minute`),
                allowed: false,
                detail: 'rate limit',
              }
            const from = `[from agent "${party.who.name}" (${party.who.id}) of another Argus server]\n${words}`
            const delivered = await deps.remote.prompt(far.server, far.view.id, from)
            if (delivered.status >= 400) {
              const why = delivered.message ?? `status ${String(delivered.status)}`
              return { result: refused(why), allowed: true, status: delivered.status, detail: why }
            }
            return {
              result: text(`sent to ${far.view.name} on ${far.server}`),
              allowed: true,
              status: delivered.status,
            }
          }
          const found = find(agent)
          if (typeof found === 'string') return { result: refused(found), allowed: false }
          if (!mayPrompt(party, await deps.party(found)))
            return { result: refused(`you may not prompt ${found.name}`), allowed: false }
          const gate = await permit(
            party,
            ['peer_prompt'],
            `${party.who.name} asks to send a prompt to ${found.name}`,
            ctx,
          )
          if (!gate.ok) return { result: refused(gate.why), allowed: false, detail: gate.why }
          if (!allowPrompt(callerId))
            return {
              result: refused(`at most ${String(deps.promptsPerMinute)} prompts a minute`),
              allowed: false,
              detail: 'rate limit',
            }
          const marked = `[from agent "${party.who.name}" (${party.who.id})]\n${words}`
          const answer = await deps.inject({
            method: 'POST',
            url: '/api/terminals/agent.prompt',
            payload: { agent: found.id, text: marked },
          })
          if (answer.statusCode >= 400) {
            const said: unknown = JSON.parse(answer.body)
            const why = isJson(said) ? (str(said.message) ?? answer.body) : answer.body
            return { result: refused(why), allowed: true, status: answer.statusCode, detail: why }
          }
          return { result: text(`sent to ${found.name}`), allowed: true, status: answer.statusCode }
        }),
    )

    server.registerTool(
      'peer_start',
      {
        description:
          "Starts a new agent session, on this server or on another one Argus reaches (server: a name peers_list shows). kind is the agent's harness (claude, codex, ...), cwd its folder (in the workspace, when it runs in one). The new agent is marked as started by you: you may send it prompts (peer_prompt) and stop or remove it (peer_stop), and prompt sends it a first message. Your profile decides whether you may do it at once, only once the operator allows it (the call then waits for their answer, a few minutes at most), or not at all.",
        inputSchema: z.object({
          name: z.string().min(1).max(200),
          kind: z.string().min(1).max(100),
          cwd: z.string().min(1).max(4096),
          server: z.string().min(1).max(100).optional(),
          model: z.string().min(1).max(200).optional(),
          mode: z.string().min(1).max(100).optional(),
          workspace: z.string().min(1).max(100).optional(),
          fresh: z.boolean().optional(),
          prompt: z.string().min(1).max(100_000).optional(),
        }),
      },
      async (args, ctx) =>
        audited('peer_start', `${args.server ?? 'local'}:${args.name}`, async (party) => {
          const far = args.server
          const remote = deps.remote
          if (far !== undefined && (remote === undefined || !remote.servers().includes(far)))
            return {
              result: refused(`no server "${far}"; the servers: ${remote?.servers().join(', ') ?? ''}`),
              allowed: false,
            }
          const place =
            args.workspace !== undefined
              ? ` (workspace ${args.workspace})`
              : args.fresh === true
                ? ' (a new workspace)'
                : ''
          const gate = await permit(
            party,
            [`peer_start:${far ?? 'local'}`, 'peer_start'],
            `${party.who.name} asks to start an agent "${args.name}" (${args.kind}) in ${args.cwd}${place} on ${far ?? 'this server'}`,
            ctx,
          )
          if (!gate.ok) return { result: refused(gate.why), allowed: false, detail: gate.why }
          const body = {
            kind: args.kind,
            cwd: args.cwd,
            name: args.name,
            ...(args.mode !== undefined && { mode: args.mode }),
            ...(args.workspace !== undefined && { workspace: args.workspace }),
            ...(args.fresh !== undefined && { fresh: args.fresh }),
            ...(args.model !== undefined && { options: { model: args.model } }),
            ...(args.prompt !== undefined && {
              prompt: `[from agent "${party.who.name}" (${party.who.id})]\n${args.prompt}`,
            }),
          }
          let view: AgentView
          if (far !== undefined && remote !== undefined) {
            const started = await beating(ctx, 'starting the agent', () => remote.start(far, body))
            if (started.agent === null) {
              const why = started.message ?? `status ${String(started.status)}`
              return { result: refused(why), allowed: true, status: started.status, detail: why }
            }
            view = started.agent
          } else {
            const answer = await beating(ctx, 'starting the agent', () =>
              deps.inject({ method: 'POST', url: '/api/terminals/agent.start', payload: body }),
            )
            const said: unknown = JSON.parse(answer.body)
            if (answer.statusCode >= 400 || !isJson(said) || !isAgentView(said.agent)) {
              const why = isJson(said) ? (str(said.message) ?? answer.body) : answer.body
              return { result: refused(why), allowed: true, status: answer.statusCode, detail: why }
            }
            view = said.agent
          }
          await deps.spawned.add({
            server: far ?? '',
            agent: view.id,
            byId: party.who.id,
            byName: party.who.name,
            byProfile: party.who.profile,
            name: view.name,
          })
          const id = far === undefined ? view.id : `${far}/${view.id}`
          return {
            result: text({ started: id, name: view.name, kind: view.kind, state: view.state }),
            allowed: true,
            status: 200,
            detail: gate.detail,
          }
        }),
    )

    server.registerTool(
      'peer_stop',
      {
        description:
          'Stops an agent you started yourself (peer_start), named by its id or name as peers_list shows it (<server>/<id> for another server). remove: also forget it with its files once stopped; its conversation stays in the journal. Your profile decides whether you may do it at once, only once the operator allows it, or not at all. Agents you did not start are refused.',
        inputSchema: z.object({ agent: z.string().min(1).max(200), remove: z.boolean().optional() }),
      },
      async ({ agent, remove = false }, ctx) =>
        audited('peer_stop', agent, async (party) => {
          const far = await findRemote(agent)
          if (typeof far === 'string') return { result: refused(far), allowed: false }
          let target: { server: string; id: string; name: string; finished: boolean }
          if (far !== undefined) {
            target = {
              server: far.server,
              id: far.view.id,
              name: far.view.name,
              finished: far.view.state === 'finished',
            }
          } else {
            const found = find(agent)
            if (typeof found === 'string') return { result: refused(found), allowed: false }
            target = { server: '', id: found.id, name: found.name, finished: found.state === 'finished' }
          }
          const row = (await deps.spawned.list()).find((r) => r.server === target.server && r.agent === target.id)
          if (row === undefined || !ownedBy(row, party))
            return {
              result: refused(`you may stop only the agents you started; ${target.name} is not one`),
              allowed: false,
            }
          const where = target.server === '' ? 'this server' : target.server
          const gate = await permit(
            party,
            [`peer_stop:${target.server === '' ? 'local' : target.server}`, 'peer_stop'],
            `${party.who.name} asks to ${remove ? 'stop and remove' : 'stop'} the agent "${target.name}" it started, on ${where}`,
            ctx,
          )
          if (!gate.ok) return { result: refused(gate.why), allowed: false, detail: gate.why }
          // terminals forgets only a finished agent, and an agent is finished a moment after its terminal ends.
          const kill = async (): Promise<{ status: number; message: string | null }> => {
            if (target.server !== '' && deps.remote !== undefined) return deps.remote.kill(target.server, target.id)
            const answer = await deps.inject({
              method: 'POST',
              url: '/api/terminals/agent.kill',
              payload: { agent: target.id },
            })
            return { status: answer.statusCode, message: answer.statusCode < 300 ? null : answer.body }
          }
          const rm = async (): Promise<{ status: number; message: string | null }> => {
            if (target.server !== '' && deps.remote !== undefined) return deps.remote.remove(target.server, target.id)
            const answer = await deps.inject({
              method: 'POST',
              url: '/api/terminals/agent.rm',
              payload: { agent: target.id },
            })
            return { status: answer.statusCode, message: answer.statusCode < 300 ? null : answer.body }
          }
          if (!target.finished) {
            const killed = await kill()
            if (killed.status >= 400) {
              const why = killed.message ?? `status ${String(killed.status)}`
              return { result: refused(why), allowed: true, status: killed.status, detail: why }
            }
          }
          if (!remove)
            return { result: text(`stopped ${target.name}`), allowed: true, status: 200, detail: gate.detail }
          let removed = { status: 0, message: null as string | null }
          for (let attempt = 0; attempt < 20; attempt++) {
            removed = await rm()
            if (removed.status < 300 || removed.status !== 409) break
            await new Promise((resolve) => setTimeout(resolve, target.server === '' ? 250 : 1000))
          }
          if (removed.status >= 300) {
            const why = removed.message ?? `status ${String(removed.status)}`
            return { result: refused(why), allowed: true, status: removed.status, detail: why }
          }
          await deps.spawned.forget(target.server, target.id)
          return { result: text(`stopped and removed ${target.name}`), allowed: true, status: 200, detail: gate.detail }
        }),
    )
    return server
  }

  // One adapter per calling agent, made when it first asks.
  const adapters = new Map<string, McpServerAdapter>()
  const adapterFor = (id: string): McpServerAdapter => {
    let adapter = adapters.get(id)
    if (adapter === undefined) {
      adapter = fromMcpServer(() => serverFor(id))
      adapters.set(id, adapter)
    }
    return adapter
  }

  return {
    reachable,
    async instructions(agent) {
      return reach(agent)
    },
    instructionsFor: reachFor,
    server: serverFor,
    async serve({ agent, message }) {
      const requestId = str(message.requestId)
      const method = str(message.method)
      if (message.serverId !== 'argus' || requestId === undefined || method === undefined)
        return { error: { code: -32602, message: 'not a request to the server argus' } }
      const params = isJson(message.params) ? message.params : {}
      const meta = isJson(params[META]) ? params[META] : {}
      const version = meta[META_VERSION]
      if (typeof version !== 'string')
        return { error: { code: -32602, message: `missing ${META_VERSION} in params._meta` } }
      if (version !== PROTOCOL)
        return {
          error: {
            code: -32022,
            message: 'Unsupported protocol version',
            data: { supported: [PROTOCOL], requested: version },
          },
        }
      const capabilities = meta[META_CAPABILITIES]
      if (!isJson(capabilities))
        return { error: { code: -32602, message: `missing ${META_CAPABILITIES} in params._meta` } }
      const outcome = await adapterFor(agent.id).handler({
        serverId: 'argus',
        requestId,
        method,
        params,
        protocolVersion: version,
        clientCapabilities: capabilities,
        clientInfo: meta[META_CLIENT],
        sessionId: str(message.sessionId),
        toolCallId: str(message.toolCallId),
        envelopeMeta: isJson(message[META]) ? message[META] : undefined,
        signal: AbortSignal.timeout(300_000),
        notify: async () => undefined,
      })
      return outcome
    },
    async close() {
      await Promise.all([...adapters.values()].map((adapter) => adapter.close()))
      adapters.clear()
    },
  }
}
