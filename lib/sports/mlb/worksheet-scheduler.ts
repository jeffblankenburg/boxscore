// Send-batching scheduler for the MLB gambler's-worksheet product.
//
// Pure function: given a day's scheduled first pitches, produce the email
// "waves" (batches) and the exact send time for each. The product promise is a
// hard FLOOR — every subscriber gets a game's worksheet at least
// `guaranteeMinutes` before its first pitch — but we SEND AS EARLY AS the
// lineups allow (confirmed lineups post ~`lineupLeadMinutes` out), so the floor
// is only the worst case. Merging a later game into an earlier batch forces the
// whole send to wait for that game's lineup, so a game joins the in-flight batch
// only when its lineup posts within `bundleToleranceMinutes` of the batch's
// current send time; otherwise it anchors the next batch. The objective is
// MAX LEAD TIME, not fewest digests.
//
// See docs/mlb-gamblers-worksheet/design.md ("Per-game-wave email cadence").
// No I/O here (house rule): callers supply the slate, scripts do the fetching.

export interface ScheduledGame {
  gamePk: number
  firstPitch: Date
  away?: string
  home?: string
}

export interface SchedulerParams {
  /** Hard floor: a worksheet must arrive at least this many minutes before first pitch. */
  guaranteeMinutes: number
  /** Confirmed lineups post roughly this many minutes before first pitch — the earliest we can build. */
  lineupLeadMinutes: number
  /** A game joins the in-flight batch only if its lineup posts within this many minutes of the
   *  batch's current send time; otherwise it anchors the next batch. Trades digest count vs. lead. */
  bundleToleranceMinutes: number
  /** Build + delivery cushion subtracted from the guarantee deadline. */
  buildCushionMinutes: number
}

export interface Batch {
  sendTime: Date
  games: ScheduledGame[]
  /** Lead time (minutes before first pitch) for the game in this batch that gets the LEAST. */
  minLeadMinutes: number
  /** Lead time for the game that gets the most. */
  maxLeadMinutes: number
}

const MS_PER_MIN = 60_000

export function planSends(games: ScheduledGame[], params: SchedulerParams): Batch[] {
  const { guaranteeMinutes, lineupLeadMinutes, bundleToleranceMinutes, buildCushionMinutes } = params
  if (games.length === 0) return []

  // lineupReady order == firstPitch order (constant offset), so sorting by first pitch suffices,
  // which also means the earliest first pitch in a batch always carries the tightest deadline.
  const sorted = [...games].sort((a, b) => a.firstPitch.getTime() - b.firstPitch.getTime())

  const lineupReady = (g: ScheduledGame) => g.firstPitch.getTime() - lineupLeadMinutes * MS_PER_MIN
  const deadline = (g: ScheduledGame) =>
    g.firstPitch.getTime() - (guaranteeMinutes + buildCushionMinutes) * MS_PER_MIN

  const raw: { games: ScheduledGame[]; send: number }[] = []
  let cur: { games: ScheduledGame[]; send: number } | null = null

  for (const g of sorted) {
    const gReady = lineupReady(g)
    if (!cur) {
      cur = { games: [g], send: gReady }
      raw.push(cur)
      continue
    }
    const newSend = Math.max(cur.send, gReady)
    const feasible = newSend <= deadline(cur.games[0]!) // anchor gates the guarantee
    const withinTolerance = gReady - cur.send <= bundleToleranceMinutes * MS_PER_MIN
    if (feasible && withinTolerance) {
      cur.games.push(g)
      cur.send = newSend
    } else {
      cur = { games: [g], send: gReady }
      raw.push(cur)
    }
  }

  return raw.map((b) => {
    const minLead = (b.games[0]!.firstPitch.getTime() - b.send) / MS_PER_MIN
    const last = b.games[b.games.length - 1]!
    const maxLead = (last.firstPitch.getTime() - b.send) / MS_PER_MIN
    return { sendTime: new Date(b.send), games: b.games, minLeadMinutes: minLead, maxLeadMinutes: maxLead }
  })
}
