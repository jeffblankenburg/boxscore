// College Football Playoff bracket: first round -> final, left to right.
//
// One table with inline styles serves web and email, because mail clients drop
// flex and Gmail can drop <style>. Connector lines are collapsed cell borders,
// so they align without pixel math. Width, layout, alignment and padding are set
// on every cell because globals.css styles bare table/td for the stat tables. Colors and type match the MLB and NBA/NHL
// brackets (lib/sports/mlb/render/postseason.ts, lib/playoff-bracket.ts).

import type { FootballBracketGame, FootballBracketTeam, FootballPlayoffBracket } from "../types";

const LINE = "#333333";
const INK = "#000000";
const MUTED = "#999999";
const FONT = "font-family:Arial,Helvetica,sans-serif";
// Four rounds must fit a 400px phone: 4 boxes + 3 connectors = 344px.
const NAME_W = 56;
const SCORE_W = 21;
const CONN_W = 12;
const ROWS = 14;

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const blank = (w: number): string => `<td width="${w}" style="padding:0"></td>`;

// Name and score are separate cells so scores line up down each column.
function teamCells(t: FootballBracketTeam | null, won: boolean, decided: boolean): string {
  const color = !t || (decided && !won) ? MUTED : INK;
  const weight = won ? 700 : 400;
  const base = `border:1px solid ${LINE};${FONT};font-size:12px;line-height:1.2;white-space:nowrap;`
    + `background:#ffffff;color:${color};font-weight:${weight}`;
  const name = t ? `<span style="color:${MUTED};font-weight:700">${t.seed}</span> ${esc(t.team.abbr)}` : "<i>TBD</i>";
  return `<td width="${NAME_W}" align="left" style="${base};text-align:left;border-right:none;padding:4px 0 4px 4px">${name}</td>`
    + `<td width="${SCORE_W}" align="right" style="${base};text-align:right;border-left:none;padding:4px 4px 4px 0">${t?.score ?? ""}</td>`;
}

export function renderPlayoffBracket(b: FootballPlayoffBracket): string {
  // Row of each game's top team. A quarterfinal sits level with the one
  // first-round game feeding it; later rounds sit midway between their feeders.
  const rounds: Array<{ label: string; games: FootballBracketGame[]; rows: number[] }> = [
    { label: "First Round", games: b.firstRound, rows: [0, 4, 8, 12] },
    { label: "Quarters", games: b.quarterfinals, rows: [0, 4, 8, 12] },
    { label: "Semis", games: b.semifinals, rows: [2, 10] },
    { label: "Final", games: [b.final], rows: [6] },
  ];
  const header = rounds
    .map((r) => `<td colspan="2" align="center" style="text-align:center;${FONT};font-size:10px;font-weight:700;letter-spacing:.04em;`
      + `text-transform:uppercase;white-space:nowrap;color:${LINE};padding:0 0 3px">${r.label}</td>`)
    .join(blank(CONN_W));

  const body = Array.from({ length: ROWS }, (_, row) => {
    const cells = rounds.map((r, c) => {
      const i = r.rows.findIndex((top) => row === top || row === top + 1);
      const g = r.games[i];
      const side = g && row === r.rows[i] ? "top" : "bottom";
      const box = g
        ? teamCells(g[side], g.winner === side, g.winner != null)
        : blank(NAME_W) + blank(SCORE_W);
      const next = rounds[c + 1];
      if (!next) return box;
      // The line leaves between a game's two teams; where two games merge, a
      // vertical edge joins them.
      const exits = r.rows.includes(row);
      const merges = next.games.length < r.games.length
        && next.rows.some((_, k) => row > r.rows[2 * k]! && row <= r.rows[2 * k + 1]!);
      const style = [
        "padding:0",
        exits ? `border-bottom:1px solid ${LINE}` : "",
        merges ? `border-right:1px solid ${LINE}` : "",
      ].filter(Boolean).join(";");
      return `${box}<td width="${CONN_W}" style="${style}"></td>`;
    });
    return `<tr>${cells.join("")}</tr>`;
  });

  return `
<section class="fb-section">
  <h2 class="fb-section-title">Playoff Bracket</h2>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="width:auto;table-layout:auto;border-collapse:collapse;margin:2px 0 6px"><tr>${header}</tr>${body.join("")}</table>
</section>`.trim();
}
