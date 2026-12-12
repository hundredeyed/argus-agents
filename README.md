# argus-agents

The `agents` module of [Argus](https://github.com/hundredeyed/argus), a tiny server for AI, built like vim. Version
0.3.3; it works with Argus ^0.2.2 and needs Postgres and [terminals](https://github.com/hundredeyed/argus-terminals)
^0.2.5.

What AI agents may do in Argus. Profiles of rights (a level, `none`, `read` or `write`, on each module, and rights
towards other agents that both sides must grant), the profile each agent has, an audit of every tool call, and the
tools themselves: each ACP agent of `terminals` gets an MCP server `argus` over its own ACP connection (MCP-over-ACP),
with `argus_endpoints` and `argus_call` (the routes its profile reaches, which are the routes their modules marked
`schema.agent`), and `peers_list`, `peer_history` and `peer_prompt`. It also keeps roles: agents the server starts
itself for a task of a module (the memory's digesting agent), each with its kind, model, profile and instructions.
An agent never holds the Argus token, and one on
another machine or in a VM needs no network path to Argus.

## Install

```sh
argus install hundredeyed/argus-terminals     # it needs terminals ^0.2.5
argus install hundredeyed/argus-agents
argus restart
```

Postgres must be enabled. Then make a profile (`PUT /api/agents/profiles/<name>`) and give it to an agent
(`PUT /api/agents/agents/<id>`), or make it the default one (`PUT /api/agents/default`), which every agent created from then on is given; an agent's sessions opened while the module runs have the tools. `argus skill agents` describes every
endpoint; [MODULE.md](MODULE.md) describes the module in full.

## Develop

A module is developed inside the Argus core, where `argus install` puts it:

```sh
git clone git@github.com:hundredeyed/argus.git && cd argus && npm install
node cli/src/main.ts install hundredeyed/argus-terminals
node cli/src/main.ts install hundredeyed/argus-agents
cd modules/agents && git switch main       # install checks out a release; work on main
```

In `modules/agents/`, with the core's tools: `npm run verify`, `npm test` (the Docker stores of the core), and from
the core's folder `node cli/src/main.ts check agents`. Its own packages (`@agentclientprotocol/sdk`,
`@modelcontextprotocol/server`, `zod`) are in its own `node_modules`; `argus install` runs npm there.

## Release

Raise `version` in `package.json` (and `argus.updated`), commit, tag `v<version>` and push the tag:
`argus update` takes it wherever the modules that need this one allow.
