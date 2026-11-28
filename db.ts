// What the module keeps in Postgres (schema agents): the profiles, which profile each agent has, and an audit row for
// every tool call an agent made.
import type { ArgusApp } from 'argus'

import type { Level, Peers, Rights } from './rights.ts'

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

export type Overrides = Partial<{ modules: Record<string, Level>; peers: Partial<Peers> }>

export interface Assignment {
  agent: string
  profile: string
  overrides: Overrides
  updatedAt: string
}

interface ProfileRow {
  name: string
  description: string
  rights: Rights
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
