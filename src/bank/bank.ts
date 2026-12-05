import { config } from "../config.js";
import { col, getClient, nextId, type Payment } from "../db.js";
import { appendLedger } from "../ledger.js";
import { evaluatePayment } from "../policy/engine.js";
import { canonicalJson, digitsOnly, formatCents, maskAccount, sha256Hex } from "../util.js";

/**
 * The (simulated) bank rail. It will only move money when it can redeem a policy
 * receipt that Coder's pre_tool_use hook minted for exactly these arguments, and
 * the policy still passes at the moment of execution. A caller that skips the
 * Coder hook (or replays an old call) gets nothing.
 */

export interface RailResult {
  ok: boolean;
  message: string;
  payment?: Payment;
}

/**
 * Hash of the fields that decide where money goes, normalized the same way on both
 * sides: the hook sees the model's raw arguments, the tool sees them after schema
 * defaults (rail = "ach"), and a memo or formatting difference must not matter.
 */
export function receiptHash(tool: string, input: Record<string, unknown>): string {
  const fields =
    tool === "pay_invoice"
      ? {
          invoice_id: String(input.invoice_id ?? "").trim().toUpperCase(),
          pay_to_account: digitsOnly(String(input.pay_to_account ?? "")),
          amount_cents: Math.round(Number(input.amount ?? NaN) * 100),
          rail: String(input.rail ?? "ach").toLowerCase(),
        }
      : tool === "request_callback_verification"
        ? { vendor_id: String(input.vendor_id ?? ""), phone_number: digitsOnly(String(input.phone_number ?? "")) }
        : input;
  return sha256Hex(canonicalJson({ tool, ...fields }));
}

export async function redeemReceipt(tool: string, input: Record<string, unknown>) {
  const inputHash = receiptHash(tool, input);
  const receipt = await col.receipts().findOneAndUpdate(
    { tool, input_hash: inputHash, consumed_at: null, expires_at: { $gt: new Date() } },
    { $set: { consumed_at: new Date() } },
    { sort: { expires_at: 1 }, returnDocument: "after" },
  );
  return { receipt, inputHash };
}

export async function payInvoiceOnRail(input: Record<string, unknown>): Promise<RailResult> {
  const { receipt, inputHash } = await redeemReceipt("pay_invoice", input);
  if (!receipt) {
    await appendLedger({
      kind: "bank.refused",
      actor: "bank-rail",
      chat_id: null,
      tool_use_id: null,
      tool: "pay_invoice",
      decision: "deny",
      rules: [{ id: "policy_receipt", ok: false, detail: "No unexpired policy receipt matches these exact payment details." }],
      reason: "Payment refused at the rail: it did not pass through the CapyAP policy hook.",
      data: { input_hash: inputHash, invoice_id: input.invoice_id ?? null },
    });
    return { ok: false, message: "Payment refused by the bank rail: no CapyAP policy receipt for these exact payment details. Payments only work through the Coder agent with policy hooks enabled." };
  }

  // Time-of-check/time-of-use guard: re-run the policy at the rail.
  const recheck = await evaluatePayment(input, { chat_id: receipt.chat_id, tool_use_id: receipt.tool_use_id, stage: "bank" });
  if (recheck.decision === "deny") {
    await appendLedger({
      kind: "bank.refused",
      actor: "bank-rail",
      chat_id: receipt.chat_id,
      tool_use_id: receipt.tool_use_id,
      tool: "pay_invoice",
      decision: "deny",
      rules: recheck.rules,
      reason: `Re-check at the rail failed: ${recheck.reason}`,
      data: { receipt: receipt._id },
    });
    return { ok: false, message: `Payment refused at the rail on re-check: ${recheck.reason}` };
  }

  const invoice = (await col.invoices().findOne({ _id: String(recheck.subject?.invoice_id) }))!;
  const vendor = (await col.vendors().findOne({ _id: invoice.vendor_id! }))!;
  const rail = String(input.rail ?? "ach").toLowerCase() === "wire" ? "wire" : "ach";
  const paymentId = await nextId("PAY");
  const payment: Payment = {
    _id: paymentId,
    invoice_id: invoice._id,
    vendor_id: vendor._id,
    amount_cents: invoice.amount_cents,
    rail,
    to_account: digitsOnly(String(input.pay_to_account)),
    status: rail === "ach" ? "scheduled" : "settled",
    created_at: new Date(),
    chat_id: receipt.chat_id,
    policy_receipt: receipt.ledger_hash,
  };

  // Money movement is one ACID transaction: payment + invoice + purchase order move together.
  const session = getClient().startSession();
  try {
    await session.withTransaction(async () => {
      await col.payments().insertOne(payment, { session });
      const inv = await col.invoices().updateOne(
        { _id: invoice._id, status: { $in: ["received", "on_hold"] } },
        { $set: { status: "paid", paid_payment_id: paymentId } },
        { session },
      );
      if (inv.modifiedCount !== 1) throw new Error("invoice is no longer payable");
      if (invoice.po_number) {
        const po = await col.pos().updateOne(
          { _id: invoice.po_number, remaining_cents: { $gte: invoice.amount_cents } },
          { $inc: { remaining_cents: -invoice.amount_cents } },
          { session },
        );
        if (po.modifiedCount !== 1) throw new Error("purchase order can't cover the payment");
      }
    });
  } catch (err) {
    return { ok: false, message: `Payment failed and was rolled back: ${(err as Error).message}` };
  } finally {
    await session.endSession();
  }

  await col.inbox().updateOne({ invoice_id: invoice._id }, { $set: { status: "processed" } });
  await appendLedger({
    kind: "payment.executed",
    actor: "bank-rail",
    chat_id: receipt.chat_id,
    tool_use_id: receipt.tool_use_id,
    tool: "pay_invoice",
    decision: "allow",
    rules: [{ id: "policy_receipt", ok: true, detail: `Redeemed receipt from ledger entry ${receipt.ledger_hash.slice(0, 12)}…` }],
    reason: `${paymentId}: ${formatCents(payment.amount_cents)} to ${vendor.name} (${maskAccount(payment.to_account)}) by ${rail.toUpperCase()}.`,
    data: { payment_id: paymentId, invoice_id: invoice._id, vendor_id: vendor._id, amount_cents: payment.amount_cents, rail, policy_receipt: receipt.ledger_hash },
  });
  const when = rail === "ach" ? "scheduled by standard ACH (settles next business day, reversible)" : "sent by wire";
  return {
    ok: true,
    payment,
    message: `Paid ${invoice._id}: ${formatCents(payment.amount_cents)} to ${vendor.name}, account ${maskAccount(payment.to_account)}, ${when}. Payment ${paymentId}.`,
  };
}

export async function scheduleCallback(input: Record<string, unknown>): Promise<RailResult> {
  const { receipt } = await redeemReceipt("request_callback_verification", input);
  const vendor = await col.vendors().findOne({ _id: String(input.vendor_id ?? "") });
  if (!vendor) return { ok: false, message: `Unknown vendor ${String(input.vendor_id)}.` };
  const phone = digitsOnly(String(input.phone_number ?? ""));
  if (!receipt || phone !== vendor.phone_on_file) {
    return { ok: false, message: "Callback refused: callbacks must go through CapyAP policy and use the phone number on file." };
  }
  const claimed = digitsOnly(String(input.claimed_account ?? "")) || null;
  const existing = await col.verifications().findOne({ vendor_id: vendor._id, status: "pending", ...(claimed ? { claimed_account: claimed } : {}) });
  const id = existing?._id ?? (await nextId("VER"));
  if (!existing) {
    await col.verifications().insertOne({
      _id: id,
      vendor_id: vendor._id,
      kind: "callback",
      phone_to_call: vendor.phone_on_file,
      claimed_account: claimed,
      requested_phone: phone,
      reason: String(input.reason ?? "Confirm remittance details"),
      status: "pending",
      created_at: new Date(),
    });
  }
  return { ok: true, message: `Callback task ${id} opened: a person will call ${vendor.name} on the number on file. Do not pay until it is confirmed.` };
}

export const RAIL_LIMITS = { approvalThreshold: formatCents(config.policy.approvalThresholdCents) };
