// Backtest the worksheet send-scheduler against the full 2025 regular season.
//
// Pulls the authoritative scheduled first pitches from statsapi (historical_games
// stores no game times), runs planSends() over every day's slate, and reports
// what shakes out: digests/day, lead-time distribution, batch sizes — swept
// across the bundle-tolerance and guarantee knobs so we can see the
// fewest-digests vs. most-lead tradeoff on real slates.
//
//   npx tsx --env-file=.env.local scripts/worksheet-schedule-backtest.ts
//
// Idempotent, read-only (statsapi GET), prints a summary.

import { planSends, ScheduledGame, SchedulerParams } from "../lib/sports/mlb/worksheet-scheduler"

interface DaySlate {
  date: string
  games: ScheduledGame[]
}

// Chunk the season by month to keep statsapi payloads small.
const RANGES: [string, string][] = [
  ["2025-03-01", "2025-03-31"],
  ["2025-04-01", "2025-04-30"],
  ["2025-05-01", "2025-05-31"],
  ["2025-06-01", "2025-06-30"],
  ["2025-07-01", "2025-07-31"],
  ["2025-08-01", "2025-08-31"],
  ["2025-09-01", "2025-09-30"],
  ["2025-10-01", "2025-10-05"],
]

let skippedTBD = 0
let skippedOff = 0

async function fetchRange(start: string, end: string): Promise<DaySlate[]> {
  const url = `https://statsapi.mlb.com/api/v1/schedule?sportId=1&startDate=${start}&endDate=${end}&gameType=R`
  const res = await fetch(url)
  if (!res.ok) throw new Error(`statsapi ${res.status} for ${start}..${end}`)
  const json: any = await res.json()
  const slates: DaySlate[] = []
  for (const d of json.dates ?? []) {
    const games: ScheduledGame[] = []
    for (const g of d.games ?? []) {
      const state: string = g.status?.detailedState ?? ""
      if (state === "Postponed" || state === "Cancelled" || state === "Suspended") {
        skippedOff++
        continue
      }
      if (g.status?.startTimeTBD) {
        skippedTBD++
        continue
      }
      games.push({
        gamePk: g.gamePk,
        firstPitch: new Date(g.gameDate),
        away: g.teams?.away?.team?.name,
        home: g.teams?.home?.team?.name,
      })
    }
    if (games.length) slates.push({ date: d.date, games })
  }
  return slates
}

function pct(arr: number[], p: number): number {
  if (arr.length === 0) return NaN
  const s = [...arr].sort((a, b) => a - b)
  const i = Math.min(s.length - 1, Math.floor((p / 100) * s.length))
  return s[i]!
}
const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN)

function evaluate(slates: DaySlate[], params: SchedulerParams) {
  let totalDigests = 0
  let totalGames = 0
  let loneDigests = 0
  const perDay: number[] = []
  const leads: number[] = []
  const sizes: number[] = []
  let minLeadEver = Infinity

  for (const s of slates) {
    const batches = planSends(s.games, params)
    perDay.push(batches.length)
    totalDigests += batches.length
    totalGames += s.games.length
    for (const b of batches) {
      sizes.push(b.games.length)
      if (b.games.length === 1) loneDigests++
      for (const g of b.games) {
        const lead = (g.firstPitch.getTime() - b.sendTime.getTime()) / 60000
        leads.push(lead)
        if (lead < minLeadEver) minLeadEver = lead
      }
    }
  }

  return {
    days: slates.length,
    totalGames,
    totalDigests,
    digestsPerDayMean: mean(perDay),
    digestsPerDayMax: Math.max(...perDay),
    gamesPerDigest: totalGames / totalDigests,
    lonePct: (100 * loneDigests) / totalDigests,
    leadMin: minLeadEver,
    leadP10: pct(leads, 10),
    leadMedian: pct(leads, 50),
    leadMean: mean(leads),
  }
}

function et(d: Date): string {
  return d.toLocaleString("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "2-digit",
  })
}
const hm = (min: number) => `${Math.floor(min / 60)}h${String(Math.round(min % 60)).padStart(2, "0")}`

async function main() {
  console.log("Fetching 2025 regular-season schedule from statsapi…")
  const slates: DaySlate[] = []
  for (const [start, end] of RANGES) {
    const chunk = await fetchRange(start, end)
    slates.push(...chunk)
  }
  const totalGames = slates.reduce((n, s) => n + s.games.length, 0)
  console.log(
    `  ${slates.length} game-days, ${totalGames} games ` +
      `(skipped ${skippedOff} postponed/cancelled, ${skippedTBD} time-TBD)\n`
  )

  const base: SchedulerParams = {
    guaranteeMinutes: 90,
    lineupLeadMinutes: 180,
    bundleToleranceMinutes: 30,
    buildCushionMinutes: 10,
  }

  // Sweep 1: bundle tolerance (how aggressively we merge), guarantee fixed at 90.
  console.log("BUNDLE TOLERANCE SWEEP  (guarantee 90m, lineups 180m out, cushion 10m)")
  console.log("  tol  digests/day  max/day  games/dig  lone%  leadMin  leadP10  leadMed  leadMean")
  for (const tol of [0, 15, 30, 45, 60]) {
    const r = evaluate(slates, { ...base, bundleToleranceMinutes: tol })
    console.log(
      `  ${String(tol).padStart(3)}m ` +
        `${r.digestsPerDayMean.toFixed(2).padStart(10)} ` +
        `${String(r.digestsPerDayMax).padStart(8)} ` +
        `${r.gamesPerDigest.toFixed(2).padStart(10)} ` +
        `${r.lonePct.toFixed(0).padStart(5)}% ` +
        `${hm(r.leadMin).padStart(8)} ${hm(r.leadP10).padStart(8)} ` +
        `${hm(r.leadMedian).padStart(8)} ${hm(r.leadMean).padStart(9)}`
    )
  }

  // Sweep 2: guarantee floor, tolerance fixed at 30.
  console.log("\nGUARANTEE SWEEP  (bundle tol 30m, lineups 180m out, cushion 10m)")
  console.log("  floor  digests/day  max/day  games/dig  lone%  leadMin  leadP10  leadMed")
  for (const floor of [60, 90, 120]) {
    const r = evaluate(slates, { ...base, guaranteeMinutes: floor })
    console.log(
      `  ${String(floor).padStart(3)}m  ` +
        `${r.digestsPerDayMean.toFixed(2).padStart(10)} ` +
        `${String(r.digestsPerDayMax).padStart(8)} ` +
        `${r.gamesPerDigest.toFixed(2).padStart(10)} ` +
        `${r.lonePct.toFixed(0).padStart(5)}% ` +
        `${hm(r.leadMin).padStart(8)} ${hm(r.leadP10).padStart(8)} ${hm(r.leadMedian).padStart(8)}`
    )
  }

  // Detail: the single busiest slate of the year, as the planner would send it.
  const busiest = [...slates].sort((a, b) => b.games.length - a.games.length)[0]
  if (!busiest) return
  const batches = planSends(busiest.games, base)
  console.log(
    `\nBUSIEST SLATE — ${busiest.date}, ${busiest.games.length} games → ` +
      `${batches.length} digests (base params):`
  )
  batches.forEach((b, i) => {
    const first = et(b.games[0]!.firstPitch)
    const last = et(b.games[b.games.length - 1]!.firstPitch)
    const span = b.games.length === 1 ? first : `${first}–${last}`
    console.log(
      `  #${i + 1}  send ${et(b.sendTime).padStart(8)} ET  ` +
        `${String(b.games.length).padStart(2)} games (${span})  ` +
        `lead ${hm(b.minLeadMinutes)}–${hm(b.maxLeadMinutes)}`
    )
  })
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
