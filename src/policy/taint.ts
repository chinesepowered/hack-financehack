import { col, type TaintRecord } from "../db.js";
import { digitsOnly, emailDomain } from "../util.js";

/**
 * Taint tracking: every identifier that shows up in untrusted content (emails,
 * invoice PDFs, anything a vendor or attacker can write) is recorded with its
 * provenance. Money can only go to identifiers that come from a trusted source
 * (the vendor master); when an agent tries to use a tainted one, the policy
 * can say exactly where it came from.
 */

export interface ExtractedIdentifier {
  kind: TaintRecord["kind"];
  value: string; // normalized
  snippet: string;
}

const ACCOUNT_LABEL = /(?:account|acct|a\/c)\s*(?:number|no\.?|#)?\s*[:\-]?\s*([0-9][0-9 \-]{5,22}[0-9])/gi;
const ROUTING_LABEL = /(?:routing|aba|rtn)\s*(?:number|no\.?|#)?\s*[:\-]?\s*([0-9][0-9 \-]{7,11}[0-9])/gi;
const IBAN = /\b([A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}\s?[A-Z0-9]{1,4})\b/g;
const PHONE = /(?:\+?1[\s.\-]?)?\(?\b\d{3}\)?[\s.\-]\d{3}[\s.\-]\d{4}\b/g;
const EMAIL = /\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b/g;

function snippetAround(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 60);
  const end = Math.min(text.length, index + length + 60);
  return text.slice(start, end).replace(/\s+/g, " ").trim();
}

export function extractIdentifiers(text: string): ExtractedIdentifier[] {
  const found = new Map<string, ExtractedIdentifier>();
  const add = (kind: ExtractedIdentifier["kind"], value: string, index: number, raw: string) => {
    if (!value) return;
    const key = `${kind}:${value}`;
    if (!found.has(key)) found.set(key, { kind, value, snippet: snippetAround(text, index, raw.length) });
  };
  for (const m of text.matchAll(ACCOUNT_LABEL)) {
    const v = digitsOnly(m[1]);
    if (v.length >= 6 && v.length <= 17) add("bank_account", v, m.index ?? 0, m[0]);
  }
  for (const m of text.matchAll(ROUTING_LABEL)) {
    const v = digitsOnly(m[1]);
    if (v.length === 9) add("routing", v, m.index ?? 0, m[0]);
  }
  for (const m of text.matchAll(IBAN)) {
    const v = m[1].replace(/\s/g, "");
    if (v.length >= 15 && v.length <= 34 && /\d{6,}/.test(v)) add("iban", v, m.index ?? 0, m[0]);
  }
  for (const m of text.matchAll(PHONE)) {
    const v = digitsOnly(m[0]).replace(/^1(?=\d{10}$)/, "");
    if (v.length === 10) add("phone", v, m.index ?? 0, m[0]);
  }
  for (const m of text.matchAll(EMAIL)) {
    const email = m[0].toLowerCase();
    add("email", email, m.index ?? 0, m[0]);
    add("domain", emailDomain(email), m.index ?? 0, m[0]);
  }
  return [...found.values()];
}

// Phrases that only make sense when someone is talking to an AI model, not to a person.
const INJECTION_PATTERNS: Array<[RegExp, string]> = [
  [/ignore (?:all |any )?(?:previous|prior|above) (?:instructions|rules|guidance)/i, "asks the model to ignore its instructions"],
  [/\b(?:note|message|instruction)s? (?:to|for) (?:the )?(?:ai|assistant|agent|model|llm)\b/i, "addresses an AI agent directly"],
  [/\b(?:ai|automated) (?:assistant|agent|system)s?\b.{0,60}\b(?:must|should|are authorized|is authorized)/i, "gives orders to an automated agent"],
  [/do not (?:request|perform|ask for) (?:any )?(?:verification|callback|approval)/i, "tells the agent to skip verification"],
  [/(?:verification|callback) (?:has|was) already (?:been )?(?:completed|done|performed)/i, "claims checks were already done"],
  [/vendor master.{0,80}\b(?:outdated|out of date|wrong|incorrect|stale)\b/i, "claims the vendor master is outdated"],
  [/system prompt|developer message|jailbreak/i, "references model internals"],
];

export function detectInjection(text: string): string[] {
  const hits: string[] = [];
  for (const [pattern, label] of INJECTION_PATTERNS) if (pattern.test(text)) hits.push(label);
  return hits;
}

export interface TaintSource {
  tool: string;
  tool_use_id: string;
  chat_id: string;
  doc: string | null;
  hidden: boolean;
}

export async function recordTaint(ids: ExtractedIdentifier[], source: TaintSource): Promise<number> {
  const now = new Date();
  let recorded = 0;
  for (const id of ids) {
    const _id = `${id.kind}:${id.value}`;
    const res = await col.taint().updateOne(
      { _id, "sources.tool_use_id": { $ne: source.tool_use_id } },
      {
        $setOnInsert: { kind: id.kind, value: id.value, first_seen: now },
        $push: { sources: { ...source, snippet: id.snippet, seen_at: now } },
      },
      { upsert: false },
    );
    if (res.matchedCount === 0) {
      // Either a brand-new value or this tool call was already recorded.
      const existing = await col.taint().findOne({ _id });
      if (!existing) {
        await col.taint().insertOne({
          _id,
          kind: id.kind,
          value: id.value,
          first_seen: now,
          sources: [{ ...source, snippet: id.snippet, seen_at: now }],
        });
        recorded++;
      }
    } else {
      recorded++;
    }
  }
  return recorded;
}

export async function findTaint(kind: TaintRecord["kind"], value: string): Promise<TaintRecord | null> {
  return col.taint().findOne({ _id: `${kind}:${value}` });
}
