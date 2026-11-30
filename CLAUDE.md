# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

This is the `agents` module of Argus, in a repository of its own. It is developed inside the Argus core
(`hundredeyed/argus`), as `modules/agents/` there, and follows the core's CLAUDE.md: its language rules, code style,
Fastify conventions and the module contract (`docs/module-contract.md` there). The core's tools check it:
`npm run verify` and `npm test` here (see README.md). `MODULE.md` is written with the core's `argus-module-docs`
skill. A release is a tag `v<version>` matching `package.json`.

## Notes

- The module gives AI agents MCP tools over MCP-over-ACP (an ACP draft RFD): `terminals` (`agents.serveMcp`) declares `{ type: 'acp', name: 'argus', serverId: 'argus' }` in `session/new`/`session/load` of an agent whose adapter advertises `mcpCapabilities.acp` and hands each `mcp/message` request to `gateway.serve` with the agent it came from. Who calls is that ACP connection; `sessionId`/`toolCallId` in a request are never trusted for rights.
- `gateway.ts` answers MCP 2026-07-28 through the official SDKs: `fromMcpServer` (`@agentclientprotocol/sdk/experimental/mcp-server`) over an `McpServer` (`@modelcontextprotocol/server`) per calling agent; the module builds the `McpOperationContext` itself from the `mcp/message` params and checks `_meta`'s protocol version and client capabilities as the SDK's provider does. Tools: `argus_endpoints`, `argus_call` (the catalog is `/core/status` + `/core/skill/<module>` read through `app.argus.inject`, routes with `schema.agent`, checked with `levelOf`/`reaches` from `rights.ts`), `peers_list`, `peer_history`, `peer_prompt` (`mayRead`/`mayPrompt`: both sides). Every call is audited. `argus_call` passes a picture a route answers on as an MCP image block (`Answer.raw`, the route's bytes; JPEG, PNG, WebP, GIF up to 3 MB), so an agent sees a receipt or a screenshot; anything else that is not text is only named. It also names the calling agent to the route, in the header `x-argus-agent` (its id), which a module may read to answer an agent less than the operator (`todoist` holds agents to the projects of its `agentProjects`); nothing an agent passes to the tool reaches a header, and peer prompts and the catalog's own reads carry none.
- The default profile (`is_default`, one at most, `PUT /default`) is given to every agent created while the module runs: `fresh.ts` (`onNewAgents`) tells a new agent from those there at the start and those terminals finds again (all seen before `agents.found()` resolves). There is no other fallback: an agent without an assignment has no rights.
- `rights.ts` is pure; `db.ts` keeps `agents.profiles`, `agents.assignments`, `agents.audit`. No route of this module is marked `schema.agent`: agents must never change their own rights.
- Tests: `test/rights.test.ts` (pure), `test/gateway.test.ts` (MCP requests as an agent sends them, against a test module with marked routes; prompts to other agents are caught), `test/agents.test.ts` (the routes, against the Docker Postgres and terminals over the fake herdr-core; `onlyModules` keeps every other installed module off).
