// What an agent may do: a level on each module (none, read, write) and its rights towards other agents, which need
// both sides (A reads B when A may read B and B may be read by A). Pure: no store, no clock.

export type Level = 'none' | 'read' | 'write'
export type Mark = 'read' | 'write'
/** What becomes of an action: refused, asked of the operator first, or done. */
export type Decision = 'deny' | 'ask' | 'allow'

/** Whom an agent may read and prompt, and who may read and prompt it: lists of selectors. */
export interface Peers {
  read: string[]
  prompt: string[]
  readableBy: string[]
  promptableBy: string[]
}

export interface Rights {
  // A module's level by its name; `*` is the level of every module not named. Absent: none.
  modules: Record<string, Level>
  peers: Peers
  // A decision on each action by its key (see ACTIONS): deny, ask (the operator is asked each time) or allow.
  // Absent: the action's own default.
  actions: Record<string, Decision>
}

/**
 * The actions a profile decides on, and what each is when it says nothing. A key may be narrowed: `peer_start:work`
 * (on the server work; `local` is this one), `argus_call:todoist` (a module's routes), `argus_call:todoist:write`
 * (its routes marked write), `argus_call:POST /api/todoist/tasks` (one route). The narrowest key a profile names
 * decides. A decision never gives more than the levels and the peers lists do: they are checked first, and an
 * action they refuse is refused whatever it says.
 */
export const ACTIONS: Record<string, { default: Decision; does: string }> = {
  argus_call: { default: 'allow', does: 'call a route of a module (argus_call)' },
  peer_history: { default: 'allow', does: "read another agent's conversation (peer_history)" },
  peer_prompt: { default: 'allow', does: 'send another agent a prompt (peer_prompt)' },
  peer_start: { default: 'deny', does: 'start a new agent, on this server or another (peer_start)' },
  peer_stop: { default: 'deny', does: 'stop or remove an agent it started itself (peer_stop)' },
}

/** The decision on an action: the first of `keys` (narrowest first) the rights name, else the action's default. */
export function decide(rights: Rights, keys: readonly string[]): Decision {
  for (const key of keys) if (Object.hasOwn(rights.actions, key)) return rights.actions[key] ?? 'deny'
  const [action = ''] = (keys.at(-1) ?? '').split(':')
  return ACTIONS[action]?.default ?? 'deny'
}

/** An agent as the rights see it: its id, its name and the profile it has (null: none). */
export interface Who {
  id: string
  name: string
  profile: string | null
}

export const NO_PEERS: Peers = { read: [], prompt: [], readableBy: [], promptableBy: [] }
export const NO_RIGHTS: Rights = { modules: {}, peers: NO_PEERS, actions: {} }

/**
 * A profile's rights with an agent's own overrides on them: a module's level replaced, a peers list replaced, an
 * action's decision replaced. A profile kept before actions were (agents 0.3) has none.
 */
export function merge(
  profile: Partial<Rights> | null,
  overrides: Partial<{
    modules: Record<string, Level>
    peers: Partial<Peers>
    actions: Record<string, Decision>
  }> | null,
): Rights {
  const base = { ...NO_RIGHTS, ...profile }
  return {
    modules: { ...base.modules, ...overrides?.modules },
    peers: { ...base.peers, ...overrides?.peers },
    actions: { ...base.actions, ...overrides?.actions },
  }
}

/** The level an agent has on a module: the module's own, else `*`'s, else none. */
export function levelOf(rights: Rights, module: string): Level {
  return Object.hasOwn(rights.modules, module)
    ? (rights.modules[module] ?? 'none')
    : Object.hasOwn(rights.modules, '*')
      ? (rights.modules['*'] ?? 'none')
      : 'none'
}

/** Whether a level reaches a route of this mark: read reaches read routes, write reaches both; unmarked, none. */
export function reaches(level: Level, mark: Mark | undefined): boolean {
  if (mark === undefined || level === 'none') return false
  return mark === 'read' || level === 'write'
}

/**
 * Whether an agent is named by a list of selectors: `*` (any agent), `agent:<name>` (its name), `id:<id>` (its id),
 * `profile:<name>` (its profile).
 */
export function matches(selectors: readonly string[], who: Who): boolean {
  return selectors.some(
    (selector) =>
      selector === '*' ||
      selector === `agent:${who.name}` ||
      selector === `id:${who.id}` ||
      (who.profile !== null && selector === `profile:${who.profile}`),
  )
}

export interface Party {
  who: Who
  rights: Rights
}

/** Whether `from` may read `to`'s conversation: never itself; both sides must allow it. */
export const mayRead = (from: Party, to: Party): boolean =>
  from.who.id !== to.who.id && matches(from.rights.peers.read, to.who) && matches(to.rights.peers.readableBy, from.who)

/** Whether `from` may send `to` a prompt: never itself; both sides must allow it. */
export const mayPrompt = (from: Party, to: Party): boolean =>
  from.who.id !== to.who.id &&
  matches(from.rights.peers.prompt, to.who) &&
  matches(to.rights.peers.promptableBy, from.who)

// A path without its query and without a trailing slash (the root stays `/`).
const bare = (path: string): string => {
  const [plain = path] = path.split('?')
  return plain.length > 1 && plain.endsWith('/') ? plain.slice(0, -1) : plain
}

/** Whether a path is one of a route's: `:name` parts match any one non-empty part, `*` the rest. */
export function matchPath(route: string, path: string): boolean {
  const want = bare(route).split('/')
  const got = bare(path).split('/')
  for (const [i, part] of want.entries()) {
    if (part === '*') return got.length > i
    const given = got[i]
    if (part.startsWith(':')) {
      if (given === undefined || given === '') return false
    } else if (part !== given) return false
  }
  return want.length === got.length
}
