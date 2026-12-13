import { supabaseAdmin } from "./supabase";
import { ensureLeagueSubscription } from "./email-subscriptions";

export type SubscriberStatus = "pending" | "active" | "unsubscribed";

// What ended the subscription. "user" = clicked our unsubscribe URL.
// "bounce"/"complaint" = Resend webhook auto-unsubscribe. "manual" = admin.
export type UnsubscribeReason = "user" | "bounce" | "complaint" | "manual";

export type Subscriber = {
  id: string;
  email: string;
  status: SubscriberStatus;
  created_at: string;
  confirmed_at: string | null;
  unsubscribed_at: string | null;
  unsubscribe_reason: UnsubscribeReason | null;
  confirm_token: string;
  unsubscribe_token: string;
  is_admin: boolean;
  // demographics_completed_at gates the welcome page redirect after
  // /c/[token] activation. Other demographic columns aren't loaded
  // here — fetch them via the dedicated /settings card when needed.
  demographics_completed_at: string | null;
};

const COLS =
  "id, email, status, created_at, confirmed_at, unsubscribed_at, unsubscribe_reason, confirm_token, unsubscribe_token, is_admin, demographics_completed_at";

// Acquisition attribution captured at /subscribe POST. All optional; null
// fields are stored as null so they don't pollute the "subscribers by source"
// aggregation. Schema added in migration 0057.
export type SubscriberAttribution = {
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_content: string | null;
  utm_term: string | null;
  referrer: string | null;
  landing_path: string | null;
};

/**
 * Idempotent: starting a subscription for an email that already exists in any
 * state resets it to pending and rotates the tokens. The caller decides what to
 * tell the user (e.g., "if you were already subscribed, you'll get a fresh
 * confirmation email").
 *
 * Attribution (utm_*, referrer, landing_path) is only written when the row is
 * brand-new — preserving first-touch source for returning unsubs/pendings. A
 * Reddit signup who unsubs and later resubscribes via Twitter stays attributed
 * to Reddit. Pre-decide here rather than in the action so every caller gets
 * the same semantics.
 */
export async function startSubscription(
  email: string,
  attribution?: SubscriberAttribution | null,
): Promise<Subscriber> {
  const normalized = email.trim().toLowerCase();
  const db = supabaseAdmin();

  // Check whether the row already exists so we know whether to write
  // attribution. Cheap — single PK-ish lookup by email.
  const { data: existing, error: existingErr } = await db
    .from("subscribers")
    .select("id, status")
    .eq("email", normalized)
    .maybeSingle<{ id: string; status: string }>();
  if (existingErr) throw new Error(`startSubscription lookup: ${existingErr.message}`);

  const row: Record<string, unknown> = {
    email: normalized,
    status: "pending" as const,
    confirmed_at: null,
    unsubscribed_at: null,
  };
  // Mint fresh tokens only for a brand-new signup or a re-subscribing
  // (previously unsubscribed) address. A row that's ALREADY pending keeps its
  // tokens, so an earlier confirmation email's /c/ link stays valid — otherwise
  // a double-submit or a second signup silently breaks the first link (the bug
  // that sent a live subscriber to a 404).
  if (!existing || existing.status !== "pending") {
    row.confirm_token = crypto.randomUUID();
    row.unsubscribe_token = crypto.randomUUID();
  }
  if (!existing && attribution) {
    row.utm_source = attribution.utm_source;
    row.utm_medium = attribution.utm_medium;
    row.utm_campaign = attribution.utm_campaign;
    row.utm_content = attribution.utm_content;
    row.utm_term = attribution.utm_term;
    row.referrer = attribution.referrer;
    row.landing_path = attribution.landing_path;
  }

  const { data, error } = await db
    .from("subscribers")
    .upsert(row, { onConflict: "email" })
    .select(COLS)
    .single<Subscriber>();
  if (error) throw new Error(`startSubscription: ${error.message}`);
  return data;
}

/**
 * Lookup by email (normalized). Used by /subscribe to dispatch between the
 * confirmation flow (new/pending/unsubscribed addresses) and a magic-link
 * sign-in flow (already-active addresses) without re-pendinging the row.
 */
export async function findByEmail(email: string): Promise<Subscriber | null> {
  const normalized = email.trim().toLowerCase();
  const { data, error } = await supabaseAdmin()
    .from("subscribers")
    .select(COLS)
    .eq("email", normalized)
    .maybeSingle<Subscriber>();
  if (error) throw new Error(`findByEmail: ${error.message}`);
  return data ?? null;
}

export async function findByConfirmToken(token: string): Promise<Subscriber | null> {
  const { data, error } = await supabaseAdmin()
    .from("subscribers")
    .select(COLS)
    .eq("confirm_token", token)
    .maybeSingle<Subscriber>();
  if (error) throw new Error(`findByConfirmToken: ${error.message}`);
  return data ?? null;
}

export async function findByUnsubscribeToken(token: string): Promise<Subscriber | null> {
  const { data, error } = await supabaseAdmin()
    .from("subscribers")
    .select(COLS)
    .eq("unsubscribe_token", token)
    .maybeSingle<Subscriber>();
  if (error) throw new Error(`findByUnsubscribeToken: ${error.message}`);
  return data ?? null;
}

/**
 * Atomically flip pending → active. Returns the updated row only if THIS call
 * caused the transition (i.e., previous status was "pending"); returns null
 * if the subscriber was already active or unsubscribed.
 *
 * This is what lets us send the welcome email *exactly once* even when the
 * confirm URL gets clicked multiple times — by Gmail's link safety scanner,
 * link previews, the user themselves, etc.
 */
export async function confirmSubscriberIfPending(id: string): Promise<Subscriber | null> {
  const { data, error } = await supabaseAdmin()
    .from("subscribers")
    .update({ status: "active" as const, confirmed_at: new Date().toISOString() })
    .eq("id", id)
    .eq("status", "pending")
    .select(COLS)
    .maybeSingle<Subscriber>();
  if (error) throw new Error(`confirmSubscriberIfPending: ${error.message}`);
  if (!data) return null;
  // Opt the newly-active subscriber into the default league newsletter (MLB).
  // Idempotent — safe if a row already exists from a prior subscription cycle.
  // Errors are logged but don't fail confirmation; missing the opt-in row is
  // fixable later (the backfill migration is the same shape), losing the
  // confirmed_at flip would not be.
  try {
    await ensureLeagueSubscription(data.id);
  } catch (e) {
    console.error(`ensureLeagueSubscription(${data.id}) failed: ${(e as Error).message}`);
  }
  return data;
}

/**
 * Just the IDs of all active subscribers, paginated. Lightweight version
 * of getActiveSubscribers when callers only need the ID set (e.g. to
 * intersect with another opt-in list for a count). Without pagination,
 * Supabase silently caps each select at 1000 rows, which had been
 * causing the team-send/coverage/console queries to under-report by
 * ~80% on accounts with more than 1000 active subscribers.
 */
export async function getActiveSubscriberIdSet(): Promise<Set<string>> {
  const out = new Set<string>();
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabaseAdmin()
      .from("subscribers")
      .select("id")
      .eq("status", "active")
      .order("created_at", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`getActiveSubscriberIdSet: ${error.message}`);
    const page = (data ?? []) as Array<{ id: string }>;
    for (const row of page) out.add(row.id);
    if (page.length < pageSize) break;
  }
  return out;
}

/**
 * IDs of subscribers who were active at a specific point in time. Used by
 * send-coverage so the denominator reflects "who could the cron have
 * reached when it actually ran," not "who is on the list right now."
 *
 * Rules, mirroring what the cron actually sees:
 *   - status='active' now AND existed before cutoff → was active at cutoff
 *   - status='unsubscribed' now AND unsubscribed_at > cutoff AND existed before cutoff
 *       → was still active at cutoff (got the send, opted out after)
 *   - status='pending' → never active, excluded
 *
 * "Existed before cutoff" uses confirmed_at when present, falling back to
 * created_at — early signups and admin-inserted rows can have a null
 * confirmed_at while still being status='active', and the send cron only
 * looks at status, so we'd silently undercount otherwise.
 */
export async function getActiveSubscriberIdSetAt(cutoff: string): Promise<Set<string>> {
  const out = new Set<string>();
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabaseAdmin()
      .from("subscribers")
      .select("id, status, created_at, confirmed_at, unsubscribed_at")
      .in("status", ["active", "unsubscribed"])
      .order("created_at", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`getActiveSubscriberIdSetAt: ${error.message}`);
    const page = (data ?? []) as Array<{
      id: string;
      status: string;
      created_at: string;
      confirmed_at: string | null;
      unsubscribed_at: string | null;
    }>;
    for (const row of page) {
      const activatedAt = row.confirmed_at ?? row.created_at;
      if (activatedAt > cutoff) continue;
      if (row.status === "active") {
        out.add(row.id);
      } else if (row.status === "unsubscribed" && row.unsubscribed_at && row.unsubscribed_at > cutoff) {
        out.add(row.id);
      }
    }
    if (page.length < pageSize) break;
  }
  return out;
}

export async function getActiveSubscribers(): Promise<Subscriber[]> {
  // Supabase silently caps SELECT at 1000 rows; paginate so we get everyone.
  const out: Subscriber[] = [];
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabaseAdmin()
      .from("subscribers")
      .select(COLS)
      .eq("status", "active")
      .order("created_at", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`getActiveSubscribers: ${error.message}`);
    const page = (data ?? []) as Subscriber[];
    out.push(...page);
    if (page.length < pageSize) break;
  }
  return out;
}

/**
 * Just the opted-in subscriber IDs for a single team (no status filter, no
 * subscriber rows). Used by the team-send cron when it has already
 * pre-fetched all active subscribers; combining this set with that
 * pre-fetched list avoids calling getActiveSubscribers() once per team.
 *
 * Why this exists: getActiveSubscribersForTeam (below) called
 * getActiveSubscribers internally, which paginated ~5 pages from the
 * subscribers table. The team cron runs 29 of those back-to-back. Under
 * load, the pagination was silently truncating somewhere on the team
 * cron path (league cron, which only paginates once, was unaffected) and
 * dropping ~80% of expected sends. Pre-fetching active subscribers once
 * at the top of the cron and reusing them sidesteps the issue.
 */
export async function getTeamOptInSubscriberIds(
  sport: string,
  teamId: string,
): Promise<Set<string>> {
  return optInSubscriberIds(sport, "team", teamId);
}

/**
 * Active subscriber ids opted in to a specific conference's digest (NCAAF).
 * Mirrors getTeamOptInSubscriberIds with scope='conference'; the conference
 * slug lives in team_id.
 */
export async function getConferenceOptInSubscriberIds(
  sport: string,
  conferenceSlug: string,
): Promise<Set<string>> {
  return optInSubscriberIds(sport, "conference", conferenceSlug);
}

// Shared paginated opt-in lookup for team/conference scopes (the target slug
// lives in team_id for both).
async function optInSubscriberIds(
  sport: string,
  scope: "team" | "conference",
  targetId: string,
): Promise<Set<string>> {
  const out = new Set<string>();
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabaseAdmin()
      .from("email_subscriptions")
      .select("subscriber_id")
      .eq("sport", sport)
      .eq("scope", scope)
      .eq("team_id", targetId)
      .eq("active", true)
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`optInSubscriberIds(${scope}): ${error.message}`);
    const page = (data ?? []) as Array<{ subscriber_id: string }>;
    for (const row of page) out.add(row.subscriber_id);
    if (page.length < pageSize) break;
  }
  return out;
}

/**
 * Active subscribers opted in to a specific team's digest. Same shape as
 * getActiveSubscribersForSport, but keyed on (sport, scope='team', team_id).
 * Used by the team-send cron to fan out a single team's digest only to its
 * own opted-in subscribers.
 */
export async function getActiveSubscribersForTeam(
  sport: string,
  teamId: string,
): Promise<Subscriber[]> {
  const optedIn = new Set<string>();
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabaseAdmin()
      .from("email_subscriptions")
      .select("subscriber_id")
      .eq("sport", sport)
      .eq("scope", "team")
      .eq("team_id", teamId)
      .eq("active", true)
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`getActiveSubscribersForTeam ids: ${error.message}`);
    const page = (data ?? []) as Array<{ subscriber_id: string }>;
    for (const row of page) optedIn.add(row.subscriber_id);
    if (page.length < pageSize) break;
  }
  if (optedIn.size === 0) return [];
  const all = await getActiveSubscribers();
  return all.filter((s) => optedIn.has(s.id));
}

/**
 * Active subscribers who have opted in to a sport's league digest. Used by
 * the per-sport send cron — replaces the old "everyone status='active'" fan-
 * out so adding a new sport doesn't immediately mail every subscriber.
 *
 * Filters on both sides: subscribers.status='active' AND the league row in
 * email_subscriptions exists with active=true. The 0013 backfill ensured
 * every MLB-era subscriber has the row, so MLB behavior is unchanged.
 */
export async function getActiveSubscribersForSport(sport: string): Promise<Subscriber[]> {
  // Two-step rather than a Supabase nested select: pull the opted-in IDs
  // for this sport, then filter the active subscriber list. Matches the
  // pattern used by getSentSubscriberIds + the send-cron filter loop.
  const optedIn = new Set<string>();
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabaseAdmin()
      .from("email_subscriptions")
      .select("subscriber_id")
      .eq("sport", sport)
      .eq("scope", "league")
      .eq("active", true)
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`getActiveSubscribersForSport ids: ${error.message}`);
    const page = (data ?? []) as Array<{ subscriber_id: string }>;
    for (const row of page) optedIn.add(row.subscriber_id);
    if (page.length < pageSize) break;
  }
  if (optedIn.size === 0) return [];
  const all = await getActiveSubscribers();
  return all.filter((s) => optedIn.has(s.id));
}

/**
 * Flips active → unsubscribed. Idempotent — works regardless of current state
 * so the unsubscribe URL works forever. Default reason is "user" for the
 * customer-facing unsubscribe URL; webhooks pass "bounce"/"complaint".
 *
 * Also flips every per-newsletter opt-in row in email_subscriptions to
 * active=false. Without this, the advertiser-facing rolling-subscribers
 * stat (which reads email_subscriptions directly) was inflated by the
 * count of subscribers who had unsubscribed globally but whose per-sport
 * rows were never touched. The resubscribe path in ensureLeagueSubscription
 * re-enables the right rows when the same subscriber comes back.
 */
export async function unsubscribeSubscriber(
  id: string,
  reason: UnsubscribeReason = "user",
  survey?: { userReason?: string | null; feedback?: string | null },
): Promise<Subscriber> {
  const db = supabaseAdmin();
  // Build the update so we only set survey columns when provided; never wipe
  // a previously-collected survey by passing nulls on an unrelated call.
  const update: Record<string, unknown> = {
    status: "unsubscribed" as const,
    unsubscribed_at: new Date().toISOString(),
    unsubscribe_reason: reason,
  };
  if (survey && survey.userReason !== undefined) {
    update.unsubscribe_user_reason = survey.userReason || null;
  }
  if (survey && survey.feedback !== undefined) {
    update.unsubscribe_feedback = survey.feedback || null;
  }
  const { data, error } = await db
    .from("subscribers")
    .update(update)
    .eq("id", id)
    .select(COLS)
    .single<Subscriber>();
  if (error) throw new Error(`unsubscribeSubscriber: ${error.message}`);
  const { error: optErr } = await db
    .from("email_subscriptions")
    .update({ active: false })
    .eq("subscriber_id", id)
    .eq("active", true);
  if (optErr) {
    throw new Error(`unsubscribeSubscriber email_subscriptions: ${optErr.message}`);
  }
  return data;
}

/**
 * Reactivates an unsubscribed subscriber when they turn a subscription on
 * from /settings. They're already authenticated (magic-link session), so
 * re-confirming ownership of the inbox isn't required. No-ops if already active.
 */
export async function reactivateSubscriber(id: string): Promise<void> {
  const { error } = await supabaseAdmin()
    .from("subscribers")
    .update({ status: "active" as const, unsubscribed_at: null })
    .eq("id", id)
    .eq("status", "unsubscribed");
  if (error) throw new Error(`reactivateSubscriber: ${error.message}`);
}

/**
 * By-email lookup variant used by the Resend webhook. Email is the only
 * identifier we get in a bounce/complaint payload. Returns null if no
 * subscriber matches OR if the subscriber is already unsubscribed (so we
 * don't repeatedly stamp a new reason on top of an old one).
 */
export async function unsubscribeByEmail(
  email: string,
  reason: UnsubscribeReason,
): Promise<Subscriber | null> {
  const normalized = email.trim().toLowerCase();
  const db = supabaseAdmin();
  const { data, error } = await db
    .from("subscribers")
    .update({
      status: "unsubscribed" as const,
      unsubscribed_at: new Date().toISOString(),
      unsubscribe_reason: reason,
    })
    .eq("email", normalized)
    .neq("status", "unsubscribed")
    .select(COLS)
    .maybeSingle<Subscriber>();
  if (error) throw new Error(`unsubscribeByEmail: ${error.message}`);
  if (!data) return null;
  // Same per-newsletter cleanup as unsubscribeSubscriber. The .neq filter
  // above means we only ran the subscribers update for not-already-unsubbed
  // rows, so we only get here for genuine state transitions.
  const { error: optErr } = await db
    .from("email_subscriptions")
    .update({ active: false })
    .eq("subscriber_id", data.id)
    .eq("active", true);
  if (optErr) {
    throw new Error(`unsubscribeByEmail email_subscriptions: ${optErr.message}`);
  }
  return data;
}
