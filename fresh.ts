// The agents created while the module runs, told apart from those there when it started and those terminals finds
// again after a restart: an agent first seen once terminals has found its old ones again is a new one.

/** What the watch needs of terminals' agents API. */
export interface AgentsSource {
  list(): { id: string }[]
  subscribe(listener: (event: { type: string; agent?: unknown }) => void): () => void
  found(): Promise<void>
}

/** Calls onNew once for every new agent; assigned(id) resolves once that call is over, making it when the agent was
 * not seen yet; stop() ends the watch and waits for the calls running. */
export function onNewAgents(
  source: AgentsSource,
  onNew: (id: string) => Promise<void>,
): { assigned(id: string): Promise<void> | undefined; stop(): Promise<void> } {
  const known = new Set(source.list().map((a) => a.id))
  let settled = false
  const running = new Map<string, Promise<void>>()
  // An agent first met once the old ones are found is new: onNew runs for it, once. Answers the call while it runs.
  const meet = (id: string): Promise<void> | undefined => {
    if (known.has(id)) return running.get(id)
    known.add(id)
    if (!settled) return undefined
    const call = onNew(id).finally(() => running.delete(id))
    running.set(id, call)
    return call
  }
  const unsubscribe = source.subscribe((event) => {
    const { agent } = event
    if (
      event.type === 'agent' &&
      typeof agent === 'object' &&
      agent !== null &&
      'id' in agent &&
      typeof agent.id === 'string'
    )
      void meet(agent.id)
  })
  void source.found().then(() => {
    for (const agent of source.list()) known.add(agent.id)
    settled = true
  })
  return {
    // terminals asks for a new agent's instructions before it says the agent is there (its first event comes once the
    // session is open): the asking is then the first sight of it, and its rights must be given before they are read.
    assigned: (id) => (settled ? meet(id) : running.get(id)),
    async stop() {
      unsubscribe()
      await Promise.all(running.values())
    },
  }
}
