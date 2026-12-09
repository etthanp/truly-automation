import { NextRequest, NextResponse } from "next/server";
import { authorized } from "@/lib/outreach/compliance";
import { getPitch, getPitches, getPitchStats, savePitch, type Pitch } from "@/lib/outreach/store";
import { adsEmail, adsSubject } from "@/lib/outreach/write";

/** Every pitch version with its results so far (intros sent, replied, unsubscribed, bounced, complained). */
export async function GET(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const [pitches, stats] = await Promise.all([getPitches(), getPitchStats()]);
  return NextResponse.json({
    pitches: pitches.map((p) => {
      const s = stats[p.id] ?? {};
      const intros = s.intros ?? 0;
      return { ...p, results: s, replyRate: intros ? `${((100 * (s.replied ?? 0)) / intros).toFixed(2)}%` : null };
    }),
  });
}

const ID = /^[a-z0-9][a-z0-9-]{1,40}$/;
// Phrases a cold email must never carry: made-up proof and fake urgency get spam reports.
const BANNED = /\b(guarantee[ds]?|case stud(y|ies)|our clients|\d+x (more|roi)|act now|limited time)\b/i;

/**
 * { action: "add", id, subject, body, opening, note? } saves a new pitch version (active right away).
 *   body: the email between the AI opening and Ethan's signature; may use {opening} {business} {city} {industry}.
 *   opening: how the AI should write each lead's opening line(s).
 * { action: "retire" | "activate", id } stops or restarts giving a version to new leads.
 * { action: "preview", id } shows the version filled in for a sample business.
 */
export async function POST(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const b = (await req.json().catch(() => ({}))) as Partial<Pitch> & { action?: string };
  const id = String(b.id ?? "").trim().toLowerCase();
  if (!ID.test(id)) return NextResponse.json({ error: "id: 2-41 lowercase letters, numbers or dashes" }, { status: 400 });

  if (b.action === "add") {
    if (await getPitch(id)) return NextResponse.json({ error: "that id exists; pick a new one (versions are never edited, so results stay honest)" }, { status: 409 });
    const subject = String(b.subject ?? "").trim();
    const body = String(b.body ?? "").trim();
    if (!subject || subject.length > 80) return NextResponse.json({ error: "subject: 1-80 characters" }, { status: 400 });
    if (body.length < 40 || body.length > 1200) return NextResponse.json({ error: "body: 40-1200 characters" }, { status: 400 });
    if (/https?:\/\/|www\./i.test(body)) return NextResponse.json({ error: "no links in the body (links hurt cold email delivery)" }, { status: 400 });
    if (BANNED.test(`${subject}\n${body}`)) return NextResponse.json({ error: `remove "${`${subject}\n${body}`.match(BANNED)?.[0]}": no promised results, case studies or fake urgency` }, { status: 400 });
    const pitch: Pitch = {
      id,
      subject,
      body,
      opening: String(b.opening ?? "").trim().slice(0, 400),
      active: true,
      note: b.note ? String(b.note).slice(0, 300) : undefined,
      createdAt: new Date().toISOString(),
    };
    await savePitch(pitch);
    return NextResponse.json({ ok: true, pitch });
  }

  const pitch = await getPitch(id);
  if (!pitch) return NextResponse.json({ error: "no such pitch" }, { status: 404 });
  if (b.action === "retire" || b.action === "activate") {
    pitch.active = b.action === "activate";
    await savePitch(pitch);
    return NextResponse.json({ ok: true, id, active: pitch.active });
  }
  if (b.action === "preview") {
    const lead = { business: "Brightside Dental", city: "Charlotte", industry: "dental office" };
    return NextResponse.json({
      subject: adsSubject(pitch, lead),
      body: adsEmail(pitch, "Hi there,\n(the AI writes this lead's opening here)", lead),
    });
  }
  return NextResponse.json({ error: "action: add | retire | activate | preview" }, { status: 400 });
}
