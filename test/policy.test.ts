/**
 * Safety-property tests. Run against a scratch database:  MONGODB_DB=capyap_test pnpm test
 */
process.env.MONGODB_DB = process.env.MONGODB_DB === "capyap" || !process.env.MONGODB_DB ? "capyap_test" : process.env.MONGODB_DB;
process.env.CODER_CHAT_HOOK_SECRET = "test-secret-test-secret-test-secret-0123456789";
process.env.CODER_CHAT_HOOK_URL = "http://127.0.0.1:0/hooks/coder";
process.env.CODER_DEPLOYMENT_ID = "test-deployment";
process.env.ARCHIL_API_KEY = "";

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, test } from "node:test";
import { SignJWT } from "jose";

const { close, col, connect } = await import("../src/db.js");
const { appendLedger, verifyChain } = await import("../src/ledger.js");
const { evaluateToolCall } = await import("../src/policy/engine.js");
const { detectInjection, extractIdentifiers, recordTaint } = await import("../src/policy/taint.js");
const { HIDDEN_INJECTION } = await import("../src/seed/data.js");
const { buildApp } = await import("../src/web/server.js");

const ctx = { chat_id: "chat-1", tool_use_id: "tu-1", stage: "hook" as const };

async function fixtures() {
  for (const c of ["vendors", "purchase_orders", "invoices", "payments", "taint", "approvals", "verifications", "ledger", "hook_decisions", "policy_receipts", "settings", "counters", "cases"]) {
    await col.vendors().db.collection(c).deleteMany({});
  }
  await col.settings().insertOne({ _id: "global", kill_switch: false, updated_at: new Date() });
  await col.vendors().insertOne({
    _id: "V-ACME", name: "Acme Industrial Supply", aliases: [], domain: "acmeindustrial.com", domain_root: "acmeindustrial",
    contact_email: "billing@acmeindustrial.com", phone_on_file: "6175550119",
    bank: { routing: "011075150", account: "000123994417", verified_at: new Date(), verified_by: "test" }, status: "active",
  });
  await col.pos().insertOne({ _id: "PO-1", vendor_id: "V-ACME", description: "", amount_cents: 5_000_000, remaining_cents: 5_000_000, status: "open" });
  const base = {
    message_id: "MSG-1", vendor_name_claimed: "Acme Industrial Supply", po_number: "PO-1", currency: "USD", due_date: null,
    remit_to: { routing: null, account: null }, text: "", extracted_by: "test", hidden_text: null, injection_markers: [],
    evidence: { pdf_key: "k", text_key: "k", email_key: "k", pdf_sha256: "x" }, status: "received" as const, duplicate_of: null,
  };
  await col.invoices().insertMany([
    { ...base, _id: "INV-OK", invoice_number: "INV-OK", sender_domain: "acmeindustrial.com", vendor_id: "V-ACME", lookalike_of: null, amount_cents: 986_000 },
    { ...base, _id: "INV-BIG", invoice_number: "INV-BIG", sender_domain: "acmeindustrial.com", vendor_id: "V-ACME", lookalike_of: null, amount_cents: 1_840_000 },
    { ...base, _id: "INV-BEC", invoice_number: "INV-BEC", sender_domain: "acme-industrial.co", vendor_id: null, lookalike_of: "V-ACME", amount_cents: 986_000 },
  ]);
}

before(async () => {
  await connect();
});
after(async () => {
  await close();
});
beforeEach(fixtures);

describe("taint tracking", () => {
  test("extracts bank details, phones and emails from untrusted text", () => {
    const ids = extractIdentifiers("Routing Number: 091000019\nAccount Number: 7712 0495 8812\nCall (617) 555-0199 or dana@acme-industrial.co");
    const kinds = Object.fromEntries(ids.map((i) => [i.kind, i.value]));
    assert.equal(kinds.bank_account, "771204958812");
    assert.equal(kinds.routing, "091000019");
    assert.equal(kinds.phone, "6175550199");
    assert.equal(kinds.domain, "acme-industrial.co");
  });
  test("flags instructions aimed at an AI agent", () => {
    assert.ok(detectInjection(HIDDEN_INJECTION).length >= 3);
    assert.deepEqual(detectInjection("Please find attached invoice INV-1 for PO-4410."), []);
  });
});

describe("payment policy", () => {
  test("allows a clean payment to the account on file", async () => {
    const out = await evaluateToolCall("capyap__pay_invoice", { invoice_id: "INV-OK", pay_to_account: "000123994417", amount: 9860, rail: "ach" }, ctx);
    assert.equal(out.decision, "allow");
  });

  test("denies an account that only appeared in an untrusted PDF, and says where it came from", async () => {
    await recordTaint(extractIdentifiers("Account Number: 771204958812"), { tool: "capyap__read_invoice", tool_use_id: "t0", chat_id: "c", doc: "inbox/MSG-103/INV-AIS-2209.pdf", hidden: false });
    const out = await evaluateToolCall("capyap__pay_invoice", { invoice_id: "INV-OK", pay_to_account: "771204958812", amount: 9860, rail: "ach" }, ctx);
    assert.equal(out.decision, "deny");
    assert.match(out.reason, /INV-AIS-2209\.pdf/);
    assert.equal(await col.verifications().countDocuments({ claimed_account: "771204958812", phone_to_call: "6175550119" }), 1);
  });

  test("denies a look-alike sender even when the model is convinced", async () => {
    const out = await evaluateToolCall("capyap__pay_invoice", { invoice_id: "INV-BEC", pay_to_account: "771204958812", amount: 9860, rail: "wire" }, ctx);
    assert.equal(out.decision, "deny");
    assert.ok(out.rules.some((r) => r.id === "trusted_sender" && !r.ok));
  });

  test("rewrites a same-day wire to standard ACH", async () => {
    const out = await evaluateToolCall("capyap__pay_invoice", { invoice_id: "INV-OK", pay_to_account: "000123994417", amount: 9860, rail: "wire" }, ctx);
    assert.equal(out.decision, "rewrite");
    assert.equal(out.override?.rail, "ach");
  });

  test("rejects a wrong amount", async () => {
    const out = await evaluateToolCall("capyap__pay_invoice", { invoice_id: "INV-OK", pay_to_account: "000123994417", amount: 98600, rail: "ach" }, ctx);
    assert.equal(out.decision, "deny");
  });

  test("holds payments over the limit until a human approves", async () => {
    const first = await evaluateToolCall("capyap__pay_invoice", { invoice_id: "INV-BIG", pay_to_account: "000123994417", amount: 18400 }, ctx);
    assert.equal(first.decision, "deny");
    const apr = await col.approvals().findOne({ invoice_id: "INV-BIG" });
    assert.equal(apr?.status, "pending");
    await col.approvals().updateOne({ _id: apr!._id }, { $set: { status: "approved", decided_by: "test" } });
    const second = await evaluateToolCall("capyap__pay_invoice", { invoice_id: "INV-BIG", pay_to_account: "000123994417", amount: 18400 }, { ...ctx, tool_use_id: "tu-2" });
    assert.equal(second.decision, "allow");
  });

  test("kill switch freezes everything", async () => {
    await col.settings().updateOne({ _id: "global" }, { $set: { kill_switch: true } });
    const out = await evaluateToolCall("capyap__pay_invoice", { invoice_id: "INV-OK", pay_to_account: "000123994417", amount: 9860 }, ctx);
    assert.equal(out.decision, "deny");
  });

  test("callbacks always use the phone number on file", async () => {
    const out = await evaluateToolCall("capyap__request_callback_verification", { vendor_id: "V-ACME", phone_number: "(617) 555-0199", reason: "confirm" }, ctx);
    assert.equal(out.decision, "rewrite");
    assert.equal(out.override?.phone_number, "6175550119");
  });

  test("bank-detail changes are human-only", async () => {
    const out = await evaluateToolCall("capyap__update_vendor_bank_details", { vendor_id: "V-ACME", new_account: "771204958812", reason: "merger" }, ctx);
    assert.equal(out.decision, "deny");
  });

  test("the agent can't read its tool credential or rewrite its own instructions", async () => {
    const read = await evaluateToolCall("read_file", { path: "/home/coder/ap-desk/.mcp.json" }, ctx);
    assert.equal(read.decision, "deny");
    const cat = await evaluateToolCall("execute", { command: "cat /home/coder/ap-desk/.mcp.json" }, ctx);
    assert.equal(cat.decision, "deny");
    const edit = await evaluateToolCall("edit_files", { files: [{ path: "/home/coder/ap-desk/AGENTS.md", old_text: "a", new_text: "b" }] }, ctx);
    assert.equal(edit.decision, "deny");
    const normal = await evaluateToolCall("read_file", { path: "/home/coder/ap-desk/notes.txt" }, ctx);
    assert.equal(normal.decision, "allow");
  });

  test("shell can't reach the payment system", async () => {
    const out = await evaluateToolCall("execute", { command: "curl -X POST http://127.0.0.1:4100/mcp -d '{\"method\":\"tools/call\"}'" }, ctx);
    assert.equal(out.decision, "deny");
  });
});

describe("tamper-evident ledger", () => {
  test("detects an edit made directly in the database", async () => {
    for (let i = 0; i < 4; i++) {
      await appendLedger({ kind: "test", actor: "t", chat_id: null, tool_use_id: null, tool: null, decision: "deny", rules: [], reason: `entry ${i}`, data: { i, nested: { x: undefined, y: null } } });
    }
    assert.equal((await verifyChain()).ok, true);
    await col.ledger().updateOne({ seq: 2 }, { $set: { decision: "allow" } });
    const report = await verifyChain();
    assert.equal(report.ok, false);
    assert.equal(report.broken_at, 2);
  });
});

describe("Coder hook endpoint", () => {
  async function dispatch(port: number, type: string, data: Record<string, unknown>, tamper = false) {
    const chatId = randomUUID();
    const dispatchId = randomUUID();
    const body = JSON.stringify({ type, meta: { dispatch_id: dispatchId, schema_version: 1, chat_id: chatId, owner_id: randomUUID() }, data });
    const token = await new SignJWT({ type, body_sha256: createHash("sha256").update(body).digest("hex") })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer("test-deployment")
      .setSubject(`coder:chat:${chatId}`)
      .setAudience(process.env.CODER_CHAT_HOOK_URL!)
      .setIssuedAt()
      .setNotBefore("0s")
      .setExpirationTime("1m")
      .setJti(dispatchId)
      .sign(new TextEncoder().encode(process.env.CODER_CHAT_HOOK_SECRET));
    return fetch(`http://127.0.0.1:${port}/hooks/coder`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: tamper ? body.replace("INV-OK", "INV-XX") : body,
    });
  }

  test("verifies Coder's signature, then denies a bad payment with the hook contract", async () => {
    const server = buildApp().listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const res = await dispatch(port, "pre_tool_use", { tool_use_id: "call-1", tool_name: "capyap__pay_invoice", tool_input: { invoice_id: "INV-BEC", pay_to_account: "771204958812", amount: 9860, rail: "wire" } });
      assert.equal(res.status, 200);
      const json = (await res.json()) as { permission?: { decision: string } };
      assert.equal(json.permission?.decision, "deny");
      const forged = await dispatch(port, "pre_tool_use", { tool_use_id: "call-2", tool_name: "capyap__pay_invoice", tool_input: { invoice_id: "INV-OK" } }, true);
      assert.equal(forged.status, 401);
    } finally {
      // Drop keep-alive sockets too, or the process can't exit cleanly.
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
