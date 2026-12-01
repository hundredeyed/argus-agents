// Which agents are new: those first seen once terminals has found its old ones again.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { onNewAgents } from '../fresh.ts'

test('an agent there at the start or found again is old; one seen after that is new, once', async () => {
  const agents = [{ id: 'old' }]
  let listener: ((event: { type: string; agent?: unknown }) => void) | undefined
  let settle: (() => void) | undefined
  const found = new Promise<void>((resolve) => {
    settle = resolve
  })
  const given: string[] = []
  const watch = onNewAgents(
    {
      list: () => agents,
      subscribe: (l) => {
        listener = l
        return () => (listener = undefined)
      },
      found: () => found,
    },
    async (id) => {
      given.push(id)
    },
  )
  assert.ok(listener !== undefined)
  // Found again while terminals recovers: old.
  agents.push({ id: 'recovered' })
  listener({ type: 'agent', agent: { id: 'recovered' } })
  settle?.()
  await found
  await new Promise((resolve) => setImmediate(resolve))
  listener({ type: 'agent', agent: { id: 'old' } })
  listener({ type: 'entry', agent: 'fresh' })
  listener({ type: 'agent', agent: { id: 'fresh' } })
  listener({ type: 'agent', agent: { id: 'fresh' } })
  await watch.stop()
  assert.deepEqual(given, ['fresh'])
  assert.equal(listener, undefined, 'stop unsubscribes')
})

test('an agent asked about before its first event is new at that asking, and given its rights before the answer', async () => {
  let listener: ((event: { type: string; agent?: unknown }) => void) | undefined
  const given: string[] = []
  const watch = onNewAgents(
    {
      list: () => [{ id: 'old' }],
      subscribe: (l) => {
        listener = l
        return () => (listener = undefined)
      },
      found: () => Promise.resolve(),
    },
    async (id) => {
      await new Promise((resolve) => setImmediate(resolve))
      given.push(id)
    },
  )
  await new Promise((resolve) => setImmediate(resolve))
  await watch.assigned('fresh')
  assert.deepEqual(given, ['fresh'])
  // Its first event, after: not a second time.
  listener?.({ type: 'agent', agent: { id: 'fresh' } })
  await watch.assigned('old')
  await watch.stop()
  assert.deepEqual(given, ['fresh'])
})
