import { NextRequest, NextResponse } from "next/server";
import { authorized } from "@/lib/outreach/compliance";
import { pushRaw, rawLength, type RawLead } from "@/lib/outreach/store";

export const maxDuration = 60;

/**
 * Lists businesses for website research later (no research happens here, so thousands fit in one
 * call). Each needs business, website, industry (the niche) and city; state, email and owner are
 * optional. Websites already listed are skipped.
 */
export async function POST(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const body = (await req.json().catch(() => null)) as { leads?: RawLead[] } | null;
  const leads = (body?.leads ?? []).filter((l) => l && l.business && l.website && l.industry && l.city);
  if (leads.length === 0) return NextResponse.json({ error: "send { leads: [{ business, website, industry, city, state? }] }" }, { status: 400 });
  const added = await pushRaw(leads.slice(0, 20_000));
  return NextResponse.json({ added, skipped: leads.length - added, waiting: await rawLength() });
}
