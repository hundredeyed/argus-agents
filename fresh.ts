// The agents created while the module runs, told apart from those there when it started and those terminals finds
// again after a restart: an agent first seen once terminals has found its old ones again is a new one.

/** What the watch needs of terminals' agents API. */
export interface AgentsSource {
  list(): { id: string }[]
  subscribe(listener: (event: { type: string; agent?: unknown }) => void): () => void
  found(): Promise<void>
}

/** Calls onNew once for every new agent; stop() ends the watch and waits for the calls running. */
export function onNewAgents(
  source: AgentsSource,
  onNew: (id: string) => Promise<void>,
): { assigned(id: string): Promise<void> | undefined; stop(): Promise<void> } {
  const known = new Set(source.list().map((a) => a.id))
  let settled = false
  const running = new Map<string, Promise<void>>()
  const unsubscribe = source.subscribe((event) => {
    const { agent } = event
    const id =
      event.type === 'agent' &&
      typeof agent === 'object' &&
      agent !== null &&
      'id' in agent &&
      typeof agent.id === 'string'
        ? agent.id
        : undefined
    if (id === undefined || known.has(id)) return
    known.add(id)
    if (!settled) return
    const call = onNew(id).finally(() => running.delete(id))
    running.set(id, call)
  })
  void source.found().then(() => {
    for (const agent of source.list()) known.add(agent.id)
    settled = true
  })
  return {
    assigned: (id) => running.get(id),
    async stop() {
      unsubscribe()
      await Promise.all(running.values())
    },
  }
}
