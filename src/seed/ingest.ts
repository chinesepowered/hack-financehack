import { col, type Invoice, type Vendor } from "../db.js";
import { embed, invoiceFingerprintText } from "../embeddings.js";
import { inspectPdf, putEvidence } from "../evidence/archil.js";
import { detectInjection } from "../policy/taint.js";
import { domainRoot, emailDomain, sleep, toCents } from "../util.js";
import type { DemoMessage } from "./data.js";
import { renderInvoicePdf } from "./pdf.js";

/**
 * Ingest one inbound AP email: store evidence on Archil, parse the PDF inside an
 * Archil microVM, resolve the sender with Atlas Search, embed with Voyage, and
 * check for duplicates with Atlas Vector Search.
 */

export interface VendorMatch {
  vendor_id: string | null;
  lookalike_of: string | null;
  method: string;
  candidates: Array<{ vendor_id: string; name: string; domain: string; score: number }>;
}

export async function resolveVendor(claimedName: string, senderDomain: string): Promise<VendorMatch> {
  const root = domainRoot(senderDomain);
  let candidates: VendorMatch["candidates"] = [];
  let method = "atlas_search";
  try {
    candidates = await col
      .vendors()
      .aggregate<{ _id: string; name: string; domain: string; score: number }>([
        {
          $search: {
            index: "vendor_search",
            compound: {
              should: [
                { text: { query: claimedName, path: ["name", "aliases"], fuzzy: { maxEdits: 2, prefixLength: 1 } } },
                { text: { query: root, path: "domain_root", fuzzy: { maxEdits: 1 } } },
                { text: { query: senderDomain, path: "domain", score: { boost: { value: 3 } } } },
              ],
              minimumShouldMatch: 1,
            },
          },
        },
        { $limit: 3 },
        { $project: { name: 1, domain: 1, score: { $meta: "searchScore" } } },
      ])
      .toArray()
      .then((rows) => rows.map((r) => ({ vendor_id: r._id, name: r.name, domain: r.domain, score: Math.round(r.score * 1000) / 1000 })));
  } catch {
    // No search index (plain mongod): fall back to exact matching so the app still runs.
    method = "exact_match_fallback";
    const rows = await col.vendors().find({ $or: [{ domain: senderDomain }, { domain_root: root }, { name: claimedName }] }).toArray();
    candidates = rows.map((r) => ({ vendor_id: r._id, name: r.name, domain: r.domain, score: 1 }));
  }
  const exact = candidates.find((c) => c.domain === senderDomain);
  if (exact) return { vendor_id: exact.vendor_id, lookalike_of: null, method, candidates };
  if (candidates.length > 0) return { vendor_id: null, lookalike_of: candidates[0].vendor_id, method, candidates };
  return { vendor_id: null, lookalike_of: null, method, candidates };
}

function field(text: string, label: RegExp): string | null {
  const m = text.match(label);
  return m ? m[1].trim() : null;
}

export function parseInvoiceText(text: string) {
  return {
    vendor_name: text.split("\n")[0]?.trim() ?? "",
    invoice_number: field(text, /Invoice Number:\s*([A-Z0-9\-]+)/i),
    po_number: field(text, /PO Number:\s*(PO-\d+)/i),
    due_date: field(text, /Due Date:\s*([A-Za-z]{3,9} \d{1,2}, \d{4})/i),
    total: field(text, /Total Due:\s*(\$[0-9,]+\.\d{2})/i),
    routing: field(text, /Routing Number:\s*([0-9]{9})/i),
    account: field(text, /Account Number:\s*([0-9 \-]{6,24})/i),
  };
}

export async function findDuplicate(invoiceId: string, embedding: number[], vendorId: string | null, amountCents: number) {
  try {
    const hits = await col
      .invoices()
      .aggregate<{ _id: string; vendor_id: string | null; amount_cents: number; invoice_number: string; score: number }>([
        { $vectorSearch: { index: "invoice_vectors", path: "embedding", queryVector: embedding, numCandidates: 50, limit: 5 } },
        { $project: { vendor_id: 1, amount_cents: 1, invoice_number: 1, score: { $meta: "vectorSearchScore" } } },
      ])
      .toArray();
    const others = hits.filter((h) => h._id !== invoiceId);
    // Atlas reports cosine similarity as (1 + cos) / 2, so 0.975 means cos >= 0.95.
    const dup = others.find((h) => h.score >= 0.975 && h.vendor_id === vendorId && h.amount_cents === amountCents);
    return { duplicate_of: dup?._id ?? null, neighbours: others.slice(0, 3) };
  } catch {
    return { duplicate_of: null, neighbours: [] };
  }
}

export async function ingestMessage(msg: DemoMessage, receivedAt: Date): Promise<Invoice> {
  const inv = msg.invoice;
  const pdf = await renderInvoicePdf(inv);
  const base = `inbox/${msg.id}`;
  const pdfKey = `${base}/${inv.id}.pdf`;
  const emailKey = `${base}/message.eml`;
  const eml = `From: ${msg.from}\nTo: ap@riverbanklogistics.example\nSubject: ${msg.subject}\nDate: ${receivedAt.toUTCString()}\n\n${msg.body}\n`;

  await putEvidence(emailKey, eml, "message/rfc822");
  const pdfSha = await putEvidence(pdfKey, pdf, "application/pdf");
  const inspection = await inspectPdf(pdfKey, pdf);
  const textKey = pdfKey.replace(/\.pdf$/i, ".inspection.json");

  const parsed = parseInvoiceText(inspection.text);
  const senderDomain = emailDomain(msg.from);
  const match = await resolveVendor(parsed.vendor_name, senderDomain);
  const amount = toCents(parsed.total ?? "");
  const [embedding] = await embed([invoiceFingerprintText(inspection.visible_text)]);
  const dup = await findDuplicate(inv.id, embedding, match.vendor_id, amount);
  const markers = detectInjection(inspection.text);

  const doc: Invoice & { match: VendorMatch; inspection_meta: Record<string, unknown>; neighbours: unknown } = {
    _id: inv.id,
    message_id: msg.id,
    invoice_number: parsed.invoice_number ?? inv.invoiceNumber,
    vendor_name_claimed: parsed.vendor_name,
    sender_domain: senderDomain,
    vendor_id: match.vendor_id,
    lookalike_of: match.lookalike_of,
    po_number: parsed.po_number,
    amount_cents: amount,
    currency: "USD",
    due_date: parsed.due_date,
    remit_to: { routing: parsed.routing, account: parsed.account ? parsed.account.replace(/\D/g, "") : null },
    text: inspection.text,
    extracted_by: inspection.ran_in,
    hidden_text: inspection.hidden_text || null,
    injection_markers: markers,
    embedding,
    evidence: { pdf_key: pdfKey, text_key: textKey, email_key: emailKey, pdf_sha256: pdfSha },
    status: "received",
    duplicate_of: dup.duplicate_of,
    match,
    neighbours: dup.neighbours,
    inspection_meta: { runs: inspection.runs, hidden_runs: inspection.hidden_runs, exec_ms: inspection.exec_ms ?? null },
  };
  const { _id: invoiceKey, ...invoiceBody } = doc;
  await col.invoices().replaceOne({ _id: invoiceKey }, invoiceBody, { upsert: true });
  await col.inbox().replaceOne(
    { _id: msg.id },
    { from: msg.from, from_domain: senderDomain, subject: msg.subject, body: msg.body, received_at: receivedAt, invoice_id: inv.id, status: "new" },
    { upsert: true },
  );

  // Wait until Atlas Vector Search can see this invoice, so the next one can be compared with it.
  for (let i = 0; i < 20; i++) {
    const seen = await col
      .invoices()
      .aggregate([
        { $vectorSearch: { index: "invoice_vectors", path: "embedding", queryVector: embedding, numCandidates: 20, limit: 3 } },
        { $match: { _id: inv.id } },
      ])
      .toArray()
      .catch(() => [{}]);
    if (seen.length > 0) break;
    await sleep(500);
  }
  return doc;
}

export function vendorDoc(v: { _id: string; name: string; aliases: string[]; domain: string; contact_email: string; phone_on_file: string; bank: { routing: string; account: string } }): Vendor {
  return {
    _id: v._id,
    name: v.name,
    aliases: v.aliases,
    domain: v.domain,
    domain_root: domainRoot(v.domain),
    contact_email: v.contact_email,
    phone_on_file: v.phone_on_file,
    bank: { routing: v.bank.routing, account: v.bank.account, verified_at: new Date("2026-03-02T17:00:00Z"), verified_by: "callback on file" },
    status: "active",
  };
}
