// Playoff games + seeds -> the College Football Playoff bracket. Pure.
//
// ESPN has no bracket feed, and its later-round games hold placeholder teams
// until the feeders finish, so positions come from the format itself: 12 seeds,
// no reseeding, seeds 1-4 on a bye. Checked against the finished 2024 and 2025
// brackets.

import type {
  FootballBracketGame,
  FootballBracketTeam,
  FootballGame,
  FootballPlayoffBracket,
  FootballRanking,
  FootballTeamRef,
} from "../types";

// [bye seed, first-round home seed, first-round road seed], top to bottom.
// 1 and 4 share a half, 2 and 3 the other, so the top two can only meet in
// the final.
const REGIONS: ReadonlyArray<readonly [number, number, number]> = [
  [1, 8, 9],
  [4, 5, 12],
  [3, 6, 11],
  [2, 7, 10],
];

// ESPN's placeholder teams ("TBD") carry negative ids.
const isPlaced = (t: FootballTeamRef): boolean => Number(t.espnId) > 0;

function seedsByTeam(games: FootballGame[], rankings: FootballRanking[]): Map<string, { seed: number; team: FootballTeamRef }> {
  const placed = games.flatMap((g) => [g.awayTeam, g.homeTeam]).filter(isPlaced);
  const out = new Map<string, { seed: number; team: FootballTeamRef }>();
  // ESPN publishes the seed list among the polls. It is always the current
  // season's, so when an older edition is refetched it names the wrong teams;
  // the rank on a playoff game is that team's seed, and covers that case.
  const list = rankings.find((r) => /Playoff Seeding/i.test(r.poll));
  const listed = new Map((list?.entries ?? []).map((e) => [e.team.espnId, e]));
  if (placed.length > 0 && placed.every((t) => listed.has(t.espnId))) {
    for (const e of listed.values()) out.set(e.team.espnId, { seed: e.rank, team: e.team });
  } else {
    for (const t of placed) if (t.rank != null) out.set(t.espnId, { seed: t.rank, team: t });
  }
  return out;
}

const winnerOf = (g: FootballBracketGame): FootballBracketTeam | null =>
  g.winner === "top" ? g.top : g.winner === "bottom" ? g.bottom : null;

/** Null unless all 12 seeds are known: a partial field can't be positioned. */
export function buildPlayoffBracket(
  allGames: FootballGame[],
  rankings: FootballRanking[],
): FootballPlayoffBracket | null {
  const games = allGames.filter((g) => /College Football Playoff/i.test(g.postseasonLabel ?? ""));
  const seeds = seedsByTeam(games, rankings);
  const bySeed = new Map([...seeds.values()].map((s) => [s.seed, s]));
  for (let s = 1; s <= 12; s++) if (!bySeed.has(s)) return null;

  // A position is identified by which seeds can reach each side of it.
  // `advanced` fills a side ESPN hasn't updated yet from the feeder's result.
  const position = (
    round: RegExp,
    topSeeds: number[],
    bottomSeeds: number[],
    advanced: [FootballBracketTeam | null, FootballBracketTeam | null],
  ): FootballBracketGame => {
    const seedOf = (t: FootballTeamRef) => seeds.get(t.espnId)?.seed ?? -1;
    const all = [...topSeeds, ...bottomSeeds];
    const game = games.find(
      (g) => round.test(g.postseasonLabel ?? "") && [g.awayTeam, g.homeTeam].some((t) => all.includes(seedOf(t))),
    );
    const started = game?.status === "final" || game?.status === "live";
    const side = (reach: number[], feeder: FootballBracketTeam | null): FootballBracketTeam | null => {
      if (game) {
        for (const [team, score] of [[game.awayTeam, game.awayScore], [game.homeTeam, game.homeScore]] as const) {
          const seed = seedOf(team);
          if (reach.includes(seed)) return { seed, team, score: started ? score : null };
        }
      }
      return feeder && { ...feeder, score: null };
    };
    const top = side(topSeeds, advanced[0]);
    const bottom = side(bottomSeeds, advanced[1]);
    const decided = game?.status === "final" && top?.score != null && bottom?.score != null;
    return { top, bottom, winner: decided ? (top.score! > bottom.score! ? "top" : "bottom") : null };
  };

  const seeded = (seed: number): FootballBracketTeam => ({ ...bySeed.get(seed)!, score: null });
  const firstRound = REGIONS.map(([, home, road]) =>
    position(/First Round/i, [home], [road], [seeded(home), seeded(road)]));
  const quarterfinals = REGIONS.map(([bye, home, road], i) =>
    position(/Quarterfinal/i, [bye], [home, road], [seeded(bye), winnerOf(firstRound[i]!)]));
  const semifinals = [0, 2].map((i) =>
    position(/Semifinal/i, [...REGIONS[i]!], [...REGIONS[i + 1]!], [winnerOf(quarterfinals[i]!), winnerOf(quarterfinals[i + 1]!)]));
  const final = position(/National Championship/i, [...REGIONS[0]!, ...REGIONS[1]!], [...REGIONS[2]!, ...REGIONS[3]!],
    [winnerOf(semifinals[0]!), winnerOf(semifinals[1]!)]);
  return { firstRound, quarterfinals, semifinals, final };
}
