// A service agent over a made-up terminals: the start, a turn waited for, permissions answered, a turn that takes
// too long, and the end.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { AgentView, Entry } from '../../terminals/index.ts'
import { startWorker } from '../worker.ts'
import type { WorkerDeps } from '../worker.ts'

type Listener = Parameters<WorkerDeps['subscribe']>[0]

function setup() {
  const calls: { verb: string; body: Record<string, unknown> }[] = []
  const entries: Entry[] = []
  const listeners = new Set<Listener>()
  const warnings: string[] = []
  let refuseStart = false
  let rmRefusals = 0
  const view = (over: Partial<AgentView> = {}): AgentView => ({
    id: 'w1',
    name: 'digester-abc',
    kind: 'claude',
    cwd: '/w',
    terminal: 't1',
    state: 'live',
    busy: false,
    images: false,
    files: false,
    steering: true,
    held: [],
    topic: null,
    doing: null,
    mcp: true,
    modes: [],
    options: [],
    commands: [],
    subagents: [],
    background: [],
    pending: [],
    questions: [],
    entries: entries.length,
    updated: 0,
    ...over,
  })
  const emit = (event: Parameters<Listener>[0]) => {
    for (const listener of listeners) listener(event)
  }
  const deps: WorkerDeps = {
    call: async (verb, body) => {
      calls.push({ verb, body })
      if (verb === 'start')
        return refuseStart
          ? { status: 400, body: { message: 'no such kind' } }
          : { status: 200, body: { agent: view() } }
      if (verb === 'rm' && rmRefusals > 0) {
        rmRefusals -= 1
        return { status: 409, body: { message: 'running' } }
      }
      return { status: 200, body: { agent: view() } }
    },
    get: async (_id, from = 0) => ({ agent: view(), entries: entries.slice(from) }),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    warn: (_fields, message) => warnings.push(message),
  }
  return {
    deps,
    calls,
    warnings,
    emit,
    view,
    listeners,
    add: (entry: Entry) => {
      entries.push(entry)
      emit({ type: 'entry', agent: 'w1', index: entries.length - 1, entry })
    },
    refuseStart: () => {
      refuseStart = true
    },
    refuseRm: (times: number) => {
      rmRefusals = times
    },
  }
}

const START = {
  kind: 'claude',
  cwd: '/tmp',
  name: 'digester-abc',
  workspace: 'claude-1',
  options: { model: 'haiku' },
  instructions: 'Digest.',
}
const soon = () => new Promise((resolve) => setImmediate(resolve))

test('a worker starts the agent as its role says, and a refused start rejects with the reason', async () => {
  const s = setup()
  const worker = await startWorker(s.deps, START)
  assert.equal(worker.id, 'w1')
  assert.equal(worker.terminal, 't1')
  // And without a topic: nothing of a service agent's conversation is sent to the topics' model.
  assert.deepEqual(s.calls[0], { verb: 'start', body: { ...START, topic: false, discardFailed: true } })
  const refused = setup()
  refused.refuseStart()
  await assert.rejects(startWorker(refused.deps, START), /could not be started: no such kind/)
})

test('a prompt waits for the turn to end and gives what the agent itself said in it', async () => {
  const s = setup()
  const worker = await startWorker(s.deps, START)
  s.add({ kind: 'agent', text: 'said before' })
  const turn = worker.prompt('digest run 7')
  await soon()
  await assert.rejects(worker.prompt('another'), /in a turn/)
  s.add({ kind: 'user', text: 'digest run 7' })
  s.add({ kind: 'agent', text: 'Two notes written.' })
  s.add({ kind: 'agent', text: "a subagent's words", parent: 'call-1' })
  s.add({ kind: 'agent', text: 'Done.' })
  s.add({ kind: 'turn', stopReason: 'end_turn' })
  assert.deepEqual(await turn, { stopReason: 'end_turn', text: 'Two notes written.\n\nDone.' })
  assert.deepEqual(
    s.calls.map((c) => c.verb),
    ['start', 'prompt'],
  )
})

test("a permission is answered at once: Argus's tools allowed, any other tool refused", async () => {
  const s = setup()
  const worker = await startWorker(s.deps, START)
  const turn = worker.prompt('go')
  await soon()
  const options = [
    { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
    { optionId: 'always', name: 'Always', kind: 'allow_always' },
    { optionId: 'no', name: 'Reject', kind: 'reject_once' },
  ]
  s.add({
    kind: 'tool',
    id: 'c1',
    title: 'argus_call',
    name: 'mcp__argus__argus_call',
    tool: 'other',
    status: 'pending',
  })
  s.add({ kind: 'tool', id: 'c2', title: 'rm -rf', name: 'Bash', tool: 'execute', status: 'pending' })
  s.emit({
    type: 'agent',
    agent: s.view({
      pending: [
        { request: '#1', toolCallId: 'c1', title: 'argus_call', options },
        { request: '#2', toolCallId: 'c2', title: 'rm -rf', options },
      ],
    }),
  })
  await soon()
  await soon()
  s.add({ kind: 'turn', stopReason: 'end_turn' })
  await turn
  assert.deepEqual(
    s.calls.filter((c) => c.verb === 'permission').map((c) => c.body),
    [
      { agent: 'w1', request: '#1', option: 'always' },
      { agent: 'w1', request: '#2', option: 'no' },
    ],
  )
  assert.ok(s.warnings.includes('a service agent was refused a tool'))
})

test('a turn that takes too long is cancelled and rejects; so does one whose agent ends', async () => {
  const s = setup()
  const worker = await startWorker(s.deps, START)
  await assert.rejects(worker.prompt('go', { timeoutMs: 20 }), /took longer than 0 s/)
  assert.equal(s.calls.at(-1)?.verb, 'cancel')
  const turn = worker.prompt('again')
  await soon()
  s.emit({ type: 'agent', agent: s.view({ state: 'finished', error: 'the adapter crashed' }) })
  await assert.rejects(turn, /the adapter crashed/)
})

test('end kills the agent and forgets it once terminals lets it, and stops listening', async () => {
  const s = setup()
  const worker = await startWorker(s.deps, START)
  s.refuseRm(2)
  await worker.end()
  assert.deepEqual(
    s.calls.map((c) => c.verb),
    ['start', 'kill', 'rm', 'rm', 'rm'],
  )
  assert.equal(s.listeners.size, 0)
  await assert.rejects(worker.prompt('late'), /has ended/)
  await worker.end()
})
