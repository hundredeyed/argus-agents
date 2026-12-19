// Argus's tools over HTTP: who a key is, and an MCP exchange as an HTTP client (pi's MCP adapter) makes it.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { serveMcpHttp } from '../http.ts'

async function setup() {
  const served: string[] = []
  const listener = await serveMcpHttp(0, {
    agentOf: async (key) => (key === 'key-of-a1' ? 'a1' : undefined),
    server: (agent) => {
      const server = new McpServer({ name: 'argus', version: '0.1.0' })
      server.registerTool('whoami', { description: 'Says which agent calls.', inputSchema: z.object({}) }, async () => {
        served.push(agent)
        return { content: [{ type: 'text', text: `you are ${agent}` }] }
      })
      // A tool that takes a while and says so meanwhile, as one waiting for the operator does.
      server.registerTool('slow', { description: 'Takes a while.', inputSchema: z.object({}) }, async (_args, ctx) => {
        const token = ctx.mcpReq._meta?.progressToken
        if (token !== undefined)
          await ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken: token, progress: 1 } })
        await new Promise((resolve) => setTimeout(resolve, 600))
        return { content: [{ type: 'text', text: 'done' }] }
      })
      return server
    },
    warn: () => undefined,
  })
  const post = (body: object, key?: string) =>
    fetch(listener.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(key !== undefined && { authorization: `Bearer ${key}` }),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    })
  return { listener, post, served }
}

// The JSON-RPC answer of a response that is JSON or one server-sent event.
async function answerOf(response: Response): Promise<{ result?: Record<string, unknown>; error?: unknown }> {
  const text = await response.text()
  const data = text.startsWith('{') ? text : (/^data: (.*)$/m.exec(text)?.[1] ?? '{}')
  return JSON.parse(data) as { result?: Record<string, unknown>; error?: unknown }
}

test('a request without a key that was given to an agent is refused; another path is not there', async (t) => {
  const { listener, post } = await setup()
  t.after(() => listener.close())
  const call = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
  assert.equal((await post(call)).status, 401)
  assert.equal((await post(call, 'not-a-key')).status, 401)
  const elsewhere = await fetch(listener.url.replace('/mcp', '/other'), {
    headers: { authorization: 'Bearer key-of-a1' },
  })
  assert.equal(elsewhere.status, 404)
  assert.match(listener.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
})

test('with its key an agent lists and calls its own tools, as an HTTP client of MCP 2025 does', async (t) => {
  const { listener, post, served } = await setup()
  t.after(() => listener.close())
  const hello = await post(
    {
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    },
    'key-of-a1',
  )
  assert.equal(hello.status, 200)
  assert.equal(((await answerOf(hello)).result?.serverInfo as { name?: string } | undefined)?.name, 'argus')

  const listed = await answerOf(await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'key-of-a1'))
  const tools = Array.isArray(listed.result?.tools) ? (listed.result.tools as { name: string }[]) : []
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['whoami', 'slow'],
  )
  const called = await answerOf(
    await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'whoami', arguments: {} } }, 'key-of-a1'),
  )
  assert.deepEqual(called.result?.content, [{ type: 'text', text: 'you are a1' }])
  assert.deepEqual(served, ['a1'])
})

test('a tool that takes a while: its progress reaches the client before its answer, not with it', async (t) => {
  const { listener, post } = await setup()
  t.after(() => listener.close())
  await post(
    {
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    },
    'key-of-a1',
  )
  const started = Date.now()
  const response = await post(
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'slow', arguments: {}, _meta: { progressToken: 'p1' } },
    },
    'key-of-a1',
  )
  assert.ok(response.body !== null)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let seen = ''
  let progressAt: number | undefined
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    seen += decoder.decode(value)
    if (progressAt === undefined && seen.includes('notifications/progress')) progressAt = Date.now() - started
  }
  assert.ok(progressAt !== undefined && progressAt < 400, `the progress came at ${String(progressAt)} ms`)
  assert.ok(seen.includes('"done"'))
})
