# MLB Gambler's Game-Prep Worksheet — design

A daily, seasonal, **paid** MLB game-prep worksheet for bettors. The wedge is
convenience + aggregation of hard-to-find inputs + **honest** deviation callouts
("is this cold streak bad luck or a real decline?"), not "he's due." We
**facilitate the stats everywhere and predict only in the low-hold markets we can
actually beat** (moneyline, totals, NRFI). We surface same-game-parlay
*components* (the individual props) but never recommend the parlay itself.

Target launch: **spring, if/when the season starts back up.** Everything here is
offseason planning — see `[[mlb-offseason-quiet-by-design]]`.

---

## Decisions (locked 2026-12-01)

1. **Pricing — monthly is the hero.** $22.99/mo headline with a ~$109 season
   pass (best value). **Weekly deferred** (Jeff, 2026-12-02): launch SKUs are
   monthly + season, each in All-Access and Single-Team scope. Band validated
   against the market (see Pricing).
2. **SKU — the worksheet is THE premium MLB product** (it absorbs/replaces the
   `/mlb/predictions` paid tier; predictions become a feature inside it). Offered
   in two **scopes**, not two confusing products: **All-Access** (every game)
   and **Single-Team** (just your club, cheaper). Same product, two scopes — a
   clean good/better ladder and an upsell path (Team → All-Access).
3. **v1 scope — facilitate-only.** Ship lines, our win%/NRFI%/HR-probability,
   the prep stats, Top-5 lists, and deviation flags, with **no named/suggested
   wagers.** This sidesteps the betting-pick compliance gate so v1 can ship fast
   and low-risk; "suggested plays" are a later, gated phase.
4. **Statcast — greenlit** as the Phase-2 data anchor. Expected metrics (xHR,
   barrel%, xwOBA, pitcher whiff%) are what make the HR list and the deviation
   engine honest (luck-vs-real) instead of gambler's-fallacy "due."

Open items still to decide: odds-display rights, exact launch timing. (Email
cadence is resolved — see Delivery + the `worksheet-scheduler.ts` backtest.)

---

## Roadmap & priorities

Four workstreams; **new scope drops into one of them.** Sequenced so the cheap
decisions that *define* the product come before the expensive builds, and the
content (the only real risk) is proven before we build billing around it. The
recurring insight: **the billing/access items extend the Stripe paywall plumbing
already in the codebase** (checkout, webhooks, entitlements, settings,
cancel/refund, lifecycle emails) — config + UI, not new infra.

- **A · Product & content** — the worksheet itself.
- **B · Delivery & infra** — how it's generated and sent.
- **C · Access & billing** — SKUs, trials, coupons, entitlements, email volume.
- **D · Growth & social** — the funnel.

**Done:** send-batching scheduler + full-2025 backtest (B) —
`worksheet-scheduler.ts`, `scripts/worksheet-schedule-backtest.ts`.

### Now — define the product (decisions/mockups, not builds; each unblocks real work)
- **A · Baseline digest mockup** — a real HTML sample of the email. Defines
  content, web layout, and what's teasable on social. Highest leverage; next up.
- **C · Finalize SKUs** — lock the matrix (below) + the **sport × scope × period**
  entitlement model before any Stripe wiring.
- **B · Email-sending recommendation** — batched per-wave sends, Resend limits
  (`[[resend-batch-whole-batch-422]]`), Queues/Workflow. Gates the send pipeline.
- **D · Social strategy** — what replaces the current pregame posts (already
  offseason-silent, so no fire drill; needed by spring).

### Next — prove the content is worth $20 (the long pole / the real risk)
- **A · Deviation engine + stat surfacing** against 2025 `historical_boxscores` —
  turns the mockup into a populated sample. If the signals aren't interesting,
  nothing downstream matters; everything else is plumbing we've shipped before.

### Then — build to launch (mostly EXTENDS the existing Stripe paywall)
- **C · SKU implementation** — Stripe products/prices for the 4 SKUs + Ultimate.
- **C · Free trial** (#2) — Stripe `trial_period_days`; card authorized, charged
  after 7 days. Native, low effort.
- **C · Coupons / comps** (#1) — Stripe promotion codes for a free month, **plus**
  a no-card comp path (grant entitlement without a subscription).
- **C · Web worksheet page + email-volume controls** (#4) — gated `/mlb/worksheet`
  + a preferences UI to throttle sends; the volume model is the per-slot/team
  opt-in already designed in the scheduler, so the build is UI + send filter.
- **B · Generation + send pipeline** — wire scheduler → worksheet build → send
  (per the email recommendation); production-harden (DH/rain re-planning).

### Spring / ongoing
- **D · Execute** the social funnel. **A · Statcast Phase 2** (the moat).

### SKU matrix (no weekly for now)
| Scope | Monthly | Season |
|---|---|---|
| MLB All-Access | ~$22.99 | ~$109 |
| MLB Single-Team | ~$12.99 | ~$59 |

Plus a future **Ultimate** (all sports, all games) once multi-sport worksheets
exist — priced well above single-sport all-access (cf. the home-page "all-access
~5× a single sport" note). Entitlement model is **sport × scope × period** so
multi-sport and Ultimate slot in without rework; **MLB ships first.**

---

## Market rationale (from the deep-research run, 2026-12-01)

Honesty caveat first: **no US regulator or operator publishes MLB handle by bet
type** — there is no public "X% of MLB bets are moneyline / NRFI." What's solid
is sport-level (Nevada) and cross-sport operator data, applied directionally.
The harness *killed* several over-precise claims during verification (e.g. "SGPs
= 35-40% of revenue," "national hold 9.68%," specific NRFI price ranges).

What verified (2-3 independent sources each):
- **Straight markets (ML / run line / totals) are the low-margin baseline**
  (~4.5% hold on a spread) — the sharp-friendly markets. MLB is the smallest of
  the big-three sports by handle (Nevada FY-Nov-2024: baseball $72.6M win vs
  football $177.9M, basketball $150.4M).
- **Parlays/SGPs are the volume + revenue engine *because* they're -EV** —
  parlays = 70% of FanDuel's NBA/NFL handle; hold 15-20% at five legs. Illinois
  Feb-2024 parlay margin 18.3% vs 7.8% overall. The mix is shifting to SGPs.
- **Player props are the fastest-growing MLB segment** and the SGP building
  blocks (FanDuel in-housed prop pricing for the "Big 7" incl. MLB, citing ~18pp
  higher margin on parlays/SGPs; DraftKings ~18% of 2025 baseball handle in props).
- **NRFI/YRFI went mainstream** — DK's first-inning MLB handle ~4x NHL
  first-10-min and ~60x NBA first-3-min props; offered at every major book.

Strategic read: books win on parlays/SGPs/props because those are bad bets.
ML/totals/NRFI are near-fair — the only place a model can win. So we **predict**
only there and **facilitate** everywhere else.

Sources: Nevada GRI (gaming.nv.gov), Flutter investor-day deck, Legal Sports
Report, Covers, Action Network NRFI guide, Props.Cash/Outlier comparisons.

---

## What we already have vs. the gaps

| Market | Inputs needed | Have today | Gap |
|---|---|---|---|
| **NRFI/YRFI** | SP 1st-inn ERA/HR-rate/WHIP, team 1st-inn runs, top-of-order form, lineup | ✅ 1st-inning pitcher stats (`season-aggregates.ts`), park | team 1st-inn run rates, batter recent-form splits, lineup/injury feed |
| **Totals (O/U)** | park, bullpen, lineup, weather/wind, umpire | ✅ park factors, bullpen ERA/K9/BB9 | **weather/wind, umpire** |
| **Moneyline** | team strength, SP, bullpen, rest, home-field | ✅ Pythagorean, bullpen, home-field | rest/travel |
| **Pitcher-K props** | K/9, opp team K-rate vs handedness, umpire, park | partial | **opp K-rate splits, umpire K tendencies** |
| **HR props / "Top 5 HR"** | batter power (barrel%, xHR), opp SP HR-allowed, park HR factor, wind, platoon | ⚠️ fantasy projects HR (see below) | **HR-allowed matchup, park HR factor wiring, platoon, wind, Statcast** |
| **Total bases / hits props** | BvP matchup, recent form, park, opp pitcher | ✅ park | **batter-level matchup + recent-form data** |

Recurring gaps = **weather, umpire tendencies, batter-level/Statcast inputs.**

### The existing fantasy HR projection is a real seed
`FANTASY_MODEL_VERSION = "v1-rates-slot-matchup"` computes each hitter's HR as
`season HR-rate/PA × expected PA (batting slot) × opposing-SP matchup factor`.
Not flat proration — but the code's own TODOs note it omits **park factors
("not stored yet"), platoon splits**, uses a generic (WHIP-ish) matchup rather
than the pitcher's **HR-allowed** rate, and uses **actual** HR rate rather than
**expected (xHR)**. So: a "Top-5 projected HR today" list ships from existing
code as v0; the upgrades above (esp. Statcast) make it sharp.

---

## The deviation / mean-reversion engine (the differentiator)

"Trends that fall out of statistical probability" — done honestly. A deviation
from a player's baseline is **not a prediction** ("he's due" = gambler's
fallacy). It's an **investigation trigger**: *is this cold/hot streak variance,
or has the underlying rate changed?* Answered with expected metrics, not the
streak:

- Baseline rate + rolling (7/15/30-game) rate + the gap — **computable from game
  logs we already have** (player gamelogs, `historical_boxscores`).
- The **luck-vs-real classifier** from Statcast (xHR, barrel%, exit velo,
  xwOBA, whiff%) — the Phase-2 buy. Example: "Ohtani 0 HR in 9 games vs 1-per-4;
  barrel%/exit-velo steady → variance → HR prop may be live" vs "contact down
  15% → real dip → fair price, pass."
- Applies across markets: props (HR/K/hits/TB/SB), NRFI (pitcher 1st-inning
  stuff trending), ML (record lagging run differential → regression candidate).

Copy guardrails: rank by **probability**, label it that way ("highest HR
probability today"), never "will homer." Respect the base rate (even the top HR
name is ~10-15%/day).

---

## Delivery

- **Primary: email, one send per game-wave (lineup-complete).** Not a single
  daily email — group the day's games into waves by first pitch and send each
  wave's worksheet once *that wave's* lineups are confirmed (~3 hrs before first
  pitch; e.g. ~10am ET for a 1pm wave). Reuses the built pipeline
  (`send-predictions-email`, Stripe entitlements, gating). Key design points:
  - **The promise:** "you'll get your worksheet **no less than 90 minutes
    before first pitch**" — the hard floor the schedule must honor.
  - **Send each digest as EARLY as its lineups allow, NOT at the deadline.**
    Lineups post ~3h out, so a digest can go the instant every game in it has a
    confirmed lineup = `max(T_g − 3:00)` across the group. Sending early
    maximizes the bettor's lead; the 90-min floor is just the worst case. E.g. a
    `{9:40, 10:10}` pair sends at ~7:10pm (when the 10:10 lineup posts) — a ~2.5h
    head start — NOT at the ~8:25pm deadline. (Clustering and send-*time* are
    separate decisions; an earlier draft wrongly sent at the deadline.)
  - **Grouping feasibility:** two games *can* share a digest iff one send time
    satisfies both — `max(T_g − 3:00) ≤ min(T_g − 90min)`, i.e. first pitches
    within ~**90 min** (3:00 − 1:30). Times needn't match; rosters just have to
    be ready in time (12:05 / 12:07 / 12:15 group trivially).
  - **The real tension — fewest digests vs. most lead.** Merging a *later* game
    into an earlier cluster forces the whole digest to wait for that game's
    lineup, costing the earlier games lead time (folding an 8:10 game into the
    7:05 block delays the 7:05 send ~an hour). So **don't minimize digest count
    blindly** — optimize for lead: fire a digest as soon as a batch of lineups
    lands, and let a game join the in-flight batch only if its lineup posts
    within a few minutes of the others; otherwise it anchors the next one.
  - **Net:** digest count ≈ the day's natural lineup-post waves (afternoon /
    early-evening / primetime / late + stragglers). Opt-in + team scope mean no
    single subscriber feels the count, so **lead time wins over fewer emails.**
  - **Implementation: a daily planner + fire step.** First pitches are known in
    advance, so compute the day's batches + target send times at start-of-day;
    fire each once its lineups are confirmed (with a `T − 90min` hard fallback so
    a late team can't stall it) and re-plan on schedule changes (rain delays,
    time moves, doubleheaders). Schedule each batch at its target time via Vercel
    Queues/Workflow (not a polling cron); dedup via the `sends` pattern.
  - **Per-slot opt-in + team scope compose on top:** a subscriber only receives
    the digests containing games they chose (their team, or the waves they bet).
- **Secondary: gated web** (`/mlb/worksheet` + per-game pages) — the dense,
  reference-grade version the email links into.
- **Social: FREE teasers as the funnel** — the Top-5 HR list, a NRFI lean, the
  biggest model edge. These are the pregame cards we already post; they point to
  the paid worksheet. This is the CAC engine, and it re-uses `post-lineups` /
  the share-image pipeline.

### Phasing
- **Phase 1 (fast, no new data):** package existing assets — ML/NRFI predictions
  + fantasy projections (incl. HR) + `daily_odds` lines + 1st-inning pitcher
  stats + park factors + bullpen splits — into the worksheet. Facilitate-only.
- **Phase 2 (the moat):** add weather/wind, **Statcast expected metrics**,
  umpire tendencies, HR-allowed/platoon splits; build the deviation engine;
  wire park HR factor into the HR list.
- **Phase 3 (gated):** "suggested plays" — only after model-credibility (CLV)
  and the compliance stack clear.

---

## Design — worksheet anatomy

This surface is the **deliberate inverse** of the free digest's box-score
minimalism (`[[feedback_box_score_minimalism]]`). Different audience, different
job: a paying bettor wants dense, reference-grade prep. The design problem is
*organizing* density so it's scannable, not cutting it.

1. **Slate strip (top):** every game, one line — line, model edge, NRFI lean,
   weather flag.
2. **Per-game worksheet (core), top to bottom (revised 2026-12-03):**
   - matchup + first pitch + venue (no weather in the header);
   - **line vs model** — one 3-row table (Moneyline / Total / NRFI × Line,
     Model, Edge); only edges over threshold are bolded with ▲;
   - **starters, away then home** — season line (ERA, WHIP, K/9, 1st-inn ERA,
     opp K%), then a per-start row (Outs, K, H, BB, ER) with that pitcher's
     prop line + price directly beneath each stat;
   - **lineups, away then home** — per-game rates (H, TB, HR, RBI, SB), each
     with the prop price stacked under it (column header carries the line);
   - bullpen fatigue + 1st-inning run rates; **deviation callout**;
   - **Conditions** (end of card) — weather (temp, wind in words, HR effect),
     park (HR/game + rank of 30, run-factor rank from `park-factors.ts`),
     plate umpire (K/game and runs/game with rank). Park HR/game and umpire
     tendencies are NOT computed anywhere yet (build-backlog items).
3. **Cross-slate leaderboards (the shareables):** Top-5 HR probability, best
   K-prop spots, top NRFI leans, biggest model edges.
4. **"Trends out of probability" module:** deviation-engine output.
5. **Trust footer:** running record / CLV (`clv.ts`) — the product lives or dies
   on demonstrated edge.

**Mockup design rules (Jeff, from the mockup's commit history 2026-12-02).**
These previously lived only in local Claude Code memory; recorded here so every
session follows them:
- **No dot separators** (no `·` middots). Use parens/commas, e.g. `(DET, L)`,
  `RF (R)`, or a real grid (e08c79b).
- **No em dashes in prose** (56fe041). A lone `—` is only an empty-cell marker.
- **Everything is a grid**: no floating lines of text; stat lines go in cells (d65bfe2).
- **Monochrome newsprint palette**: black/gray/white; meaning via weight, ▲/▼
  glyphs and gray shading, not color (89cb38c).
- **No reversed white-on-black bars**; section headers are black on white with a rule (56fe041).
- **Game-card header**: team names left (nowrap), first pitch + venue
  right-aligned in gray (e08c79b, ef0ecf0).
- **Uniform rows**: no arbitrary per-row emphasis; only the edge column
  differentiates (183dcd3).
- **Mobile-first**: fluid to a true 400px viewport with no horizontal scroll (b999476).

Principles: mobile-email-first, dense but hierarchical, restrained edge glyphs
(▲▼). Unlike the free digest, color is likely fine here (different product).

---

## Pricing (grounded in 2026 market rates)

> Active launch SKUs are **monthly + season only** (weekly deferred, 2026-12-02);
> the weekly figures below are retained as market-band rationale. See the Roadmap
> SKU matrix for the shipping set.

| Service | Price | Category |
|---|---|---|
| Props.Cash | $19.99/mo | player-prop research |
| Outlier | $19.99/mo ($29.99 Premium+, $79.99 Pro) | +EV props |
| Action Network PRO | $24.99/mo ($119.99/yr, $14.99/wk) | full betting content |
| Pikkit Pro | $29.99/mo ($199.99/yr) | bet tracking |
| OddsJam | $99–$400+/mo | pro +EV / arbitrage |

Consumer prop-research band = **$20–30/mo**. We sit in the Action
Network / Outlier / Props.Cash lane (NOT OddsJam's pro-arbitrage tier).

**All-Access (every game) — Hero: $22.99/mo.** Alternates: $5.99/week (lowest
commitment) and ~$109 season pass (best value; rewards commitment vs ~$150 at
monthly across a ~6.5-month season; goes dark in the offseason, consistent with
the rest of the product).

**Single-Team (your club only) — ~half All-Access.** For fans who only bet their
team. Reuses infra boxscore already has (per-team subscriptions,
`getTeamOptInSubscriberIds`, team digests), so the marginal build is scoping the
worksheet + gating to one team. Recommended ladder: **$2.99/week** (Jeff's
number — works; ~half the All-Access weekly), **~$12.99/mo**, **~$59/season**.
Rationale: price on *interest covered*, not games covered — a one-team fan gets
100% of what they care about, so ~half the full product (not 1/30th) is right.
It widens the funnel at a low entry price and likely *expands* the market
(captures team fans who'd never pay $23/mo) more than it cannibalizes
All-Access, since the segments differ (whole-slate sharps vs single-team fans).
Position All-Access as the upsell ("want the whole board?").

**Upside path:** if Phase 2's deviation+Statcast engine proves demonstrable edge
(CLV), a later $50–80 "pro" tier (Outlier-Pro territory) is on the table — earn
it, don't launch there.

---

## Compliance posture

v1 is **facilitate-only** → no named wagers → **sidesteps the betting-pick
compliance gate** (`[[compliance-cover-ourselves]]`). The gate still applies
before Phase 3 "suggested plays": Stripe acceptable-use, ToS, age-gate,
responsible-gambling resources, "not advice" disclaimers, state restrictions.
Separately, displaying per-game **lines** to subscribers needs odds-display
rights resolved (today's rule is odds-internal-only) — settle whether scraped
lines are OK to show paid subs or we need a licensed odds feed.

---

## Build backlog (data gaps = the investment)

- Weather/wind feed (totals, HR list).
- **Statcast / expected metrics** (xHR, barrel%, xwOBA, whiff%) — Phase-2 anchor;
  highest leverage; makes HR list + deviations honest.
- Umpire tendencies (K props, totals, NRFI).
- HR-allowed & handedness/platoon splits.
- Rolling game-log rates — mostly in hand.
- Wire existing `park-factors.ts` into the HR/fantasy path.
