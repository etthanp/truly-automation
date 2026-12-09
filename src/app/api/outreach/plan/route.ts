import { NextRequest, NextResponse } from "next/server";
import { authorized } from "@/lib/outreach/compliance";
import { getPlan, setPlan } from "@/lib/outreach/store";

/**
 * The hunt plan the Mac worker follows: which niches (names from its niche list) and which states
 * (two-letter codes) to pull businesses from next. The email bot sets it; listing a niche twice
 * gives it twice the share.
 */
export async function GET(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  return NextResponse.json({ plan: await getPlan() });
}

export async function POST(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const b = (await req.json().catch(() => ({}))) as { niches?: unknown; states?: unknown; note?: unknown };
  const niches = Array.isArray(b.niches) ? b.niches.map((n) => String(n).trim().toLowerCase()).filter(Boolean).slice(0, 60) : [];
  const states = Array.isArray(b.states) ? b.states.map((s) => String(s).trim().toUpperCase()).filter((s) => /^[A-Z]{2}$/.test(s)).slice(0, 51) : [];
  if (!niches.length || !states.length) return NextResponse.json({ error: "send { niches: [...], states: [\"NC\", ...], note? }" }, { status: 400 });
  const plan = { niches, states, note: b.note ? String(b.note).slice(0, 300) : undefined, updatedAt: new Date().toISOString() };
  await setPlan(plan);
  return NextResponse.json({ ok: true, plan });
}
