/** T317: the open owner decisions of each session, as the TUI saw them raised
 *  and resolved. A session can hold more than one (a worker request beside an
 *  engine review); `close` says when the last one closed, so a summary queued
 *  behind them opens only then. */
export class OpenDecisions {
  private readonly open = new Map<string, Set<string>>()
  add(sessionID: string, decisionId: string) { this.open.set(sessionID, (this.open.get(sessionID) ?? new Set()).add(decisionId)) }
  has(sessionID: string): boolean { return this.open.has(sessionID) }
  /** A reconnect: what was seen before may have settled unseen (a server crash), so nothing is held. */
  clear() { this.open.clear() }
  /** The server's own list of the session's open decisions; true when none is open. */
  reset(sessionID: string, decisionIds: readonly string[]): boolean {
    if (decisionIds.length) this.open.set(sessionID, new Set(decisionIds))
    else this.open.delete(sessionID)
    return !decisionIds.length
  }
  /** True when this closed the session's last open decision. */
  close(sessionID: string, decisionId: string): boolean {
    const ids = this.open.get(sessionID)
    if (!ids?.delete(decisionId) || ids.size) return false
    this.open.delete(sessionID)
    return true
  }
}
