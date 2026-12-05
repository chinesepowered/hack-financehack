import { config } from "./config.js";

/** Minimal client for the Coder Agents Chats API. */

const headers = () => ({ "Coder-Session-Token": config.coder.sessionToken, "Content-Type": "application/json" });

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${config.coder.url}${path}`, { ...init, headers: { ...headers(), ...(init.headers ?? {}) } });
  if (!res.ok) throw new Error(`Coder ${init.method ?? "GET"} ${path}: ${res.status} ${(await res.text()).slice(0, 300)}`);
  return (await res.json()) as T;
}

export interface Chat {
  id: string;
  status: string;
  title: string;
  last_error?: string | null;
}

export async function me(): Promise<{ id: string; organization_ids: string[] }> {
  return call("/api/v2/users/me");
}

export async function workspaceId(name: string): Promise<string> {
  const res = await call<{ workspaces: Array<{ id: string; name: string }> }>(`/api/v2/workspaces?q=${encodeURIComponent(`name:${name}`)}`);
  const ws = res.workspaces.find((w) => w.name === name);
  if (!ws) throw new Error(`No Coder workspace named ${name}. Run npm run coder:setup first.`);
  return ws.id;
}

export async function createChat(opts: { title: string; text: string; workspaceId: string; organizationId: string }): Promise<Chat> {
  return call<Chat>("/api/v2/chats", {
    method: "POST",
    body: JSON.stringify({
      organization_id: opts.organizationId,
      workspace_id: opts.workspaceId,
      client_type: "api",
      title: opts.title,
      content: [{ type: "text", text: opts.text }],
    }),
  });
}

export async function sendMessage(chatId: string, text: string): Promise<void> {
  await call(`/api/v2/chats/${chatId}/messages`, { method: "POST", body: JSON.stringify({ content: [{ type: "text", text }] }) });
}

export async function getChat(chatId: string): Promise<Chat> {
  return call<Chat>(`/api/v2/chats/${chatId}`);
}

/** Waits until the agent finishes its turn ("waiting" for the user) or errors. */
export async function waitForTurn(chatId: string, timeoutMs = 8 * 60_000): Promise<Chat> {
  const started = Date.now();
  // Give the turn a moment to start before treating "waiting" as finished.
  await new Promise((r) => setTimeout(r, 3000));
  for (;;) {
    const chat = await getChat(chatId);
    if (!["running", "pending"].includes(chat.status)) return chat;
    if (Date.now() - started > timeoutMs) return chat;
    await new Promise((r) => setTimeout(r, 2500));
  }
}
