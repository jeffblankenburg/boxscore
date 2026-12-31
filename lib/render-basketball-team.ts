// Per-team NBA/WNBA digest renderer. One body builder → web + email, same as
// the league renderer (lib/render-basketball.ts), whose bb- classes + box-score
// block this reuses. Section order mirrors the MLB team digest
// (lib/render-team-email.ts): heading + record, standings, the team's game,
// team stat sheet, upcoming games, transactions — gated by the team's mode.

import type { BasketballTeamData, BasketballTeamPlayer } from "./basketball-team";
import type {
  BasketballScheduleGame,
  BasketballStandingsEntry,
  BasketballTransaction,
} from "./basketball";
import { renderGameBlock, initialLast, escapeHtml, teamLabel, playerNameLink, txDateLabel, compareBasketballStanding } from "./render-basketball";
import { nextDay, prettyDate, timeInET, etDateFromISO } from "./dates";

// Stat formatters. Averages → 1 decimal; GP → integer; percentages → ".476"
// newspaper style (ESPN pct is 0–100). "—" for players yet to appear.
const fmt1 = (v: number) => (Number.isFinite(v) ? v.toFixed(1) : "—");
const fmtInt = (v: number) => (Number.isFinite(v) ? String(Math.round(v)) : "—");
const fmtPct = (v: number) => {
  if (!Number.isFinite(v)) return "—";
  const s = (v / 100).toFixed(3);
  return s.startsWith("0.") ? s.slice(1) : s;
};
type StatCol = { label: string; get: (s: Record<string, number>) => string };

// Per-game counting stats — matches the standard MLB "Team Statistics" table.
const PERGAME_COLUMNS: ReadonlyArray<StatCol> = [
  { label: "GP", get: (s) => fmtInt(s.gamesPlayed ?? NaN) },
  { label: "MIN", get: (s) => fmt1(s.avgMinutes ?? NaN) },
  { label: "PTS", get: (s) => fmt1(s.avgPoints ?? NaN) },
  { label: "REB", get: (s) => fmt1(s.avgRebounds ?? NaN) },
  { label: "AST", get: (s) => fmt1(s.avgAssists ?? NaN) },
  { label: "STL", get: (s) => fmt1(s.avgSteals ?? NaN) },
  { label: "BLK", get: (s) => fmt1(s.avgBlocks ?? NaN) },
  { label: "TO", get: (s) => fmt1(s.avgTurnovers ?? NaN) },
  { label: "PF", get: (s) => fmt1(s.avgFouls ?? NaN) },
];

// Shooting splits — the digest's second table, mirroring MLB's "Advanced
// Stats". Makes and attempts are separate per-game columns (FGM/FGA/FG% …),
// the standard basketball-stats layout — not a hyphenated "8.3-17.1" cell,
// which reads like a score.
const SHOOTING_COLUMNS: ReadonlyArray<StatCol> = [
  { label: "FGM", get: (s) => fmt1(s.avgFieldGoalsMade ?? NaN) },
  { label: "FGA", get: (s) => fmt1(s.avgFieldGoalsAttempted ?? NaN) },
  { label: "FG%", get: (s) => fmtPct(s.fieldGoalPct ?? NaN) },
  { label: "3PM", get: (s) => fmt1(s.avgThreePointFieldGoalsMade ?? NaN) },
  { label: "3PA", get: (s) => fmt1(s.avgThreePointFieldGoalsAttempted ?? NaN) },
  { label: "3P%", get: (s) => fmtPct(s.threePointFieldGoalPct ?? NaN) },
  { label: "FTM", get: (s) => fmt1(s.avgFreeThrowsMade ?? NaN) },
  { label: "FTA", get: (s) => fmt1(s.avgFreeThrowsAttempted ?? NaN) },
  { label: "FT%", get: (s) => fmtPct(s.freeThrowPct ?? NaN) },
];

const STANDINGS_COLUMNS: ReadonlyArray<{ key: string; label: string }> = [
  { key: "wins", label: "W" },
  { key: "losses", label: "L" },
  { key: "winPercent", label: "PCT" },
  { key: "gamesBehind", label: "GB" },
  { key: "streak", label: "STRK" },
];

export function renderBasketballTeamContent(data: BasketballTeamData): string {
  return renderBody(data, true);
}

export function renderBasketballTeamEmailContent(data: BasketballTeamData): string {
  // Email dateline = the morning the email goes out (digest date + 1).
  return renderBody({ ...data, prettyDate: prettyDate(nextDay(data.date)) }, false);
}

// ---- Body -----------------------------------------------------------------

function renderBody(data: BasketballTeamData, web: boolean): string {
  const league = data.sport;
  const sections: string[] = [
    renderDateline(data.prettyDate),
    renderHeading(data),
    renderStandings(data, web, league),
  ];
  // On an off day the web page shows the team's most recent game instead; email
  // only goes out the morning after a game, so it never needs that fallback. The
  // roster stat sheet is SEASON averages, meaningful every day, so it always
  // renders (this is where the NBA digest departs from MLB, which gates its
  // per-game stat sheet to game days).
  if (data.mode === "game") sections.push(renderGame(data, web, league));
  else if (web) sections.push(renderLastGame(data, web, league));
  sections.push(
    renderRoster(data, web, league),
    renderUpcoming(data, web, league),
    renderTransactions(data.transactions),
    // Last, because it's up to 82 games long. Web only, to keep email short.
    web ? renderSchedule(data, web, league) : "",
  );
  return sections.filter((s) => s.length > 0).join("\n");
}

function renderDateline(pretty: string): string {
  return `<div class="bb-dateline"><div class="bb-dateline-text">${escapeHtml(pretty)}</div></div>`;
}

function renderHeading(data: BasketballTeamData): string {
  const recText = data.record
    ? `(${data.record.wins}-${data.record.losses}${data.isPreseason ? " Preseason" : ""})`
    : "";
  const rec = recText ? ` <span class="bb-team-record">${recText}</span>` : "";
  // College AP Top 25 badge in front of the name ("#5 Florida Gators").
  const badge = data.apRank ? `<span class="bb-rank">${data.apRank}</span> ` : "";
  return `<div class="bb-team-heading">${badge}${escapeHtml(data.team.name)}${rec}</div>`;
}

// ---- Standings (team's conference, team row highlighted) ------------------

function renderStandings(data: BasketballTeamData, web: boolean, league: BasketballTeamData["sport"]): string {
  if (!data.conference || data.conference.entries.length === 0) return "";
  const sorted = [...data.conference.entries].sort((a, b) => compareBasketballStanding(a, b, league));
  const rows = sorted.map((e, i) => renderStandingsRow(e, i + 1, e.team.id === data.espnId, web, league)).join("");
  const suffix = data.isPreseason ? " Standings (Preseason)" : " Standings";
  return `
<section class="bb-section">
  <h2 class="bb-section-title">${escapeHtml(data.conference.name)}${suffix}</h2>
  <table class="bb-standings-table" role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
    <thead>
      <tr>
        <th class="bb-st-rank">#</th>
        <th class="bb-st-team">Team</th>
        ${STANDINGS_COLUMNS.map((c) => `<th class="bb-st-stat">${c.label}</th>`).join("")}
      </tr>
    </thead>
    <tbody>${rows}</tbody>
  </table>
</section>
`.trim();
}

function renderStandingsRow(entry: BasketballStandingsEntry, rank: number, isMe: boolean, web: boolean, league: BasketballTeamData["sport"]): string {
  const cells = STANDINGS_COLUMNS.map((c) => {
    const stat = entry.stats[c.key];
    return `<td class="bb-st-stat">${escapeHtml(stat?.displayValue ?? "")}</td>`;
  }).join("");
  const cls = isMe ? ' class="bb-st-me"' : "";
  return `<tr${cls}><td class="bb-st-rank">${rank}</td><td class="bb-st-team">${teamLabel(entry.team, web, league)}</td>${cells}</tr>`;
}

// ---- The team's game (full box score) -------------------------------------

function renderGame(data: BasketballTeamData, web: boolean, league: BasketballTeamData["sport"]): string {
  if (data.games.length === 0) return "";
  const blocks = data.games.map((g) => renderGameBlock(g.event, g.box, web, league)).join("\n");
  return `
<section class="bb-section">
  <h2 class="bb-section-title">${data.games.length > 1 ? "Latest Games" : "Latest Game"}</h2>
  ${blocks}
</section>
`.trim();
}

// The day the game was played, since the page's own dateline is a later day.
function renderLastGame(data: BasketballTeamData, web: boolean, league: BasketballTeamData["sport"]): string {
  if (!data.lastGame) return "";
  const { event, box } = data.lastGame;
  return `
<section class="bb-section">
  <h2 class="bb-section-title">Latest Game (${escapeHtml(prettyDate(etDateFromISO(event.date)))})</h2>
  ${renderGameBlock(event, box, web, league)}
</section>
`.trim();
}

// ---- Team statistics (roster season averages) -----------------------------

function renderRoster(data: BasketballTeamData, web: boolean, league: BasketballTeamData["sport"]): string {
  if (data.roster.length === 0) return "";
  // Full roster, both tables. Matches the MLB team digest's "Team Statistics"
  // (standard) + "Advanced Stats" (splits) two-table layout.
  return `
<section class="bb-section">
  <h2 class="bb-section-title">Team Statistics</h2>
  <h3 class="bb-team-caption">Per Game</h3>
  ${renderStatTable(data.roster, PERGAME_COLUMNS, web, league)}
  <h3 class="bb-team-caption">Shooting</h3>
  ${renderStatTable(data.roster, SHOOTING_COLUMNS, web, league)}
</section>
`.trim();
}

function renderStatTable(
  roster: readonly BasketballTeamPlayer[],
  columns: ReadonlyArray<StatCol>,
  web: boolean,
  league: BasketballTeamData["sport"],
): string {
  const rows = roster.map((p) => {
    const cells = columns.map((c) => `<td class="bb-pl-stat">${escapeHtml(c.get(p.stats))}</td>`).join("");
    return `<tr><td class="bb-pl-name">${playerNameCell(p, web, league)}</td>${cells}</tr>`;
  }).join("");
  return `<table class="bb-player-table" role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
    <thead>
      <tr>
        <th class="bb-pl-name">Player</th>
        ${columns.map((c) => `<th class="bb-pl-stat">${c.label}</th>`).join("")}
      </tr>
    </thead>
    <tbody>${rows}</tbody>
  </table>`;
}

function playerNameCell(p: BasketballTeamPlayer, web: boolean, league: BasketballTeamData["sport"]): string {
  const jersey = p.jersey ? `<span class="bb-pl-jersey">#${escapeHtml(p.jersey)}</span> ` : "";
  const pos = p.position ? ` <span class="bb-pl-pos">${escapeHtml(p.position.toLowerCase())}</span>` : "";
  const inj = p.injured ? ` <span class="bb-pl-inj">(INJ)</span>` : "";
  const name = playerNameLink(p.id, p.name, initialLast(p.name), web, league);
  return `${jersey}${name}${pos}${inj}`;
}

// ---- Upcoming games -------------------------------------------------------

function dayLabel(iso: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(new Date(iso));
}

function tipTime(g: BasketballScheduleGame): string {
  return g.timeValid ? timeInET(g.date) : "TBD";
}

function renderUpcoming(data: BasketballTeamData, web: boolean, league: BasketballTeamData["sport"]): string {
  const games = data.upcoming.slice(0, 7);
  if (games.length === 0) return "";
  const rows = games.map((g) => {
    const matchup = `${g.isHome ? "vs " : "@ "}${teamLabel(g.opponent, web, league)}`;
    return `<li class="bb-upcoming-row">
      <span class="bb-upcoming-matchup">${matchup}</span>
      <span class="bb-upcoming-time">${escapeHtml(dayLabel(g.date))}, ${escapeHtml(tipTime(g))}</span>
    </li>`;
  }).join("");
  return `
<section class="bb-section">
  <h2 class="bb-section-title">Upcoming Games</h2>
  <ul class="bb-upcoming">${rows}</ul>
</section>
`.trim();
}

// ---- Transactions ---------------------------------------------------------

function renderTransactions(transactions: BasketballTransaction[]): string {
  if (transactions.length === 0) return "";
  // Spans this team's moves since its previous game (see
  // transactionsSinceLastTeamGame), so group by ET day, newest first — an
  // off-day signing reads as its own day in the next post-game digest.
  const byDay = new Map<string, BasketballTransaction[]>();
  for (const t of transactions) {
    const day = etDateFromISO(t.date);
    if (!day) continue;
    (byDay.get(day) ?? byDay.set(day, []).get(day)!).push(t);
  }
  const blocks = [...byDay.keys()]
    .sort((a, b) => b.localeCompare(a))
    .map((day) => {
      const rows = byDay.get(day)!
        .sort((a, b) => a.description.localeCompare(b.description))
        .map((t) => `<li class="bb-tx-row"><span class="bb-tx-desc">${escapeHtml(t.description)}</span></li>`)
        .join("");
      return `<div class="bb-tx-day">
    <h3 class="bb-tx-date">${escapeHtml(txDateLabel(day))}</h3>
    <ul class="bb-tx-list">${rows}</ul>
  </div>`;
    })
    .join("");
  return `
<section class="bb-section">
  <h2 class="bb-section-title">Transactions</h2>
  ${blocks}
</section>
`.trim();
}

// ---- Season schedule + results --------------------------------------------

function scheduleResult(g: BasketballScheduleGame): string {
  if (g.teamScore != null && g.oppScore != null) {
    const wl = g.teamScore > g.oppScore ? "W" : "L";
    return `<span class="bb-sch-wl">${wl}</span> ${g.teamScore}&ndash;${g.oppScore}`;
  }
  const text = g.status === "postponed" || g.status === "other" ? g.statusDetail : tipTime(g);
  return `<span class="bb-sch-upcoming">${escapeHtml(text)}</span>`;
}

// One table per month, which the web stylesheet flows into columns.
function renderSchedule(data: BasketballTeamData, web: boolean, league: BasketballTeamData["sport"]): string {
  if (data.schedule.length === 0) return "";
  const byMonth = new Map<string, BasketballScheduleGame[]>();
  for (const g of data.schedule) {
    const month = etDateFromISO(g.date).slice(0, 7);
    (byMonth.get(month) ?? byMonth.set(month, []).get(month)!).push(g);
  }
  const months = [...byMonth].map(([month, games]) => {
    const label = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", year: "numeric" })
      .format(new Date(`${month}-01T00:00:00Z`));
    const rows = games.map((g) => `<tr>
        <td class="bb-sch-date">${Number(etDateFromISO(g.date).slice(8))}</td>
        <td class="bb-sch-opp">${g.isHome ? "vs" : "@"} ${teamLabel(g.opponent, web, league)}</td>
        <td class="bb-sch-res">${scheduleResult(g)}</td>
      </tr>`).join("");
    return `<div class="bb-sch-month">
    <h3 class="bb-team-caption">${escapeHtml(label)}</h3>
    <table class="bb-sched-table"><tbody>${rows}</tbody></table>
  </div>`;
  }).join("");
  return `
<section class="bb-section">
  <h2 class="bb-section-title">Schedule</h2>
  <div class="bb-sched-cols">${months}</div>
</section>
`.trim();
}
