import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { loadDailyRaw, rawToDailyData } from "@/lib/daily";
import {
  renderCanonicalContentWithAds,
  renderCanonicalEmailContentWithAds,
} from "@/lib/ad-placements";
import { upsertDigest, getLatestDigest } from "@/lib/digests";
import { upsertTeamDigest, hasSignoffForSeason } from "@/lib/team-digests";
import { loadTeamEmailData, renderTeamEmailContent, teamPlayedGames, classifyTeamMode } from "@/lib/render-team-email";
import { renderTeamWebContent } from "@/lib/render-team-web";
import { loadBasketballTeamData } from "@/lib/basketball-team";
import { loadBasketballRawFor } from "@/lib/basketball-daily";
import { teamSlugForEspn } from "@/lib/basketball-links";
import {
  renderBasketballTeamContent,
  renderBasketballTeamEmailContent,
} from "@/lib/render-basketball-team";
import { teamsBySport, findTeamByAbbr, type Sport } from "@/lib/teams";
import { getActiveTeamIds } from "@/lib/email-subscriptions";
import { adaptStatsapiDailyRaw } from "@/lib/sports/mlb/adapters/from-statsapi";
import { getCanonicalPlayerLookup } from "@/lib/canonical-players";
import { loadNbaData } from "@/lib/nba";
import { loadWnbaData } from "@/lib/wnba";
import { loadNcaamData } from "@/lib/ncaam";
import { loadNcaawData } from "@/lib/ncaaw";
import { loadNhlData } from "@/lib/nhl";
import { renderHockeyContent, renderHockeyEmailContent } from "@/lib/render-hockey";
import { loadHockeyTeamData } from "@/lib/hockey-team";
import { renderHockeyTeamContent, renderHockeyTeamEmailContent } from "@/lib/render-hockey-team";
import { teamSlugForEspn as hockeyTeamSlugForEspn } from "@/lib/hockey-links";
import {
  renderBasketballContent,
  renderBasketballEmailContent,
} from "@/lib/render-basketball";
import { loadFootballData, hasPlayedGames } from "@/lib/sports/football/data";
import { loadFootballTeamData } from "@/lib/sports/football/team-data";
import { recordTeamGameStats } from "@/lib/sports/football/season-stats";
import {
  renderFootballContent,
  renderFootballEmailContent,
} from "@/lib/sports/football/render/digest";
import {
  renderFootballTeamContent,
  renderFootballTeamEmailContent,
} from "@/lib/sports/football/render/team";
import { yesterdayInET, isValidIsoDate, nextDay } from "@/lib/dates";
import { startCronRun, finishCronRun } from "@/lib/cron-runs";
import { getVisibleSports } from "@/lib/sports";
import { mastheadNavSports } from "@/lib/masthead";
import { renderScoreboardShareImage } from "@/lib/render-images";
import { uploadScoreboardShareImage } from "@/lib/share-storage";
import { siteOrigin } from "@/lib/site";

export const runtime = "nodejs";
// Team-digest generation extends the wall-clock; MLB v1 has 30 teams,
// each touching the MLB API for roster/schedule/probables. Even with the
// cached daily_raw hitting the box endpoints, per-team waves add up.
// Bump to the platform's 300s ceiling so we don't time out on heavy days.
export const maxDuration = 300;

function isAuthorized(req: Request): boolean {
  if (process.env.NODE_ENV === "development") return true;
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  return req.headers.get("authorization") === `Bearer ${secret}`;
}

// The public pages (`app/[sport]/[date]/page.tsx`, the `/[sport]` landing, and
// the dated team page) are `export const revalidate = false` — their baked
// HTML is held in the full-route cache indefinitely. A regenerated digest
// updates daily_digests, but the live page keeps serving the stale render
// until its cache entry is explicitly busted. That's how a regenerated
// postseason bracket could stay "TBD" on the site even though the stored HTML
// was correct. Revalidate the route PATTERNS (not just one path) so every
// dated edition + team page re-renders on its next request — lazy, so the
// cost is only paid for pages someone actually visits.
function bustCaches(sport: string) {
  revalidatePath("/sitemap.xml");
  revalidatePath(`/${sport}`);                           // landing serves the latest edition
  revalidatePath("/[sport]/[date]", "page");             // dated league editions + team-latest (Branch B)
  revalidatePath("/[sport]/[date]/[teamDate]", "page");  // dated per-team pages
}

export async function GET(req: Request) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const url = new URL(req.url);
  const sport = url.searchParams.get("sport") ?? "mlb";
  const date = url.searchParams.get("date") ?? yesterdayInET();
  const trigger = url.searchParams.get("trigger") === "manual" ? "manual" : "cron";
  const refetch = url.searchParams.get("refetch") === "true";
  // Bulk regenerate uses skip_teams=1 so each /api/cron/generate hit only
  // refreshes the league HTML — without this, regenerating ~50 dates also
  // fans out to ~30 teams per date and blows past any function timeout.
  // The daily cron at 9:00 UTC never sets this flag.
  const skipTeams = url.searchParams.get("skip_teams") === "1";
  if (!isValidIsoDate(date)) {
    return NextResponse.json({ error: "invalid date" }, { status: 400 });
  }
  if (sport !== "mlb" && sport !== "nba" && sport !== "wnba" && sport !== "nfl" && sport !== "ncaaf" && sport !== "nhl" && sport !== "ncaam" && sport !== "ncaaw") {
    return NextResponse.json(
      { error: `no generator implemented for sport=${sport}` },
      { status: 501 },
    );
  }

  let runId: string | null = null;
  try {
    runId = await startCronRun({ route: "generate", sport, date, trigger });

    // Masthead sport-nav — the public sports, ordered + labeled, baked into
    // every digest's masthead so web + email share one nav.
    const navSports = mastheadNavSports(await getVisibleSports());

    if (sport === "mlb") {
      // League digest renders from the canonical model (lib/sports/mlb).
      // Same DailyRaw underneath; we just adapt it twice — once into the
      // canonical bundle for the renderers, and once into the legacy
      // DailyData for the team-digest loop below (still on the legacy
      // path) and for the `mode` field passed to upsertDigest.
      const raw = await loadDailyRaw(date, { refetch });
      await getCanonicalPlayerLookup();
      const canonical = adaptStatsapiDailyRaw(date, raw);
      const data = rawToDailyData(raw, date);

      // renderCanonical*ContentWithAds renders the canonical HTML and
      // splices in any live placements for (sport, edition_date). If
      // ads_enabled is OFF, scope check fails, or any layer throws, they
      // return the base HTML unchanged — the digest still ships. See
      // safety comments in lib/ad-placements.ts.
      const html = await renderCanonicalContentWithAds(canonical, sport, navSports);
      const email_html = await renderCanonicalEmailContentWithAds(canonical, sport, navSports);
      // Mode drives the send: the clinch edition is 'season-signoff' (sends the
      // farewell once); every quiet day after the World Series is 'offseason'
      // (send cron skips it). Because the bracket keeps being fetched through
      // mid-November, those post-WS empty days would otherwise classify as
      // 'no-games' and send an empty shell — so force 'offseason' here.
      const wsOver = canonical.postseason?.series.some(
        (s) => s.round === "world-series" && s.winnerTeamId != null,
      ) ?? false;
      const leagueMode = canonical.seasonSignoff
        ? "season-signoff"
        : wsOver && canonical.games.length === 0
          ? "offseason"
          : data.mode;
      await upsertDigest({
        sport, date, html, email_html,
        game_count: canonical.games.length,
        mode: leagueMode,
      });

      // Per-team digests cached alongside the league digest. Running them
      // here (rather than on-demand in send-team-email) lets the public web
      // page at /[sport]/[slug]/[date] serve static HTML for every team —
      // including teams without subscribers, since those pages should still
      // be browseable. Per-team errors are isolated so one team's data
      // failure doesn't tank the whole cron.
      //
      // Skipped during bulk regenerate (skip_teams=1) — the bulk action is
      // almost always used to roll out a league-template change; team
      // digests would multiply the wall-clock 30x and bust function timeouts.
      const teams = skipTeams ? [] : teamsBySport(sport);
      let teamOk = 0;
      const teamFails: string[] = [];
      for (const team of teams) {
        try {
          const td = await loadTeamEmailData(team, date);
          // Fire-once: if this team already signed off earlier this season,
          // drop the season-end flag so today renders the silent offseason
          // shell instead of a second farewell.
          if (td.seasonEnd && await hasSignoffForSeason(sport, team.slug, Number(date.slice(0, 4)), date)) {
            td.seasonEnd = null;
          }
          const teamHtml = renderTeamWebContent(td);
          const teamEmailHtml = renderTeamEmailContent(td);
          const hasGame = teamPlayedGames(td).length > 0;
          // The signoff day stamps mode='signoff-<variant>' (its dedupe marker
          // AND the subject-line selector for the send cron); every other team
          // day keeps the league mode for pagination/sitemap. td.seasonEnd is
          // non-null whenever classifyTeamMode reports "signoff". The
          // playoff-preview day stamps its own mode so the send cron always
          // ships it (it's short but must go out) and gives it a distinct
          // subject line.
          const teamClass = classifyTeamMode(td);
          const teamMode = teamClass === "signoff"
            ? `signoff-${td.seasonEnd!.variant}`
            : teamClass === "playoff-preview"
              ? "playoff-preview"
              : data.mode;
          await upsertTeamDigest({
            sport, team_slug: team.slug, date,
            has_game: hasGame, mode: teamMode,
            html: teamHtml, email_html: teamEmailHtml,
          });
          teamOk++;
        } catch (err) {
          const msg = (err as Error).message;
          console.error(`[generate] team ${team.slug} failed: ${msg}`);
          teamFails.push(`${team.slug}: ${msg}`);
        }
      }

      // Daily scoreboard share-image — the 1200×630 PNG used as the og:image
      // on /mlb/[editionDate] link previews and the lead image on the daily
      // Twitter/Bluesky/Facebook posts. Render failures are recorded in the
      // result but do NOT fail the cron — the digest itself is the critical
      // product. Skipped during bulk regenerate (skip_teams=1) since launching
      // Puppeteer per date would blow the function timeout; backfill is a
      // separate flow.
      let scoreboard_image_url: string | null = null;
      let scoreboard_image_error: string | null = null;
      // Skip the scoreboard image entirely on days with no completed games
      // (All-Star break, offseason) — a blank grid isn't worth shipping.
      const hasCompletedGames = canonical.games.some((g) => g.status === "final");
      if (!skipTeams && hasCompletedGames) {
        try {
          const editionDate = nextDay(date);
          const origin = await siteOrigin();
          const tImg = Date.now();
          const { png, width, height } = await renderScoreboardShareImage({
            editionDate, baseUrl: origin,
          });
          const { publicUrl } = await uploadScoreboardShareImage({
            editionDate, png,
          });
          scoreboard_image_url = publicUrl;
          console.log(`[generate] scoreboard ${editionDate} ${width}×${height} (${png.length} bytes) in ${Date.now() - tImg}ms`);
        } catch (err) {
          scoreboard_image_error = (err as Error).message;
          console.error(`[generate] scoreboard render failed: ${scoreboard_image_error}`);
        }
      }

      const result = {
        sport, date,
        mode: data.mode,
        game_count: data.games.length,
        html_bytes: html.length,
        email_bytes: email_html.length,
        teams_generated: teamOk,
        teams_failed: teamFails.length,
        ...(teamFails.length > 0 ? { team_failures: teamFails.slice(0, 5) } : {}),
        ...(scoreboard_image_url ? { scoreboard_image_url } : {}),
        ...(scoreboard_image_error ? { scoreboard_image_error } : {}),
      };
      // A new edition (or a regenerated one) means the sitemap's dated URL
      // list has changed — bust the 24h ISR cache so crawlers see the new
      // entries immediately instead of waiting for the natural expiry.
      bustCaches(sport);
      await finishCronRun(runId, { status: "ok", result });
      return NextResponse.json({ ok: true, ...result });
    }

    // Football (nfl | ncaaf): load → render → upsert, recap-only. Unlike MLB
    // and basketball, football sends only on days a game was played, so on a
    // game-less day (most weekdays for the NFL, non-Saturdays for college) we
    // record a clean skip and do NOT persist a digest — send-email then finds
    // no digest and skips cleanly too.
    if (sport === "nfl" || sport === "ncaaf") {
      const fb = await loadFootballData(sport, date, { refetch });
      if (!hasPlayedGames(fb)) {
        // No game today, so there's no new edition to publish — but the
        // /[sport] landing page serves the LATEST edition's baked HTML, and
        // its rankings + standings are current-state that ESPN keeps moving
        // between game days: the AP / Coaches polls drop Sunday afternoon,
        // days after the Saturday games the last edition recapped. Without a
        // refresh the landing page would freeze on last game day's poll (all
        // 0-0 the week after the preseason poll, then a week stale forever
        // after). So re-bake the latest edition with a fresh fetch — ESPN's
        // rankings/standings endpoints are date-less, so refetching that old
        // date returns the current polls alongside that date's final scores.
        // We still record the no_games skip for the requested date and do NOT
        // persist a digest for it, so send-email/social find nothing and skip.
        const latest = await getLatestDigest(sport);
        let refreshed: { date: string; ranking_polls: number } | null = null;
        if (latest) {
          const fresh = await loadFootballData(sport, latest.date, { refetch: true });
          await upsertDigest({
            sport, date: latest.date,
            html: renderFootballContent(fresh, navSports),
            email_html: renderFootballEmailContent(fresh, navSports),
            game_count: fresh.games.length, mode: "regular",
          });
          bustCaches(sport);
          refreshed = { date: latest.date, ranking_polls: fresh.rankings.length };
        }
        const result = {
          sport, date, game_count: 0, skipped_reason: "no_games" as const,
          ...(refreshed ? { refreshed_edition: refreshed.date, ranking_polls: refreshed.ranking_polls } : {}),
        };
        await finishCronRun(runId, { status: "ok", result });
        return NextResponse.json({ ok: true, ...result });
      }
      const html = renderFootballContent(fb, navSports);
      const email_html = renderFootballEmailContent(fb, navSports);
      await upsertDigest({
        sport, date, html, email_html, game_count: fb.games.length,
        // Football only persists a digest on days a game was played (it returns
        // early above otherwise), so every football digest is an in-season
        // edition. Tag it "regular" so getLatestDigest surfaces it on /[sport];
        // without a mode it defaults to null and the landing page 404s.
        mode: "regular",
      });

      // Fold today's finished box scores into the incremental per-team season
      // stat store BEFORE building team digests, so each team's Roster
      // Statistics include today's game. Reuses the box scores already in `fb`
      // (no extra ESPN calls); runs even when team digests are skipped so the
      // store stays complete for the web pages. See season-stats.ts.
      const team_stat_errors: string[] = [];
      const stats_rows = await recordTeamGameStats(sport, fb).catch((e) => {
        team_stat_errors.push((e as Error).message);
        return 0;
      });

      // Per-team recap digests. Weekly cadence (Jeff, 2026-07-20): a team's
      // subscribers only get an email the morning after THEIR game, so we write
      // a team_digest only for teams with a final today. The full digest —
      // including season Roster Statistics (Passing/Rushing/Receiving/Defense/
      // Kicking) — is built the same way the MLB cron does: from persisted data,
      // no live per-game fetching. loadFootballTeamData reads the aggregated
      // roster from the store in a single query.
      let team_digests_written = 0;
      const team_fails: string[] = [];
      if ((sport === "nfl" || sport === "ncaaf") && !skipTeams) {
        // Canonical game team refs key `id` off ESPN's lowercased abbreviation
        // ("army", "psu"). loadFootballTeamData wants a REGISTRY SLUG, and for
        // NFL the slug happens to equal that abbr ("dal") so passing the id
        // worked — but NCAAF slugs are full names ("army-black-knights"), so
        // the id never matched and NOT ONE college team digest was ever
        // written. Resolve abbr -> canonical slug via findTeamByAbbr. FCS
        // opponents of FBS teams aren't in the registry (all-FBS coverage) and
        // resolve to nothing — a correct skip, they aren't subscribable.
        const playedAbbrs = new Set<string>();
        for (const g of fb.games) {
          if (g.status !== "final") continue;
          playedAbbrs.add(g.awayTeam.abbr);
          playedAbbrs.add(g.homeTeam.abbr);
        }
        for (const abbr of playedAbbrs) {
          const registryTeam = findTeamByAbbr(sport as Sport, abbr);
          if (!registryTeam) continue;   // FCS opponent — not a subscribable FBS team
          try {
            const tp = await loadFootballTeamData(sport, registryTeam.slug, date);
            if (!tp) continue;
            await upsertTeamDigest({
              sport, team_slug: tp.slug, date,
              has_game: true, mode: null,
              html: renderFootballTeamContent(tp),
              email_html: renderFootballTeamEmailContent(tp),
            });
            team_digests_written++;
          } catch (err) {
            team_fails.push(`${abbr}: ${(err as Error).message}`);
          }
        }
      }

      const result = {
        sport, date,
        game_count: fb.games.length,
        ranking_polls: fb.rankings.length,
        standings_groups: fb.standings.length,
        team_stat_rows: stats_rows,
        team_digests_written,
        ...(team_stat_errors.length ? { team_stat_errors } : {}),
        ...(team_fails.length ? { team_fails } : {}),
        html_bytes: html.length,
        email_bytes: email_html.length,
      };
      bustCaches(sport);
      await finishCronRun(runId, { status: "ok", result });
      return NextResponse.json({ ok: true, ...result });
    }

    // Hockey (nhl): load → render → upsert, same cadence as basketball — a
    // daily league digest (offseason-tagged when empty) plus per-team digests
    // only for teams that played a final today.
    if (sport === "nhl") {
      const hc = await loadNhlData(date, { refetch });
      const html = renderHockeyContent(hc, navSports);
      const email_html = renderHockeyEmailContent(hc, navSports);
      await upsertDigest({
        sport, date, html, email_html, game_count: hc.games.length,
        // Playoff off-days stay "postseason" (in-season) so the bracket doesn't
        // vanish between series games — see the basketball note above.
        mode: hc.isPlayoffs ? "postseason" : hc.games.length > 0 ? "regular" : "offseason",
      });
      const playedSlugs = skipTeams
        ? []
        : [...new Set(
            hc.games
              .filter((g) => g.event.status === "final")
              .flatMap((g) => [g.event.away.team, g.event.home.team])
              .map((t) => hockeyTeamSlugForEspn({ displayName: t.displayName, nickname: t.name }))
              .filter((s): s is string => s != null),
          )];
      let teamOk = 0;
      const teamFails: string[] = [];
      for (const slug of playedSlugs) {
        try {
          const td = await loadHockeyTeamData(slug, date);
          await upsertTeamDigest({
            sport, team_slug: slug, date,
            has_game: true, mode: td.mode,
            html: renderHockeyTeamContent(td),
            email_html: renderHockeyTeamEmailContent(td),
          });
          teamOk++;
        } catch (err) {
          const msg = (err as Error).message;
          console.error(`[generate] nhl team ${slug} failed: ${msg}`);
          teamFails.push(`${slug}: ${msg}`);
        }
      }
      const result = {
        sport, date,
        game_count: hc.games.length,
        final_count: hc.games.filter((g) => g.event.status === "final").length,
        conference_count: hc.standings.conferences.length,
        season: hc.season,
        html_bytes: html.length, email_bytes: email_html.length,
        team_ok: teamOk, team_fails: teamFails,
      };
      bustCaches(sport);
      await finishCronRun(runId, { status: "ok", result });
      return NextResponse.json({ ok: true, ...result });
    }

    // Basketball (nba | wnba | ncaam | ncaaw): load → render → upsert. Same
    // shape as MLB above; only the data loader (per-league season logic) and
    // the renderer differ. College adds rankings + ranked-focused layout inside
    // the shared renderer.
    const bb = sport === "nba"
      ? await loadNbaData(date, { refetch })
      : sport === "wnba"
        ? await loadWnbaData(date, { refetch })
        : sport === "ncaam"
          ? await loadNcaamData(date, { refetch })
          : await loadNcaawData(date, { refetch });
    const html = renderBasketballContent(bb, navSports);
    const email_html = renderBasketballEmailContent(bb, navSports);
    await upsertDigest({
      sport, date, html, email_html, game_count: bb.games.length,
      // Tag in-season vs offseason so getLatestDigest surfaces the latest game
      // day on /[sport] but skips the empty 0-game rows this cron writes daily
      // year-round. Basketball plays near-daily in-season, so "0 games today"
      // reliably means offseason; a rare in-season dark day just falls back to
      // the prior day's digest, which getLatestDigest already returns.
      // EXCEPT the playoffs: series have multi-day gaps between games, so a
      // 0-game day mid-series must NOT read as offseason or the bracket would
      // vanish between Finals games. isPlayoffs (today's or upcoming-window
      // seasonType=3) tags those days "postseason" — an in-season mode — so the
      // bracket stays live and the edition stays navigable.
      mode: bb.isPlayoffs ? "postseason" : bb.games.length > 0 ? "regular" : "offseason",
    });

    // Per-team digests — basketball/football/hockey cadence: write a digest ONLY
    // for teams that played today, so a subscriber gets an email only the
    // morning after their team plays. (MLB differs: it writes all 30 teams
    // daily above, since teams play nearly every day.) Teams with no row are
    // cleanly skipped by the send cron. Collect today's played teams from the
    // finals, mapping each ESPN side to its boxscore slug.
    //
    // College (NCAAM/NCAAW) scales differently: a D1 night is 100+ games / 200+
    // teams, so pre-generating every played team would blow the function. Gate
    // to teams that actually have a subscriber (bounded by real demand) and
    // resolve ESPN side -> registry slug by espnId (362 nicknames collide).
    const isCollegeBB = sport === "ncaam" || sport === "ncaaw";
    let bbPlayedSlugs: string[];
    if (skipTeams) {
      bbPlayedSlugs = [];
    } else if (isCollegeBB) {
      const subscribed = new Set(await getActiveTeamIds(sport));
      const slugByEspnId = new Map(
        teamsBySport(sport as Sport).filter((t) => t.espnId).map((t) => [t.espnId!, t.slug]),
      );
      bbPlayedSlugs = [...new Set(
        bb.games
          .filter((g) => g.event.status === "final")
          .flatMap((g) => [g.event.away.team.id, g.event.home.team.id])
          .map((id) => slugByEspnId.get(id))
          .filter((s): s is string => s != null && subscribed.has(s)),
      )];
    } else {
      bbPlayedSlugs = [...new Set(
        bb.games
          .filter((g) => g.event.status === "final")
          .flatMap((g) => [g.event.away.team, g.event.home.team])
          .map((t) => teamSlugForEspn(sport, { displayName: t.displayName, nickname: t.name }))
          .filter((s): s is string => s != null),
      )];
    }
    // The load above already refetched and stored the row, so this just reads it.
    const bbRaw = bbPlayedSlugs.length > 0 ? await loadBasketballRawFor(sport, date, bb.season) : undefined;
    let bbTeamOk = 0;
    const bbTeamFails: string[] = [];
    for (const slug of bbPlayedSlugs) {
      try {
        const td = await loadBasketballTeamData(sport, slug, date, { raw: bbRaw });
        await upsertTeamDigest({
          sport, team_slug: slug, date,
          has_game: true, mode: td.mode,
          html: renderBasketballTeamContent(td),
          email_html: renderBasketballTeamEmailContent(td),
        });
        bbTeamOk++;
      } catch (err) {
        const msg = (err as Error).message;
        console.error(`[generate] team ${slug} failed: ${msg}`);
        bbTeamFails.push(`${slug}: ${msg}`);
      }
    }

    const finals = bb.games.filter((g) => g.event.status === "final").length;
    const result = {
      sport, date,
      game_count: bb.games.length,
      final_count: finals,
      conference_count: bb.standings.conferences.length,
      season: bb.season,
      html_bytes: html.length,
      email_bytes: email_html.length,
      team_ok: bbTeamOk,
      team_fails: bbTeamFails,
    };
    bustCaches(sport);
    await finishCronRun(runId, { status: "ok", result });
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    const msg = (err as Error).message;
    await finishCronRun(runId, { status: "failed", error: msg });
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
