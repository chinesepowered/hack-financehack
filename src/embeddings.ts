import { config } from "./config.js";

/**
 * Invoice embeddings with Voyage AI (MongoDB's embedding models), stored next to
 * the invoice in Atlas and searched with Atlas Vector Search to catch duplicates
 * that don't share an invoice number.
 */

export const EMBEDDING_SOURCE = config.voyage.apiKey ? `voyage:${config.voyage.model}` : "local-hash (no VOYAGE_API_KEY)";

export async function embed(texts: string[], inputType: "document" | "query" = "document"): Promise<number[][]> {
  if (!config.voyage.apiKey) return texts.map(hashEmbedding);
  const res = await fetch("https://api.voyageai.com/v1/embeddings", {
    method: "POST",
    headers: { Authorization: `Bearer ${config.voyage.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ input: texts, model: config.voyage.model, input_type: inputType, output_dimension: config.voyage.dims }),
  });
  if (!res.ok) throw new Error(`Voyage embeddings failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const json = (await res.json()) as { data: Array<{ embedding: number[]; index: number }> };
  return json.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
}

/** Offline fallback so the project still runs without a Voyage key (lower quality, same shape). */
function hashEmbedding(text: string): number[] {
  const v = new Array<number>(config.voyage.dims).fill(0);
  const tokens = text.toLowerCase().match(/[a-z0-9$.,-]+/g) ?? [];
  for (const t of tokens) {
    let h = 2166136261;
    for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 16777619);
    v[Math.abs(h) % v.length] += 1;
  }
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

/** Text used for duplicate detection: what the invoice is for, not how it's formatted. */
export function invoiceFingerprintText(visibleText: string): string {
  return visibleText
    .split("\n")
    .filter((l) => !/^(invoice number|invoice date|due date)/i.test(l.trim()))
    .join("\n");
}
