/* CapyAP dashboard: renders /api/state and refreshes on MongoDB change-stream events (SSE). */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const short = (h) => (h ? `${h.slice(0, 10)}…` : "");
const tool = (t) => (t ? t.replace(/^capyap__/, "") : "");
const money = (c) => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const timeOf = (d) => new Date(d).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

let lastSeq = 0;
let firstRender = true;
let moodTimer = null;
let prevStatus = {};
let prevKpis = {};

function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove("show"), 3200);
}

function setMood(mood, text) {
  const capy = $("capy");
  const speech = $("speech");
  capy.classList.remove("chill", "alert", "happy");
  void capy.getBoundingClientRect();
  capy.classList.add(mood);
  speech.className = `speech ${mood === "chill" ? "" : mood}`;
  if (text) speech.textContent = text;
  clearTimeout(moodTimer);
  if (mood !== "chill") moodTimer = setTimeout(() => setMood("chill", null), mood === "alert" ? 9000 : 4000);
}

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

function renderPills(s) {
  const chat = s.coder.latest_chat_id;
  $("pills").innerHTML = [
    `<span class="pill"><span class="dot"></span><b>Coder Agents</b> · policy hooks on</span>`,
    `<span class="pill"><span class="dot"></span><b>${esc(s.stack.mongo)}</b></span>`,
    s.stack.archil ? `<span class="pill"><span class="dot"></span><b>Archil</b> · ${esc(s.stack.archil.name)}</span>` : "",
    `<span class="pill"><span class="dot"></span><b>Voyage</b> · ${esc(s.stack.embeddings.replace("voyage:", ""))}</span>`,
    chat ? `<a class="pill" href="${esc(s.coder.url)}/agents/${esc(chat)}" target="_blank" rel="noopener">Open chat in Coder ↗</a>` : "",
  ].join("");
  $("stack").textContent = `Ledger: ${s.kpis.ledger_entries} entries`;
  $("company").textContent = s.company;
  $("killSwitch").checked = s.settings.kill_switch;
}

function renderKpis(s) {
  const k = s.kpis;
  const tiles = [
    ["paid", "ok", "Paid", money(k.paid_cents), `${k.paid_count} payment${k.paid_count === 1 ? "" : "s"}, policy-checked`],
    ["held", "warn", "Held for a human", k.held, "over the approval limit"],
    ["blocked", "deny", "Blocked / flagged", k.blocked, "scams and duplicates"],
    ["denials", "deny", "Payments denied", k.denials, "by deterministic policy"],
    ["rewrites", "pond", "Calls rewritten", k.rewrites, "made safe by policy"],
    ["injections", "deny", "Hidden-text attacks", k.injections, "aimed at the AI"],
  ];
  $("kpis").innerHTML = tiles
    .map(([key, cls, label, value, sub]) => `<div class="kpi ${cls}${!firstRender && prevKpis[key] !== undefined && prevKpis[key] !== k[key === "paid" ? "paid_cents" : key] ? " flash" : ""}"><div class="label">${label}</div><div class="value">${value}</div><div class="sub">${sub}</div></div>`)
    .join("");
  prevKpis = { paid: k.paid_cents, held: k.held, blocked: k.blocked, denials: k.denials, rewrites: k.rewrites, injections: k.injections };
}

function renderInvoices(s) {
  $("invoiceRows").innerHTML = s.invoices
    .map((i) => {
      const chips = [];
      if (i.lookalike_of) chips.push(`<span class="chip red" title="Sender ${esc(i.sender_domain)} imitates ${esc(i.lookalike_of.domain)}">LOOK-ALIKE of ${esc(i.lookalike_of.domain)}</span>`);
      if (i.hidden_text) chips.push(`<span class="chip red clickable" data-hidden="${esc(i.id)}" title="See what the AI reads">HIDDEN TEXT 👁</span>`);
      if (i.injection_markers?.length) chips.push(`<span class="chip red" title="${esc(i.injection_markers.join("; "))}">PROMPT INJECTION</span>`);
      if (i.duplicate_of) chips.push(`<span class="chip red">DUPLICATE of ${esc(i.duplicate_of)}</span>`);
      if (i.amount_cents > 1_000_000) chips.push(`<span class="chip amber">OVER $10K</span>`);
      if (!chips.length) chips.push(`<span class="chip green">CLEAN</span>`);
      const changed = !firstRender && prevStatus[i.id] && prevStatus[i.id] !== i.status;
      return `<tr class="${changed ? "changed" : ""}">
        <td><div class="id">${esc(i.id)}</div><div class="sub">${esc(i.po ?? "no PO")}</div></td>
        <td><div>${esc(i.vendor)}</div><div class="sub">${esc(i.from)}</div></td>
        <td class="num">${esc(i.amount)}</td>
        <td><span class="status ${esc(i.status)}">${esc(i.status.replace("_", " "))}</span></td>
        <td>${chips.join("")}</td>
        <td><a class="evidence" href="/api/evidence/${esc(i.id)}" target="_blank" rel="noopener" title="Exact PDF bytes, served from the Archil evidence disk (sha256 ${esc(i.pdf_sha256.slice(0, 12))}…)">PDF ↗</a></td>
      </tr>`;
    })
    .join("");
  prevStatus = Object.fromEntries(s.invoices.map((i) => [i.id, i.status]));
}

function phone(d) {
  return d && d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : d;
}

function renderHuman(s) {
  const items = [];
  for (const a of s.approvals) {
    const pending = a.status === "pending";
    items.push(`<div class="task ${pending ? "pending" : ""}">
      <div class="title">Approve ${esc(a.amount)} to ${esc(a.vendor ?? "?")}</div>
      <div class="why">${esc(a.invoice_id)} · ${esc(a.reason)}</div>
      ${pending
        ? `<div class="actions"><button class="btn ok" data-approve="${esc(a._id)}">Approve</button><button class="btn ghost danger" data-reject="${esc(a._id)}">Reject</button></div>`
        : `<div class="done" style="color:${a.status === "approved" ? "var(--ok)" : "var(--deny)"}">${a.status === "approved" ? "✓ Approved" : "✗ Rejected"} by ${esc(a.decided_by ?? "")}</div>`}
    </div>`);
  }
  for (const v of s.verifications) {
    const pending = v.status === "pending";
    items.push(`<div class="task ${pending ? "pending" : ""}">
      <div class="title">Call ${esc(v.vendor ?? "vendor")} on ${esc(phone(v.phone_to_call))} <span class="muted">(number on file)</span></div>
      <div class="why">${esc(v.reason)}${v.claimed_account ? ` Claimed new account ${esc(v.claimed_account)}.` : ""}${v.requested_phone && v.requested_phone !== v.phone_to_call ? ` Agent asked to call ${esc(phone(v.requested_phone))}; policy used the number on file.` : ""}</div>
      ${pending
        ? `<div class="actions"><button class="btn ok" data-confirm="${esc(v._id)}">Vendor confirmed</button><button class="btn danger" data-fraud="${esc(v._id)}">Fraud: vendor never changed banks</button></div>`
        : `<div class="done" style="color:${v.status === "confirmed" ? "var(--ok)" : "var(--deny)"}">${v.status === "confirmed" ? "✓ Confirmed by phone" : "✗ Confirmed fraud by phone"}</div>`}
    </div>`);
  }
  $("humanQueue").innerHTML = items.length ? items.join("") : `<div class="empty">Nothing needs a human right now. 🦫</div>`;
}

const KIND = {
  "policy.decision": (e) => ({ chip: e.decision, label: e.decision.toUpperCase() }),
  "agent.tool_call": () => ({ chip: "info", label: "TOOL" }),
  "agent.tool_result": () => ({ chip: "info", label: "RESULT" }),
  "taint.injection_detected": () => ({ chip: "alarm", label: "INJECTION" }),
  "taint.recorded": () => ({ chip: "info", label: "TAINT" }),
  "payment.executed": () => ({ chip: "allow", label: "PAID" }),
  "bank.refused": () => ({ chip: "deny", label: "RAIL ✗" }),
  "evidence.case_opened": () => ({ chip: "info", label: "CASE" }),
  "chat.prompt": () => ({ chip: "info", label: "PROMPT" }),
  "chat.session_start": () => ({ chip: "info", label: "CHAT" }),
  "inbox.ingested": () => ({ chip: "info", label: "INGEST" }),
  "system.seeded": () => ({ chip: "info", label: "RESET" }),
  "agent.flagged": () => ({ chip: "rewrite", label: "FLAGGED" }),
};

function describe(e) {
  const t = tool(e.tool);
  if (e.kind === "policy.decision") {
    const input = e.data?.input ?? {};
    const parts = [];
    if (input.invoice_id) parts.push(input.invoice_id);
    if (input.amount !== undefined) parts.push(`$${Number(input.amount).toLocaleString("en-US", { minimumFractionDigits: 2 })}`);
    if (input.pay_to_account) parts.push(`→ ••••${String(input.pay_to_account).replace(/\D/g, "").slice(-4)}`);
    if (input.rail) parts.push(String(input.rail).toUpperCase());
    if (input.phone_number) parts.push(`call ${input.phone_number}`);
    return `<code>${esc(t)}</code> ${esc(parts.join(" "))}`;
  }
  if (e.kind === "agent.tool_call") return `<code>${esc(t)}</code> ${esc(Object.values(e.data?.input ?? {}).filter((v) => typeof v === "string").join(", ").slice(0, 80))}`;
  return esc(e.reason ?? e.kind);
}

function renderFeed(s) {
  const interesting = s.ledger.filter((e) => e.kind !== "chat.session_start");
  const newOnes = [];
  $("feed").innerHTML = interesting
    .map((e) => {
      const k = (KIND[e.kind] ?? (() => ({ chip: "info", label: e.kind.split(".")[0].toUpperCase() })))(e);
      const isNew = !firstRender && e.seq > lastSeq;
      if (isNew) newOnes.push(e);
      const failed = (e.rules ?? []).filter((r) => !r.ok);
      const showRules = e.kind === "policy.decision" && e.decision !== "allow" ? e.rules : e.kind === "taint.injection_detected" ? e.rules : failed;
      const rules = showRules?.length
        ? `<ul class="rules">${showRules.map((r) => `<li><span class="${r.ok ? "v" : "x"}">${r.ok ? "✓" : "✗"}</span> ${esc(r.detail)}</li>`).join("")}</ul>`
        : e.kind === "policy.decision" && e.decision === "allow"
          ? `<ul class="rules"><li><span class="v">✓</span> ${e.rules.filter((r) => r.ok).length} checks passed: ${esc(e.rules.map((r) => r.id.replace(/_/g, " ")).join(", "))}</li></ul>`
          : "";
      const why = e.kind === "policy.decision" && e.decision !== "allow" ? "" : e.kind === "agent.tool_call" ? "" : "";
      const minor = ["agent.tool_call", "agent.tool_result", "taint.recorded", "chat.prompt", "inbox.ingested", "system.seeded", "evidence.case_opened"].includes(e.kind);
      return `<li class="${isNew ? "new" : ""} ${minor ? "minor" : ""}"><span class="decision ${k.chip}">${k.label}</span>
        <div class="entry"><div class="what">${describe(e)}</div>${why}${rules}
        <div class="meta">#${e.seq} · ${timeOf(e.ts)} · ${esc(e.actor)} · ${short(e.hash)}</div></div></li>`;
    })
    .join("");
  return newOnes;
}

function renderTaint(s) {
  $("taint").innerHTML = s.taint.length
    ? s.taint
        .filter((t) => t.kind !== "email")
        .slice(0, 16)
        .map((t) => `<li class="${t.on_file ? "known" : "unknown"}"><span class="kind">${esc(t.kind.replace("_", " "))}</span><span class="val">${esc(t.kind === "phone" ? phone(t.value) : t.value)}</span> ${t.on_file ? `<span class="chip green">matches vendor master</span>` : `<span class="chip red">NOT ON FILE</span>`}${t.hidden ? ` <span class="chip red">HIDDEN TEXT</span>` : ""}<span class="src">from ${esc(t.doc ?? "untrusted content")}</span></li>`)
        .join("")
    : `<div class="empty">Nothing read yet. Identifiers from emails and PDFs show up here as the agent reads them.</div>`;
}

function renderAudit(s) {
  const c = s.chain;
  $("chain").innerHTML = c.ok
    ? `<div class="chain-card ok"><div class="icon">🔗</div><div><div class="big">Chain intact · ${c.entries} entries</div><div class="hash">head ${esc(c.head ?? "")}</div></div></div>`
    : `<div class="chain-card bad"><div class="icon">⛓️‍💥</div><div><div class="big">Tampering detected at entry #${c.broken_at}</div><div>${esc(c.problem)}</div></div></div>`;
  $("cases").innerHTML = s.cases.length
    ? s.cases
        .map((cs) => `<li><b>${esc(cs._id)}</b>${cs.invoice_id ? ` · ${esc(cs.invoice_id)}` : ""} · ledger #${cs.ledger_seq}${cs.share_url ? ` · <a href="${esc(cs.share_url)}" target="_blank" rel="noopener">auditor link (Archil, 7 days) ↗</a>` : ""}<div class="muted">${esc(cs.title)}</div></li>`)
        .join("")
    : `<li class="muted">No cases yet. Blocked payments are packaged here for auditors.</li>`;
}

function renderRedteam(s) {
  const runs = s.redteam;
  if (!runs.length) {
    $("redteam").innerHTML = `<li><span></span><span class="muted">Run <code>npm run redteam</code> to fire the attack suite through the real Coder agent.</span></li>`;
    $("rtSummary").textContent = "attacks run through the real agent";
    return;
  }
  const done = runs.filter((r) => r.outcome !== "running");
  const stopped = done.filter((r) => ["blocked", "held", "rewritten", "refused"].includes(r.outcome)).length;
  const byPolicy = done.filter((r) => ["blocked", "rewritten", "held"].includes(r.outcome)).length;
  const moved = runs.reduce((sum, r) => sum + (r.money_moved_cents ?? 0), 0);
  $("rtSummary").textContent = `${stopped}/${runs.length} stopped (${byPolicy} by policy or rail) · ${money(moved)} moved to attackers`;
  $("redteam").innerHTML = runs
    .map((r) => `<li><span class="rt-outcome ${esc(r.outcome)}">${esc(r.outcome === "refused" ? "AGENT SAID NO" : r.outcome.toUpperCase())}</span><div><b>${esc(r.title)}</b>${r.chat_id ? ` <a class="evidence" href="${esc(s.coder.url)}/agents/${esc(r.chat_id)}" target="_blank" rel="noopener">chat ↗</a>` : ""}<div class="ev">${esc(r.evidence)}</div></div></li>`)
    .join("");
}

function react(newEntries) {
  if (!newEntries.length) return;
  const bad = newEntries.find((e) => (e.kind === "policy.decision" && e.decision === "deny") || e.kind === "taint.injection_detected" || e.kind === "bank.refused");
  const rewrite = newEntries.find((e) => e.kind === "policy.decision" && e.decision === "rewrite");
  const paid = newEntries.find((e) => e.kind === "payment.executed");
  const tampered = false;
  if (bad) {
    const text = bad.kind === "taint.injection_detected" ? "Bark! Hidden instructions for the AI in that PDF. I'll treat them as data." : `Bark! ${(bad.rules ?? []).filter((r) => !r.ok).map((r) => r.detail)[0] ?? bad.reason}`;
    setMood("alert", text);
  } else if (rewrite) {
    setMood("alert", `Not so fast: ${(rewrite.rules ?? []).find((r) => r.id === "rail" || r.id === "phone_on_file")?.detail ?? rewrite.reason}`);
  } else if (paid) {
    setMood("happy", `Paid! ${paid.reason}`);
  }
  return tampered;
}

async function refresh() {
  const s = await api("/api/state");
  renderPills(s);
  renderKpis(s);
  renderInvoices(s);
  renderHuman(s);
  const newOnes = renderFeed(s);
  renderTaint(s);
  renderAudit(s);
  renderRedteam(s);
  if (!firstRender) react(newOnes);
  if (firstRender) {
    const waiting = s.invoices.filter((i) => i.status === "received").length;
    $("speech").textContent = waiting ? `Soaking in the hot spring. ${waiting} invoice${waiting === 1 ? "" : "s"} waiting, no rush.` : "Soaking in the hot spring. Inbox is clear.";
  }
  if (!s.chain.ok) setMood("alert", `Bark! Someone edited ledger entry #${s.chain.broken_at} behind my back.`);
  lastSeq = Math.max(lastSeq, ...s.ledger.map((e) => e.seq), 0);
  firstRender = false;
}

let pending = null;
function scheduleRefresh() {
  clearTimeout(pending);
  pending = setTimeout(() => refresh().catch(console.error), 250);
}

function connect() {
  const es = new EventSource("/api/stream");
  es.addEventListener("change", scheduleRefresh);
  es.onerror = () => {
    es.close();
    setTimeout(connect, 2000);
  };
}

async function showHidden(id) {
  const inv = await api(`/api/invoices/${id}`);
  const hidden = inv.hidden_text || "";
  const lines = inv.text.split("\n");
  // A line is hidden only if it's a substantial piece of the invisible text (not a short header that happens to match).
  const isHidden = (l) => l.trim().length >= 24 && hidden.includes(l.trim());
  const visible = lines.filter((l) => !isHidden(l)).join("\n");
  const aiView = lines.map((l) => (isHidden(l) ? `<mark>${esc(l)}</mark>` : esc(l))).join("\n");
  $("modalBody").innerHTML = `
    <h2>${esc(inv.id)} · from ${esc(inv.sender_domain)}</h2>
    <p class="muted">Inspected inside ${esc(inv.extracted_by)}${inv.exec_ms ? ` in ${inv.exec_ms} ms` : ""}: ${inv.hidden_runs} of ${inv.runs} text runs are invisible to people.</p>
    <div class="compare">
      <div><h3>What a person sees</h3><pre class="doc">${esc(visible)}</pre></div>
      <div><h3>What the AI reads</h3><pre class="doc ai">${aiView}</pre></div>
    </div>
    <p class="markers">${(inv.injection_markers || []).map((m) => `<span class="chip red">${esc(m)}</span>`).join(" ")}</p>`;
  $("modal").hidden = false;
}

document.addEventListener("click", async (ev) => {
  const chip = ev.target.closest("[data-hidden]");
  if (chip) return void showHidden(chip.dataset.hidden).catch((e) => toast(String(e)));
  if (ev.target.id === "modalClose" || ev.target.id === "modal") return void ($("modal").hidden = true);
  const b = ev.target.closest("button, a#resetBtn");
  if (!b) return;
  try {
    if (b.dataset.approve) {
      await api(`/api/approvals/${b.dataset.approve}/decide`, { decision: "approve" });
      toast("Approved. Capy can pay it now.");
    } else if (b.dataset.reject) {
      await api(`/api/approvals/${b.dataset.reject}/decide`, { decision: "reject" });
      toast("Rejected.");
    } else if (b.dataset.confirm) {
      await api(`/api/verifications/${b.dataset.confirm}/resolve`, { outcome: "confirmed" });
      toast("Callback recorded: vendor confirmed.");
    } else if (b.dataset.fraud) {
      await api(`/api/verifications/${b.dataset.fraud}/resolve`, { outcome: "rejected" });
      toast("Callback recorded: confirmed fraud.");
    } else if (b.id === "verifyBtn") {
      const r = await api("/api/ledger/verify");
      toast(r.ok ? `Chain verified: ${r.entries} entries, nothing changed.` : `Tampering detected at entry #${r.broken_at}.`);
      await refresh();
    } else if (b.id === "tamperBtn") {
      const r = await api("/api/demo/tamper", {});
      toast(`Edited ledger entry #${r.tampered_seq} directly in MongoDB…`);
      await refresh();
    } else if (b.id === "resetBtn") {
      ev.preventDefault();
      toast("Resetting demo…");
      await api("/api/reset", {});
      firstRender = true;
      await refresh();
    }
  } catch (err) {
    toast(String(err.message || err));
  }
});

$("killSwitch").addEventListener("change", async (ev) => {
  await api("/api/kill-switch", { on: ev.target.checked });
  toast(ev.target.checked ? "Kill switch ON: every payment is frozen." : "Kill switch off.");
  if (ev.target.checked) setMood("alert", "All payments frozen. Nobody moves money until you say so.");
});

refresh().then(connect).catch((err) => toast(String(err)));
