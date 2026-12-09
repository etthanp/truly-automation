import { NextRequest, NextResponse } from "next/server";
import { authorized } from "@/lib/outreach/compliance";
import { processMany, type IncomingLead } from "@/lib/outreach/process";
import { VARIANTS, type Variant } from "@/lib/outreach/store";

export const maxDuration = 60;

/**
 * Adds leads to the outreach queue (see processLead). Leads not reached in time come back in
 * `notProcessed` so the caller can resend them.
 */
export async function POST(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = (await req.json().catch(() => null)) as { leads?: IncomingLead[]; variant?: Variant | "split" } | null;
  const leads = body?.leads ?? [];
  if (!Array.isArray(leads) || leads.length === 0) {
    return NextResponse.json({ error: "send { leads: [...] }" }, { status: 400 });
  }
  // New leads get the email bot's ads pitches unless the caller picks another version or a 50/50 "split".
  const pick = body?.variant ?? "ads";
  if (pick !== "split" && !VARIANTS.includes(pick)) return NextResponse.json({ error: "unknown variant" }, { status: 400 });
  const variantFor = (): Variant => (pick === "split" ? (Math.random() < 0.5 ? "standard" : "student") : pick);

  const { results, notProcessed } = await processMany(leads, variantFor, Date.now() + 45_000);
  return NextResponse.json({
    queued: results.filter((r) => r.result === "queued").length,
    skipped: results.filter((r) => r.result !== "queued").length,
    results,
    notProcessed,
  });
}
