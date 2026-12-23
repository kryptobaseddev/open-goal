/** T317: the open owner decisions of each session, as the TUI saw them raised
 *  and resolved. A session can hold more than one (a worker request beside an
 *  engine review); `close` says when the last one closed, so a summary queued
 *  behind them opens only then.
 *  T318: while a session's reconnect snapshot is in flight (`begin`), the raises
 *  and closes that arrive are kept and replayed, in order, over the snapshot's
 *  list (`reset`), so an event newer than the list is never overwritten by it. */
export class OpenDecisions {
  private readonly open = new Map<string, Set<string>>()
  private readonly inFlight = new Map<string, Array<[op: "add" | "close", decisionId: string]>>()
  add(sessionID: string, decisionId: string) {
    this.inFlight.get(sessionID)?.push(["add", decisionId])
    this.open.set(sessionID, (this.open.get(sessionID) ?? new Set()).add(decisionId))
  }
  has(sessionID: string): boolean { return this.open.has(sessionID) }
  /** A reconnect: what was seen before may have settled unseen (a server crash), so nothing is held. */
  clear() { this.open.clear(); this.inFlight.clear() }
  /** The session's snapshot was requested; events from now on are replayed over its list. */
  begin(sessionID: string) { this.inFlight.set(sessionID, []) }
  /** True while the session's snapshot is in flight. */
  resyncing(sessionID: string): boolean { return this.inFlight.has(sessionID) }
  /** The server's own list of the session's open decisions, then every event that
   *  arrived while it was in flight; true when none is open. */
  reset(sessionID: string, decisionIds: readonly string[]): boolean {
    const events = this.inFlight.get(sessionID) ?? []
    this.inFlight.delete(sessionID)
    const ids = new Set(decisionIds)
    for (const [op, id] of events) op === "add" ? ids.add(id) : ids.delete(id)
    if (ids.size) this.open.set(sessionID, ids)
    else this.open.delete(sessionID)
    return !ids.size
  }
  /** True when this closed the session's last open decision (never while its snapshot is in flight: `reset` says then). */
  close(sessionID: string, decisionId: string): boolean {
    const pending = this.inFlight.get(sessionID)
    pending?.push(["close", decisionId])
    const ids = this.open.get(sessionID)
    if (!ids?.delete(decisionId) || ids.size) return false
    this.open.delete(sessionID)
    return !pending
  }
}
