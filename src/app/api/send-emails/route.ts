import { Resend } from "resend";
import { NextRequest, NextResponse } from "next/server";
import { authorized, footer, FROM, replyTag, replyToFor, unsubscribeHeaders } from "@/lib/outreach/compliance";
import {
  bumpResult,
  bumpStat,
  bumpVariant,
  getPitch,
  getLeads,
  getStats,
  isPaused,
  redis,
  stopLead,
  today,
  type OutreachLead,
  type Pitch,
} from "@/lib/outreach/store";
import { cleanEmail, isValidEmail } from "@/lib/outreach/enrich";
import { adsEmail, adsSubject, introEmail, openingOf, subjectFor } from "@/lib/outreach/write";

export const maxDuration = 60;

const DAY = 24 * 60 * 60 * 1000;

/**
 * Pauses sending if bounces or spam complaints climb, before they get the Resend account or domain flagged.
 * ?force=1 skips the bounce check (Ethan's call, 2026-12-08: the email bot sends through high bounces).
 * Spam complaints always stop sending.
 */
async function checkBrake(skipBounces: boolean) {
  const yesterday = new Date(Date.now() - DAY).toISOString().slice(0, 10);
  const [a, b] = await Promise.all([getStats(today()), getStats(yesterday)]);
  const sent = a.sent + b.sent;
  const bounced = a.bounced + b.bounced;
  const complained = a.complained + b.complained;
  if (!skipBounces && sent >= 50 && bounced / sent > 0.05) return `bounce rate ${Math.round((bounced / sent) * 100)}% over the last 2 days`;
  if (complained >= 3) return `${complained} spam complaints over the last 2 days`;
  return null;
}

/**
 * Daily send run (Vercel cron, weekdays). Sends the intro to every new lead, 100 per Resend batch
 * call, until time runs out. Each lead gets one email and no follow-ups. Anything left over stays
 * due and goes out on the next run.
 */
export async function GET(req: NextRequest) {
  if (!authorized(req, true)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!process.env.RESEND_API_KEY) return NextResponse.json({ error: "RESEND_API_KEY not set" }, { status: 500 });

  // A manual pause holds until resumed. The bounce/complaint brake is re-checked every run, so it
  // lifts by itself once the last two days look healthy again. ?force=1 skips the bounce part for one run.
  const force = req.nextUrl.searchParams.get("force") === "1" && authorized(req);
  const paused = (await isPaused()) ?? (await checkBrake(force));
  if (paused) return NextResponse.json({ sent: 0, paused });

  const resend = new Resend(process.env.RESEND_API_KEY);
  const deadline = Date.now() + 45_000;
  let sent = 0;
  const errors: string[] = [];

  // Daily cap matched to the Resend plan: Pro is 50,000 a month with no daily limit, which is about
  // 2,200 per weekday. Resend rejects a whole batch that would go over the plan, so we stop at the cap
  // and the rest go out on the next run. Override with OUTREACH_DAILY_LIMIT.
  const planLimit = Number(process.env.OUTREACH_DAILY_LIMIT) || 2200;
  let room = planLimit - (await getStats(today())).sent;
  // ?max=N sends at most N this run, so the Mac worker can spread the day's emails out.
  const max = Number(req.nextUrl.searchParams.get("max"));
  if (max > 0) room = Math.min(room, max);
  const pitches = new Map<string, Pitch | null>();
  const pitchFor = async (id: string) => {
    if (!pitches.has(id)) pitches.set(id, await getPitch(id));
    return pitches.get(id) ?? null;
  };

  // ?only=<email> sends just that lead's next email (for testing without touching the rest of the queue).
  const only = req.nextUrl.searchParams.get("only")?.toLowerCase();

  while (Date.now() < deadline && room > 0) {
    const due = only
      ? (await redis.zscore("out:due", only)) !== null ? [only] : []
      : await redis.zrange<string[]>("out:due", 0, Date.now(), { byScore: true, offset: 0, count: Math.min(100, room) });
    if (due.length === 0) break;

    const found = await getLeads(due);
    // Leads that already had their intro were waiting on a follow-up, which we no longer send: end them.
    await Promise.all(
      found.map((l) => (l && l.status === "active" && l.step > 0 ? stopLead(l, "done") : null)),
    );
    // An address Resend won't take would fail the whole batch, so those leads end here as bounced.
    const invalid = found.filter((l): l is OutreachLead => !!l && l.status === "active" && !isValidEmail(cleanEmail(l.email)));
    await Promise.all(invalid.map((l) => stopLead(l, "bounced")));
    const leads = found.filter(
      (l): l is OutreachLead => !!l && l.status === "active" && l.step === 0 && !!l.drafts[0] && !invalid.includes(l),
    );
    for (const lead of leads) lead.cc = lead.cc?.filter(isValidEmail);
    // Ads leads are built from their pitch version; one whose version is gone can't be sent.
    for (const lead of leads) if (lead.variant === "ads" && lead.pitch) await pitchFor(lead.pitch);
    const orphans = leads.filter((l) => l.variant === "ads" && (!l.pitch || !pitches.get(l.pitch)));
    await Promise.all(orphans.map((l) => stopLead(l, "done")));
    leads.splice(0, leads.length, ...leads.filter((l) => !orphans.includes(l)));
    const stale = due.filter((e) => !leads.some((l) => l.email === e));
    if (stale.length) await redis.zrem("out:due", ...stale);
    if (leads.length === 0) continue;

    // Map each lead's reply tag back to its email, so replies from any inbox can be matched.
    await redis.mset(Object.fromEntries(leads.map((l) => [`out:tag:${replyTag(l.email)}`, l.email])));

    const { data, error } = await resend.batch.send(
      leads.map((lead) => {
        // The intro is rebuilt from the AI opening so queued leads always get the current template.
        const pitch = lead.variant === "ads" && lead.pitch ? pitches.get(lead.pitch)! : null;
        const body = pitch ? adsEmail(pitch, lead.drafts[0].body, lead) : introEmail(openingOf(lead.drafts[0].body), lead);
        return {
          from: FROM,
          // Leads queued before cleanEmail existed can still have "%20" stuck to the front.
          to: cleanEmail(lead.email),
          cc: lead.cc?.length ? lead.cc : undefined,
          replyTo: replyToFor(lead.email),
          subject: pitch ? adsSubject(pitch, lead) : subjectFor(lead),
          text: body + footer(),
          headers: unsubscribeHeaders(lead.email),
        };
      }),
    );
    if (error || !data) {
      errors.push(error?.message ?? "batch send failed");
      break;
    }

    const at = new Date().toISOString();
    await Promise.all(
      leads.map(async (lead, i) => {
        lead.sent.push({ step: 0, id: data.data[i]?.id ?? "", at });
        if (!only) await Promise.all([bumpVariant(lead.variant, "intros"), bumpResult(lead, "intros")]);
        lead.step = 1;
        // "done" still matches replies to this email; it just never sends again.
        await stopLead(lead, "done");
      }),
    );
    sent += leads.length;
    room -= leads.length;
    if (only) break;
    await bumpStat("sent", leads.length);
    // Stay under Resend's default API rate limit.
    await new Promise((r) => setTimeout(r, 600));
  }

  const stillDue = await redis.zcount("out:due", 0, Date.now());
  return NextResponse.json({ sent, stillDue, errors });
}

export async function POST(req: NextRequest) {
  return GET(req);
}
