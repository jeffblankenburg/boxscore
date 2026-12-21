// ESPN fetch layer for football — the ONLY I/O in the football module.
// Everything else (adapter, renderers) is a pure transform over the raw
// envelope this file produces. Mirrors lib/basketball.ts's ESPN client;
// the shapes diverge because football has per-event box summaries, drives,
// and (for college) poll rankings.
//
// A day's raw is: the scoreboard for that date, one box `summary` per
// event on the slate, the season standings, and (NCAAF only) the current
// poll rankings. We cache the whole envelope as one JSON blob in daily_raw
// keyed by (sport, date) — same table MLB and basketball use — so the
// adapter can rebuild the canonical bundle offline with no network.

import type { FootballLeagueConfig } from "../leagues";
import { espnJson } from "@/lib/espn-fetch";

const FOOTBALL_BASE = "https://site.api.espn.com/apis/site/v2/sports/football";
const FOOTBALL_WEB_BASE = "https://site.web.api.espn.com/apis/v2/sports/football";
const FOOTBALL_LEADERS_BASE = "https://site.web.api.espn.com/apis/common/v3/sports/football";

// How many days past the recap date the "Next Matchups" window covers — a bit
// over two weeks catches the next NFL week even across the regular-season →
// playoff gap, and the next Saturday for college.
const NEXT_WINDOW_DAYS = 16;

// Season leaders to surface, in display order. `category` is the byathlete
// category name used to READ the athlete's values; `sortCategory` (when it
// differs) is the case-sensitive prefix the `sort=` param needs — ESPN reads
// "defensiveinterceptions" but only sorts on "defensiveInterceptions".
export const FOOTBALL_LEADER_STATS: ReadonlyArray<{ category: string; stat: string; label: string; sortCategory?: string }> = [
  { category: "passing", stat: "passingYards", label: "Passing Yards" },
  { category: "passing", stat: "passingTouchdowns", label: "Passing TD" },
  { category: "rushing", stat: "rushingYards", label: "Rushing Yards" },
  { category: "rushing", stat: "rushingTouchdowns", label: "Rushing TD" },
  { category: "receiving", stat: "receivingYards", label: "Receiving Yards" },
  { category: "receiving", stat: "receivingTouchdowns", label: "Receiving TD" },
  { category: "receiving", stat: "receptions", label: "Receptions" },
  { category: "defensive", stat: "sacks", label: "Sacks" },
  { category: "defensive", stat: "totalTackles", label: "Tackles" },
  { category: "defensive", stat: "tacklesForLoss", label: "Tackles For Loss" },
];

// The envelope persisted to daily_raw.payload and consumed by the adapter.
export type FootballRaw = {
  league: FootballLeagueConfig["league"];
  date: string;                             // YYYY-MM-DD
  scoreboard: unknown;                      // /scoreboard?dates=
  nextScoreboard: unknown | null;           // /scoreboard for the upcoming window (Next Matchups)
  playoffScoreboard?: unknown | null;       // every playoff game, all rounds; absent on rows cached before 2026-12-19
  summaries: Record<string, unknown>;       // event id → /summary?event=
  standings: unknown | null;                // /standings; null if the fetch failed
  rankings: unknown | null;                 // /rankings (college only); null otherwise
  leaders: unknown | null;                  // /statistics/byathlete season leaders
  transactions: unknown | null;             // /transactions recent roster moves
};

// ---- Network --------------------------------------------------------------

async function getJson(url: string): Promise<unknown> {
  // Shared ESPN fetch (retries transient 403/429/5xx + browser UA) — see
  // lib/espn-fetch. A scoreboard/summary 404 is a real error.
  return espnJson(url);
}

// Run `fn` over `items` with bounded concurrency. A full FBS Saturday is
// ~60–80 box summaries; firing them all at once invites rate-limiting, so
// we keep a small window in flight. Failures reject so the caller decides.
async function pooledMap<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
  await Promise.all(workers);
  return results;
}

// ---- URL builders (exported for the smoke script / tests) -----------------

export function scoreboardUrl(cfg: FootballLeagueConfig, date: string): string {
  const espnDate = date.replace(/-/g, "");
  const params = new URLSearchParams({ dates: espnDate, limit: String(cfg.scoreboardLimit) });
  if (cfg.scoreboardGroups != null) params.set("groups", String(cfg.scoreboardGroups));
  return `${FOOTBALL_BASE}/${cfg.espnSlug}/scoreboard?${params}`;
}

// Every playoff game of a season, all rounds, in one request (undecided slots
// come back as placeholder teams with negative ids).
export function playoffScoreboardUrl(cfg: FootballLeagueConfig, season: number): string {
  const params = new URLSearchParams({
    dates: String(season), seasontype: "3", week: String(cfg.playoffWeek), limit: String(cfg.scoreboardLimit),
  });
  if (cfg.scoreboardGroups != null) params.set("groups", String(cfg.scoreboardGroups));
  return `${FOOTBALL_BASE}/${cfg.espnSlug}/scoreboard?${params}`;
}

export function summaryUrl(cfg: FootballLeagueConfig, eventId: string): string {
  return `${FOOTBALL_BASE}/${cfg.espnSlug}/summary?event=${eventId}`;
}

export function standingsUrl(cfg: FootballLeagueConfig, season: number): string {
  const level = cfg.standingsLevel != null ? `&level=${cfg.standingsLevel}` : "";
  return `${FOOTBALL_WEB_BASE}/${cfg.espnSlug}/standings?season=${season}${level}`;
}

export function rankingsUrl(cfg: FootballLeagueConfig): string {
  return `${FOOTBALL_BASE}/${cfg.espnSlug}/rankings`;
}

// ESPN's dates=START-END range form 400s for every sport (football verified
// 2026-12-19; basketball/hockey hit it 2026-10-12, see lib/basketball.ts), and
// the fetch below swallowed that, so Next Matchups had been empty for NFL and
// NCAAF since at least 2026-11-10. Only single-date queries work, so walk the
// window a day at a time and merge into one scoreboard-shaped `{ events }`. A
// failed day drops that day, not the window.
export async function fetchScoreboardRangeRaw(
  cfg: FootballLeagueConfig,
  startDate: string,
  endDate: string,
): Promise<{ events: unknown[] }> {
  const days: string[] = [];
  for (let d = startDate; d <= endDate; d = addDaysIso(d, 1)) days.push(d);
  const envelopes = await pooledMap(days, 6, (d) =>
    getJson(scoreboardUrl(cfg, d)).then((sb) => onDateEvents(sb, d)).catch(() => []),
  );
  return { events: envelopes.flat() };
}

// Earliest game day in [startDate, endDate], or null. Feeds the offseason
// countdown, whose window is ~240 days, so walk it in batches and stop at the
// first batch with a game rather than fetching every day up front. ESPN's
// month form (dates=YYYYMM) can't shortcut this: for college it returns the
// current slate whatever month is asked (2026-12-19: 202608 -> the bowls).
export async function firstGameDayInRange(
  cfg: FootballLeagueConfig,
  startDate: string,
  endDate: string,
): Promise<string | null> {
  const BATCH = 6;
  for (let d = startDate; d <= endDate; d = addDaysIso(d, BATCH)) {
    const last = addDaysIso(d, BATCH - 1);
    const { events } = await fetchScoreboardRangeRaw(cfg, d, last < endDate ? last : endDate);
    const days = events
      .map((e) => espnGameDay(String((e as { date?: unknown })?.date ?? "")))
      .filter((x): x is string => x != null)
      .sort();
    if (days.length) return days[0]!;
  }
  return null;
}

// The date an event belongs to, as ESPN's `dates=` filter means it: the ET
// calendar day, shifted back 6h so a Hawaii home game (7 PM HST = 12 AM ET)
// stays on the Saturday it was scheduled for.
function espnGameDay(isoStart: string): string | null {
  const t = Date.parse(isoStart);
  if (Number.isNaN(t)) return null;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(t - 6 * 3_600_000));
}

// Events from a single-date scoreboard that actually fall on that date.
// Ncaaf 2026-12-12: ESPN answered dates=20261212 with the whole 47-game bowl
// schedule (none of it Army-Navy), the digest counted zero played games, and
// the edition was never written.
function onDateEvents(scoreboard: unknown, date: string): unknown[] {
  const events = (scoreboard as { events?: unknown } | null)?.events;
  if (!Array.isArray(events)) return [];
  return events.filter((e) => espnGameDay(String((e as { date?: unknown })?.date ?? "")) === date);
}

// Season stat leaders (byathlete): one big blob carrying every athlete's
// per-category stat values, which the adapter sorts into per-stat top-N lists.
// byathlete sorted by a specific stat — the endpoint's default (unsorted) blob
// is QB-heavy and misses the rushing/receiving/sack leaders, so we ask for each
// stat's own top-6 via `sort=category.stat:desc`.
export function leaderStatUrl(cfg: FootballLeagueConfig, season: number, category: string, stat: string, limit = 20): string {
  // Digest default limit=20 (not 6) leaves headroom for "top 5 through ties" —
  // TD and sack leaders routinely have many players tied at the 5th-place value.
  // The full-season leaderboard pages pass a high limit to get every player.
  return `${FOOTBALL_LEADERS_BASE}/${cfg.espnSlug}/statistics/byathlete?season=${season}&seasontype=2&limit=${limit}&sort=${category}.${stat}:desc`;
}

export function transactionsUrl(cfg: FootballLeagueConfig): string {
  // ESPN defaults to ~25 rows (~3 days). We persist a payload daily and the
  // digest unions across days (see data.ts), but a widened window makes each
  // day's capture more resilient on high-volume days — roster cutdowns push
  // 1000+ league-wide moves through in a single day, and a 25-row window there
  // covers only minutes.
  return `${FOOTBALL_BASE}/${cfg.espnSlug}/transactions?limit=200`;
}

// Add whole days to an ISO date (UTC math, no timezone drift).
function addDaysIso(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y!, m! - 1, d!) + days * 86_400_000);
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
}

// ---- Payload slimming -----------------------------------------------------
//
// ESPN's per-game summary is ~470 KB — dominated by full play-by-play
// (drives[].plays), win-probability, news, and logo arrays the adapter never
// reads. Storing 80 of those for an FBS Saturday blows past Supabase's
// request-body limit (the write fails with "fetch failed"). We slim each
// summary and scoreboard event to an allow-list of exactly the fields
// adapters/from-espn.ts consumes, cutting ~470 KB → ~24 KB per game (an FBS
// Saturday lands ~1.9 MB, in the same range as MLB's daily_raw rows).
//
// IMPORTANT: this allow-list must stay in sync with what from-espn.ts reads.
// Adding a field to the adapter means adding it here, or it'll be null on
// replayed (cached) rows while working on a fresh fetch — a subtle drift.

type Any = Record<string, unknown>;
const obj = (v: unknown): Any => (v && typeof v === "object" ? (v as Any) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (v == null ? "" : String(v));
const pick = (v: unknown, keys: string[]): Any => {
  const o = obj(v);
  const out: Any = {};
  for (const k of keys) out[k] = o[k];
  return out;
};

// Team reference fields the adapter's teamRef() reads. `location` is the school
// ("Ohio State") / city ("Dallas") — needed so college scores + box-score
// titles can show the school name instead of the long "Ohio State Buckeyes".
const slimTeam = (t: unknown): Any =>
  pick(t, ["id", "abbreviation", "displayName", "name", "shortDisplayName", "location"]);

function slimSummary(summary: unknown): Any {
  const s = obj(summary);
  const box = obj(s.boxscore);
  return {
    boxscore: {
      players: list(box.players).map((p) => {
        const pe = obj(p);
        return {
          team: slimTeam(pe.team),
          statistics: list(pe.statistics).map((g) => {
            const grp = obj(g);
            return {
              name: grp.name,
              labels: grp.labels,
              athletes: list(grp.athletes).map((a) => {
                const ae = obj(a);
                return {
                  athlete: pick(ae.athlete, ["id", "displayName", "fullName", "shortName"]),
                  stats: ae.stats,
                };
              }),
            };
          }),
        };
      }),
      teams: list(box.teams).map((t) => {
        const te = obj(t);
        return {
          team: { id: obj(te.team).id },
          statistics: list(te.statistics).map((st) => pick(st, ["name", "displayValue"])),
        };
      }),
    },
    scoringPlays: list(s.scoringPlays).map((p) => {
      const pe = obj(p);
      return {
        period: pe.period,
        clock: pe.clock,
        team: slimTeam(pe.team),
        scoringType: pe.scoringType,
        type: pe.type,
        text: pe.text,
        awayScore: pe.awayScore,
        homeScore: pe.homeScore,
      };
    }),
    drives: {
      previous: list(obj(s.drives).previous).map((d) => {
        const de = obj(d);
        return {
          team: slimTeam(de.team),
          result: de.result,
          shortDisplayResult: de.shortDisplayResult,
          description: de.description,
          offensivePlays: de.offensivePlays,
          yards: de.yards,
          isScore: de.isScore,
        };
      }),
    },
    gameInfo: {
      venue: { fullName: obj(obj(s.gameInfo).venue).fullName },
      attendance: obj(s.gameInfo).attendance,
      weather: obj(s.gameInfo).weather,
    },
    header: {
      competitions: [
        {
          competitors: list(obj(list(obj(s.header).competitions)[0]).competitors).map((c) => {
            const ce = obj(c);
            return { homeAway: ce.homeAway, team: { id: obj(ce.team).id } };
          }),
        },
      ],
    },
  };
}

function slimScoreboard(scoreboard: unknown): Any {
  const sb = obj(scoreboard);
  return {
    events: list(sb.events).map((e) => {
      const ev = obj(e);
      const comp = obj(list(ev.competitions)[0]);
      return {
        id: ev.id,
        date: ev.date,
        season: pick(ev.season, ["year", "type"]),
        week: pick(ev.week, ["number"]),
        competitions: [
          {
            neutralSite: comp.neutralSite,
            conferenceCompetition: comp.conferenceCompetition,
            // Kept for the upcoming-matchups TV line (market + channel names).
            broadcasts: list(comp.broadcasts).map((b) => pick(b, ["market", "names"])),
            venue: { fullName: obj(comp.venue).fullName },
            status: { type: pick(obj(comp.status).type, ["state", "name", "shortDetail", "detail", "description"]) },
            notes: list(comp.notes).map((n) => pick(n, ["headline"])),
            competitors: list(comp.competitors).map((c) => {
              const ce = obj(c);
              return {
                homeAway: ce.homeAway,
                score: ce.score,
                linescores: ce.linescores,
                curatedRank: pick(ce.curatedRank, ["current"]),
                team: slimTeam(ce.team),
              };
            }),
          },
        ],
      };
    }),
  };
}

// One stat's leader response (already sorted by the stat). Keep the category's
// schema `names` (to find the value index) and, per athlete, identity + that
// category's positional `values`.
function slimLeaderStat(spec: { category: string; stat: string; label: string }, response: unknown): Any {
  const r = obj(response);
  const catSchema = list(r.categories).map(obj).find((c) => str(c.name) === spec.category);
  return {
    category: spec.category,
    stat: spec.stat,
    label: spec.label,
    names: catSchema ? catSchema.names : [],
    athletes: list(r.athletes).map((a) => {
      const ae = obj(a);
      const ath = obj(ae.athlete);
      const cat = list(ae.categories).map(obj).find((c) => str(c.name) === spec.category);
      // `teamShortName` is the player's CURRENT team; `teams[0]` is the team
      // they played for in THIS season — use the latter so a leader from a past
      // season shows the right team even after a trade (e.g. Garrett was CLE in
      // 2025, not his later team).
      const seasonTeam = str(obj(list(ath.teams)[0]).abbreviation) || str(ath.teamShortName);
      return {
        athlete: {
          id: ath.id,
          displayName: ath.displayName,
          teamAbbr: seasonTeam,
          position: { abbreviation: obj(ath.position).abbreviation },
        },
        values: cat ? cat.values : [],
      };
    }),
  };
}

function slimTransactions(transactions: unknown): Any {
  return {
    transactions: list(obj(transactions).transactions).map((t) => {
      const te = obj(t);
      return { date: te.date, description: te.description, team: { abbreviation: obj(te.team).abbreviation } };
    }),
  };
}

// ---- Raw envelope assembly ------------------------------------------------

// Pull the event ids out of a scoreboard payload. Minimal structural read —
// just enough to know which box summaries to fetch. Full parsing is the
// adapter's job.
export function eventIdsFromScoreboard(scoreboard: unknown): string[] {
  const events = (scoreboard as { events?: Array<{ id?: unknown }> } | null)?.events ?? [];
  return events
    .map((e) => (e?.id == null ? null : String(e.id)))
    .filter((id): id is string => id != null);
}

/**
 * Fetch a full day's raw football envelope from ESPN. Fetches the
 * scoreboard, a box summary for every event on the slate, the season
 * standings, and (NCAAF only) poll rankings. Standings and rankings are
 * best-effort — a failure there yields null rather than sinking the whole
 * day's digest, since the scoreboard + boxes are the core content.
 */
export async function fetchFootballRaw(
  cfg: FootballLeagueConfig,
  date: string,
  season: number,
): Promise<FootballRaw> {
  const scoreboardRaw = await getJson(scoreboardUrl(cfg, date));
  const offered = (scoreboardRaw as { events?: unknown[] } | null)?.events?.length ?? 0;
  const fullScoreboard = { events: onDateEvents(scoreboardRaw, date) };
  // Every event off-date means ESPN served some other slate, not an empty
  // day. Throw so the cron run fails and the supervisor's refetch heals it,
  // instead of persisting a clean "no games" skip.
  if (offered > 0 && fullScoreboard.events.length === 0) {
    throw new Error(`ESPN scoreboard for ${date} returned ${offered} events, none on that date`);
  }
  const ids = eventIdsFromScoreboard(fullScoreboard);

  const summaryList = await pooledMap(ids, 6, async (id) => {
    try {
      // Slim immediately so the ~470 KB full summary is never held for the
      // whole slate at once, only the ~24 KB allow-listed version.
      return [id, slimSummary(await getJson(summaryUrl(cfg, id)))] as const;
    } catch {
      // A single flaky box shouldn't drop the whole slate; the adapter
      // renders the scoreboard row without a box when a summary is missing.
      return [id, null] as const;
    }
  });
  const summaries: Record<string, unknown> = {};
  for (const [id, payload] of summaryList) {
    if (payload != null) summaries[id] = payload;
  }

  // Secondary sections — all best-effort (null on failure) so a hiccup in any
  // one doesn't sink the digest. Fetched after the boxes to keep peak
  // concurrency down.
  const standings = await getJson(standingsUrl(cfg, season)).catch(() => null);
  const rankings = cfg.hasRankings
    ? await getJson(rankingsUrl(cfg)).catch(() => null)
    : null;
  const nextRaw = await fetchScoreboardRangeRaw(cfg, addDaysIso(date, 1), addDaysIso(date, NEXT_WINDOW_DAYS));
  // Only postseason editions draw the bracket, so only they pay for the fetch.
  const isPostseason = fullScoreboard.events.some(
    (e) => (e as { season?: { type?: unknown } })?.season?.type === 3,
  );
  const playoffRaw = cfg.playoffWeek != null && isPostseason
    ? await getJson(playoffScoreboardUrl(cfg, season)).catch(() => null)
    : null;
  const leaders = (await pooledMap([...FOOTBALL_LEADER_STATS], 4, async (spec) => {
    try {
      return slimLeaderStat(spec, await getJson(leaderStatUrl(cfg, season, spec.sortCategory ?? spec.category, spec.stat)));
    } catch {
      return null;
    }
  })).filter((x): x is Any => x != null);
  const transactionsRaw = await getJson(transactionsUrl(cfg)).catch(() => null);

  return {
    league: cfg.league,
    date,
    scoreboard: slimScoreboard(fullScoreboard),
    nextScoreboard: slimScoreboard(nextRaw),
    playoffScoreboard: playoffRaw ? slimScoreboard(playoffRaw) : null,
    summaries,
    standings,
    rankings,
    leaders: leaders.length ? leaders : null,
    transactions: transactionsRaw ? slimTransactions(transactionsRaw) : null,
  };
}
