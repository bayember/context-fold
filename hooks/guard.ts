// Re-entrancy guard for the fold trigger: `turn.start` can fire twice before the fold it asked for
// lands, and a second `$.command.run({command:'compact'})` would fold the same conversation twice.
// One in-flight fold per session; pure, so `node --test` can import it.

export type FoldGuard = {
  /** Take the session's fold slot; false when a fold for it is already in flight. */
  begin(session: string): boolean
  /** Release the slot: the fold landed, failed, or the command returned. */
  end(session: string): void
  /**
   * Release every slot. A compaction that cannot name its session (its info read failed) still
   * releases, so one failed event cannot wedge folding for the process; one session per process
   * is the plugin's documented shape.
   */
  endAll(): void
  /** Whether a fold for the session is in flight (tests and callers that must wait). */
  has(session: string): boolean
}

export function createFoldGuard(): FoldGuard {
  const inFlight = new Set<string>()
  return {
    begin(session: string): boolean {
      if (inFlight.has(session)) return false
      inFlight.add(session)
      return true
    },
    end(session: string): void {
      inFlight.delete(session)
    },
    endAll(): void {
      inFlight.clear()
    },
    has(session: string): boolean {
      return inFlight.has(session)
    },
  }
}
