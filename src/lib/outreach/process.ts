import { canReceiveMail, cleanEmail, researchSite, verifyMailbox } from "./enrich";
import { addLead, bumpNiche, isKnown, pickPitch, type OutreachLead, type Variant } from "./store";
import { writeAdsOpening, writeIntro } from "./write";

export interface IncomingLead {
  business: string;
  industry: string;
  city: string;
  state?: string;
  email?: string;
  website?: string;
  owner?: string;
}

export type Result = { business: string; result: string; email?: string; cc?: string[]; pitch?: string };

/**
 * One lead into the send queue: find the email on their website if it's missing, check the address
 * can receive mail, skip anyone already contacted or opted out, note what we found on the site, write
 * the intro, and queue it. "ads" leads get one of the email bot's active pitch versions.
 */
export async function processLead(input: IncomingLead, variant: Variant): Promise<Result> {
  const business = input.business?.trim();
  if (!business || !input.industry || !input.city) return { business: business || "?", result: "missing business, industry or city" };
  const ads = variant === "ads";
  const count = (field: string) => (ads ? bumpNiche(input.industry, field) : null);
  await count("researched");

  let email = (input.email && cleanEmail(input.email)) || null;
  let facts: string[] = [];
  let found: string[] = [];
  if (input.website) {
    const site = await researchSite(input.website);
    facts = site.facts;
    email ??= site.email;
    found = site.cc;
  }
  if (!email) return { business, result: "no email found" };
  if (await isKnown(email)) return { business, email, result: "already contacted or opted out" };
  if (!(await canReceiveMail(email))) return { business, email, result: "email domain can't receive mail" };
  const verified = await verifyMailbox(email);
  if (!verified.ok) return { business, email, result: `mailbox failed verification (${verified.result})` };

  // Copies get the same checks as the main address: never anyone emailed before, opted out or bounced.
  const checked = await Promise.all(
    found
      .filter((e) => e !== email)
      .map(async (e) => ((await isKnown(e)) || !(await canReceiveMail(e)) || !(await verifyMailbox(e)).ok ? null : e)),
  );
  const cc = checked.filter((e): e is string => !!e);

  const lead: OutreachLead = {
    email,
    cc: cc.length ? cc : undefined,
    business,
    owner: input.owner?.trim() || undefined,
    industry: input.industry.trim(),
    city: input.city.trim(),
    state: input.state?.trim() || undefined,
    website: input.website?.trim() || undefined,
    facts,
    drafts: [],
    variant,
    status: "active",
    step: 0,
    sent: [],
    addedAt: new Date().toISOString(),
  };

  if (ads) {
    const pitch = await pickPitch();
    if (!pitch) return { business, email, result: "no active pitch: the email bot needs to add one" };
    lead.pitch = pitch.id;
    // The draft holds only the AI opening; the email is built from the pitch at send time.
    lead.drafts = [{ subject: pitch.subject, body: await writeAdsOpening(lead, pitch) }];
  } else {
    lead.drafts = await writeIntro(lead);
  }
  await addLead(lead);
  await count("queued");
  return { business, email, cc, pitch: lead.pitch, result: "queued" };
}

/** Runs leads through processLead a few at a time until the deadline; the rest come back unprocessed. */
export async function processMany(leads: IncomingLead[], variantFor: () => Variant, deadline: number, workers = 6) {
  const results: Result[] = [];
  const notProcessed: IncomingLead[] = [];
  const queue = [...leads];
  async function worker() {
    for (let next = queue.shift(); next; next = queue.shift()) {
      if (Date.now() > deadline) {
        notProcessed.push(next);
        continue;
      }
      try {
        results.push(await processLead(next, variantFor()));
      } catch (err) {
        results.push({ business: next.business, result: `error: ${String((err as Error)?.message ?? err)}` });
      }
    }
  }
  await Promise.all(Array.from({ length: workers }, worker));
  return { results, notProcessed };
}
