// Argus's tools over HTTP, for the agents whose adapter takes MCP servers over HTTP and not over their own ACP
// connection (pi, Grok Build). A listener of its own on the loopback address: a route of the Argus server would ask
// for the Argus token, which no agent holds. Who calls is the key in the Authorization header, one per agent, given
// to the agent's adapter when its session opens; a key reaches nothing but that agent's own tools, which answer by
// its rights.
import http from 'node:http'

import { createMcpHandler } from '@modelcontextprotocol/server'
import type { McpServer } from '@modelcontextprotocol/server'

export interface McpHttpDeps {
  // The agent a key was given to; undefined: none.
  agentOf(key: string): Promise<string | undefined>
  // The MCP server of one agent (its tools close over who it is).
  server(agent: string): McpServer
  warn(fields: Record<string, unknown>, message: string): void
}

export interface McpHttp {
  /** Where the tools are served: http://127.0.0.1:<port>/mcp. */
  url: string
  close(): Promise<void>
}

const MAX_BODY = 4 << 20
const PATH = '/mcp'

async function bodyOf(request: http.IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += part.length
    if (size > MAX_BODY) return undefined
    chunks.push(part)
  }
  return Buffer.concat(chunks)
}

/** Starts the listener. Rejects when the port cannot be had. */
export async function serveMcpHttp(port: number, deps: McpHttpDeps): Promise<McpHttp> {
  // One handler per agent, made when it first asks.
  const handlers = new Map<string, ReturnType<typeof createMcpHandler>>()
  const handlerFor = (agent: string) => {
    let handler = handlers.get(agent)
    if (handler === undefined) {
      handler = createMcpHandler(() => deps.server(agent))
      handlers.set(agent, handler)
    }
    return handler
  }

  const answer = async (request: http.IncomingMessage, response: http.ServerResponse): Promise<void> => {
    if ((request.url ?? '').split('?')[0] !== PATH) {
      response.writeHead(404).end()
      return
    }
    const given = request.headers.authorization ?? ''
    const key = given.startsWith('Bearer ') ? given.slice(7) : ''
    const agent = key === '' ? undefined : await deps.agentOf(key)
    if (agent === undefined) {
      response.writeHead(401, { 'www-authenticate': 'Bearer' }).end()
      return
    }
    const body = request.method === 'GET' || request.method === 'HEAD' ? Buffer.alloc(0) : await bodyOf(request)
    if (body === undefined) {
      response.writeHead(413).end()
      return
    }
    const headers = new Headers()
    for (const [name, value] of Object.entries(request.headers)) if (typeof value === 'string') headers.set(name, value)
    // A client that goes away ends the request: a tool waiting for the operator stops waiting.
    const gone = new AbortController()
    response.on('close', () => {
      if (!response.writableFinished) gone.abort()
    })
    const asked = new Request(`http://127.0.0.1${PATH}`, {
      method: request.method ?? 'GET',
      headers,
      signal: gone.signal,
      ...(body.length > 0 && { body: body.toString('utf8') }),
    })
    const answered = await handlerFor(agent).fetch(asked, { authInfo: { token: key, clientId: agent, scopes: [] } })
    response.writeHead(answered.status, Object.fromEntries(answered.headers))
    // Passed on as it comes: an answer that is an SSE stream carries progress while a tool waits (for the operator,
    // say), and a client counts its time limit from the last of them.
    if (answered.body === null) {
      response.end()
      return
    }
    for await (const chunk of answered.body) response.write(chunk)
    response.end()
  }

  const server = http.createServer((request, response) => {
    answer(request, response).catch((err: unknown) => {
      deps.warn({ err }, 'an MCP request over HTTP failed')
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  const bound = typeof address === 'object' && address !== null ? address.port : port
  return {
    url: `http://127.0.0.1:${String(bound)}${PATH}`,
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve()
        })
      })
      for (const handler of handlers.values()) await handler.close().catch(() => undefined)
    },
  }
}
