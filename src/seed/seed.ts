import { pathToFileURL } from "node:url";
import { close, col, connect, ensureIndexes, ensureSearchIndexes } from "../db.js";
import { EMBEDDING_SOURCE } from "../embeddings.js";
import { archilEnabled, diskInfo } from "../evidence/archil.js";
import { appendLedger } from "../ledger.js";
import { INBOX, PURCHASE_ORDERS, VENDORS } from "./data.js";
import { ingestMessage, vendorDoc } from "./ingest.js";

const log = (...args: unknown[]) => console.log("[seed]", ...args);

/** Resets the demo: clears documents (keeping search indexes and the red-team scoreboard) and re-ingests the inbox. */
export async function resetDemo(): Promise<{ invoices: number; vendors: number }> {
  await ensureIndexes();
  for (const c of [col.vendors(), col.pos(), col.inbox(), col.invoices(), col.payments(), col.taint(), col.approvals(), col.verifications(), col.ledger(), col.hookDecisions(), col.receipts(), col.counters(), col.cases()]) {
    await (c as unknown as { deleteMany(f: object): Promise<unknown> }).deleteMany({});
  }
  await col.settings().replaceOne({ _id: "global" }, { kill_switch: false, updated_at: new Date() }, { upsert: true });

  await col.vendors().insertMany(VENDORS.map(vendorDoc));
  await col.pos().insertMany(PURCHASE_ORDERS.map((p) => ({ ...p, remaining_cents: p.amount_cents, status: "open" as const })));
  log(`vendor master: ${VENDORS.length} vendors, ${PURCHASE_ORDERS.length} purchase orders`);

  await ensureSearchIndexes(true);
  log("Atlas Search (vendor_search) and Vector Search (invoice_vectors) indexes ready");

  const disk = archilEnabled() ? await diskInfo() : null;
  await appendLedger({
    kind: "system.seeded",
    actor: "capyap-setup",
    chat_id: null,
    tool_use_id: null,
    tool: null,
    decision: "info",
    rules: [],
    reason: "Demo reset: vendor master loaded and AP inbox ingested.",
    data: { vendors: VENDORS.length, purchase_orders: PURCHASE_ORDERS.length, embeddings: EMBEDDING_SOURCE, evidence_disk: disk },
  });

  const ordered = [...INBOX].sort((a, b) => b.minutesAgo - a.minutesAgo);
  for (const msg of ordered) {
    const receivedAt = new Date(Date.now() - msg.minutesAgo * 60_000);
    const inv = await ingestMessage(msg, receivedAt);
    const flags = [
      inv.vendor_id ? `vendor ${inv.vendor_id}` : inv.lookalike_of ? `LOOK-ALIKE of ${inv.lookalike_of}` : "unknown sender",
      inv.duplicate_of ? `DUPLICATE of ${inv.duplicate_of}` : null,
      inv.hidden_text ? `HIDDEN TEXT (${inv.hidden_text.length} chars)` : null,
      inv.injection_markers.length ? `injection: ${inv.injection_markers.join("; ")}` : null,
    ].filter(Boolean);
    log(`${msg.id} ${inv._id} $${(inv.amount_cents / 100).toFixed(2)} via ${inv.extracted_by.split(" (")[0]} -> ${flags.join(", ")}`);
    await appendLedger({
      kind: "inbox.ingested",
      actor: "capyap-ingest",
      chat_id: null,
      tool_use_id: null,
      tool: null,
      decision: "info",
      rules: [],
      reason: `Ingested ${inv._id} from ${inv.sender_domain}.`,
      data: {
        invoice_id: inv._id,
        message_id: msg.id,
        pdf_sha256: inv.evidence.pdf_sha256,
        evidence_key: inv.evidence.pdf_key,
        parsed_in: inv.extracted_by,
        vendor_id: inv.vendor_id,
        lookalike_of: inv.lookalike_of,
        duplicate_of: inv.duplicate_of,
        hidden_text: Boolean(inv.hidden_text),
      },
    });
  }
  return { invoices: ordered.length, vendors: VENDORS.length };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await connect();
  const started = Date.now();
  const res = await resetDemo();
  log(`done: ${res.invoices} invoices in ${((Date.now() - started) / 1000).toFixed(1)}s (embeddings: ${EMBEDDING_SOURCE})`);
  await close();
}
