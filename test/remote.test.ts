// The bridge to another server's agents, against a made-up ssh: what is run there, and how its answers are read.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { sshAgents } from '../remote.ts'
import type { Ran } from '../remote.ts'

function setup(answers: Record<string, Ran>) {
  const ran: { args: string[]; script: string }[] = []
  const run = async (args: string[], script: string): Promise<Ran> => {
    ran.push({ args, script })
    const verb = /agent\.(list|get|prompt|start|kill|rm)'/.exec(script)?.[1] ?? ''
    return answers[verb] ?? { code: 0, stdout: '{"message":"no such verb"}\n404', stderr: '' }
  }
  return { agents: sshAgents('root@10.0.0.5', 'http://127.0.0.1:7700', run), ran }
}

// The JSON a script sends, as the other machine decodes it.
const sentBy = (script: string): unknown =>
  JSON.parse(Buffer.from(/printf %s '([A-Za-z0-9+/=]*)'/.exec(script)?.[1] ?? '', 'base64').toString())

const ok = (body: unknown, status = 200): Ran => ({
  code: 0,
  stdout: `${JSON.stringify(body)}\n${String(status)}`,
  stderr: '',
})

test("another server's agents are listed, read and prompted with curl on its own machine", async () => {
  const view = { id: 'a1', name: 'runshield-ws', kind: 'claude', state: 'live', busy: false }
  const s = setup({
    list: ok({ agents: [view, { nope: true }], kinds: [] }),
    get: ok({ agent: view, entries: [{ kind: 'user', text: 'hi' }, { kind: 'turn', stopReason: 'end_turn' }, 7] }),
    prompt: ok({ agent: view }),
  })
  assert.deepEqual(await s.agents.list(), [view])
  assert.deepEqual(await s.agents.conversation('a1', 3), [
    { kind: 'user', text: 'hi' },
    { kind: 'turn', stopReason: 'end_turn' },
  ])
  // Words a shell would read as its own travel as base64 and reach the other server as they were.
  const words = `it's "done"; $(rm -rf /) \`x\`\nline two`
  assert.deepEqual(await s.agents.prompt('a1', words), { status: 200, message: null })

  assert.deepEqual(s.ran[0]?.args, ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', 'root@10.0.0.5', 'sh', '-s'])
  assert.match(s.ran[0].script, /-H "Authorization: Bearer \$\(argus token\)"/)
  assert.match(s.ran[0].script, /--data-binary @- 'http:\/\/127\.0\.0\.1:7700\/api\/terminals\/agent\.list'\n$/)
  assert.deepEqual(sentBy(s.ran[1]?.script ?? ''), { agent: 'a1', from: 3 })
  assert.deepEqual(sentBy(s.ran[2]?.script ?? ''), { agent: 'a1', text: words })
  assert.doesNotMatch(s.ran[2]?.script ?? '', /rm -rf/)
})

test('a busy agent, a server that refuses and a machine that cannot be reached are said so', async () => {
  const busy = setup({
    prompt: ok({ statusCode: 409, code: 'TERMINALS_AGENT_BUSY', message: 'the agent is in a turn' }, 409),
  })
  assert.deepEqual(await busy.agents.prompt('a1', 'x'), { status: 409, message: 'the agent is in a turn' })
  const refused = setup({ list: ok({ message: 'missing or wrong token' }, 401) })
  await assert.rejects(refused.agents.list(), /missing or wrong token/)
  const down = setup({
    list: { code: 255, stdout: '', stderr: 'ssh: connect to host 10.0.0.5: Operation timed out\n' },
  })
  await assert.rejects(down.agents.list(), /ssh root@10\.0\.0\.5 failed \(255\): ssh: connect to host/)
  assert.throws(() => sshAgents('-oProxyCommand=evil', 'http://127.0.0.1:7700'), /not an ssh target/)
  assert.throws(() => sshAgents('work', "http://127.0.0.1:7700/';x"), /not a server address/)
})

test('an agent is started, stopped and forgotten there; a start may take minutes', async () => {
  const view = { id: 'a9', name: 'helper', kind: 'codex', state: 'live', busy: false }
  const s = setup({
    start: ok({ agent: view }),
    kill: ok({ agent: { ...view, state: 'finished' } }),
    rm: ok({ removed: 'a9' }),
  })
  assert.deepEqual(await s.agents.start({ kind: 'codex', cwd: '/root', name: 'helper' }), {
    status: 200,
    agent: view,
    message: null,
  })
  assert.deepEqual(sentBy(s.ran[0]?.script ?? ''), { kind: 'codex', cwd: '/root', name: 'helper' })
  assert.match(s.ran[0]?.script ?? '', /--max-time 1200 /)
  assert.deepEqual(await s.agents.kill('a9'), { status: 200, message: null })
  assert.deepEqual(await s.agents.remove('a9'), { status: 200, message: null })
  const refused = setup({ start: ok({ message: 'no agent kind "x"' }, 400) })
  assert.deepEqual(await refused.agents.start({ kind: 'x', cwd: '/', name: 'y' }), {
    status: 400,
    agent: null,
    message: 'no agent kind "x"',
  })
})
