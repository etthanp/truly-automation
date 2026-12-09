#!/usr/bin/env node
/**
 * Email bot worker: the clock for the ads cold email engine on trulyautomation.com.
 * launchd runs it every 3 minutes (com.truly.email-worker). Each run:
 *   1. Hunt: if fewer than 1,500 businesses wait for research, pulls the next niche + state from the
 *      email bot's hunt plan out of OpenStreetMap and lists them (POST /api/outreach/raw).
 *   2. Research: while fewer than 2,500 emails wait to go out, runs 3 research batches (/api/outreach/work).
 *   3. Send: weekdays 9 AM to 5 PM Eastern, sends an even share of what's left of the daily cap
 *      (/api/send-emails?force=1&max=N). force=1 sends through high bounces (Ethan's call); spam
 *      complaints still stop it.
 *
 *   node scripts/email-worker.mjs           one run
 *   node scripts/email-worker.mjs niches    list the niche names the hunt plan can use
 *
 * Secrets: OUTREACH_SECRET from .env.outreach.local. State and log: ~/.truly-email-worker/.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = path.join(os.homedir(), ".truly-email-worker");
const STATE = path.join(HOME, "state.json");
const LOCK = path.join(HOME, "run.lock");
const BASE = process.env.OUTREACH_BASE || "https://trulyautomation.com";

/** Niche name -> OpenStreetMap tags. No trades (Ethan: they rarely spend on ads). */
export const NICHES = {
  "dentists": [["amenity", "dentist"], ["healthcare", "dentist"]],
  "orthodontists": [["healthcare:speciality", "orthodontics"]],
  "chiropractors": [["healthcare", "chiropractor"]],
  "physical therapy": [["healthcare", "physiotherapist"]],
  "medical clinics": [["amenity", "clinic"], ["amenity", "doctors"]],
  "optometrists": [["shop", "optician"], ["healthcare", "optometrist"]],
  "veterinarians": [["amenity", "veterinary"]],
  "hair salons": [["shop", "hairdresser"]],
  "beauty and med spas": [["shop", "beauty"], ["shop", "cosmetics"]],
  "massage": [["shop", "massage"]],
  "tattoo shops": [["shop", "tattoo"]],
  "gyms and fitness studios": [["leisure", "fitness_centre"]],
  "dance and martial arts studios": [["amenity", "dancing_school"], ["leisure", "dance"], ["sport", "martial_arts"]],
  "law firms": [["office", "lawyer"]],
  "accountants": [["office", "accountant"], ["office", "tax_advisor"]],
  "insurance agents": [["office", "insurance"]],
  "financial advisors": [["office", "financial_advisor"], ["office", "financial"]],
  "real estate agents": [["office", "estate_agent"]],
  "property management": [["office", "property_management"]],
  "restaurants": [["amenity", "restaurant"]],
  "cafes and bakeries": [["amenity", "cafe"], ["shop", "bakery"]],
  "bars and breweries": [["amenity", "bar"], ["amenity", "pub"], ["craft", "brewery"]],
  "boutiques": [["shop", "clothes"], ["shop", "boutique"], ["shop", "shoes"], ["shop", "gift"]],
  "jewelry stores": [["shop", "jewelry"]],
  "furniture and home stores": [["shop", "furniture"], ["shop", "interior_decoration"], ["shop", "bed"]],
  "car dealers": [["shop", "car"]],
  "pet services": [["shop", "pet_grooming"], ["amenity", "animal_boarding"], ["shop", "pet"]],
  "childcare": [["amenity", "childcare"], ["amenity", "kindergarten"]],
  "schools and tutoring": [["amenity", "driving_school"], ["amenity", "music_school"], ["amenity", "language_school"], ["office", "tutoring"]],
  "event venues": [["amenity", "events_venue"], ["shop", "wedding"]],
  "hotels and inns": [["tourism", "hotel"], ["tourism", "guest_house"], ["tourism", "motel"]],
  "family entertainment": [["leisure", "escape_game"], ["leisure", "trampoline_park"], ["leisure", "bowling_alley"], ["leisure", "miniature_golf"], ["leisure", "amusement_arcade"]],
  "photographers": [["craft", "photographer"], ["shop", "photo"]],
  "funeral homes": [["shop", "funeral_directors"]],
};

// overpass-api.de first: on 2026-12-08 the private.coffee and kumi mirrors answered with a database error.
const MIRRORS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];
// Websites that are never one small business's own site.
const SKIP_DOMAINS = /(facebook|instagram|yelp|google|linkedin|square\.site|vagaro|booksy|styleseat|schedulicity|mindbodyonline|zocdoc|healthgrades|wellnessliving|glossgenius|opentable|toasttab|doordash|ubereats|grubhub|tripadvisor|booking\.com|expedia|wix\.com|godaddysites)\./;

function log(...a) {
  const line = `${new Date().toISOString()} ${a.join(" ")}`;
  console.log(line);
  fs.appendFileSync(path.join(HOME, "worker.log"), line + "\n");
}

function env() {
  const file = path.join(REPO, ".env.outreach.local");
  const vars = Object.fromEntries(
    fs.readFileSync(file, "utf8").split("\n").map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].trim()]),
  );
  if (!vars.OUTREACH_SECRET) throw new Error(`no OUTREACH_SECRET in ${file}`);
  return vars;
}

async function api(secret, p, init = {}) {
  const res = await fetch(BASE + p, {
    ...init,
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json", ...(init.headers || {}) },
    signal: AbortSignal.timeout(90_000),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 300) }; }
  if (!res.ok) throw new Error(`${init.method || "GET"} ${p} -> ${res.status} ${JSON.stringify(data).slice(0, 300)}`);
  return data;
}

const dom = (u) => (u || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[/?#]/)[0];

/** All non-chain businesses with a website for one niche in one state. */
async function overpass(niche, state) {
  const tags = NICHES[niche];
  const sel = tags.flatMap(([k, v]) => ["website", "contact:website"].map((w) => `nwr(area.s)["${k}"="${v}"]["${w}"];`)).join("");
  const q = `[out:json][timeout:180];area["ISO3166-2"="US-${state}"]->.s;(${sel});out tags;`;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const res = await fetch(MIRRORS[attempt % MIRRORS.length], {
        method: "POST",
        body: new URLSearchParams({ data: q }),
        headers: { "User-Agent": "TrulyAutomation-leads/1.0" },
        signal: AbortSignal.timeout(200_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (!text.trimStart().startsWith("{")) throw new Error(text.match(/Error<\/strong>:([^<]+)/)?.[1]?.trim() || "server sent an error page");
      const els = JSON.parse(text).elements || [];
      const seen = new Set();
      const out = [];
      for (const el of els) {
        const t = el.tags || {};
        if (t.brand || t["brand:wikidata"] || !t.name) continue; // chains and franchises
        const site = t.website || t["contact:website"];
        const d = dom(site);
        if (!d || !d.includes(".") || SKIP_DOMAINS.test(d) || seen.has(d)) continue;
        seen.add(d);
        out.push({
          business: t.name,
          website: /^https?:/i.test(site) ? site : `https://${site}`,
          industry: niche,
          city: t["addr:city"] || "your area",
          state,
          email: t.email || t["contact:email"] || undefined,
        });
      }
      return out;
    } catch (e) {
      log("overpass", niche, state, "try", attempt, String(e.message || e));
      await new Promise((r) => setTimeout(r, 15_000));
    }
  }
  return null;
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { return { done: {}, cursor: 0 }; }
}

/** The next niche + state pair in the plan that hasn't been pulled yet (pairs are cycled niche-first). */
function nextPair(plan, state) {
  const niches = plan.niches.filter((n) => NICHES[n]);
  const pairs = plan.states.flatMap((s) => niches.map((n) => [n, s]));
  for (let i = 0; i < pairs.length; i++) {
    const at = (state.cursor + i) % pairs.length;
    const [n, s] = pairs[at];
    if (!state.done[`${n}|${s}`]) {
      state.cursor = at + 1;
      return [n, s];
    }
  }
  return null;
}

/** Hour and weekday in Eastern time. */
function eastern() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", minute: "numeric", hourCycle: "h23" })
      .formatToParts(new Date()).map((p) => [p.type, p.value]),
  );
  return { day: parts.weekday, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

async function run() {
  const { OUTREACH_SECRET: secret } = env();
  const status = await api(secret, "/api/outreach/status");
  const st = loadState();
  const notes = [];

  // 1. Hunt
  if (status.researchWaiting < 1500) {
    if (!status.plan) notes.push("hunt: no plan yet (the email bot sets it)");
    else {
      const unknown = status.plan.niches.filter((n) => !NICHES[n]);
      if (unknown.length) notes.push(`hunt: unknown niches ignored: ${unknown.join(", ")}`);
      const pair = nextPair(status.plan, st);
      if (!pair) notes.push("hunt: every niche+state in the plan is pulled; the email bot should add states or niches");
      else {
        const [niche, state] = pair;
        const found = await overpass(niche, state);
        if (found) {
          let added = 0;
          for (let i = 0; i < found.length; i += 2000) {
            const r = await api(secret, "/api/outreach/raw", { method: "POST", body: JSON.stringify({ leads: found.slice(i, i + 2000) }) });
            added += r.added;
          }
          st.done[`${niche}|${state}`] = new Date().toISOString().slice(0, 10);
          notes.push(`hunt: ${niche} in ${state}: ${found.length} found, ${added} new`);
        }
      }
      fs.writeFileSync(STATE, JSON.stringify(st, null, 1));
    }
  }

  // 2. Research
  if (status.dueNow < 2500) {
    const runs = await Promise.allSettled([0, 1, 2].map(() => api(secret, "/api/outreach/work?n=80")));
    const ok = runs.filter((r) => r.status === "fulfilled").map((r) => r.value);
    const researched = ok.reduce((a, r) => a + r.researched, 0);
    const queued = ok.reduce((a, r) => a + r.queued, 0);
    const errs = runs.filter((r) => r.status === "rejected").map((r) => String(r.reason?.message || r.reason).slice(0, 120));
    if (researched || errs.length) notes.push(`research: ${researched} checked, ${queued} queued${errs.length ? `, errors: ${errs.join(" | ")}` : ""}`);
  }

  // 3. Send, weekdays 9:00-17:00 Eastern, spread evenly
  const { day, minutes } = eastern();
  const weekday = !["Sat", "Sun"].includes(day);
  const start = 9 * 60, end = 17 * 60;
  if (weekday && minutes >= start && minutes < end && !status.paused) {
    const todayUtc = new Date().toISOString().slice(0, 10);
    const sentToday = status.recent?.[todayUtc]?.sent ?? 0;
    const left = (status.dailyLimit || 2200) - sentToday;
    const runsLeft = Math.max(1, Math.floor((end - minutes) / 3));
    const max = Math.ceil(left / runsLeft);
    if (left > 0 && status.dueNow > 0) {
      const r = await api(secret, `/api/send-emails?force=1&max=${Math.max(1, max)}`);
      notes.push(`send: ${r.sent} sent${r.paused ? ` (stopped: ${r.paused})` : ""}${r.errors?.length ? ` errors: ${r.errors.join("; ")}` : ""}, ${sentToday + (r.sent || 0)}/${status.dailyLimit} today`);
    }
  } else if (status.paused) notes.push(`send: paused (${status.paused})`);

  log(notes.length ? notes.join(" · ") : "idle");
}

fs.mkdirSync(HOME, { recursive: true });
if (process.argv[2] === "niches") {
  console.log(Object.keys(NICHES).join("\n"));
  process.exit(0);
}
// One run at a time: a slow Overpass pull can outlast the 3-minute interval.
try {
  const age = Date.now() - fs.statSync(LOCK).mtimeMs;
  if (age < 15 * 60_000) process.exit(0);
} catch {}
fs.writeFileSync(LOCK, String(process.pid));
try {
  await run();
} catch (e) {
  log("ERROR", String(e.message || e));
} finally {
  fs.rmSync(LOCK, { force: true });
}
