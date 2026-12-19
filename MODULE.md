## Purpose

`agents` decides what AI agents may do in Argus, and gives them the means. The operator writes profiles of rights
(a level on each module, and rights towards other agents) and gives each agent one; the module then gives every ACP
agent of the `terminals` module a set of MCP tools, over its own ACP connection (MCP-over-ACP): the Argus routes its
profile reaches, and the other agents it may read or prompt. Every tool call is checked and kept in an audit. An
agent never holds the Argus token, and an agent on another machine or in a VM needs no network path to Argus.

## Problem

Agents working side by side need things from Argus (a merge request's state, the usage of a subscription, a workspace
started) and from each other (what the other agent did, a task handed over). Giving them the Argus token gives them
everything: every module, every route, every other agent, and the files of the server. Without this module each agent
would either get that token or nothing, and nobody would know afterwards what an agent did.

## Concepts

- **Level**: what a profile gives an agent on a module: `none`, `read` or `write`. A route reaches agents only if its
  module marks it with `schema.agent` (core 0.2.1): `read` reaches the routes marked `read`; `write` reaches those
  marked `read` or `write`; an unmarked route reaches no agent at any level. `*` gives a level to every module not
  named; a module not named and no `*`: `none`.
- **Peers**: four lists of selectors in a profile: `read` (whose conversations the agent may read), `prompt` (whom it
  may send prompts), `readableBy` (who may read it) and `promptableBy` (who may prompt it). A selector is `*` (any
  agent), `agent:<name>`, `id:<id>` or `profile:<name>`. Agent A reads B only when A's `read` names B **and** B's
  `readableBy` names A; prompts the same. An agent never reads or prompts itself.
- **Actions** (0.3.11): a decision on each action an agent may take, `deny`, `ask` or `allow`. `ask` asks the
  operator each time: the call waits while a permission stands in the calling agent's own pending list in
  `terminals` (Nuit shows it as any permission, with Allow and Deny), and goes on, or is refused, by the answer; no
  answer within 270 s is a refusal. The actions and what each is when the profile says nothing: `argus_call`,
  `peer_history`, `peer_prompt` (allow), `peer_start`, `peer_stop` (deny). A key may be narrowed: `peer_start:work`
  (on the server `work`; `local` is this one), `argus_call:todoist`, `argus_call:todoist:write` (its routes marked
  write), `argus_call:POST /api/todoist/tasks` (one route, as `/core/skill` names it); the narrowest key the profile
  names decides. A decision never gives more than the levels and the peers lists: they are checked first.
- **Profile**: `{ name, description, default, modules, peers, actions }`, kept by name. A change applies to every
  agent of that profile at its next tool call.
- **Default profile**: one profile at most is the default (`default: true`, set with `PUT /api/agents/default`). Every
  agent created while there is one is given it at once, as its assignment: an agent `terminals` starts after the
  module started (one there at the start, or found again after a restart, keeps what it has). Changing or clearing
  the default changes nothing for agents already given it.
- **Assignment**: the profile an agent (by its id) is given, and its own **overrides** of it (a module's level, a
  peers list, an action's decision, replacing the profile's). An agent with none may do nothing.
- **Tools**: what an agent sees in its MCP server `argus` (declared in its session when its adapter takes MCP servers
  over ACP, `mcp` of the agent in `terminals`, and this module runs):
  - `argus_endpoints { module? }`: the routes it may call, with their description, mark and request schema;
  - `argus_call { method, path, query?, body? }`: calls one of them, inside the server, as the operator; answers the
    route's status and body (JSON parsed, text as text), cut at `maxResponseBytes`; a picture a route answers (JPEG,
    PNG, WebP or GIF up to 3 MB) is given to the agent as a picture to look at; any other file, or a larger
    picture, is named only (its type and size). The route is told which agent it is called for, in the header
    `x-argus-agent` (the agent's id), and may answer an agent less than it answers the operator;
  - `peers_list {}`: the other agents it may read or prompt;
  - `peer_history { agent, from?, limit? }`: another agent's conversation from entry `from` (words, tool calls by
    title and state, turn ends), at most `historyLimit` entries;
  - `peer_prompt { agent, text }`: sends another agent a prompt, prefixed `[from agent "<name>" (<id>)]`, at most
    `promptsPerMinute` a minute per sender. A busy agent takes it into its turn when its adapter steers, else
    `terminals` refuses it (409), which the tool says.
  - `peer_start { name, kind, cwd, server?, model?, mode?, workspace?, fresh?, prompt? }` (0.3.11): starts a new agent
    through `terminals`' `agent.start`, here or on a server of `remotes`; `prompt` is its first message, marked as
    the caller's. The agent is kept in `agents.spawned` as started by the caller. Off unless the profile's
    `peer_start` says `ask` or `allow`. While it waits for the operator or for a start that makes a workspace, the
    client is sent MCP progress every 15 s, so that its own time limit does not end the call.
  - `peer_stop { agent, remove? }` (0.3.11): stops (`agent.kill`) an agent the caller started, and with `remove`
    forgets it (`agent.rm`). Any other agent is refused, whatever the profile says. Off unless `peer_stop` says `ask`
    or `allow`. An agent counts as the caller's when the caller's id started it, or an agent of the same name and
    profile did (a kept agent is started anew with a new id).

  `peers_list` marks the caller's own agents `startedByYou`, and lists them even when the peers lists do not.

  `agent` is an agent's id or its exact name. A refusal is a tool result with `isError` and a reason, not an MCP error.

  A new session is told, in its system prompt, the modules its agent reaches (one line each: the name, `read only` or
  `read and write`, the module's description) and to look there first, with `argus_endpoints` and `argus_call`, when a
  request touches any of them. The list is as the rights were when the session began: an agent given rights later is
  told nothing new, though its tools answer by the new rights at once.

- **Role**: an agent the server itself starts for a task of a module, instead of a person (0.3.0): `{ name,
  description, kind, cwd, mode, workspace, keep, options, profile, instructions }`. `workspace` (0.3.3) is a running hvm
  workspace its agents run in, for a server whose agent programs and logins are only inside one; their `cwd` is then a
  folder of that workspace (`/tmp` when the role names none). `kind` is an adapter of `terminals` (`claude`,
  `codex`, `grok`), `options` the agent's session settings by option id (`{ "model": "haiku" }`), `profile` the
  profile of rights its agents are given, `instructions` text added to their system prompt, `cwd` the folder they run
  in (`null`: a folder of the role's name under `serviceDir`). A module that needs such an agent makes its role, and
  the role's profile, when they are not there (`keepRole`), and never changes them after: the operator's changes
  (another model, other instructions, other rights) stay. The `memory` module digests the journal through the role
  `dreaming`.
- **Agents of another server** (0.3.7): with `remotes` in the settings, the peer tools also reach the agents of
  other Argus servers. `peers_list` lists them with their `server` and an id of the form `<server>/<id>`;
  `peer_history` and `peer_prompt` take that id, or `<server>/<exact name>`. Such an agent has no profile here: who
  of this server's agents may read it or prompt it is said by its server's entry in the settings (`readableBy`,
  `promptableBy`, lists of selectors, empty by default), and the asking agent's own `read` or `prompt` list must
  name it too (`*` does; a `profile:` selector does not, it has none). A prompt sent there is marked
  `[from agent "<name>" (<id>) of another Argus server]`. The other server is asked over ssh, on its own machine,
  with its own token, as its operator: its own profiles and rights play no part, and its agents cannot reach back.
  A server that cannot be reached shows in `peers_list` as `{ server, unreachable }`.
- **Kept agent** (0.3.4): a role with `keep` (a name) has one agent of that name that the server keeps running,
  for the operator to talk to (an assistant): it is started when there is none, and started again with its
  conversation when its program has ended (looked at once a minute and at the start). It is an agent like any
  other, with the role's profile: its conversation is kept in the journal, and its permissions are the operator's
  to answer. Taking `keep` off the role, or deleting the role, stops the keeping; the agent stays until it is
  removed. A role given another folder (`cwd`) has its kept agent ended and a new one started there (0.3.8), at the
  next look: an agent stays in the folder it started in, and the new one begins a new conversation.
- **Tools over HTTP** (0.3.4): an agent whose adapter takes MCP servers over HTTP and not over its ACP connection
  (pi through `pi-acp`, Grok Build) is given the same server `argus` at `http://127.0.0.1:<mcpPort>/mcp`, with a
  key of its own in the `Authorization` header (made when its session first opens, kept in `agents.keys`). Only an
  agent on the server's own machine: one elsewhere, or in a VM, cannot reach the loopback address and has no tools.
  A role's own folder (its name under `serviceDir`) gets an `AGENTS.md` with the role's instructions and the
  modules its profile reaches: such an adapter takes no system prompt from its client and reads its instructions
  there. A role that names a folder (`cwd`) has the file in its own folder all the same (0.3.8), and never in the
  named one, whose `AGENTS.md` is the project's: link it to where the adapter looks (pi reads the `AGENTS.md` of
  every folder above the one it runs in, so `ln -s <serviceDir>/<role>/AGENTS.md <the folder above cwd>/AGENTS.md`).
- **Service agent**: an agent started in a role (`start`), without a topic of its conversation (`topic: false` of
  terminals' `agent.start`, 0.3.9: nothing of it is sent to a model that names conversations). It is named `<role>-<six hex digits>` unless the module
  that starts it names it, given the role's
  profile at first sight (before its instructions are read), prompted by the module that started it, and ended
  (killed and forgotten by `terminals`, its profile taken away) when the task is over. Nobody watches it, so its
  permission requests are answered at once: a tool of Argus (`mcp__argus__*`) is allowed, since its rights are
  checked at the call anyway; any other tool (a shell, a file edit) is refused. `GET /agents` names its role in
  `role`, and `serviceAgents()` gives every agent ever started in one, so that a module (or a client) can tell the
  server's own conversations from a person's.
- **Audit**: one row per tool call: when, which agent (id, name, profile), which tool, on what (`METHOD path`, an
  agent, a module), whether its rights let it, the called route's status, and how long it took.

## Examples

Make a profile that reads merge requests and usage, may read agents of the profile `builder`, and may be prompted by
agents of the profile `lead`:

```sh
curl -s -X PUT -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"description":"Reads merge requests and usage.","modules":{"gitlab":"read","usage":"read"},"peers":{"read":["profile:builder"],"prompt":[],"readableBy":[],"promptableBy":["profile:lead"]}}' \
  http://127.0.0.1:7700/api/agents/profiles/reviewer
```

```json
{
  "name": "reviewer",
  "description": "Reads merge requests and usage.",
  "default": false,
  "modules": { "gitlab": "read", "usage": "read" },
  "peers": { "read": ["profile:builder"], "prompt": [], "readableBy": [], "promptableBy": ["profile:lead"] },
  "createdAt": "2026-11-28T10:00:00.000Z",
  "updatedAt": "2026-11-28T10:00:00.000Z"
}
```

Give an agent that profile, with `write` on `notes` on top:

```sh
curl -s -X PUT -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"profile":"reviewer","overrides":{"modules":{"notes":"write"}}}' \
  http://127.0.0.1:7700/api/agents/agents/a1b2c3d4
```

```json
{ "agent": "a1b2c3d4", "profile": "reviewer", "overrides": { "modules": { "notes": "write" } }, "updatedAt": "2026-11-28T10:01:00.000Z" }
```

What it may do now:

```sh
curl -s -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/agents/agents/a1b2c3d4/rights
```

```json
{
  "agent": "a1b2c3d4",
  "profile": "reviewer",
  "modules": { "gitlab": "read", "usage": "read", "notes": "write" },
  "peers": { "read": ["profile:builder"], "prompt": [], "readableBy": [], "promptableBy": ["profile:lead"] },
  "routes": [
    { "method": "GET", "path": "/api/gitlab/mrs", "agent": "read", "description": "The merge requests of glab's login..." },
    { "method": "POST", "path": "/api/notes/", "agent": "write", "description": "Adds a note..." }
  ],
  "canRead": ["e5f6a7b8"],
  "canPrompt": []
}
```

(`routes` shortened.) Every agent, its profile and whether it can take the tools:

```sh
curl -s -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/agents/agents
```

```json
{
  "agents": [
    { "id": "a1b2c3d4", "name": "billing refactor", "state": "live", "mcp": true, "profile": "reviewer", "assigned": true, "overrides": { "modules": { "notes": "write" } } }
  ]
}
```

What agents did:

```sh
curl -s -H "Authorization: Bearer $(argus token)" 'http://127.0.0.1:7700/api/agents/audit?agent=a1b2c3d4&limit=2'
```

```json
{
  "entries": [
    { "at": "2026-11-28T10:05:00.000Z", "agent": "a1b2c3d4", "agentName": "billing refactor", "profile": "reviewer", "tool": "argus_call", "target": "POST /api/gitlab/sync", "allowed": false, "status": null, "detail": null, "ms": 3 },
    { "at": "2026-11-28T10:04:58.000Z", "agent": "a1b2c3d4", "agentName": "billing refactor", "profile": "reviewer", "tool": "argus_call", "target": "GET /api/gitlab/mrs", "allowed": true, "status": 200, "detail": null, "ms": 41 }
  ]
}
```

Make it the profile every new agent is given (`{"profile": null}` stops it):

```sh
curl -s -X PUT -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"profile":"reviewer"}' http://127.0.0.1:7700/api/agents/default
```

```json
{ "profile": "reviewer" }
```

`GET /api/agents/profiles` lists the profiles (`default` marks the default one); `DELETE /api/agents/profiles/<name>` and
`DELETE /api/agents/agents/<id>` delete a profile and an agent's own profile (204, or 404 when there is none).

What an agent does with its tools, in its own words: "call `argus_endpoints`" lists what it may reach;
`argus_call` with `{ "method": "GET", "path": "/api/gitlab/mrs" }` reads the merge requests;
`peer_prompt` with `{ "agent": "builder", "text": "Run the tests." }` hands work over.

A role, with the model its agents use (`GET /api/agents/roles` lists them, `GET /api/agents/roles/<name>` answers one, `DELETE /api/agents/roles/<name>`
deletes one):

```sh
curl -s -X PUT -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"kind":"claude","options":{"model":"sonnet"},"profile":"dreaming","instructions":"You are a service agent of this Argus server..."}' \
  http://127.0.0.1:7700/api/agents/roles/dreaming
```

```json
{
  "name": "dreaming",
  "description": "",
  "kind": "claude",
  "cwd": null,
  "mode": null,
  "workspace": null,
  "keep": null,
  "options": { "model": "sonnet" },
  "profile": "dreaming",
  "instructions": "You are a service agent of this Argus server...",
  "createdAt": "2026-12-12T10:00:00.000Z",
  "updatedAt": "2026-12-12T22:10:00.000Z"
}
```

From another module, with `"argus": { "needs": { "modules": { "agents": "^0.3.0" } } }` in its `package.json`, an
agent for a task:

```ts
await agents.keepRole({
  name: 'dreaming', description: 'Digests the journal.', kind: 'claude', options: { model: 'haiku' },
  profile: 'dreaming', instructions: 'You are a service agent...', modules: { memory: 'write' },
})
const worker = await agents.start('dreaming')
try {
  const { stopReason, text } = await worker.prompt('Digest run 17.', { timeoutMs: 600_000 })
} finally {
  await worker.end()
}
```

And an agent's rights:

```ts
const { agents } = app.modules
const { profile, rights } = await agents.rightsOf('a1b2c3d4')
const refused = (await agents.audit({ agent: 'a1b2c3d4', limit: 50 })).filter((e) => !e.allowed)
```

## API for other modules

```ts
rightsOf(agent: string): Promise<{ profile: string | null; rights: { modules: Record<string, 'none' | 'read' | 'write'>; peers: { read: string[]; prompt: string[]; readableBy: string[]; promptableBy: string[] } } }>
```

An agent's profile (`null` when it was given none) and its rights (the profile's, with its overrides).
Reads Postgres; rejects with its error.

```ts
profiles(): Promise<Profile[]>
audit(query?: { agent?: string; tool?: string; since?: string; limit?: number }): Promise<AuditEntry[]>
```

What `GET /api/agents/profiles` and `GET /api/agents/audit` answer (`limit` defaults to 200, cut to 5,000). Read
Postgres.

```ts
roles(): Promise<Role[]>
keepRole(role: { name: string; description: string; kind: string; cwd?: string | null; mode?: string | null; options: Record<string, string | boolean>; profile: string; instructions: string; modules: Record<string, 'none' | 'read' | 'write'> }): Promise<Role>
```

`roles()` is what `GET /api/agents/roles` answers. `keepRole()` makes the role, and a profile named `profile` with
the levels of `modules` (and no rights towards other agents), each only when there is none of that name; it resolves
to the role as it is kept, which may be the operator's version. Both use Postgres.

```ts
start(role: string, options?: { name?: string }): Promise<Worker>
interface Worker {
  id: string
  terminal: string
  prompt(text: string, options?: { timeoutMs?: number }): Promise<{ stopReason: string; text: string }>
  end(): Promise<void>
}
```

Starts an agent in a role and resolves, once its session is open, to a worker over it. Rejects with `statusCode` 404
when there is no such role, and with `terminals`' words when the start is refused. `prompt()` sends a prompt and
resolves when the turn ends, with its `stopReason` and what the agent itself said in it (the text of its answers,
joined); one prompt at a time. It rejects when the turn takes longer than `timeoutMs` (10 minutes by default; the
turn is then cancelled), when the agent ends, or when `terminals` refuses the prompt. `end()` kills the agent, has
`terminals` forget it and takes its profile away; it never rejects. When the server stops, the program of every
worker still there is ended through herdr-core (the server's own routes answer 503 by then), and the next start
forgets what is left of it, as it does any service agent an earlier server left behind (0.3.2).

```ts
serviceAgents(): Promise<Map<string, string>>
```

The role of every agent ever started in one, by the agent's id (which is also its session in the journal). Reads
Postgres.

## Events

Not applicable: the module publishes no events. Read the audit with `audit()` or `GET /api/agents/audit`.

## Settings

```json
"modules": {
  "agents": {
    "settings": { "promptsPerMinute": 6, "maxResponseBytes": 65536 }
  }
}
```

- `remotes`: the other servers whose agents this server's agents may read or prompt, each `{ name, ssh, url,
  readableBy, promptableBy }`: `ssh` is how this server's user reaches that machine without a password
  (`root@10.0.0.5`), `url` where the server listens there (`http://127.0.0.1:7700` when not said), and the two
  lists say which agents here may read and prompt the agents there (`["profile:io"]`).
- `tend`: `false` on a server that shares its database with the one that keeps the agents (a second server for a
  try): it then starts no kept agent and writes into no role's folder.
- `mcpPort`: the loopback port of the tools over HTTP (7701). Change it when another program has that port; an
  agent whose session is open keeps the address it was given, so change it while none of those agents runs.
- `maxResponseBytes`: the most of a route's answer `argus_call` gives (an agent's context is not free).
- `historyLimit`: the most entries `peer_history` gives at once.
- `promptsPerMinute`: how many prompts one agent may send others a minute; it keeps two agents from prompting each
  other in a loop.
- `catalogSeconds`: how long the list of routes open to agents is kept before `/core/skill` is read again; a module
  enabled or upgraded shows within that time.

## Storage

Postgres, schema `agents`, created at the module's start if missing (under an advisory lock):

- `agents.profiles`: `name`, `description`, `rights` (jsonb: `modules`, `peers`, `actions`), `is_default` (true for one at
  most), `created_at`, `updated_at`.
- `agents.assignments`: `agent` (its id), `profile`, `overrides` (jsonb), `updated_at`.
- `agents.kept`: `role`, `agent`: the agent kept for a role. `agents.keys`: `agent`, `key`: the key an agent asks
  for its tools over HTTP with.
- `agents.roles`: `name`, `description`, `kind`, `cwd`, `mode`, `workspace`, `keep`, `options` (jsonb), `profile`, `instructions`,
  `created_at`, `updated_at`.
- `agents.service`: `agent` (its id), `role`, `started_at`, `ended_at`: the agents started in roles. Nothing deletes
  these rows.
- `agents.spawned` (0.3.11): `server` (empty: this one), `agent`, `by_id`, `by_name`, `by_profile`, `name`, `at`: the
  agents agents started with `peer_start`; a row goes when `peer_stop` removes its agent.
- `agents.audit`: `id`, `at`, `agent`, `agent_name`, `profile`, `tool`, `target`, `allowed`, `status`, `detail`,
  `ms`; indexes on `(agent, at desc)` and `(at)`. Nothing deletes audit rows.

Everything outlives restarts. The list of routes open to agents is kept in memory only.

## Failure modes

- Postgres not enabled: the module does not start (503 `ARGUS_MODULE_FAILED`); `terminals` not running: the same.
- An agent whose adapter does not take MCP servers over ACP (`mcp` false; Claude's `claude-agent-acp` does, others
  may not), or whose session opened before this module ran, has no tools; a session opened (or resumed) after it
  started has them. MCP-over-ACP is a draft of ACP: an adapter may change it.
- A tool call an agent's rights do not let is answered as a refusal (`isError`, the reason), and audited with
  `allowed: false`. A route that answers 4xx or 5xx is passed on with its status, as an error result.
- An audit row that cannot be written (Postgres lost) is logged as `an agent tool call could not be audited`; the
  call itself is answered. Routes of this module answer 500 while Postgres is lost.
- A new agent that cannot be given the default profile (Postgres lost) is logged as `a new agent could not be given
  the default profile` and has no rights until it is given one; one given it is logged as `a new agent was given the
  default profile`.
- Bad input: 400 for a profile name outside `[a-z][a-z0-9_-]{0,63}`, a level other than `none`, `read`, `write`, a
  selector of another form, more than 100 selectors in a list; 404 `AGENTS_NOT_FOUND` for giving an agent a profile
  that does not exist, and for deleting what is not there.
- A remote that cannot be reached over ssh, or whose server refuses: `peers_list` says so for that server and lists
  the rest; `peer_history` and `peer_prompt` of one of its agents answer a refusal with the reason. A remote agent
  busy with a turn it takes no prompt into: the refusal carries that server's words.
- A role that names a profile that is not there is refused with 404 `AGENTS_NOT_FOUND`, as is deleting a role that
  is not there. A service agent that cannot be ended (herdr-core away) is logged as `a service agent could not be
  ended` and stays in `terminals` until it is removed by hand.
- The port of the tools over HTTP is taken: the module starts, logs `Argus's tools cannot be served over HTTP`, and
  the agents that take MCP servers only over HTTP have no tools. A request there without a key given to an agent is 401.
- An agent to keep cannot be started (no such kind, its program missing, herdr-core away): logged as `the agent to
  keep for a role could not start`, and tried again each minute.
- An MCP request of another protocol version than `2026-07-28` is answered with MCP's error `-32022`.
- An action that asks: the operator declines, or does not answer within 270 s, or the calling agent's turn is
  cancelled: the call is refused with that reason, audited `allowed: false`. A restart of the server forgets a
  permission asked. A client that does not send a `progressToken` (or does not take a streamed answer) may give up
  the call before the operator answers; the permission then goes too.

## Security

The module reaches its own schema, `terminals`' agents (their list, their conversations), and the server's routes
through `app.argus.inject`, as the operator: only the routes a profile reaches, which are only the routes their
modules marked `schema.agent`. Who calls a tool is the ACP connection the request came on, which an agent cannot
choose; the `sessionId` and `toolCallId` a request names are not trusted. None of this module's own routes is marked:
an agent cannot read or change profiles, assignments or the audit.

With `remotes`, the server runs `ssh` as its own user to each remote's machine and there `curl` against that
machine's Argus with its token, to list its agents, read their conversations and send them prompts: on that server
it acts as the operator, for whichever of its own agents the entry names. An agent named in `promptableBy` can make
another machine's agents act; an agent named in `readableBy` reads everything said there. What is sent travels as
base64 inside the script, and only six fixed routes are ever asked (`agent.list`, `agent.get`, `agent.prompt`,
and for `peer_start` and `peer_stop` `agent.start`, `agent.kill`, `agent.rm`).

`peer_start` lets an agent start any kind of agent in any folder, here or on a server of `remotes`, with the
default profile of that server's agents (as when the operator starts one); with `allow` no person sees it happen,
so give it as `ask` unless the agent is trusted with that. `peer_stop` reaches only the caller's own agents.

A service agent runs with no person watching: it gets only its role's profile, and every tool that is not Argus's
is refused it, whatever its mode. Keep a role's profile as narrow as its task. A role's `instructions` and `options`
are the operator's to set; no agent can read or change roles.

The tools over HTTP listen on the loopback address only, and a key opens nothing but its own agent's tools, by
that agent's rights; but any program of the machine that reads `agents.keys`, or the adapter's own files, has the
key. An agent's key is given to its adapter in the session it opens and is kept by that adapter (pi writes it to a
file of the session).

Whoever holds the Argus token can give any agent any profile. A profile's `write` on a module lets its agents do what
that module's write routes do (merge requests through `glab`, workspaces started and run); give it with care. An agent
that runs as the same OS user as the server can still read the token file with its own shell and bypass all of this:
the rights are a real boundary for agents in a VM or on another machine, and an agreement for the others. Prompts
between agents are marked with their sender, so an agent can tell a peer's words from the operator's.

## Not for

- Agents that are not ACP agents of `terminals` (a CLI agent typed into a plain terminal): they have no tools here.
- Giving an agent the Argus token: this module exists so that it needs none.
- Approving an agent's actions as they happen (`ask`): not built yet; a right is given or not.
- A change of what a route allows: that is the module's own `schema.agent`, decided in its code.
