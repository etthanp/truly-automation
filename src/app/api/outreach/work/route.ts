import { NextRequest, NextResponse } from "next/server";
import { authorized } from "@/lib/outreach/compliance";
import { processMany } from "@/lib/outreach/process";
import { popRaw, rawLength, redis } from "@/lib/outreach/store";

export const maxDuration = 60;

/**
 * Researches businesses from the research list for about 45 seconds: finds each one's email, writes
 * its ads email and queues it. Called every few minutes by the Mac worker (or by hand).
 * ?n= caps how many it takes this run (default 80).
 */
export async function GET(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const n = Math.min(200, Number(req.nextUrl.searchParams.get("n")) || 80);
  const batch = await popRaw(n);
  if (batch.length === 0) return NextResponse.json({ researched: 0, queued: 0, waiting: 0 });

  const { results, notProcessed } = await processMany(batch, () => "ads", Date.now() + 45_000, 8);
  // Anything not reached goes back on the list (their websites are already marked seen, so re-add directly).
  if (notProcessed.length) await redis.lpush("out:raw", ...notProcessed.map((l) => JSON.stringify(l)));
  const tally: Record<string, number> = {};
  for (const r of results) {
    const key = r.result.startsWith("error") ? "error" : r.result.startsWith("mailbox failed") ? "failed verification" : r.result;
    tally[key] = (tally[key] ?? 0) + 1;
  }
  return NextResponse.json({
    researched: results.length,
    queued: tally.queued ?? 0,
    tally,
    putBack: notProcessed.length,
    waiting: await rawLength(),
  });
}

export const POST = GET;
