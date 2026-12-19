// The rights, pure: levels on modules, the routes they reach, and rights between agents that need both sides.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { decide, levelOf, matches, matchPath, mayPrompt, mayRead, merge, NO_RIGHTS, reaches } from '../rights.ts'
import type { Party, Rights } from '../rights.ts'

test('a level on a module: its own, else *, else none; read reaches read routes, write reaches both', () => {
  const rights: Rights = {
    modules: { gitlab: 'read', notes: 'write', '*': 'none' },
    peers: NO_RIGHTS.peers,
    actions: {},
  }
  assert.equal(levelOf(rights, 'gitlab'), 'read')
  assert.equal(levelOf(rights, 'files'), 'none')
  assert.equal(levelOf({ ...rights, modules: { '*': 'read' } }, 'files'), 'read')
  assert.equal(levelOf(NO_RIGHTS, 'gitlab'), 'none')
  assert.equal(reaches('read', 'read'), true)
  assert.equal(reaches('read', 'write'), false)
  assert.equal(reaches('write', 'read'), true)
  assert.equal(reaches('write', 'write'), true)
  assert.equal(reaches('write', undefined), false, 'an unmarked route is reached by no level')
  assert.equal(reaches('none', 'read'), false)
})

test("overrides replace a module's level and a peers list; the rest is the profile's", () => {
  const profile: Rights = {
    modules: { gitlab: 'read', usage: 'read' },
    peers: { read: ['*'], prompt: [], readableBy: [], promptableBy: [] },
    actions: { peer_start: 'ask' },
  }
  assert.deepEqual(
    merge(profile, {
      modules: { gitlab: 'none', notes: 'write' },
      peers: { prompt: ['profile:builder'] },
      actions: { peer_stop: 'allow' },
    }),
    {
      modules: { gitlab: 'none', usage: 'read', notes: 'write' },
      peers: { read: ['*'], prompt: ['profile:builder'], readableBy: [], promptableBy: [] },
      actions: { peer_start: 'ask', peer_stop: 'allow' },
    },
  )
  // A profile kept before actions were has none.
  assert.deepEqual(merge({ modules: {}, peers: NO_RIGHTS.peers }, null).actions, {})
  assert.deepEqual(merge(null, null), NO_RIGHTS)
})

test('selectors name an agent by *, its name, its id or its profile', () => {
  const who = { id: 'a1', name: 'billing refactor', profile: 'builder' }
  assert.equal(matches(['*'], who), true)
  assert.equal(matches(['agent:billing refactor'], who), true)
  assert.equal(matches(['id:a1'], who), true)
  assert.equal(matches(['profile:builder'], who), true)
  assert.equal(matches(['profile:lead', 'agent:other'], who), false)
  assert.equal(matches([], who), false)
  assert.equal(matches(['profile:builder'], { ...who, profile: null }), false)
})

test('reading and prompting another agent need both sides, and never oneself', () => {
  const lead: Party = {
    who: { id: 'l', name: 'lead', profile: 'lead' },
    rights: {
      modules: {},
      peers: { read: ['*'], prompt: ['profile:builder'], readableBy: [], promptableBy: [] },
      actions: {},
    },
  }
  const builder: Party = {
    who: { id: 'b', name: 'builder', profile: 'builder' },
    rights: {
      modules: {},
      peers: { read: [], prompt: [], readableBy: ['profile:lead'], promptableBy: ['profile:lead'] },
      actions: {},
    },
  }
  const loner: Party = { who: { id: 'x', name: 'loner', profile: null }, rights: NO_RIGHTS }
  assert.equal(mayRead(lead, builder), true)
  assert.equal(mayPrompt(lead, builder), true)
  assert.equal(mayRead(builder, lead), false, 'the builder may read no one')
  assert.equal(mayRead(lead, loner), false, 'the loner is readable by no one')
  assert.equal(
    mayRead({ ...lead, rights: { ...lead.rights, peers: { ...lead.rights.peers, readableBy: ['*'] } } }, lead),
    false,
  )
})

test("a path matches a route's: its :params, * for the rest, a trailing slash and a query aside", () => {
  assert.equal(matchPath('/api/workspaces/ws/:name', '/api/workspaces/ws/dev'), true)
  assert.equal(matchPath('/api/workspaces/ws/:name', '/api/workspaces/ws/dev/stop'), false)
  assert.equal(matchPath('/api/workspaces/ws/:name/stop', '/api/workspaces/ws/dev/stop?grace=5s'), true)
  assert.equal(matchPath('/api/notes/', '/api/notes'), true)
  assert.equal(matchPath('/api/notes/', '/api/notes/'), true)
  assert.equal(matchPath('/api/workspaces/ws/:name', '/api/workspaces/ws/'), false)
  assert.equal(matchPath('/api/files/*', '/api/files/a/b'), true)
  assert.equal(matchPath('/api/gitlab/mrs', '/api/gitlab/mr'), false)
})

test('an action: the narrowest key the rights name decides, else its default; starting and stopping are off by default', () => {
  const rights: Rights = {
    ...NO_RIGHTS,
    actions: { peer_start: 'ask', 'peer_start:work': 'allow', 'argus_call:todoist:write': 'ask' },
  }
  assert.equal(decide(rights, ['peer_start:work', 'peer_start']), 'allow')
  assert.equal(decide(rights, ['peer_start:local', 'peer_start']), 'ask')
  assert.equal(decide(NO_RIGHTS, ['peer_start:local', 'peer_start']), 'deny')
  assert.equal(decide(NO_RIGHTS, ['peer_stop']), 'deny')
  assert.equal(decide(NO_RIGHTS, ['peer_prompt']), 'allow')
  assert.equal(
    decide(rights, [
      'argus_call:POST /api/todoist/tasks',
      'argus_call:todoist:write',
      'argus_call:todoist',
      'argus_call',
    ]),
    'ask',
  )
  assert.equal(
    decide(rights, [
      'argus_call:GET /api/todoist/tasks',
      'argus_call:todoist:read',
      'argus_call:todoist',
      'argus_call',
    ]),
    'allow',
  )
  assert.equal(decide(NO_RIGHTS, ['something_new']), 'deny', 'an action nobody knows is refused')
})
