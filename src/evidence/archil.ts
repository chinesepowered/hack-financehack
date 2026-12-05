import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as archil from "disk";
import { config } from "../config.js";
import { sha256Hex } from "../util.js";

/**
 * Evidence locker on an Archil disk.
 *
 *  - Every email and invoice PDF is stored as evidence, with its SHA-256 kept in MongoDB.
 *  - Untrusted PDFs are parsed inside a disposable Archil microVM (serverless exec),
 *    next to the data, so the CapyAP server never runs a parser on attacker files.
 *  - Auditors get expiring share links to the exact bytes the agent saw.
 */

const here = dirname(fileURLToPath(import.meta.url));
const INSPECTOR_PATH = join(here, "pdf_inspect.py");
const INSPECTOR_KEY = "tools/pdf_inspect.py";

type ArchilDisk = Awaited<ReturnType<typeof archil.getDisk>>;
let diskPromise: Promise<ArchilDisk> | null = null;
let inspectorUploaded = false;

export function archilEnabled(): boolean {
  return Boolean(config.archil.apiKey);
}

export async function evidenceDisk(): Promise<ArchilDisk> {
  if (!archilEnabled()) throw new Error("ARCHIL_API_KEY is not set");
  if (!diskPromise) {
    diskPromise = (async () => {
      archil.configure({ apiKey: config.archil.apiKey, region: config.archil.region });
      const disks = await archil.listDisks();
      const found = disks.find((d: { name?: string }) => d.name === config.archil.diskName) as { id: string } | undefined;
      if (found) return archil.getDisk(found.id);
      const created = await archil.createDisk({ name: config.archil.diskName });
      return created.disk as ArchilDisk;
    })();
    diskPromise.catch(() => {
      diskPromise = null;
    });
  }
  return diskPromise;
}

export async function diskInfo(): Promise<{ id: string; name: string; region: string } | null> {
  if (!archilEnabled()) return null;
  const disk = (await evidenceDisk()) as unknown as { id?: string; diskId?: string };
  return { id: disk.id ?? disk.diskId ?? "unknown", name: config.archil.diskName, region: config.archil.region };
}

export async function putEvidence(key: string, body: string | Buffer, contentType: string): Promise<string> {
  const bytes = typeof body === "string" ? Buffer.from(body) : body;
  const sha = sha256Hex(bytes);
  if (archilEnabled()) {
    const disk = await evidenceDisk();
    await disk.putObject(key, bytes, contentType);
  }
  return sha;
}

export async function shareEvidence(key: string, expiresInSeconds = 7 * 24 * 3600): Promise<string | null> {
  if (!archilEnabled()) return null;
  const disk = await evidenceDisk();
  const link = await disk.share(key, { expiresIn: expiresInSeconds });
  return link.url;
}

export interface PdfInspection {
  text: string;
  visible_text: string;
  hidden_text: string;
  hidden_runs: number;
  runs: number;
  inspector: string;
  ran_in: string; // where the untrusted parse happened
  exec_ms?: number;
}

const run = promisify(execFile);

/** Parses an untrusted PDF that is already on the evidence disk, inside an Archil microVM. */
export async function inspectPdf(pdfKey: string, localBytes: Buffer): Promise<PdfInspection> {
  if (archilEnabled()) {
    const disk = await evidenceDisk();
    if (!inspectorUploaded) {
      await disk.putObject(INSPECTOR_KEY, readFileSync(INSPECTOR_PATH), "text/x-python");
      inspectorUploaded = true;
    }
    const outKey = pdfKey.replace(/\.pdf$/i, ".inspection.json");
    const cmd = `python3 -I ${INSPECTOR_KEY} '${pdfKey}' > '${outKey}' && cat '${outKey}'`;
    const res = (await disk.exec(cmd)) as { exitCode: number; stdout: string; stderr: string; timing?: { totalMs?: number } };
    if (res.exitCode !== 0) throw new Error(`Archil exec failed (${res.exitCode}): ${res.stderr.slice(0, 300)}`);
    const parsed = JSON.parse(res.stdout) as PdfInspection;
    return { ...parsed, ran_in: `Archil microVM (serverless exec on ${config.archil.diskName})`, exec_ms: res.timing?.totalMs };
  }
  // Fallback for machines without an Archil key: same inspector, isolated Python process.
  const dir = mkdtempSync(join(tmpdir(), "capyap-pdf-"));
  try {
    const file = join(dir, "invoice.pdf");
    writeFileSync(file, localBytes);
    const { stdout } = await run("python3", ["-I", INSPECTOR_PATH, file], { timeout: 20_000 });
    return { ...(JSON.parse(stdout) as PdfInspection), ran_in: "local python sandbox (Archil not configured)" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Writes a case bundle (decision + provenance + hashes) for auditors and returns a share link. */
export async function writeCaseBundle(caseId: string, bundle: Record<string, unknown>): Promise<{ key: string; sha256: string; url: string | null }> {
  const key = `cases/${caseId}/bundle.json`;
  const sha256 = await putEvidence(key, JSON.stringify(bundle, null, 2), "application/json");
  const url = await shareEvidence(key).catch(() => null);
  return { key, sha256, url };
}
