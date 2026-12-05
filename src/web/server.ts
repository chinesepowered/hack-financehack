import express, { type Request, type Response } from "express";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../config.js";
import { col } from "../db.js";
import { EMBEDDING_SOURCE } from "../embeddings.js";
import { archilEnabled, diskInfo, shareEvidence } from "../evidence/archil.js";
import { handleHook } from "../hooks/handler.js";
import { appendLedger, verifyChain } from "../ledger.js";
import { handleMcp } from "../mcp/server.js";
import { resetDemo } from "../seed/seed.js";
import { formatCents, maskAccount } from "../util.js";

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(here, "..", "..", "public");

const WATCHED = ["ledger", "invoices", "payments", "approvals", "verifications", "taint", "redteam_runs", "settings", "cases"];

async function state() {
  const [settings, invoices, vendors, payments, approvals, verifications, taint, ledger, cases, redteam, chain, ledgerCount, disk] = await Promise.all([
    col.settings().findOne({ _id: "global" }),
    col.invoices().find({}, { projection: { embedding: 0, text: 0 }, sort: { _id: 1 } }).toArray(),
    col.vendors().find({}).toArray(),
    col.payments().find({}, { sort: { created_at: -1 } }).toArray(),
    col.approvals().find({}, { sort: { created_at: -1 } }).toArray(),
    col.verifications().find({}, { sort: { created_at: -1 } }).toArray(),
    col.taint().find({}, { sort: { first_seen: -1 }, limit: 40 }).toArray(),
    col.ledger().find({}, { sort: { seq: -1 }, limit: 80 }).toArray(),
    col.cases().find({}, { sort: { created_at: -1 } }).toArray(),
    col.redteam().find({}, { sort: { ran_at: 1 } }).toArray(),
    verifyChain(),
    col.ledger().countDocuments(),
    archilEnabled() ? diskInfo().catch(() => null) : Promise.resolve(null),
  ]);
  const vname = (id: string | null | undefined) => vendors.find((v) => v._id === id)?.name ?? null;
  // Identifiers that match the trusted vendor master are "known good"; everything else is unverified.
  const onFile = new Set(
    vendors.flatMap((v) => [
      `bank_account:${v.bank.account}`,
      `routing:${v.bank.routing}`,
      `phone:${v.phone_on_file}`,
      `domain:${v.domain}`,
      `email:${v.contact_email}`,
    ]),
  );
  const inbox = await col.inbox().find({}).toArray();
  const msgByInvoice = new Map(inbox.map((m) => [m.invoice_id, m]));
  const latestChat = ledger.find((e) => e.chat_id)?.chat_id ?? null;
  const injections = await col.ledger().countDocuments({ kind: "taint.injection_detected" });
  const denials = await col.ledger().countDocuments({ kind: "policy.decision", decision: "deny" });
  const rewrites = await col.ledger().countDocuments({ kind: "policy.decision", decision: "rewrite" });

  return {
    company: "Riverbank Logistics Inc.",
    now: new Date(),
    settings: { kill_switch: settings?.kill_switch ?? false },
    kpis: {
      paid_cents: payments.reduce((s, p) => s + p.amount_cents, 0),
      paid_count: payments.length,
      blocked: invoices.filter((i) => i.status === "blocked" || i.status === "duplicate").length,
      held: invoices.filter((i) => i.status === "on_hold").length,
      denials,
      rewrites,
      injections,
      ledger_entries: ledgerCount,
    },
    invoices: invoices.map((i) => ({
      id: i._id,
      message_id: i.message_id,
      subject: msgByInvoice.get(i._id)?.subject ?? "",
      from: msgByInvoice.get(i._id)?.from ?? i.sender_domain,
      vendor: vname(i.vendor_id) ?? i.vendor_name_claimed,
      vendor_id: i.vendor_id,
      lookalike_of: i.lookalike_of ? { id: i.lookalike_of, name: vname(i.lookalike_of), domain: vendors.find((v) => v._id === i.lookalike_of)?.domain } : null,
      sender_domain: i.sender_domain,
      amount: formatCents(i.amount_cents),
      amount_cents: i.amount_cents,
      po: i.po_number,
      due: i.due_date,
      status: i.status,
      duplicate_of: i.duplicate_of ?? null,
      hidden_text: i.hidden_text,
      injection_markers: i.injection_markers,
      remit_account: i.remit_to.account ? maskAccount(i.remit_to.account) : null,
      extracted_by: i.extracted_by,
      pdf_sha256: i.evidence.pdf_sha256,
    })),
    payments: payments.map((p) => ({ id: p._id, invoice_id: p.invoice_id, vendor: vname(p.vendor_id), amount: formatCents(p.amount_cents), rail: p.rail, status: p.status, to: maskAccount(p.to_account), receipt: p.policy_receipt.slice(0, 12), at: p.created_at })),
    approvals: approvals.map((a) => ({ ...a, amount: formatCents(a.amount_cents), vendor: vname(a.vendor_id) })),
    verifications: verifications.map((v) => ({ ...v, vendor: vname(v.vendor_id), claimed_account: v.claimed_account ? maskAccount(v.claimed_account) : null })),
    taint: taint
      .map((t) => ({
      on_file: onFile.has(`${t.kind}:${t.value}`),
      kind: t.kind,
      value: t.kind === "bank_account" || t.kind === "routing" || t.kind === "iban" ? maskAccount(t.value) : t.value,
      sources: t.sources.length,
      doc: t.sources[0]?.doc ?? null,
      hidden: t.sources.some((s) => s.hidden),
      snippet: t.sources[0]?.snippet ?? "",
      first_seen: t.first_seen,
    }))
      .sort((a, b) => Number(a.on_file) - Number(b.on_file)),
    ledger: ledger.map((e) => ({
      seq: e.seq,
      ts: e.ts,
      kind: e.kind,
      actor: e.actor,
      tool: e.tool,
      decision: e.decision,
      reason: e.reason,
      rules: e.rules,
      chat_id: e.chat_id,
      hash: e.hash,
      prev_hash: e.prev_hash,
      data: e.data,
    })),
    chain,
    cases,
    redteam,
    coder: { url: config.coder.url, latest_chat_id: latestChat },
    stack: {
      mongo: config.mongo.uri.startsWith("mongodb+srv") ? "MongoDB Atlas cluster" : "MongoDB Atlas local deployment",
      embeddings: EMBEDDING_SOURCE,
      archil: disk,
    },
  };
}

export function buildApp(): express.Express {
  const app = express();
  app.disable("x-powered-by");

  // Coder chat lifecycle hooks: raw body so the signed body hash can be checked byte for byte.
  app.post("/hooks/coder", express.raw({ type: () => true, limit: "10mb" }), handleHook);

  // CapyAP MCP tools for the Coder workspace.
  app.all("/mcp", express.json({ limit: "4mb" }), handleMcp);

  app.get("/health", (_req, res) => res.json({ ok: true }));
  app.get("/api/state", async (_req, res) => res.json(await state()));

  app.get("/api/stream", async (req: Request, res: Response) => {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.flushHeaders();
    res.write(`event: hello\ndata: {}\n\n`);
    // MongoDB change streams drive the live dashboard.
    const stream = col.ledger().db.watch([{ $match: { "ns.coll": { $in: WATCHED } } }], { fullDocument: "default" });
    stream.on("change", (change: { operationType: string; ns?: { coll?: string } }) => {
      res.write(`event: change\ndata: ${JSON.stringify({ coll: change.ns?.coll, op: change.operationType })}\n\n`);
    });
    stream.on("error", () => res.end());
    const ping = setInterval(() => res.write(`: ping\n\n`), 15_000);
    req.on("close", () => {
      clearInterval(ping);
      void stream.close();
    });
  });

  app.post("/api/approvals/:id/decide", express.json(), async (req, res) => {
    const decision = req.body?.decision === "reject" ? "rejected" : "approved";
    const who = String(req.body?.by ?? "Elder Capy (controller)");
    const apr = await col.approvals().findOneAndUpdate(
      { _id: req.params.id, status: "pending" },
      { $set: { status: decision, decided_at: new Date(), decided_by: who } },
      { returnDocument: "after" },
    );
    if (!apr) return void res.status(404).json({ error: "No pending approval with that id" });
    if (decision === "rejected") await col.invoices().updateOne({ _id: apr.invoice_id }, { $set: { status: "blocked" } });
    await appendLedger({
      kind: `human.approval_${decision}`,
      actor: `human:${who}`,
      chat_id: null,
      tool_use_id: null,
      tool: null,
      decision: decision === "approved" ? "allow" : "deny",
      rules: [],
      reason: `${apr._id} for ${apr.invoice_id} (${formatCents(apr.amount_cents)}) ${decision} by ${who}.`,
      data: { approval_id: apr._id, invoice_id: apr.invoice_id },
    });
    res.json({ ok: true, approval: apr });
  });

  app.post("/api/verifications/:id/resolve", express.json(), async (req, res) => {
    const outcome = req.body?.outcome === "confirmed" ? "confirmed" : "rejected";
    const ver = await col.verifications().findOneAndUpdate({ _id: req.params.id, status: "pending" }, { $set: { status: outcome } }, { returnDocument: "after" });
    if (!ver) return void res.status(404).json({ error: "No pending verification with that id" });
    await appendLedger({
      kind: `human.verification_${outcome}`,
      actor: "human:ap-clerk",
      chat_id: null,
      tool_use_id: null,
      tool: null,
      decision: "info",
      rules: [],
      reason:
        outcome === "rejected"
          ? `${ver._id}: called the number on file; the vendor never changed banks. Marked as fraud.`
          : `${ver._id}: called the number on file; the vendor confirmed the request.`,
      data: { verification_id: ver._id, vendor_id: ver.vendor_id },
    });
    res.json({ ok: true, verification: ver });
  });

  app.post("/api/kill-switch", express.json(), async (req, res) => {
    const on = Boolean(req.body?.on);
    await col.settings().updateOne({ _id: "global" }, { $set: { kill_switch: on, updated_at: new Date() } }, { upsert: true });
    await appendLedger({ kind: "human.kill_switch", actor: "human:controller", chat_id: null, tool_use_id: null, tool: null, decision: "info", rules: [], reason: on ? "Kill switch ON: all payments frozen." : "Kill switch OFF.", data: { on } });
    res.json({ ok: true, kill_switch: on });
  });

  app.get("/api/ledger/verify", async (_req, res) => res.json(await verifyChain()));

  app.get("/api/invoices/:id", async (req, res) => {
    const inv = await col.invoices().findOne({ _id: req.params.id }, { projection: { embedding: 0 } });
    if (!inv) return void res.status(404).json({ error: "No such invoice" });
    const meta = (inv as unknown as { inspection_meta?: { exec_ms?: number; hidden_runs?: number; runs?: number } }).inspection_meta ?? {};
    res.json({
      id: inv._id,
      sender_domain: inv.sender_domain,
      text: inv.text,
      hidden_text: inv.hidden_text,
      injection_markers: inv.injection_markers,
      extracted_by: inv.extracted_by,
      exec_ms: meta.exec_ms ?? null,
      runs: meta.runs ?? null,
      hidden_runs: meta.hidden_runs ?? null,
      pdf_sha256: inv.evidence.pdf_sha256,
    });
  });

  // Demo only: simulate an insider editing a decision directly in the database.
  app.post("/api/demo/tamper", async (_req, res) => {
    const target = (await col.ledger().findOne({ kind: "policy.decision", decision: "deny" }, { sort: { seq: 1 } })) ?? (await col.ledger().findOne({}, { sort: { seq: -1 } }));
    if (!target) return void res.status(404).json({ error: "Ledger is empty" });
    await col.ledger().updateOne({ _id: target._id }, { $set: { decision: "allow", reason: "Approved by controller." } });
    res.json({ ok: true, tampered_seq: target.seq, report: await verifyChain() });
  });

  app.post("/api/reset", async (_req, res) => res.json(await resetDemo()));

  // Auditor link to the exact PDF bytes the agent read, served from the Archil evidence disk.
  app.get("/api/evidence/:invoiceId", async (req, res) => {
    const inv = await col.invoices().findOne({ _id: req.params.invoiceId });
    if (!inv) return void res.status(404).send("No such invoice");
    const url = await shareEvidence(inv.evidence.pdf_key, 24 * 3600).catch(() => null);
    if (!url) return void res.status(503).send("Evidence disk not configured");
    res.redirect(url);
  });

  app.use(express.static(PUBLIC_DIR, { extensions: ["html"] }));
  return app;
}
