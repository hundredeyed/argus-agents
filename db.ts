// What the module keeps in Postgres (schema agents): the profiles, which profile each agent has, and an audit row for
// every tool call an agent made.
import type { ArgusApp } from 'argus'

import type { Decision, Level, Peers, Rights } from './rights.ts'

type Pg = ArgusApp['pg']

// Made once, by whichever server starts first: the lock is named after the module and ends with the transaction.
export async function prepare(pg: Pg): Promise<void> {
  await pg.transact(async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtext('agents'))")
    await client.query('create schema if not exists agents')
    await client.query(`create table if not exists agents.profiles (
      name text primary key,
      description text not null default '',
      rights jsonb not null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`)
    await client.query(`create table if not exists agents.assignments (
      agent text primary key,
      profile text not null,
      overrides jsonb not null default '{}',
      updated_at timestamptz not null default now()
    )`)
    await client.query(`create table if not exists agents.audit (
      id bigserial primary key,
      at timestamptz not null default now(),
      agent text not null,
      agent_name text,
      profile text,
      tool text not null,
      target text,
      allowed boolean not null,
      status integer,
      detail text,
      ms integer not null
    )`)
    // The profile every new agent is given: one at most.
    await client.query('alter table agents.profiles add column if not exists is_default boolean not null default false')
    await client.query(
      'create unique index if not exists profiles_default on agents.profiles (is_default) where is_default',
    )
    // A role: an agent the server itself starts for a task (a kind, its settings, a profile, instructions).
    await client.query(`create table if not exists agents.roles (
      name text primary key,
      description text not null default '',
      kind text not null,
      cwd text,
      mode text,
      options jsonb not null default '{}',
      profile text not null,
      instructions text not null default '',
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`)
    // The agents an agent started (peer_start, 0.3.11): on which server (empty: this one), and who started it, so that
    // it may stop only its own. A server of before ignores the table.
    await client.query(`create table if not exists agents.spawned (
      server text not null,
      agent text not null,
      by_id text not null,
      by_name text not null,
      by_profile text,
      name text not null,
      at timestamptz not null default now(),
      primary key (server, agent)
    )`)
    // The hvm workspace a role's agents run in (0.3.3); null: where the kind's agents run by themselves.
    await client.query('alter table agents.roles add column if not exists workspace text')
    // A role whose agent is kept running (0.4.0): the name that agent has; null: its agents are started for a task.
    await client.query('alter table agents.roles add column if not exists keep text')
    // The agent kept for such a role.
    await client.query(`create table if not exists agents.kept (
      role text primary key,
      agent text not null,
      at timestamptz not null default now()
    )`)
    // The key by which an agent is known when it asks for its tools over HTTP.
    await client.query(`create table if not exists agents.keys (
      agent text primary key,
      key text not null unique,
      at timestamptz not null default now()
    )`)
    // The agents started in a role: which role, and when the task that started it was over.
    await client.query(`create table if not exists agents.service (
      agent text primary key,
      role text not null,
      started_at timestamptz not null default now(),
      ended_at timestamptz
    )`)
    await client.query('create index if not exists audit_agent on agents.audit (agent, at desc)')
    await client.query('create index if not exists audit_at on agents.audit (at)')
  })
}

export interface Profile extends Rights {
  name: string
  description: string
  // Every agent created while it is so is given this profile.
  default: boolean
  createdAt: string
  updatedAt: string
}

export type Overrides = Partial<{
  modules: Record<string, Level>
  peers: Partial<Peers>
  actions: Record<string, Decision>
}>

export interface Assignment {
  agent: string
  profile: string
  overrides: Overrides
  updatedAt: string
}

interface ProfileRow {
  name: string
  description: string
  // Kept before 0.3.11 without actions.
  rights: Omit<Rights, 'actions'> & { actions?: Rights['actions'] }
  is_default: boolean
  created_at: Date
  updated_at: Date
}

const toProfile = (row: ProfileRow): Profile => ({
  name: row.name,
  description: row.description,
  default: row.is_default,
  modules: row.rights.modules,
  peers: row.rights.peers,
  // A profile kept before 0.3.11 has no actions: each then has its default.
  actions: row.rights.actions ?? {},
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
})

export async function profiles(pg: Pg): Promise<Profile[]> {
  const { rows } = await pg.query<ProfileRow>('select * from agents.profiles order by name')
  return rows.map(toProfile)
}

export async function profile(pg: Pg, name: string): Promise<Profile | null> {
  const { rows } = await pg.query<ProfileRow>('select * from agents.profiles where name = $1', [name])
  const [row] = rows
  return row === undefined ? null : toProfile(row)
}

export async function putProfile(pg: Pg, name: string, description: string, rights: Rights): Promise<Profile> {
  const { rows } = await pg.query<ProfileRow>(
    `insert into agents.profiles (name, description, rights) values ($1, $2, $3)
     on conflict (name) do update set description = excluded.description, rights = excluded.rights, updated_at = now()
     returning *`,
    [name, description, JSON.stringify(rights)],
  )
  const [row] = rows
  if (row === undefined) throw new Error('the insert returned no row')
  return toProfile(row)
}

/** Makes a profile the default one (null: none), the one before no longer. False when there is no such profile. */
export async function setDefault(pg: Pg, name: string | null): Promise<boolean> {
  return pg.transact(async (client) => {
    await client.query('update agents.profiles set is_default = false where is_default')
    if (name === null) return true
    const { rowCount } = await client.query('update agents.profiles set is_default = true where name = $1', [name])
    return (rowCount ?? 0) > 0
  })
}

/** The default profile's name, or null. */
export async function defaultProfile(pg: Pg): Promise<string | null> {
  const { rows } = await pg.query<{ name: string }>('select name from agents.profiles where is_default')
  return rows[0]?.name ?? null
}

export async function deleteProfile(pg: Pg, name: string): Promise<boolean> {
  const { rowCount } = await pg.query('delete from agents.profiles where name = $1', [name])
  return (rowCount ?? 0) > 0
}

interface AssignmentRow {
  agent: string
  profile: string
  overrides: Overrides
  updated_at: Date
}

const toAssignment = (row: AssignmentRow): Assignment => ({
  agent: row.agent,
  profile: row.profile,
  overrides: row.overrides,
  updatedAt: row.updated_at.toISOString(),
})

export async function assignments(pg: Pg): Promise<Assignment[]> {
  const { rows } = await pg.query<AssignmentRow>('select * from agents.assignments order by agent')
  return rows.map(toAssignment)
}

export async function assignment(pg: Pg, agent: string): Promise<Assignment | null> {
  const { rows } = await pg.query<AssignmentRow>('select * from agents.assignments where agent = $1', [agent])
  const [row] = rows
  return row === undefined ? null : toAssignment(row)
}

export async function putAssignment(
  pg: Pg,
  agent: string,
  profileName: string,
  overrides: Overrides,
): Promise<Assignment> {
  const { rows } = await pg.query<AssignmentRow>(
    `insert into agents.assignments (agent, profile, overrides) values ($1, $2, $3)
     on conflict (agent) do update set profile = excluded.profile, overrides = excluded.overrides, updated_at = now()
     returning *`,
    [agent, profileName, JSON.stringify(overrides)],
  )
  const [row] = rows
  if (row === undefined) throw new Error('the insert returned no row')
  return toAssignment(row)
}

export async function deleteAssignment(pg: Pg, agent: string): Promise<boolean> {
  const { rowCount } = await pg.query('delete from agents.assignments where agent = $1', [agent])
  return (rowCount ?? 0) > 0
}

export interface AuditEntry {
  at: string
  agent: string
  agentName: string | null
  profile: string | null
  tool: string
  target: string | null
  allowed: boolean
  status: number | null
  detail: string | null
  ms: number
}

export async function record(pg: Pg, entry: Omit<AuditEntry, 'at'>): Promise<void> {
  await pg.query(
    `insert into agents.audit (agent, agent_name, profile, tool, target, allowed, status, detail, ms)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      entry.agent,
      entry.agentName,
      entry.profile,
      entry.tool,
      entry.target,
      entry.allowed,
      entry.status,
      entry.detail,
      entry.ms,
    ],
  )
}

interface AuditRow {
  at: Date
  agent: string
  agent_name: string | null
  profile: string | null
  tool: string
  target: string | null
  allowed: boolean
  status: number | null
  detail: string | null
  ms: number
}

export interface AuditQuery {
  agent?: string | undefined
  tool?: string | undefined
  since?: string | undefined
  limit: number
}

/** The audit, newest first. */
export async function audit(pg: Pg, query: AuditQuery): Promise<AuditEntry[]> {
  const where: string[] = []
  const values: unknown[] = []
  const add = (sql: string, value: unknown) => {
    values.push(value)
    where.push(sql.replace('?', `$${String(values.length)}`))
  }
  if (query.agent !== undefined) add('agent = ?', query.agent)
  if (query.tool !== undefined) add('tool = ?', query.tool)
  if (query.since !== undefined) add('at >= ?', query.since)
  values.push(query.limit)
  const { rows } = await pg.query<AuditRow>(
    `select at, agent, agent_name, profile, tool, target, allowed, status, detail, ms from agents.audit
     ${where.length === 0 ? '' : `where ${where.join(' and ')}`} order by id desc limit $${String(values.length)}`,
    values,
  )
  return rows.map((row) => ({
    at: row.at.toISOString(),
    agent: row.agent,
    agentName: row.agent_name,
    profile: row.profile,
    tool: row.tool,
    target: row.target,
    allowed: row.allowed,
    status: row.status,
    detail: row.detail,
    ms: row.ms,
  }))
}

/** What a role's agent is started with. */
export interface RoleSpec {
  description: string
  // An adapter of terminals' settings: claude, codex, grok, ...
  kind: string
  // The folder the agent runs in; null: a folder of the role's own under the module's serviceDir.
  cwd: string | null
  // A mode the agent offers; null: the one terminals gives the kind.
  mode: string | null
  // A running hvm workspace to run the agent in; null: where terminals runs the kind's agents by itself.
  workspace: string | null
  // The name of the one agent of this role that is kept running for the operator to talk to; null: the role's
  // agents are started for a task and ended after it.
  keep: string | null
  // The agent's session settings by option id: model, effort, ...
  options: Record<string, string | boolean>
  // The profile of rights the agent is given.
  profile: string
  // Added to the agent's system prompt.
  instructions: string
}

export interface Role extends RoleSpec {
  name: string
  createdAt: string
  updatedAt: string
}

interface RoleRow {
  name: string
  description: string
  kind: string
  cwd: string | null
  mode: string | null
  workspace: string | null
  keep: string | null
  options: Record<string, string | boolean>
  profile: string
  instructions: string
  created_at: Date
  updated_at: Date
}

const toRole = (row: RoleRow): Role => ({
  name: row.name,
  description: row.description,
  kind: row.kind,
  cwd: row.cwd,
  mode: row.mode,
  workspace: row.workspace,
  keep: row.keep,
  options: row.options,
  profile: row.profile,
  instructions: row.instructions,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
})

export async function roles(pg: Pg): Promise<Role[]> {
  const { rows } = await pg.query<RoleRow>('select * from agents.roles order by name')
  return rows.map(toRole)
}

export async function role(pg: Pg, name: string): Promise<Role | null> {
  const { rows } = await pg.query<RoleRow>('select * from agents.roles where name = $1', [name])
  const [row] = rows
  return row === undefined ? null : toRole(row)
}

/** Makes or replaces a role; with `keep`, one that is there stays as it is. */
export async function putRole(pg: Pg, name: string, spec: RoleSpec, keep = false): Promise<Role> {
  const { rows } = await pg.query<RoleRow>(
    `insert into agents.roles (name, description, kind, cwd, mode, options, profile, instructions, workspace, keep)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict (name) do update set ${
       keep
         ? 'name = excluded.name'
         : `description = excluded.description, kind = excluded.kind, cwd = excluded.cwd, mode = excluded.mode,
            options = excluded.options, profile = excluded.profile, instructions = excluded.instructions,
            workspace = excluded.workspace, keep = excluded.keep, updated_at = now()`
     }
     returning *`,
    [
      name,
      spec.description,
      spec.kind,
      spec.cwd,
      spec.mode,
      JSON.stringify(spec.options),
      spec.profile,
      spec.instructions,
      spec.workspace,
      spec.keep,
    ],
  )
  const [row] = rows
  if (row === undefined) throw new Error('the insert returned no row')
  return toRole(row)
}

export async function deleteRole(pg: Pg, name: string): Promise<boolean> {
  const { rowCount } = await pg.query('delete from agents.roles where name = $1', [name])
  return (rowCount ?? 0) > 0
}

/** An agent another agent started: where, who started it, and the name it was given. */
export interface Spawned {
  server: string
  agent: string
  byId: string
  byName: string
  byProfile: string | null
  name: string
  at: string
}

export async function spawnedAdd(pg: Pg, row: Omit<Spawned, 'at'>): Promise<void> {
  await pg.query(
    `insert into agents.spawned (server, agent, by_id, by_name, by_profile, name) values ($1, $2, $3, $4, $5, $6)
     on conflict (server, agent) do nothing`,
    [row.server, row.agent, row.byId, row.byName, row.byProfile, row.name],
  )
}

export async function spawnedList(pg: Pg): Promise<Spawned[]> {
  const { rows } = await pg.query<{
    server: string
    agent: string
    by_id: string
    by_name: string
    by_profile: string | null
    name: string
    at: Date
  }>('select * from agents.spawned order by at')
  return rows.map((row) => ({
    server: row.server,
    agent: row.agent,
    byId: row.by_id,
    byName: row.by_name,
    byProfile: row.by_profile,
    name: row.name,
    at: row.at.toISOString(),
  }))
}

export async function spawnedForget(pg: Pg, server: string, agent: string): Promise<void> {
  await pg.query('delete from agents.spawned where server = $1 and agent = $2', [server, agent])
}

/** Makes a profile when there is none of that name; one that is there stays as it is. */
export async function keepProfile(pg: Pg, name: string, description: string, rights: Rights): Promise<void> {
  await pg.query(
    'insert into agents.profiles (name, description, rights) values ($1, $2, $3) on conflict (name) do nothing',
    [name, description, JSON.stringify(rights)],
  )
}

/** Records an agent as started in a role. */
export async function serviceStarted(pg: Pg, agent: string, roleName: string): Promise<void> {
  await pg.query(
    `insert into agents.service (agent, role) values ($1, $2)
     on conflict (agent) do update set role = excluded.role, started_at = now(), ended_at = null`,
    [agent, roleName],
  )
}

export async function serviceEnded(pg: Pg, agent: string): Promise<void> {
  await pg.query('update agents.service set ended_at = now() where agent = $1', [agent])
}

/** The role of every agent ever started in one, by the agent's id. */
export async function serviceAgents(pg: Pg): Promise<Map<string, string>> {
  const { rows } = await pg.query<{ agent: string; role: string }>('select agent, role from agents.service')
  return new Map(rows.map((row) => [row.agent, row.role]))
}

/** The agent kept for a role; null: none yet. */
export async function keptFor(pg: Pg, roleName: string): Promise<string | null> {
  const { rows } = await pg.query<{ agent: string }>('select agent from agents.kept where role = $1', [roleName])
  return rows[0]?.agent ?? null
}

export async function setKept(pg: Pg, roleName: string, agent: string): Promise<void> {
  await pg.query(
    `insert into agents.kept (role, agent) values ($1, $2)
     on conflict (role) do update set agent = excluded.agent, at = now()`,
    [roleName, agent],
  )
}

/** The key an agent asks for its tools over HTTP with: made when it has none. */
export async function keyOf(pg: Pg, agent: string, make: () => string): Promise<string> {
  const { rows } = await pg.query<{ key: string }>(
    `insert into agents.keys (agent, key) values ($1, $2)
     on conflict (agent) do update set agent = excluded.agent returning key`,
    [agent, make()],
  )
  const [row] = rows
  if (row === undefined) throw new Error('the insert returned no row')
  return row.key
}

/** The agent a key was given to; undefined: none. */
export async function agentOfKey(pg: Pg, key: string): Promise<string | undefined> {
  const { rows } = await pg.query<{ agent: string }>('select agent from agents.keys where key = $1', [key])
  return rows[0]?.agent
}
