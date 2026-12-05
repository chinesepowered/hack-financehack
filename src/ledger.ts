import { col, type LedgerEntry } from "./db.js";
import { canonicalJson, Mutex, sha256Hex } from "./util.js";

/**
 * Tamper-evident decision ledger.
 *
 * Coder keeps no record of hook decisions, so this collection is the audit trail.
 * Every entry stores the hash of the previous entry; editing or deleting any
 * entry breaks the chain from that point on, and `verifyChain()` reports where.
 */

export const GENESIS = "0".repeat(64);
const mutex = new Mutex();

export type LedgerInput = Omit<LedgerEntry, "_id" | "seq" | "ts" | "prev_hash" | "hash"> & { ts?: Date };

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function hashEntry(entry: Omit<LedgerEntry, "_id" | "hash">): string {
  const { seq, ts, kind, actor, chat_id, tool_use_id, tool, decision, rules, reason, data, prev_hash } = entry;
  return sha256Hex(
    canonicalJson({ seq, ts, kind, actor, chat_id, tool_use_id, tool, decision, rules, reason, data, prev_hash }),
  );
}

export function appendLedger(input: LedgerInput): Promise<LedgerEntry> {
  return mutex.run(async () => {
    const last = await col.ledger().find({}, { sort: { seq: -1 }, limit: 1 }).next();
    const seq = (last?.seq ?? 0) + 1;
    const prev_hash = last?.hash ?? GENESIS;
    // Millisecond precision so the ISO string survives a BSON round trip unchanged.
    const ts = new Date(Math.floor((input.ts ?? new Date()).getTime()));
    const base = {
      seq,
      ts,
      kind: input.kind,
      actor: input.actor,
      chat_id: input.chat_id ?? null,
      tool_use_id: input.tool_use_id ?? null,
      tool: input.tool ?? null,
      decision: input.decision ?? null,
      // JSON round trip drops undefined values, so what we hash is exactly what MongoDB stores.
      rules: plain(input.rules ?? []),
      reason: input.reason ?? null,
      data: plain(input.data ?? {}),
      prev_hash,
    };
    const entry: LedgerEntry = { ...base, hash: hashEntry(base) };
    await col.ledger().insertOne(entry);
    return entry;
  });
}

export interface ChainReport {
  ok: boolean;
  entries: number;
  head: string | null;
  broken_at?: number;
  problem?: string;
  checked_at: Date;
}

export async function verifyChain(): Promise<ChainReport> {
  let prev = GENESIS;
  let expectedSeq = 1;
  let count = 0;
  let head: string | null = null;
  const cursor = col.ledger().find({}, { sort: { seq: 1 } });
  for await (const entry of cursor) {
    count++;
    if (entry.seq !== expectedSeq) {
      return { ok: false, entries: count, head, broken_at: expectedSeq, problem: `entry #${expectedSeq} is missing`, checked_at: new Date() };
    }
    if (entry.prev_hash !== prev) {
      return { ok: false, entries: count, head, broken_at: entry.seq, problem: `entry #${entry.seq} does not point at the previous entry`, checked_at: new Date() };
    }
    const { _id, hash, ...rest } = entry;
    const recomputed = hashEntry(rest);
    if (recomputed !== hash) {
      return { ok: false, entries: count, head, broken_at: entry.seq, problem: `entry #${entry.seq} was modified after it was written`, checked_at: new Date() };
    }
    prev = hash;
    head = hash;
    expectedSeq++;
  }
  return { ok: true, entries: count, head, checked_at: new Date() };
}
