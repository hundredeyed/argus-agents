// A service agent: an agent the server starts itself, in a role, for a task of a module (digesting the journal into
// the memory, say), instead of a person. It is prompted, its turn is waited for, and its answer in words is given
// back; the work itself it does through Argus's tools, by its role's profile. Nobody watches it, so its permission
// requests are answered here: a tool of Argus is allowed (its rights are checked at the call anyway), anything else
// (a shell, a file edit) is refused.
import type { AgentView, Entry } from '../terminals/index.ts'

/** What a worker needs of terminals. `call` is POST /api/terminals/agent.<verb>, as the operator. */
export interface WorkerDeps {
  call(verb: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }>
  get(id: string, from?: number): Promise<{ agent: AgentView; entries: Entry[] }>
  subscribe(listener: (event: WorkerEvent) => void): () => void
  warn(fields: Record<string, unknown>, message: string): void
}

type WorkerEvent =
  | { type: 'agent'; agent: AgentView }
  | { type: 'entry'; agent: string; index: number; entry: Entry }
  | { type: 'append'; agent: string; index: number; text: string }
  | { type: 'removed'; agent: string }

/** How a turn ended, and what the agent said in it. */
export interface TurnResult {
  stopReason: string
  text: string
}

export interface Worker {
  /** The agent's id in terminals. */
  id: string
  /** The herdr-core terminal its program runs in. */
  terminal: string
  /** Sends a prompt and waits for the turn to end. Rejects when it takes longer than `timeoutMs` (the turn is then
   * cancelled), when the agent ends, or when terminals refuses the prompt. One prompt at a time. */
  prompt(text: string, options?: { timeoutMs?: number }): Promise<TurnResult>
  /** Ends the agent's program and forgets it. Never rejects. */
  end(): Promise<void>
}

export interface WorkerStart {
  kind: string
  cwd: string
  name: string
  mode?: string | undefined
  workspace?: string | undefined
  options?: Record<string, string | boolean> | undefined
  instructions?: string | undefined
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000
const ARGUS_TOOL = 'mcp__argus__'
const RM_ATTEMPTS = 20
const RM_WAIT_MS = 250

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const messageOf = (answer: { status: number; body: unknown }): string =>
  isRecord(answer.body) && typeof answer.body.message === 'string'
    ? answer.body.message
    : `status ${String(answer.status)}`

/** Starts an agent and answers the worker over it. Rejects with terminals' words when the start is refused. */
export async function startWorker(deps: WorkerDeps, start: WorkerStart): Promise<Worker> {
  const started = await deps.call('start', {
    kind: start.kind,
    cwd: start.cwd,
    name: start.name,
    ...(start.mode !== undefined && { mode: start.mode }),
    ...(start.workspace !== undefined && { workspace: start.workspace }),
    ...(start.options !== undefined && Object.keys(start.options).length > 0 && { options: start.options }),
    ...(start.instructions !== undefined && start.instructions !== '' && { instructions: start.instructions }),
    // Nobody reads a service agent's conversation: terminals makes no topic for it and sends nothing of it out.
    topic: false,
    // One that does not start (no network, no login) is not left in the operator's list: the error says it all.
    discardFailed: true,
  })
  const view = isRecord(started.body) && isRecord(started.body.agent) ? started.body.agent : undefined
  if (started.status !== 200 || view === undefined || typeof view.id !== 'string')
    throw new Error(`the agent could not be started: ${messageOf(started)}`)
  const id = view.id
  const terminal = typeof view.terminal === 'string' ? view.terminal : ''

  // The turn that is waited for: settled by the agent's events.
  let waiting: { resolve: (stopReason: string) => void; reject: (err: Error) => void } | undefined
  const answered = new Set<string>()

  // A permission nobody is there to answer: Argus's own tools are allowed, anything else is refused.
  const decide = async (agent: AgentView): Promise<void> => {
    for (const permission of agent.pending) {
      if (answered.has(permission.request)) continue
      answered.add(permission.request)
      let allow = false
      try {
        const { entries } = await deps.get(id)
        const call = entries.find((entry) => entry.kind === 'tool' && entry.id === permission.toolCallId)
        allow = call?.kind === 'tool' && (call.name?.startsWith(ARGUS_TOOL) ?? false)
      } catch (err) {
        deps.warn({ err, agent: id }, "a service agent's tool call could not be read; its permission is refused")
      }
      const wanted = allow ? ['allow_always', 'allow_once'] : ['reject_once', 'reject_always']
      const option =
        permission.options.find((o) => o.kind === wanted[0]) ?? permission.options.find((o) => o.kind === wanted[1])
      if (!allow) deps.warn({ agent: id, title: permission.title }, 'a service agent was refused a tool')
      const answer = await deps.call('permission', {
        agent: id,
        request: permission.request,
        ...(option !== undefined && { option: option.optionId }),
      })
      if (answer.status !== 200) deps.warn({ agent: id, reason: messageOf(answer) }, 'a permission was not answered')
    }
  }

  const unsubscribe = deps.subscribe((event) => {
    if (event.type === 'removed') {
      if (event.agent === id) waiting?.reject(new Error('the agent was removed'))
      return
    }
    if (event.type === 'entry') {
      if (event.agent === id && event.entry.kind === 'turn') waiting?.resolve(event.entry.stopReason)
      return
    }
    if (event.type !== 'agent' || event.agent.id !== id) return
    if (event.agent.state === 'finished') waiting?.reject(new Error(event.agent.error ?? 'the agent ended'))
    else if (event.agent.pending.length > 0)
      decide(event.agent).catch((err: unknown) => {
        deps.warn({ err, agent: id }, "a service agent's permission could not be answered")
      })
  })

  let ended = false
  return {
    id,
    terminal,

    async prompt(text, options = {}) {
      if (ended) throw new Error('the agent has ended')
      if (waiting !== undefined) throw new Error('the agent is in a turn')
      const before = (await deps.get(id)).agent.entries
      const turn = new Promise<string>((resolve, reject) => {
        waiting = { resolve, reject }
      })
      let timer: NodeJS.Timeout | undefined
      try {
        const sent = await deps.call('prompt', { agent: id, text })
        if (sent.status !== 200) throw new Error(`the prompt was refused: ${messageOf(sent)}`)
        const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
        const stopReason = await Promise.race([
          turn,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              reject(new Error(`the turn took longer than ${String(Math.round(timeoutMs / 1000))} s`))
            }, timeoutMs)
          }),
        ])
        const { entries } = await deps.get(id, before)
        const words: string[] = []
        for (const entry of entries) if (entry.kind === 'agent' && entry.parent === undefined) words.push(entry.text)
        return { stopReason, text: words.join('\n\n') }
      } catch (err) {
        // A turn nobody waits for any more is stopped, so that the agent does not work on.
        await deps.call('cancel', { agent: id }).catch(() => undefined)
        throw err
      } finally {
        clearTimeout(timer)
        // The turn's promise may still reject after a timeout; nobody waits for it then.
        turn.catch(() => undefined)
        waiting = undefined
      }
    },

    async end() {
      if (ended) return
      ended = true
      unsubscribe()
      waiting?.reject(new Error('the agent was ended'))
      try {
        await deps.call('kill', { agent: id })
        // terminals forgets an agent only once its terminal has finished, which follows the kill by a moment.
        for (let attempt = 0; attempt < RM_ATTEMPTS; attempt++) {
          const removed = await deps.call('rm', { agent: id })
          if (removed.status !== 409) break
          await new Promise((resolve) => setTimeout(resolve, RM_WAIT_MS))
        }
      } catch (err) {
        deps.warn({ err, agent: id }, 'a service agent could not be ended')
      }
    },
  }
}
