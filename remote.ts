// The agents of another Argus server, reached over ssh: a server listens on its own machine only, and the
// operator's ssh reaches the machine. Each request is made there, by curl, with that server's own token
// (`argus token` on that machine), so no token of another server is kept here; this server acts there as its
// operator, and what an agent of this server may do with those agents is decided here, before anything is asked.
import { spawn } from 'node:child_process'

import type { AgentView, Entry } from '../terminals/index.ts'

const TARGET = /^[A-Za-z0-9][A-Za-z0-9._-]*(@[A-Za-z0-9][A-Za-z0-9._-]*)?$/
const URL = /^https?:\/\/[A-Za-z0-9.:-]+$/
// The calls this module makes there. Nothing else is ever put into the script.
const VERBS = ['list', 'get', 'prompt', 'start', 'kill', 'rm'] as const
type Verb = (typeof VERBS)[number]
// How long a call may take there, in seconds: a start may make a workspace first (hvm apply), which takes minutes.
const SECONDS: Record<Verb, number> = { list: 60, get: 60, prompt: 60, start: 1200, kill: 60, rm: 60 }

export interface Ran {
  code: number | null
  stdout: string
  stderr: string
}

/** Runs ssh with a script on its stdin, for at most `ms`. */
export type RunSsh = (args: string[], script: string, ms: number) => Promise<Ran>

const runSsh: RunSsh = (args, script, ms) =>
  new Promise((resolve, reject) => {
    const child = spawn('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), ms)
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
    child.stdin.end(script)
  })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// As much of an agent and of an entry as is checked: the two servers run the same module, a version apart at most,
// and the rest is read as this server's own are.
const isAgentView = (value: unknown): value is AgentView =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  typeof value.name === 'string' &&
  typeof value.kind === 'string' &&
  typeof value.state === 'string' &&
  typeof value.busy === 'boolean'

const isEntry = (value: unknown): value is Entry => isRecord(value) && typeof value.kind === 'string'

/** An answer of the other server: its status and its JSON body. */
export interface RemoteAnswer {
  status: number
  body: unknown
}

/** Another server's agents. */
export interface RemoteAgents {
  /** Its agents now. Rejects when the machine or the server cannot be reached. */
  list(): Promise<AgentView[]>
  /** An agent's conversation from entry `from` on. */
  conversation(id: string, from: number): Promise<Entry[]>
  /** Sends an agent a prompt; resolves to the server's status and, when it refused, its words. */
  prompt(id: string, text: string): Promise<{ status: number; message: string | null }>
  /** Starts an agent there (agent.start's body); resolves to the status, the agent when it started, else the words. */
  start(body: Record<string, unknown>): Promise<{ status: number; agent: AgentView | null; message: string | null }>
  /** Ends an agent there (agent.kill). */
  kill(id: string): Promise<{ status: number; message: string | null }>
  /** Forgets a finished agent there with its files (agent.rm). */
  remove(id: string): Promise<{ status: number; message: string | null }>
}

/** A server reached as `target` (user@host, or a host of the ssh config), listening there at `url`. */
export function sshAgents(target: string, url: string, run: RunSsh = runSsh): RemoteAgents {
  if (!TARGET.test(target)) throw new Error(`"${target}" is not an ssh target (user@host)`)
  if (!URL.test(url)) throw new Error(`"${url}" is not a server address (http://host:port)`)

  // POST /api/terminals/agent.<verb> there. The body travels as base64, whose letters a shell reads as nothing.
  const call = async (verb: Verb, body: Record<string, unknown>): Promise<RemoteAnswer> => {
    const encoded = Buffer.from(JSON.stringify(body)).toString('base64')
    const script =
      `printf %s '${encoded}' | base64 -d | curl -sS --max-time ${String(SECONDS[verb])} -w '\\n%{http_code}' ` +
      `-H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' --data-binary @- ` +
      `'${url}/api/terminals/agent.${verb}'\n`
    const ran = await run(
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', target, 'sh', '-s'],
      script,
      (SECONDS[verb] + 30) * 1000,
    )
    if (ran.code !== 0)
      throw new Error(`ssh ${target} failed (${String(ran.code)}): ${ran.stderr.trim().slice(0, 300) || 'no words'}`)
    const cut = ran.stdout.lastIndexOf('\n')
    const status = Number(ran.stdout.slice(cut + 1))
    try {
      return { status, body: JSON.parse(ran.stdout.slice(0, Math.max(cut, 0))) as unknown }
    } catch {
      throw new Error(`the server at ${target} answered ${String(status)} and no JSON`)
    }
  }
  const said = (answer: RemoteAnswer): string =>
    isRecord(answer.body) && typeof answer.body.message === 'string'
      ? answer.body.message
      : `the server at ${target} answered ${String(answer.status)}`

  return {
    async list() {
      const answer = await call('list', {})
      if (answer.status !== 200 || !isRecord(answer.body) || !Array.isArray(answer.body.agents))
        throw new Error(said(answer))
      return answer.body.agents.filter(isAgentView)
    },
    async conversation(id, from) {
      const answer = await call('get', { agent: id, from })
      if (answer.status !== 200 || !isRecord(answer.body) || !Array.isArray(answer.body.entries))
        throw new Error(said(answer))
      return answer.body.entries.filter(isEntry)
    },
    async prompt(id, text) {
      const answer = await call('prompt', { agent: id, text })
      return { status: answer.status, message: answer.status === 200 ? null : said(answer) }
    },
    async start(body) {
      const answer = await call('start', body)
      const agent = isRecord(answer.body) && isAgentView(answer.body.agent) ? answer.body.agent : null
      return { status: answer.status, agent, message: answer.status === 200 ? null : said(answer) }
    },
    async kill(id) {
      const answer = await call('kill', { agent: id })
      return { status: answer.status, message: answer.status === 200 ? null : said(answer) }
    },
    async remove(id) {
      const answer = await call('rm', { agent: id })
      return { status: answer.status, message: answer.status < 300 ? null : said(answer) }
    },
  }
}
