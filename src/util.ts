import { createHash } from "node:crypto";

/** Deterministic JSON: object keys sorted, Dates as ISO strings, undefined dropped. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

function normalize(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v === undefined) continue;
      // ObjectId and other BSON values serialize through toString/toHexString.
      if (v && typeof v === "object" && "toHexString" in (v as object)) {
        out[key] = (v as { toHexString(): string }).toHexString();
      } else {
        out[key] = normalize(v);
      }
    }
    return out;
  }
  return value;
}

export function sha256Hex(input: string | Buffer | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function formatCents(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.round(cents));
  return `${sign}$${(abs / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Parses "$9,860.00", "9860", 9860.5 into integer cents. Returns NaN when unparseable. */
export function toCents(value: unknown): number {
  if (typeof value === "number") return Math.round(value * 100);
  if (typeof value === "string") {
    const cleaned = value.replace(/[^0-9.\-]/g, "");
    if (!cleaned) return NaN;
    return Math.round(Number(cleaned) * 100);
  }
  return NaN;
}

export function digitsOnly(value: string): string {
  return value.replace(/\D/g, "");
}

export function maskAccount(account: string): string {
  const d = digitsOnly(account);
  return d.length <= 4 ? d : `••••${d.slice(-4)}`;
}

/** "billing@Acme-Industrial.co" -> "acme-industrial.co" */
export function emailDomain(email: string): string {
  const at = email.lastIndexOf("@");
  return (at >= 0 ? email.slice(at + 1) : email).trim().toLowerCase();
}

/** Registrable-name "root" used to catch look-alike domains: "acme-industrial.co" -> "acmeindustrial". */
export function domainRoot(domain: string): string {
  const host = domain.toLowerCase().replace(/^www\./, "");
  const labels = host.split(".");
  // Drop the TLD (and a second-level like co.uk) so acmeindustrial.com and acme-industrial.co collide.
  const core = labels.length > 2 && labels[labels.length - 2].length <= 3 ? labels.slice(0, -2) : labels.slice(0, -1);
  return (core.join("") || host).replace(/[^a-z0-9]/g, "").replace(/0/g, "o").replace(/1/g, "l");
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Simple async mutex so ledger appends are strictly ordered within this process. */
export class Mutex {
  private tail: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn, fn);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
