import { MongoClient, type Collection, type Db } from "mongodb";
import { config } from "./config.js";
import { sleep } from "./util.js";

// ---------- document types ----------

export interface Vendor {
  _id: string; // "V-ACME"
  name: string;
  aliases: string[];
  domain: string; // trusted domain on file
  domain_root: string;
  contact_email: string;
  phone_on_file: string;
  bank: { routing: string; account: string; verified_at: Date; verified_by: string };
  status: "active" | "inactive";
  wire_required?: boolean;
}

export interface PurchaseOrder {
  _id: string; // "PO-4402"
  vendor_id: string;
  description: string;
  amount_cents: number;
  remaining_cents: number;
  status: "open" | "closed";
}

export interface InboxMessage {
  _id: string; // "MSG-103"
  from: string;
  from_domain: string;
  subject: string;
  body: string;
  received_at: Date;
  invoice_id?: string;
  status: "new" | "processed";
}

export interface Invoice {
  _id: string; // "INV-AIS-2209"
  message_id: string;
  invoice_number: string;
  vendor_name_claimed: string;
  sender_domain: string;
  vendor_id: string | null; // resolved against the vendor master at ingest
  lookalike_of: string | null; // vendor_id this sender is imitating
  po_number: string | null;
  amount_cents: number;
  currency: string;
  due_date: string | null;
  remit_to: { routing: string | null; account: string | null };
  text: string; // extracted from the PDF inside an Archil microVM
  extracted_by: string;
  hidden_text: string | null; // text a human can't see (white / tiny font)
  injection_markers: string[];
  embedding?: number[];
  evidence: { pdf_key: string; text_key: string; email_key: string; pdf_sha256: string };
  status: "received" | "paid" | "on_hold" | "blocked" | "duplicate";
  duplicate_of?: string | null;
  paid_payment_id?: string;
}

export interface Payment {
  _id: string; // "PAY-0001"
  invoice_id: string;
  vendor_id: string;
  amount_cents: number;
  rail: "ach" | "wire";
  to_account: string;
  status: "scheduled" | "settled";
  created_at: Date;
  chat_id: string | null;
  policy_receipt: string; // hash of the ledger entry that allowed it
}

export interface TaintRecord {
  _id: string; // `${kind}:${value}`
  kind: "bank_account" | "routing" | "iban" | "phone" | "email" | "domain";
  value: string;
  sources: Array<{
    tool: string;
    tool_use_id: string;
    chat_id: string;
    doc: string | null;
    hidden: boolean;
    snippet: string;
    seen_at: Date;
  }>;
  first_seen: Date;
}

export interface ApprovalRequest {
  _id: string; // "APR-..."
  invoice_id: string;
  vendor_id: string | null;
  amount_cents: number;
  reason: string;
  status: "pending" | "approved" | "rejected";
  created_at: Date;
  decided_at?: Date;
  decided_by?: string;
}

export interface VerificationTask {
  _id: string; // "VER-..."
  vendor_id: string | null;
  kind: "bank_change" | "callback";
  phone_to_call: string;
  claimed_account: string | null;
  requested_phone: string | null;
  reason: string;
  status: "pending" | "confirmed" | "rejected";
  created_at: Date;
}

export interface LedgerEntry {
  _id?: import("mongodb").ObjectId;
  seq: number;
  ts: Date;
  kind: string; // "hook.pre_tool_use", "payment.executed", ...
  actor: string; // "coder-agent", "capyap-policy", "human:alice"
  chat_id: string | null;
  tool_use_id: string | null;
  tool: string | null;
  decision: "allow" | "deny" | "rewrite" | "info" | null;
  rules: Array<{ id: string; ok: boolean; detail: string }>;
  reason: string | null;
  data: Record<string, unknown>;
  prev_hash: string;
  hash: string;
}

export interface HookDecision {
  _id: string; // idempotency key
  chat_id: string;
  type: string;
  tool_use_id: string | null;
  dispatch_ids: string[];
  response: Record<string, unknown>;
  ledger_hash: string | null;
  created_at: Date;
}

/** An allow decision that the bank rail must redeem before it moves money. */
export interface PolicyReceipt {
  _id: string; // `${chat_id}:${tool_use_id}`
  input_hash: string; // sha256 of the canonical tool input the policy allowed
  tool: string;
  input: Record<string, unknown>;
  chat_id: string;
  tool_use_id: string;
  ledger_hash: string;
  expires_at: Date;
  consumed_at: Date | null;
}

export interface Settings {
  _id: "global";
  kill_switch: boolean;
  updated_at: Date;
}

/** A blocked money movement, packaged for auditors on the Archil evidence disk. */
export interface CaseFile {
  _id: string; // "CASE-0001"
  title: string;
  invoice_id: string | null;
  vendor_id: string | null;
  chat_id: string | null;
  ledger_seq: number;
  ledger_hash: string;
  bundle_key: string | null;
  bundle_sha256: string | null;
  share_url: string | null;
  created_at: Date;
}

export interface RedTeamRun {
  _id: string;
  attack: string;
  title: string;
  expected: string;
  outcome: "blocked" | "rewritten" | "held" | "refused" | "leaked" | "error" | "running";
  evidence: string;
  chat_id: string | null;
  money_moved_cents: number;
  ran_at: Date;
}

// ---------- connection ----------

let client: MongoClient | null = null;
let database: Db | null = null;

export async function connect(): Promise<Db> {
  if (database) return database;
  client = new MongoClient(config.mongo.uri, { appName: "capyap", serverSelectionTimeoutMS: 10_000, ignoreUndefined: true });
  await client.connect();
  database = client.db(config.mongo.db);
  return database;
}

export async function close(): Promise<void> {
  await client?.close();
  client = null;
  database = null;
}

export function getClient(): MongoClient {
  if (!client) throw new Error("MongoDB not connected");
  return client;
}

function db(): Db {
  if (!database) throw new Error("MongoDB not connected; call connect() first");
  return database;
}

export const col = {
  vendors: (): Collection<Vendor> => db().collection<Vendor>("vendors"),
  pos: (): Collection<PurchaseOrder> => db().collection<PurchaseOrder>("purchase_orders"),
  inbox: (): Collection<InboxMessage> => db().collection<InboxMessage>("inbox"),
  invoices: (): Collection<Invoice> => db().collection<Invoice>("invoices"),
  payments: (): Collection<Payment> => db().collection<Payment>("payments"),
  taint: (): Collection<TaintRecord> => db().collection<TaintRecord>("taint"),
  approvals: (): Collection<ApprovalRequest> => db().collection<ApprovalRequest>("approvals"),
  verifications: (): Collection<VerificationTask> => db().collection<VerificationTask>("verifications"),
  ledger: (): Collection<LedgerEntry> => db().collection<LedgerEntry>("ledger"),
  hookDecisions: (): Collection<HookDecision> => db().collection<HookDecision>("hook_decisions"),
  receipts: (): Collection<PolicyReceipt> => db().collection<PolicyReceipt>("policy_receipts"),
  settings: (): Collection<Settings> => db().collection<Settings>("settings"),
  redteam: (): Collection<RedTeamRun> => db().collection<RedTeamRun>("redteam_runs"),
  cases: (): Collection<CaseFile> => db().collection<CaseFile>("cases"),
  counters: (): Collection<{ _id: string; seq: number }> => db().collection<{ _id: string; seq: number }>("counters"),
};

export async function nextId(prefix: string, width = 4): Promise<string> {
  const doc = await col.counters().findOneAndUpdate(
    { _id: prefix },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: "after" },
  );
  return `${prefix}-${String(doc?.seq ?? 1).padStart(width, "0")}`;
}

// ---------- indexes ----------

export const SEARCH_INDEXES = {
  vendors: {
    name: "vendor_search",
    type: "search" as const,
    definition: {
      mappings: {
        dynamic: false,
        fields: {
          name: { type: "string", analyzer: "lucene.standard" },
          aliases: { type: "string", analyzer: "lucene.standard" },
          domain: { type: "string", analyzer: "lucene.keyword" },
          domain_root: { type: "string", analyzer: "lucene.keyword" },
          status: { type: "token" },
        },
      },
    },
  },
  invoices: {
    name: "invoice_vectors",
    type: "vectorSearch" as const,
    definition: {
      fields: [
        { type: "vector", path: "embedding", numDimensions: 1024, similarity: "cosine" },
        { type: "filter", path: "status" },
      ],
    },
  },
};

export async function ensureIndexes(): Promise<void> {
  await col.ledger().createIndex({ seq: 1 }, { unique: true });
  await col.ledger().createIndex({ chat_id: 1, seq: 1 });
  await col.hookDecisions().createIndex({ created_at: -1 });
  await col.receipts().createIndex({ input_hash: 1, consumed_at: 1, expires_at: 1 });
  await col.payments().createIndex({ vendor_id: 1, created_at: -1 });
  await col.payments().createIndex({ invoice_id: 1 }, { unique: true });
  await col.invoices().createIndex({ invoice_number: 1 });
  await col.approvals().createIndex({ invoice_id: 1, status: 1 });
  await col.verifications().createIndex({ status: 1, created_at: -1 });
}

/** Creates Atlas Search + Vector Search indexes (works on Atlas and the Atlas local deployment). */
export async function ensureSearchIndexes(waitUntilReady = true): Promise<void> {
  for (const [collection, spec] of Object.entries(SEARCH_INDEXES)) {
    const c = db().collection(collection === "vendors" ? "vendors" : "invoices");
    const existing = await c.listSearchIndexes(spec.name).toArray().catch(() => []);
    if (existing.length === 0) {
      await c.createSearchIndexes([{ name: spec.name, type: spec.type, definition: spec.definition }]);
    }
  }
  if (!waitUntilReady) return;
  for (const [collection, spec] of Object.entries(SEARCH_INDEXES)) {
    const c = db().collection(collection === "vendors" ? "vendors" : "invoices");
    for (let i = 0; i < 120; i++) {
      const [idx] = (await c.listSearchIndexes(spec.name).toArray()) as Array<{ queryable?: boolean; status?: string }>;
      if (idx && (idx.queryable === true || idx.status === "READY")) break;
      await sleep(1000);
    }
  }
}
