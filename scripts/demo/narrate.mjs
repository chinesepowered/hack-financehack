/**
 * Generates the demo narration, one audio file per segment, from narration.json.
 *   node scripts/demo/narrate.mjs [--force] [--voice <id>] [--model <id>]
 * Needs ELEVENLABS_API_KEY in .env. Prints each segment's duration.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
dotenv.config({ path: join(root, ".env"), quiet: true });

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const force = args.includes("--force");
const voice = opt("--voice", "cgSgspJ2msm6clMCkdW9"); // young, bright, warm American female
const model = opt("--model", "eleven_multilingual_v2");
const out = join(root, "recordings", "audio");
mkdirSync(out, { recursive: true });

const segments = JSON.parse(readFileSync(join(here, "narration.json"), "utf8"));
for (const seg of segments) {
  const file = join(out, `${seg.id}.mp3`);
  if (!existsSync(file) || force) {
    const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voice}?output_format=mp3_44100_192`, {
      method: "POST",
      headers: { "xi-api-key": process.env.ELEVENLABS_API_KEY, "Content-Type": "application/json", Accept: "audio/mpeg" },
      body: JSON.stringify({
        text: seg.text,
        model_id: model,
        voice_settings: { stability: 0.5, similarity_boost: 0.8, style: 0.2, use_speaker_boost: true, speed: seg.speed ?? 1.0 },
      }),
    });
    if (!res.ok) throw new Error(`${seg.id}: ${res.status} ${(await res.text()).slice(0, 300)}`);
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  const dur = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file]).toString().trim();
  console.log(`${seg.id}\t${Number(dur).toFixed(2)}s\t${seg.text.split(" ").length} words`);
}
