import { Redis } from "@upstash/redis";

/**
 * Cold email outreach state, kept in Upstash Redis.
 *
 * out:lead:<email>   the lead record (JSON)
 * out:due            sorted set of active leads, scored by when their next email is due (ms)
 * out:status:<s>     one set per status, for counts
 * out:suppress       emails we must never send to (bounced, complained, unsubscribed)
 * out:stats:<day>    daily counters (sent, bounced, complained, replied, unsubscribed)
 * out:paused         set when sending is paused (by hand or by the bounce brake)
 * contacted_emails   addresses emailed by the old sender or copied on an intro, skipped so nobody gets a second one
 *
 * Email bot (ads pitch):
 * out:pitch:<id>     one pitch version the email bot wrote (JSON); out:pitches is the set of ids
 * out:pitchstats     all-time counters per pitch: "<id>:<field>"
 * out:nichestats     all-time counters per niche (lead industry): "<niche>:<field>"
 * out:raw            list of businesses waiting for website research (JSON); out:rawseen = domains already listed
 * out:plan           which niches and states the email bot wants hunted next (JSON)
 */

export type LeadStatus = "active" | "replied" | "unsubscribed" | "bounced" | "complained" | "done";

/** Which intro a lead gets: the agency pitch, the UNC Pembroke student angle, the AI front desk pitch, or the email bot's ads pitches. */
export type Variant = "standard" | "student" | "frontdesk" | "ads";
export const VARIANTS: Variant[] = ["standard", "student", "frontdesk", "ads"];

export interface Draft {
  subject: string;
  body: string;
}

export interface OutreachLead {
  email: string;
  /** Other addresses at the same company, copied on the intro. */
  cc?: string[];
  business: string;
  owner?: string;
  industry: string;
  city: string;
  state?: string;
  website?: string;
  /** True things we found on their website, used to personalize the first email. */
  facts: string[];
  /** The intro, written when the lead is added. Leads added before follow-ups were dropped also hold two follow-ups, never sent. */
  drafts: Draft[];
  /** Missing on leads added before the student version existed; they're "standard". */
  variant?: Variant;
  /** For "ads" leads: which of the email bot's pitch versions this lead gets. */
  pitch?: string;
  status: LeadStatus;
  /** 0 until the intro goes out. */
  step: number;
  sent: { step: number; id: string; at: string }[];
  addedAt: string;
}

export const redis = Redis.fromEnv();

const leadKey = (email: string) => `out:lead:${email}`;

export function today() {
  return new Date().toISOString().slice(0, 10);
}

export async function getLead(email: string) {
  return redis.get<OutreachLead>(leadKey(email.toLowerCase()));
}

export async function getLeads(emails: string[]) {
  if (emails.length === 0) return [];
  return redis.mget<(OutreachLead | null)[]>(...emails.map(leadKey));
}

export async function saveLead(lead: OutreachLead) {
  await redis.set(leadKey(lead.email), lead);
}

/** True if we've already emailed this address or must never email it. */
export async function isKnown(email: string) {
  const [lead, suppressed, contacted] = await Promise.all([
    redis.exists(leadKey(email)),
    redis.sismember("out:suppress", email),
    redis.sismember("contacted_emails", email),
  ]);
  return lead === 1 || suppressed === 1 || contacted === 1;
}

/** Queue a new lead so its first email goes out on the next send run. */
export async function addLead(lead: OutreachLead) {
  await saveLead(lead);
  const [first, ...more] = lead.cc ?? [];
  await Promise.all([
    redis.zadd("out:due", { score: Date.now(), member: lead.email }),
    redis.sadd("out:status:active", lead.email),
    // Copied addresses never become a lead of their own.
    first ? redis.sadd("contacted_emails", first, ...more) : null,
  ]);
}

/** Move a lead to a final status and take it out of the send queue. */
export async function stopLead(lead: OutreachLead, status: Exclude<LeadStatus, "active">) {
  const prev = lead.status;
  lead.status = status;
  await saveLead(lead);
  // An opt-out or spam report covers everyone we copied at that company too.
  const [first, ...more] = status === "unsubscribed" || status === "complained" ? (lead.cc ?? []) : [];
  await Promise.all([
    first ? redis.sadd("out:suppress", first, ...more) : null,
    redis.zrem("out:due", lead.email),
    redis.srem(`out:status:${prev}`, lead.email),
    redis.sadd(`out:status:${status}`, lead.email),
    status === "done" || status === "replied" ? null : redis.sadd("out:suppress", lead.email),
  ]);
}

export async function bumpStat(field: string, by = 1) {
  const key = `out:stats:${today()}`;
  await redis.hincrby(key, field, by);
  await redis.expire(key, 60 * 60 * 24 * 90);
}

export async function getStats(day: string) {
  const s = (await redis.hgetall<Record<string, number>>(`out:stats:${day}`)) ?? {};
  return {
    sent: Number(s.sent ?? 0),
    bounced: Number(s.bounced ?? 0),
    complained: Number(s.complained ?? 0),
    replied: Number(s.replied ?? 0),
    unsubscribed: Number(s.unsubscribed ?? 0),
  };
}

/** All-time counters per intro version (intros sent, replies, opt-outs), for comparing them. */
export async function bumpVariant(variant: Variant | undefined, field: string, by = 1) {
  await redis.hincrby("out:variants", `${variant ?? "standard"}:${field}`, by);
}

export async function getVariantStats() {
  return (await redis.hgetall<Record<string, number>>("out:variants")) ?? {};
}

export async function isPaused() {
  return (await redis.get<string>("out:paused")) ?? null;
}

export async function setPaused(reason: string | null) {
  if (reason) await redis.set("out:paused", reason);
  else await redis.del("out:paused");
}

/* ---------- Email bot: pitch versions, per-pitch and per-niche results ---------- */

/**
 * One version of the ads email, written by the email bot. The body is the email between the AI
 * opening and the signature; {opening}, {business}, {city} and {industry} are filled in per lead.
 * `opening` tells the AI how to write that lead's first line(s).
 */
export interface Pitch {
  id: string;
  subject: string;
  body: string;
  opening: string;
  active: boolean;
  note?: string;
  createdAt: string;
}

export async function getPitch(id: string) {
  return redis.get<Pitch>(`out:pitch:${id}`);
}

export async function getPitches(): Promise<Pitch[]> {
  const ids = await redis.smembers("out:pitches");
  if (ids.length === 0) return [];
  const all = await redis.mget<(Pitch | null)[]>(...ids.map((id) => `out:pitch:${id}`));
  return all.filter((p): p is Pitch => !!p).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function savePitch(p: Pitch) {
  await Promise.all([redis.set(`out:pitch:${p.id}`, p), redis.sadd("out:pitches", p.id)]);
}

/** A random active pitch, so every active version gets an even share of new leads. */
export async function pickPitch() {
  const active = (await getPitches()).filter((p) => p.active);
  return active.length ? active[Math.floor(Math.random() * active.length)] : null;
}

/** Counts one outcome (intros, replied, unsubscribed, bounced, complained) for the lead's pitch and niche. */
export async function bumpResult(lead: { pitch?: string; industry?: string; variant?: Variant }, field: string, by = 1) {
  await Promise.all([
    lead.pitch ? redis.hincrby("out:pitchstats", `${lead.pitch}:${field}`, by) : null,
    lead.variant === "ads" && lead.industry ? redis.hincrby("out:nichestats", `${lead.industry.toLowerCase()}:${field}`, by) : null,
  ]);
}

export async function bumpNiche(niche: string, field: string, by = 1) {
  await redis.hincrby("out:nichestats", `${niche.toLowerCase()}:${field}`, by);
}

/** Turns {"a:intros": 3, "a:replied": 1} into {a: {intros: 3, replied: 1}}. */
function group(flat: Record<string, number> | null) {
  const out: Record<string, Record<string, number>> = {};
  for (const [k, v] of Object.entries(flat ?? {})) {
    const at = k.lastIndexOf(":");
    (out[k.slice(0, at)] ??= {})[k.slice(at + 1)] = Number(v);
  }
  return out;
}

export async function getPitchStats() {
  return group(await redis.hgetall<Record<string, number>>("out:pitchstats"));
}

export async function getNicheStats() {
  return group(await redis.hgetall<Record<string, number>>("out:nichestats"));
}

/* ---------- Email bot: businesses waiting for research, and the hunt plan ---------- */

export interface RawLead {
  business: string;
  website: string;
  industry: string;
  city: string;
  state?: string;
  email?: string;
  owner?: string;
}

export function domainOf(url: string) {
  return url.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[/?#]/)[0];
}

/** Adds businesses to the research list, skipping any website already listed. Returns how many were new. */
export async function pushRaw(leads: RawLead[]) {
  let added = 0;
  for (let i = 0; i < leads.length; i += 500) {
    const chunk = leads.slice(i, i + 500).filter((l) => l.business && l.website && domainOf(l.website).includes("."));
    if (chunk.length === 0) continue;
    const pipe = redis.pipeline();
    for (const l of chunk) pipe.sadd("out:rawseen", domainOf(l.website));
    const fresh = (await pipe.exec()) as number[];
    const keep = chunk.filter((_, j) => fresh[j] === 1);
    if (keep.length) await redis.rpush("out:raw", ...keep.map((l) => JSON.stringify(l)));
    added += keep.length;
  }
  return added;
}

export async function popRaw(n: number): Promise<RawLead[]> {
  const items = (await redis.lpop<(string | RawLead)[]>("out:raw", n)) ?? [];
  return items.map((x) => (typeof x === "string" ? (JSON.parse(x) as RawLead) : x));
}

export async function rawLength() {
  return redis.llen("out:raw");
}

export interface HuntPlan {
  niches: string[];
  states: string[];
  note?: string;
  updatedAt: string;
}

export async function getPlan() {
  return redis.get<HuntPlan>("out:plan");
}

export async function setPlan(plan: HuntPlan) {
  await redis.set("out:plan", plan);
}
