// Per-team NBA/WNBA digest data. Modeled on the MLB team digest
// (lib/render-team-email.ts) but built on the football "bundle + filter"
// pattern: one read of the cached daily payload, then filter every section to
// the subscribed team. Games, box scores, standings, and transactions come from
// the same daily_raw rows the league digest uses. The roster, the season
// schedule, and an off day's most recent box score are per-team ESPN calls.

import type { Team } from "./teams";
import { findTeam } from "./teams";
import {
  loadBasketballRawFor,
  rawToBasketballData,
  transactionsSinceLastTeamGame,
  type BasketballData,
  type BasketballRaw,
  type BasketballGameDetail,
} from "./basketball-daily";
import {
  fetchTeamRosterRaw,
  parseRoster,
  athleteStatsById,
  teamAthletes,
  extractAthletes,
  reconcileAthletes,
  teamGamesPlayedByAbbr,
  fetchAthleteSeasonStatsRaw,
  fetchTeamScheduleRaw,
  parseTeamSchedule,
  fetchSummaryRaw,
  parseSummaryEvent,
  parseBoxscore,
  parseAthleteSeasonStats,
  type AthleteRecord,
  type BasketballScoreboardEvent,
  type BasketballScheduleGame,
  type BasketballConferenceStandings,
  type BasketballStandingsEntry,
  type BasketballTransaction,
  type BasketballLeagueSlug,
} from "./basketball";
import { seasonForDate as nbaSeasonForDate } from "./nba";
import { seasonForDate as wnbaSeasonForDate } from "./wnba";
import { seasonForDate as ncaamSeasonForDate } from "./ncaam";
import { seasonForDate as ncaawSeasonForDate } from "./ncaaw";
import { prettyDate, etDateFromISO, addDaysToISO } from "./dates";

// Same three-way split as the MLB team digest: the team played on the digest
// date; the season's live but they were off; or the season's over.
export type BasketballTeamMode = "game" | "no-game" | "offseason";

// One full-roster player: identity from ESPN's roster endpoint, season averages
// joined from the byathlete feed (empty for players who haven't logged a game).
export type BasketballTeamPlayer = {
  id: string;
  name: string;
  jersey?: string;
  position?: string;
  injured: boolean;
  stats: Record<string, number>;
};

export type BasketballTeamData = {
  sport: BasketballLeagueSlug;
  team: Team;
  // ESPN's own team id, resolved from the payload (teams.ts abbreviations
  // disagree with ESPN's). The renderer uses it to highlight the team's row.
  espnId: string;
  date: string;
  prettyDate: string;
  mode: BasketballTeamMode;
  // The team's game(s) on the digest date — usually 0 or 1 (basketball has no
  // doubleheaders, but keep it a list to mirror the box-score section shape).
  games: BasketballGameDetail[];
  // The team's most recent completed game before the digest date, so the web
  // page still shows a box score on off days. Null when `games` is non-empty.
  lastGame: BasketballGameDetail | null;
  // The team's conference standings table + their 1-based position in it, so
  // the renderer can show the full table with the team highlighted.
  conference: BasketballConferenceStandings | null;
  teamRank: number | null;
  // National AP Top 25 rank (college only); null when unranked or pro.
  apRank: number | null;
  record: { wins: number; losses: number } | null;
  // True when the digest date's game(s) are exhibition (preseason). The record
  // and standings then carry preseason W-L, and the renderer labels them so the
  // reader doesn't read an exhibition record as the real season.
  isPreseason: boolean;
  // Full roster (from ESPN's roster endpoint) with season averages joined in,
  // sorted by scoring; players yet to appear sink to the bottom.
  roster: BasketballTeamPlayer[];
  // The team's games in the 14 days after the digest date.
  upcoming: BasketballScheduleGame[];
  // Full season, oldest first: regular season, play-in and playoffs. Games after
  // the digest date carry no scores. Empty when ESPN's schedule fetch failed.
  schedule: BasketballScheduleGame[];
  transactions: BasketballTransaction[];
};

function seasonFor(sport: BasketballLeagueSlug, date: string): number {
  switch (sport) {
    case "nba": return nbaSeasonForDate(date);
    case "wnba": return wnbaSeasonForDate(date);
    case "ncaam": return ncaamSeasonForDate(date);
    case "ncaaw": return ncaawSeasonForDate(date);
  }
}

const UPCOMING_DAYS = 14;
const PRESEASON = 1;

function isPlayedBy(g: BasketballScheduleGame, date: string): boolean {
  return g.status === "final" && etDateFromISO(g.date) <= date;
}

// Every season type for one season, oldest first. Type 5 (play-in) is NBA only.
async function fetchSeasonSchedule(
  sport: BasketballLeagueSlug,
  teamId: string,
  season: number,
): Promise<BasketballScheduleGame[]> {
  const types = sport === "nba" ? [PRESEASON, 2, 5, 3] : [PRESEASON, 2, 3];
  const raws = await Promise.all(types.map((t) => fetchTeamScheduleRaw(sport, teamId, season, t)));
  return raws
    .flatMap((r) => parseTeamSchedule(r, teamId))
    .sort((a, b) => a.date.localeCompare(b.date));
}

// The season schedule as of `date`. Before a season's first game (preseason
// included) it falls back a year, so an offseason page shows the last real
// season, as the football pages do. Best-effort: null when ESPN fails.
async function loadSchedule(
  sport: BasketballLeagueSlug,
  teamId: string,
  date: string,
): Promise<BasketballScheduleGame[] | null> {
  if (!teamId) return null;
  try {
    const season = seasonFor(sport, date);
    const current = await fetchSeasonSchedule(sport, teamId, season);
    if (current.some((g) => isPlayedBy(g, date))) return current;
    const previous = await fetchSeasonSchedule(sport, teamId, season - 1);
    return previous.length > 0 ? previous : current;
  } catch (err) {
    console.error(`[basketball-team] schedule fetch failed for ${sport}/${teamId}: ${(err as Error).message}`);
    return null;
  }
}

async function loadGame(sport: BasketballLeagueSlug, eventId: string): Promise<BasketballGameDetail | null> {
  try {
    const raw = await fetchSummaryRaw(sport, eventId);
    const event = parseSummaryEvent(raw);
    return event ? { event, box: parseBoxscore(raw, eventId) ?? undefined } : null;
  } catch (err) {
    console.error(`[basketball-team] last game fetch failed for ${sport}/${eventId}: ${(err as Error).message}`);
    return null;
  }
}

// Upcoming-window fallback for when the schedule fetch fails.
function eventToScheduleGame(e: BasketballScoreboardEvent, teamId: string): BasketballScheduleGame {
  const isHome = e.home.team.id === teamId;
  return {
    eventId: e.id,
    date: e.date,
    timeValid: true,
    status: e.status,
    statusDetail: e.statusDetail,
    seasonType: e.seasonType,
    isHome,
    opponent: isHome ? e.away.team : e.home.team,
    teamScore: null,
    oppScore: null,
  };
}

// Roster fallback when ESPN's roster endpoint is down: the byathlete feed
// filtered to the team (stats-only players, no jersey/position/injury).
function extractTeamAthletes(athletes: AthleteRecord[], abbr: string): BasketballTeamPlayer[] {
  return teamAthletes(athletes, abbr).map((a) => ({
    id: a.id,
    name: a.name,
    injured: false,
    stats: a.stats,
  }));
}

// Recover ESPN's team id + abbreviation for a teams.ts team by matching the
// full name / nickname (which agree across both), since the abbreviations
// don't. Scans standings first (always present in-season), then the day's
// games and the upcoming window as fallbacks.
function resolveEspnTeam(data: BasketballData, team: Team): { id: string; abbr: string } | null {
  // College registries store the ESPN id directly (362 teams make nickname
  // matching ambiguous), so resolve by id first — exact. Recover the ESPN
  // abbreviation from today's data when present; otherwise the registry's is
  // fine (the roster endpoint keys on the id anyway).
  if (team.espnId) {
    const byId = (t: { id: string }) => t.id === team.espnId;
    for (const c of data.standings.conferences) {
      for (const e of c.entries) if (byId(e.team)) return { id: e.team.id, abbr: e.team.abbreviation };
    }
    for (const ev of [...data.games.map((g) => g.event), ...data.upcomingEvents]) {
      for (const side of [ev.away, ev.home]) if (byId(side.team)) return { id: side.team.id, abbr: side.team.abbreviation };
    }
    return { id: team.espnId, abbr: team.abbreviation };
  }
  const matches = (t: { name: string; displayName: string }) =>
    t.displayName === team.name || t.name === team.nickname;
  for (const c of data.standings.conferences) {
    for (const e of c.entries) {
      if (matches(e.team)) return { id: e.team.id, abbr: e.team.abbreviation };
    }
  }
  const events = [...data.games.map((g) => g.event), ...data.upcomingEvents];
  for (const ev of events) {
    for (const side of [ev.away, ev.home]) {
      if (matches(side.team)) return { id: side.team.id, abbr: side.team.abbreviation };
    }
  }
  return null;
}

export async function loadBasketballTeamData(
  sport: BasketballLeagueSlug,
  slug: string,
  date: string,
  // `raw` lets the generate cron read the day's payload once and reuse it for
  // every team; it runs 10-20MB, too big for the data cache.
  opts?: { refetch?: boolean; raw?: BasketballRaw },
): Promise<BasketballTeamData> {
  const team = findTeam(sport, slug);
  if (!team) throw new Error(`unknown ${sport} team: ${slug}`);

  const raw = opts?.raw ?? await loadBasketballRawFor(sport, date, seasonFor(sport, date), opts);
  const data = rawToBasketballData(raw, sport, date);

  // ESPN's abbreviation ("NY", "SA") disagrees with teams.ts ("NYK", "SAS"),
  // so we can't join on it directly. Match on displayName/nickname (which DO
  // agree) to recover ESPN's own id + abbreviation, then filter every section
  // with those — the id for games/standings, the abbreviation for the roster
  // (the athlete feed exposes only teamShortName).
  const espn = resolveEspnTeam(data, team) ?? { id: "", abbr: team.abbreviation };

  const isTeamEvent = (e: BasketballScoreboardEvent) =>
    e.away.team.id === espn.id || e.home.team.id === espn.id;

  const games = data.games.filter((g) => isTeamEvent(g.event));

  // Start the schedule now and await it below, so it overlaps the roster fetch.
  const seasonGamesPromise = loadSchedule(sport, espn.id, date);

  const conference =
    data.standings.conferences.find((c) =>
      c.entries.some((en) => en.team.id === espn.id),
    ) ?? null;
  const teamIdx = conference
    ? conference.entries.findIndex((en) => en.team.id === espn.id)
    : -1;
  const entry: BasketballStandingsEntry | null =
    conference && teamIdx >= 0 ? conference.entries[teamIdx]! : null;
  const record = entry
    ? {
        wins: entry.stats.wins?.value ?? 0,
        losses: entry.stats.losses?.value ?? 0,
      }
    : null;

  // Full roster from ESPN's roster endpoint, joined to season stats by id.
  // Best-effort — an ESPN hiccup shouldn't sink the whole digest, so on failure
  // (or an unresolved team id) we fall back to a stats-only roster built from
  // the athlete feed. Players with no stats yet sink to the bottom.
  // Fold the day's game lines into the lagged byathlete season aggregate so the
  // roster's season averages include the game whose box score renders above them
  // (see reconcileAthletes). Uses the same data the league digest reconciles on.
  const athletes = reconcileAthletes(
    extractAthletes(raw.athleteStats ?? {}),
    data.games.map((g) => g.box).filter((b): b is NonNullable<typeof b> => !!b),
    teamGamesPlayedByAbbr(data.standings),
  );
  const statsById = athleteStatsById(athletes);
  let roster: BasketballTeamPlayer[];
  try {
    if (!espn.id) throw new Error("no ESPN team id");
    const rosterRaw = await fetchTeamRosterRaw(sport, espn.id);
    roster = parseRoster(rosterRaw).map((r) => ({
      ...r,
      stats: statsById.get(r.id) ?? {},
    }));
  } catch (err) {
    console.error(`[basketball-team] roster fetch failed for ${sport}/${slug}: ${(err as Error).message}`);
    // Fallback: the athlete feed filtered by team abbreviation — players with
    // stats only, no jersey/position/injury, but the digest still renders.
    roster = extractTeamAthletes(athletes, espn.abbr);
  }
  // ESPN's byathlete feed only lists near-qualified players (min ~12 GP), so a
  // rostered player who HAS played (injured / limited minutes) is absent from
  // statsById and renders blank — "as if they never stepped on the court." Backfill
  // those from the per-athlete core API, which returns a complete season line
  // regardless of games played. Best-effort + parallel; bounded to the handful
  // byathlete omits, and a failed fetch leaves that player blank as before.
  const needStats = roster.filter((p) => p.id && Object.keys(p.stats).length === 0);
  if (needStats.length) {
    const season = seasonFor(sport, date);
    const filled = await Promise.all(
      needStats.map(async (p) => {
        try {
          const s = parseAthleteSeasonStats(await fetchAthleteSeasonStatsRaw(sport, p.id, season));
          return [p.id, Object.keys(s).length ? s : null] as const;
        } catch {
          return [p.id, null] as const;
        }
      }),
    );
    const byId = new Map(filled);
    for (const p of roster) {
      const s = byId.get(p.id);
      if (s) p.stats = s;
    }
  }
  roster.sort((a, b) => (b.stats.avgPoints ?? -1) - (a.stats.avgPoints ?? -1));

  const seasonGames = await seasonGamesPromise;

  // Prefer the team's own schedule: the league window is built from the daily
  // scoreboard, which lists only a featured subset of college games. Don't
  // require status "scheduled": on a historical regen these games read as final,
  // and dropping them would mis-flag mid-season as offseason.
  const windowEnd = addDaysToISO(date, UPCOMING_DAYS);
  const upcoming = (
    seasonGames ??
    data.upcomingEvents.filter(isTeamEvent).map((e) => eventToScheduleGame(e, espn.id))
  )
    .filter((g) => {
      const day = etDateFromISO(g.date);
      return day > date && day <= windowEnd && g.status !== "postponed" && g.status !== "other";
    })
    .sort((a, b) => a.date.localeCompare(b.date));

  // Point-in-time: a game after the digest date hasn't happened yet here.
  const schedule = (seasonGames ?? [])
    .filter((g) => g.seasonType !== PRESEASON)
    .map((g) => (isPlayedBy(g, date) ? g : { ...g, teamScore: null, oppScore: null }));

  const last = games.length > 0 ? undefined : seasonGames?.filter((g) => isPlayedBy(g, date)).at(-1);
  const lastGame = last ? await loadGame(sport, last.eventId) : null;

  // Team edition: this team's moves since ITS previous game (not the league's),
  // so an off-day signing during the team's multi-day gap still surfaces the
  // next time the team plays. teamAbbr matches ESPN's abbreviation, as the raw
  // transaction feed carries it.
  const transactions = await transactionsSinceLastTeamGame(sport, slug, espn.abbr, date);

  const mode: BasketballTeamMode =
    games.length > 0 ? "game" : upcoming.length > 0 ? "no-game" : "offseason";

  // National AP Top 25 rank (college only) — for the heading badge.
  const apRank = data.rankings
    .find((p) => /AP Top 25/i.test(p.poll))
    ?.entries.find((e) => e.team.id === espn.id)?.rank ?? null;

  return {
    sport,
    team,
    espnId: espn.id,
    date,
    prettyDate: prettyDate(date),
    mode,
    games,
    lastGame,
    conference,
    teamRank: teamIdx >= 0 ? teamIdx + 1 : null,
    apRank,
    record,
    isPreseason: data.isPreseason,
    roster,
    upcoming,
    schedule,
    transactions,
  };
}
