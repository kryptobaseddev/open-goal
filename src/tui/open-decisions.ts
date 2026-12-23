/** T317: the open owner decisions of each session, as the TUI saw them raised
 *  and resolved. A session can hold more than one (a worker request beside an
 *  engine review); `close` says when the last one closed, so a summary queued
 *  behind them opens only then.
 *  T318: while a session's reconnect snapshot is in flight (`begin`), the session
 *  is held, and the raises and closes that arrive are kept and replayed, in order,
 *  over that snapshot's list (`reset` with the same token), so an event newer than
 *  the list is never overwritten by it, and an older reply never ends the resync. */
export class OpenDecisions {
  private readonly open = new Map<string, Set<string>>()
  private readonly inFlight = new Map<string, { token: number; events: Array<[op: "add" | "close", decisionId: string]> }>()
  private tokens = 0
  add(sessionID: string, decisionId: string) {
    this.inFlight.get(sessionID)?.events.push(["add", decisionId])
    this.open.set(sessionID, (this.open.get(sessionID) ?? new Set()).add(decisionId))
  }
  /** True while a decision is open, or the session's snapshot is in flight (what is open is not known yet). */
  has(sessionID: string): boolean { return this.open.has(sessionID) || this.inFlight.has(sessionID) }
  /** A reconnect: what was seen before may have settled unseen (a server crash), so nothing is held. */
  clear() { this.open.clear(); this.inFlight.clear() }
  /** The session's snapshot was requested; returns the token its reply must bring to `reset`. */
  begin(sessionID: string): number {
    const token = ++this.tokens
    this.inFlight.set(sessionID, { token, events: [] })
    return token
  }
  /** The token of the session's resync in flight, if any: a snapshot requested now may complete it. */
  current(sessionID: string): number | undefined { return this.inFlight.get(sessionID)?.token }
  /** The server's own list of the session's open decisions, then every event that arrived while
   *  it was in flight; true when none is open. A reply to a request that is not the current one
   *  (an older refresh, a superseded reconnect) changes nothing and returns false. */
  reset(sessionID: string, decisionIds: readonly string[], token: number): boolean {
    const pending = this.inFlight.get(sessionID)
    if (pending?.token !== token) return false
    this.inFlight.delete(sessionID)
    const ids = new Set(decisionIds)
    for (const [op, id] of pending.events) op === "add" ? ids.add(id) : ids.delete(id)
    if (ids.size) this.open.set(sessionID, ids)
    else this.open.delete(sessionID)
    return !ids.size
  }
  /** True when this closed the session's last open decision (never while its snapshot is in flight: `reset` says then). */
  close(sessionID: string, decisionId: string): boolean {
    const pending = this.inFlight.get(sessionID)
    pending?.events.push(["close", decisionId])
    const ids = this.open.get(sessionID)
    if (!ids?.delete(decisionId) || ids.size) return false
    this.open.delete(sessionID)
    return !pending
  }
}
