/**
 * One-shot Coder setup for CapyAP (idempotent):
 *   1. create the first admin user (fresh deployments) and log in
 *   2. register the OpenAI-compatible LLM provider and default model for Coder Agents
 *   3. push the capyap-ap-desk workspace template and create the ap-desk workspace
 *
 * Usage: npm run coder:setup   (reads .env; needs the `coder` CLI on PATH or CODER_BIN)
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

dotenv.config({ quiet: true });
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const env = (k: string, fallback?: string) => process.env[k] ?? fallback ?? (() => { throw new Error(`Set ${k} in .env`); })();

const CODER_URL = env("CODER_URL", "http://127.0.0.1:3000");
const CODER_BIN = env("CODER_BIN", "coder");
const email = env("CODER_ADMIN_EMAIL", "admin@capyap.dev");
const password = env("CODER_ADMIN_PASSWORD");

async function api<T>(path: string, init: RequestInit = {}, token?: string): Promise<T> {
  const res = await fetch(`${CODER_URL}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...(token ? { "Coder-Session-Token": token } : {}), ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

// 1. First user + login
const firstUser = await api<{ message?: string }>("/api/v2/users/first").catch(() => ({}) as { message?: string });
if (!("message" in firstUser) || !String(firstUser.message).toLowerCase().includes("exists")) {
  await api("/api/v2/users/first", { method: "POST", body: JSON.stringify({ email, username: "capy", name: "Capy Admin", password, trial: false }) }).catch(() => undefined);
}
const { session_token: token } = await api<{ session_token: string }>("/api/v2/users/login", { method: "POST", body: JSON.stringify({ email, password }) });
const user = await api<{ organization_ids: string[] }>("/api/v2/users/me", {}, token);
const org = user.organization_ids[0];
console.log(`[coder] logged in as ${email} (org ${org})`);
if (!readFileSync(join(root, ".env"), "utf8").includes("CODER_SESSION_TOKEN=")) appendFileSync(join(root, ".env"), `\nCODER_SESSION_TOKEN=${token}\n`);

// 2. LLM provider + model for Coder Agents
const providers = await api<Array<{ id: string; name: string }>>("/api/v2/ai/providers", {}, token);
let provider = providers.find((p) => p.name === "capyap-llm");
if (!provider) {
  provider = await api<{ id: string; name: string }>(
    "/api/v2/ai/providers",
    {
      method: "POST",
      body: JSON.stringify({ type: "openai-compat", name: "capyap-llm", display_name: "CapyAP LLM", base_url: env("LLM_BASE_URL"), api_keys: [env("LLM_API_KEY")], enabled: true }),
    },
    token,
  );
}
const models = await api<Array<{ model: string }> | { models?: Array<{ model: string }> }>(`/api/v2/organizations/${org}/chats/models`, {}, token);
const modelList = Array.isArray(models) ? models : (models.models ?? []);
if (!modelList.some((m) => m.model === env("LLM_MODEL"))) {
  await api(
    `/api/v2/organizations/${org}/chats/models`,
    {
      method: "POST",
      body: JSON.stringify({ ai_provider_id: provider.id, model: env("LLM_MODEL"), display_name: env("LLM_MODEL"), context_limit: 131072, enabled: true, is_default: true, model_config: { max_output_tokens: 8192, temperature: 0.2 } }),
    },
    token,
  );
}
console.log(`[coder] Coder Agents model: ${env("LLM_MODEL")} via ${env("LLM_BASE_URL")}`);

// 3. Template + workspace
const cli = (args: string[], input?: string) =>
  execFileSync(CODER_BIN, args, { cwd: root, env: { ...process.env, CODER_URL, CODER_SESSION_TOKEN: token }, input, stdio: ["pipe", "inherit", "inherit"] });
const hostNetwork = env("CODER_WORKSPACE_HOST_NETWORK", process.platform === "linux" ? "true" : "false");
const mcpUrl = env("CAPYAP_MCP_URL_FROM_WORKSPACE", hostNetwork === "true" ? "http://127.0.0.1:4100/mcp" : "http://host.docker.internal:4100/mcp");
cli([
  "templates", "push", "capyap-ap-desk", "-d", "coder/template",
  "--variable", `capyap_mcp_token=${env("CAPYAP_MCP_TOKEN")}`,
  "--variable", `capyap_mcp_url=${mcpUrl}`,
  "--variable", `host_network=${hostNetwork}`,
  "--yes",
]);
cli(["templates", "edit", "capyap-ap-desk", "--display-name", "CapyAP AP Desk", "--description", "AP desk with CapyAP payment tools (policy-checked). Use for paying vendor invoices.", "--icon", "/emojis/1f9ab.png", "--yes"]);
const workspaces = await api<{ workspaces: Array<{ name: string }> }>("/api/v2/workspaces?q=name:ap-desk", {}, token);
if (!workspaces.workspaces.some((w) => w.name === "ap-desk")) cli(["create", "ap-desk", "--template", "capyap-ap-desk", "--yes"]);
else cli(["update", "ap-desk"], "yes\n");
console.log("[coder] workspace ap-desk is ready. Open Coder > Agents and ask Capy to run today's pay run.");
