// Finds leads already in Supabase that are the SAME physical business
// listed twice under two different, both genuinely real, published email
// addresses (e.g. a restaurant's "bookings@" and "info@", a hotel's
// reception vs its own spa) - a case the leads.email UNIQUE constraint
// and import_leads.mjs's dedup-by-email logic can never catch, because
// the two rows have different email values.
//
// This is the companion to the CSV cleanup already done in
// campaign/cornwall_leads_grouped.csv (see the git commit that added this
// script) - that fixed the file going forward, but anything already
// imported before that fix may already have duplicate rows here, some
// possibly already sent to twice.
//
// Heuristic: group all leads by email domain (skipping free providers like
// gmail/hotmail/btinternet, which tell you nothing about shared ownership),
// then flag any pair in that domain group that's in the same town with a
// near-identical business name. This is deliberately conservative - it
// will under-report (miss some real duplicates with inconsistent town
// spelling, e.g. "Mawnan Smith" vs "Falmouth (Mawnan Smith)") rather than
// over-report and risk flagging two genuinely distinct businesses that
// just happen to share a domain (a franchise's different branches, or two
// different venues under one restaurant group, e.g. Rick Stein's gift shop
// vs his fish and chip shop).
//
// SAFETY: this never deletes a 'sent' or 'bounced' row - those are
// history, and a sent email can't be unsent. It only ever deletes
// 'pending' rows that are a same-business duplicate of another row
// (whatever that other row's status), so the only effect is preventing a
// future duplicate send. Run with --dry-run (the default - nothing is
// deleted) to see what it WOULD do; pass --confirm to actually delete.
//
// Usage:
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node find_duplicate_leads.mjs [--confirm]

import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY first.");
  process.exit(1);
}

const CONFIRM = process.argv.includes("--confirm");

const FREE_PROVIDERS = new Set([
  "gmail.com", "hotmail.com", "yahoo.com", "outlook.com", "hotmail.co.uk",
  "yahoo.co.uk", "icloud.com", "aol.com", "btinternet.com", "btconnect.com",
  "btopenworld.com", "mail.com", "live.com", "live.co.uk", "sky.com",
  "talktalk.net", "talk21.com", "virgin.net", "msn.com", "me.com", "mac.com",
  "aol.co.uk", "googlemail.com", "tiscali.co.uk",
]);

function domainOf(email) {
  const m = (email || "").match(/@([^@]+)$/);
  return m ? m[1].toLowerCase() : null;
}

function normName(s) {
  return (s || "")
    .toLowerCase()
    .replace(/\(.*?\)/g, "")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\b(ltd|llp|the|and|co|company|group|farm|shop|cafe|restaurant|hotel|gallery|studio|spa)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

async function allLeads() {
  const PAGE_SIZE = 1000;
  const rows = [];
  let from = 0;
  for (;;) {
    const { data, error } = await supabase
      .from("leads")
      .select("id, business_name, email, town, status, campaign_group")
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }
  return rows;
}

async function main() {
  const rows = await allLeads();
  console.log(`Fetched ${rows.length} lead(s) from Supabase.`);

  const byDomain = {};
  for (const r of rows) {
    const d = domainOf(r.email);
    if (!d || FREE_PROVIDERS.has(d)) continue;
    (byDomain[d] = byDomain[d] || []).push(r);
  }

  const clusters = [];
  const clustered = new Set();
  for (const [domain, list] of Object.entries(byDomain)) {
    if (list.length < 2) continue;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        if (clustered.has(a.id) && clustered.has(b.id)) continue;
        const na = normName(a.business_name), nb = normName(b.business_name);
        const sameTown = (a.town || "").trim().toLowerCase() === (b.town || "").trim().toLowerCase();
        const nameOverlap = na && nb && (na.includes(nb) || nb.includes(na) || na.split(" ")[0] === nb.split(" ")[0]);
        if (sameTown && nameOverlap) {
          clusters.push({ domain, rows: [a, b] });
          clustered.add(a.id);
          clustered.add(b.id);
        }
      }
    }
  }

  console.log(`\nFound ${clusters.length} likely duplicate cluster(s).\n`);

  let toDelete = [];
  for (const c of clusters) {
    console.log(`[${c.domain}]`);
    for (const r of c.rows) {
      console.log(`  id=${r.id}  "${r.business_name}" <${r.email}>  status=${r.status}  (${r.town})`);
    }
    // Prefer to keep a 'sent' or 'bounced' row (history - can't be undone)
    // over a 'pending' one. If more than one row already has non-pending
    // status, keep all of those (never delete sent/bounced history) and
    // only remove pending rows. If every row in the cluster is pending,
    // keep the first (lowest id) and remove the rest.
    const nonPending = c.rows.filter((r) => r.status !== "pending");
    const pending = c.rows.filter((r) => r.status === "pending");
    let drop;
    if (nonPending.length > 0) {
      drop = pending; // delete every pending duplicate of an already-actioned row
    } else {
      drop = c.rows.slice(1); // all pending - keep the first, drop the rest
    }
    for (const r of drop) {
      console.log(`    -> would delete id=${r.id} (status=${r.status})`);
      toDelete.push(r);
    }
    console.log("");
  }

  console.log(`Total rows that would be deleted: ${toDelete.length}`);
  const skippedSentSent = clusters.filter((c) => c.rows.every((r) => r.status !== "pending")).length;
  if (skippedSentSent) {
    console.log(
      `${skippedSentSent} cluster(s) have no pending row to remove (every row already sent/bounced) - ` +
        `nothing to do there, those businesses were already double-contacted in the past and that can't be undone.`
    );
  }

  if (!CONFIRM) {
    console.log("\nDRY RUN - nothing deleted. Re-run with --confirm to actually delete the rows listed above.");
    return;
  }

  if (!toDelete.length) {
    console.log("\nNothing to delete.");
    return;
  }

  const ids = toDelete.map((r) => r.id);
  const { error } = await supabase.from("leads").delete().in("id", ids);
  if (error) throw error;
  console.log(`\nDeleted ${ids.length} duplicate pending row(s).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
