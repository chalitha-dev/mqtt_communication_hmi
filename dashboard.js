// HMI Bridge Inspector: front-end logic (plain JavaScript, no frameworks).
// SAFETY RULE: data from the network is only ever put on the page with
// textContent (via the h() helper). innerHTML is never used.
"use strict";

// ================= Tiny DOM helpers =================

// h("div", { class: "x", onclick: fn }, "text", childNode, [more children])
function h(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "class") node.className = value;
    else if (key === "value") node.value = value;
    else if (key === "checked" || key === "disabled") node[key] = Boolean(value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  append(node, children);
  return node;
}

function append(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

const $ = (id) => document.getElementById(id);

function chevron() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("class", "chev");
  const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
  p.setAttribute("d", "M17.4 6.2 10 13.6 2.6 6.2 1.2 7.6 10 16.4l8.8-8.8z");
  p.setAttribute("fill", "currentColor");
  svg.append(p);
  return svg;
}

// ================= Formatting =================

const pad = (n, w = 2) => String(n).padStart(w, "0");

// "14:03:07.123" in local time
function clock(iso) {
  const d = new Date(iso);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function fullTime(iso) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock(iso)}`;
}

function ago(iso) {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

function addr(sender) {
  if (!sender || !sender.ip) return "—";
  return sender.port ? `${sender.ip}:${sender.port}` : sender.ip;
}

function tryParse(text) {
  try { return { ok: true, value: JSON.parse(text) }; } catch { return { ok: false }; }
}

// Builds a syntax-highlighted JSON block. Every token is added as text.
const TOKEN = /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g;
function highlightInto(pre, jsonText) {
  let last = 0;
  for (const m of jsonText.matchAll(TOKEN)) {
    if (m.index > last) pre.append(document.createTextNode(jsonText.slice(last, m.index)));
    const t = m[0];
    let cls = "j-num";
    if (t[0] === '"') cls = m[2] ? "j-key" : "j-str";
    else if (t === "true" || t === "false") cls = "j-bool";
    else if (t === "null") cls = "j-null";
    pre.append(h("span", { class: cls }, t));
    last = m.index + t.length;
  }
  if (last < jsonText.length) pre.append(document.createTextNode(jsonText.slice(last)));
  return pre;
}

// Code block for a JS value (shown as JSON) or a text that may be JSON
function jsonBlock(value) {
  return highlightInto(h("pre", { class: "code" }), JSON.stringify(value, null, 2));
}
function textBlock(text) {
  const parsed = tryParse(text);
  if (parsed.ok && text.trim() !== "") return jsonBlock(parsed.value);
  return h("pre", { class: "code" }, text === "" ? "(empty)" : text);
}
function prettyText(text) {
  const parsed = tryParse(text);
  return parsed.ok ? JSON.stringify(parsed.value, null, 2) : text;
}

function truncNote(clipped) {
  if (!clipped || !clipped.truncated) return null;
  return h("div", { class: "notice" },
    `Truncated: showing the first ${clipped.text.length} of ${clipped.length} characters`);
}

// ================= Copy to clipboard =================
// navigator.clipboard only works on https or localhost, so fall back to the
// older execCommand method when the page is opened over plain http on the LAN.
function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  const area = h("textarea", { style: "position:fixed;left:-9999px;top:0" });
  area.value = text;
  document.body.append(area);
  area.select();
  try { document.execCommand("copy"); } finally { area.remove(); }
  return Promise.resolve();
}

function copyButton(label, getText) {
  const btn = h("button", { class: "btn small", type: "button" }, label);
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    copyText(getText()).then(
      () => { btn.textContent = "Copied ✓"; setTimeout(() => { btn.textContent = label; }, 1200); },
      () => { btn.textContent = "Copy failed"; setTimeout(() => { btn.textContent = label; }, 1500); }
    );
  });
  return btn;
}

// Quote for a POSIX shell: 'it'\''s'
const shq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

function curlFor(req) {
  const lines = [`curl -X ${req.method} ${shq(req.url)}`];
  for (const [k, v] of Object.entries(req.headers || {})) {
    // Let curl work these out itself
    if (/^(content-length|host|user-agent|accept-encoding|connection)$/i.test(k)) continue;
    lines.push(`  -H ${shq(`${k}: ${v}`)}`);
  }
  if (req.body !== undefined && req.body !== null && req.body !== "") lines.push(`  -d ${shq(req.body)}`);
  return lines.join(" \\\n");
}

function httpText(req) {
  const head = Object.entries(req.headers || {}).map(([k, v]) => `${k}: ${v}`).join("\n");
  return `${req.method} ${req.url}\n${head}\n\n${prettyText(req.body || "")}`;
}

// ================= State =================

const S = {
  config: null,
  stats: null,
  messages: new Map(),   // id -> record
  versions: new Map(),   // id -> change counter (to know when to redraw)
  clients: [],
  disconnects: [],
  events: [],
  built: false,
  sorted: []
};
const MAX_MESSAGES = 500;
const liveRenderers = [];    // functions that redraw live parts of the page

function upsertMessage(m) {
  S.messages.set(m.id, m);
  S.versions.set(m.id, (S.versions.get(m.id) || 0) + 1);
  if (S.messages.size > MAX_MESSAGES) {
    const ids = [...S.messages.keys()].sort((a, b) => a - b);
    for (const id of ids.slice(0, S.messages.size - MAX_MESSAGES)) {
      S.messages.delete(id);
      S.versions.delete(id);
    }
  }
}

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    S.sorted = [...S.messages.values()].sort((a, b) => b.id - a.id);
    renderTop();
    for (const fn of liveRenderers) fn();
    newMessageIds.clear();   // only flash a new row the first time it is drawn
  });
}

// ================= Live stream (/events) =================

function setLive(on) {
  $("liveDot").className = "dot " + (on ? "on" : "off");
  $("liveText").textContent = on ? "Live" : "Disconnected, retrying…";
}

function connect() {
  const stream = new EventSource("events");   // reconnects by itself if the bridge restarts
  stream.onopen = () => setLive(true);
  stream.onerror = () => setLive(false);
  stream.onmessage = (msg) => {
    const data = JSON.parse(msg.data);
    if (data.stats) {
      S.stats = data.stats;
      S.config = data.stats.config;
    }
    if (data.type === "snapshot") {
      S.messages.clear();
      S.versions.clear();
      for (const m of data.messages) upsertMessage(m);
      S.clients = data.clients;
      S.disconnects = data.disconnects;
      S.events = data.events;
      if (!S.built) buildPage();
    } else if (data.type === "message") {
      const isNew = !S.messages.has(data.message.id);
      upsertMessage(data.message);
      if (isNew) newMessageIds.add(data.message.id);
    } else if (data.type === "clients") {
      S.clients = data.clients;
      S.disconnects = data.disconnects;
    } else if (data.type === "log") {
      S.events.push(data.event);
      if (S.events.length > 200) S.events.shift();
    }
    scheduleRender();
  };
}
const newMessageIds = new Set();   // used to flash new rows once

// ================= Header, servers, stats =================

function renderTop() {
  const c = S.config, st = S.stats;
  if (!c || !st) return;
  $("topServer").textContent = `${c.serverAddress} · MQTT :${c.mqttPort} · HTTP :${c.dashboardPort}` +
    (st.bridgeConnected ? "" : " · bridge client NOT connected");
  $("authPill").textContent = c.authEnabled ? "login on" : "no login";
  $("authPill").className = "pill" + (c.authEnabled ? " green" : "");

  const box = (label, value) => h("div", {}, h("div", { class: "label" }, label), h("div", { class: "val" }, value));
  $("servers").replaceChildren(
    box("MQTT broker", `mqtt://${c.serverAddress}:${c.mqttPort}`),
    box("Dashboard", `http://${c.serverAddress}:${c.dashboardPort}`),
    box("Upstream API", c.apiUrl),
    box("Bridge client", `${c.bridgeClientId} (${st.bridgeConnected ? "connected" : "disconnected"})`)
  );

  const n = st.counts;
  const stat = (k, v, note, color) =>
    h("div", { class: "stat" }, h("div", { class: "k" }, k),
      h("div", { class: "v", style: color ? `color:${color}` : null }, v),
      note ? h("div", { class: "n" }, note) : null);
  const api = st.lastApi;
  $("stats").replaceChildren(
    stat("Messages", n.total, `${n.test} from tests`),
    stat("Saved", n.saved, "sent 1", "#2e9e6b"),
    stat("Failed", n.failed, "API error, sent 0", "#d32f2f"),
    stat("Rejected", n.rejected, "invalid, sent 0", "#c77700"),
    stat("Skipped", n.skipped, "no reply"),
    stat("Dry runs", n.dryRun, "tests only", "#9012fe"),
    stat("Clients", st.connectedClients, "connected now"),
    stat("Last API call", api.ok === null ? "—" : api.ok ? "OK" : "Error",
      api.at ? `${api.detail} · ${clock(api.at)}` : "No calls yet",
      api.ok === null ? null : api.ok ? "#2e9e6b" : "#d32f2f")
  );
}

// ================= Building blocks: tags, operations, tables =================

function tagSection(id, title, subtitle, content) {
  const sec = h("section", { class: "tag", id: "tag-" + id });
  const head = h("div", { class: "tag-head" }, h("h3", {}, title), h("small", {}, subtitle), chevron());
  head.addEventListener("click", () => sec.classList.toggle("closed"));
  sec.append(head, h("div", { class: "tag-body" }, content));
  return sec;
}

// A Swagger "operation" row. buildBody runs the first time it is opened.
function opblock({ method, cls, path, summary, host, buildBody }) {
  const block = h("div", { class: "opblock " + cls });
  const body = h("div", { class: "op-body" });
  let built = false;
  const head = h("div", { class: "op-head" },
    h("span", { class: "method " + cls }, method),
    h("span", { class: "path" }, path),
    h("span", { class: "desc" }, summary),
    host ? h("span", { class: "host" }, host) : null,
    chevron());
  head.addEventListener("click", () => {
    if (!built) { append(body, [buildBody()]); built = true; scheduleRender(); }
    block.classList.toggle("open");
  });
  block.append(head, body);
  return block;
}

function secHead(title, right) {
  return h("div", { class: "sec-head" }, h("h4", {}, title), right || null);
}

function table(headers, rows) {
  return h("table", {},
    h("thead", {}, h("tr", {}, headers.map((x) => h("th", {}, x)))),
    h("tbody", {}, rows.map((r) => h("tr", {}, r.map((cell) => h("td", {}, cell))))));
}

function kvTable(pairs) {
  return h("table", { class: "kv" }, h("tbody", {},
    pairs.filter(Boolean).map(([k, v]) => h("tr", {}, h("td", {}, k), h("td", {}, v)))));
}

function headersTable(headers) {
  const entries = Object.entries(headers || {});
  if (!entries.length) return h("div", { class: "muted" }, "(no headers)");
  return kvTable(entries.map(([k, v]) => [k, h("span", { class: "mono" }, v)]));
}

// Swagger's "Example Value | Schema" tabs
function exampleTabs(example, schema) {
  const area = h("div", {});
  const exBtn = h("button", { class: "active", type: "button" }, "Example Value");
  const scBtn = h("button", { type: "button" }, "Schema");
  const show = (which) => {
    exBtn.classList.toggle("active", which === "ex");
    scBtn.classList.toggle("active", which === "sc");
    area.replaceChildren(which === "ex" ? jsonBlock(example) : jsonBlock(schema));
  };
  exBtn.addEventListener("click", () => show("ex"));
  scBtn.addEventListener("click", () => show("sc"));
  show("ex");
  return h("div", {}, h("div", { class: "tabs" }, exBtn, scBtn), area);
}

function fieldRow(name, type, required, description, example) {
  return [
    h("div", { class: "name" }, name, required ? h("span", { class: "req" }, "* required") : null),
    h("span", { class: "type" }, type), required ? "yes" : "no", description, h("span", { class: "mono" }, example)
  ];
}

// ================= Message inspector =================

function statusBadge(res) {
  if (!res) return null;
  if (res.error) return h("span", { class: "badge err" }, res.code || "error");
  return h("span", { class: "badge s" + String(res.status)[0] }, res.status);
}

function outcomeBadge(outcome) {
  return h("span", { class: "badge " + outcome }, outcome);
}

function step(num, title, buttons, content) {
  return h("div", { class: "step" },
    h("div", { class: "step-head" }, h("span", { class: "step-num" }, num), h("h5", {}, title), buttons || null),
    h("div", { class: "step-body" }, content));
}

// The expanded view of one message: HMI → cleaned → API request → API response → result
function messageDetails(m) {
  const parts = [];

  // 1. Request from HMI
  const rawPretty = prettyText(m.raw.text);
  parts.push(step(1, "Request from HMI", [copyButton("Copy", () => m.raw.text)], [
    kvTable([
      ["Received", fullTime(m.time) + "  (" + m.time + ")"],
      ["Client ID", h("span", { class: "mono" }, m.sender.clientId)],
      ["IP address", h("span", { class: "mono" }, addr(m.sender))],
      ["Topic", h("span", { class: "mono" }, m.topic)],
      ["QoS / retain", `QoS ${m.qos} · retain ${m.retain ? "true" : "false"}`],
      ["Payload size", `${m.size} bytes`],
      m.test ? ["Source", m.dryRun ? "Dashboard test (dry run)" : "Dashboard test (real API call)"] : null
    ]),
    h("div", { class: "muted", style: "margin:8px 0 4px;font-size:12px" },
      rawPretty !== m.raw.text ? "Payload (pretty-printed JSON):" : "Payload (exactly as received):"),
    textBlock(m.raw.text),
    truncNote(m.raw)
  ]));

  // 2. Cleaned payload / rejection reason
  let cleanedContent;
  if (m.cleaned) {
    cleanedContent = [jsonBlock(m.cleaned),
      m.missing ? h("div", { class: "warn-box" }, "Rejected: missing " + m.missing.join(", ")) : null];
  } else if (m.parseError) {
    cleanedContent = h("div", { class: "warn-box" }, "Rejected: invalid JSON (" + m.parseError + ")");
  } else if (m.outcome === "processing") {
    cleanedContent = h("div", { class: "muted" }, "Processing…");
  } else {
    cleanedContent = h("div", { class: "info-box" }, "Not processed: " + (m.reason || "—"));
  }
  parts.push(h("div", { class: "arrow" }, "▼"));
  parts.push(step(2, "Cleaned payload", m.cleaned ? [copyButton("Copy", () => JSON.stringify(m.cleaned, null, 2))] : null, cleanedContent));

  // 3. API request
  let reqContent, reqButtons = null;
  if (m.apiRequest) {
    const r = m.apiRequest;
    reqButtons = [copyButton("Copy", () => httpText(r)), " ", copyButton("Copy as curl", () => curlFor(r))];
    reqContent = [
      h("div", { style: "margin-bottom:8px" },
        h("span", { class: "method post", style: "display:inline-block;min-width:60px;padding:3px 0;font-size:12px" }, r.method),
        " ", h("span", { class: "mono", style: "font-weight:700" }, r.url), " ",
        r.sent ? h("span", { class: "badge saved" }, "sent") : h("span", { class: "badge dry-run" }, "dry run: not sent")),
      !r.sent ? h("div", { class: "info-box" }, "Dry run: this is exactly what the bridge would send. Headers are the ones axios normally adds.") : null,
      h("div", { class: "muted", style: "font-size:12px;margin:6px 0 2px" }, "Headers"),
      headersTable(r.headers),
      h("div", { class: "muted", style: "font-size:12px;margin:8px 0 4px" }, "Body"),
      textBlock(r.body)
    ];
  } else {
    reqContent = h("div", { class: "muted" }, m.outcome === "processing" ? "…" : "No API request: " + (m.reason || "message not forwarded"));
  }
  parts.push(h("div", { class: "arrow" }, "▼"));
  parts.push(step(3, "API request", reqButtons, reqContent));

  // 4. API response
  let resContent, resButtons = null;
  const res = m.apiResponse;
  if (res && res.error) {
    resButtons = [copyButton("Copy", () => JSON.stringify(res, null, 2))];
    resContent = [
      kvTable([["Result", h("span", {}, statusBadge(res), " no response")], ["Error", res.error],
        ["Error code", res.code || "—"], ["Time taken", `${res.durationMs} ms`]])
    ];
  } else if (res) {
    resButtons = [copyButton("Copy", () => `HTTP ${res.status} ${res.statusText || ""}\n` +
      Object.entries(res.headers || {}).map(([k, v]) => `${k}: ${v}`).join("\n") + "\n\n" + res.body.text)];
    resContent = [
      kvTable([["Status", h("span", {}, statusBadge(res), " ", res.statusText || "")], ["Time taken", `${res.durationMs} ms`]]),
      h("div", { class: "muted", style: "font-size:12px;margin:6px 0 2px" }, "Response headers"),
      headersTable(res.headers),
      h("div", { class: "muted", style: "font-size:12px;margin:8px 0 4px" }, "Response body"),
      textBlock(res.body.text),
      truncNote(res.body)
    ];
  } else if (m.apiRequest && !m.apiRequest.sent) {
    resContent = h("div", { class: "info-box" }, "Not called (dry run).");
  } else if (m.apiRequest && m.outcome === "processing") {
    resContent = h("div", { class: "muted" }, "Waiting for the API…");
  } else {
    resContent = h("div", { class: "muted" }, "No API call.");
  }
  parts.push(h("div", { class: "arrow" }, "▼"));
  parts.push(step(4, "API response", resButtons, resContent));

  // 5. Result to HMI
  let resultContent, resultButtons = null;
  const out = m.resultToHmi;
  if (out) {
    resultButtons = [copyButton("Copy", () => out.payload)];
    resultContent = [
      kvTable([["Topic", h("span", { class: "mono" }, out.topic)], ["Value", String(out.value)],
        ["Published", out.published ? "yes" : "no"], ["Note", out.note]]),
      textBlock(out.payload)
    ];
  } else if (m.outcome === "processing") {
    resultContent = h("div", { class: "muted" }, "…");
  } else {
    resultContent = h("div", { class: "info-box" }, "No reply sent to the HMI (not a defect entry).");
  }
  parts.push(h("div", { class: "arrow" }, "▼"));
  parts.push(step(5, "Result to HMI", resultButtons, resultContent));

  parts.push(h("div", { class: "outcome-line" }, "Final outcome:", outcomeBadge(m.outcome),
    h("span", { style: "font-weight:400" }, m.reason || "")));
  return parts;
}

function serialOf(m) {
  if (m.cleaned && m.cleaned.serial_number !== null && m.cleaned.serial_number !== undefined) return String(m.cleaned.serial_number);
  return "";
}

// One collapsible row in a message list
function messageItem(m, expanded) {
  const item = h("div", { class: "msg " + m.outcome + (expanded.has(m.id) ? " open" : ""), "data-id": m.id });
  const serial = serialOf(m);
  const head = h("div", { class: "msg-head", title: "Click to expand" },
    chevron(),
    h("span", { class: "mono", title: fullTime(m.time) }, clock(m.time)),
    h("span", {}, outcomeBadge(m.outcome)),
    h("span", { class: "mono", title: m.sender.clientId },
      m.test ? h("span", { class: "badge test", style: "margin-right:4px" }, "TEST") : null, m.sender.clientId),
    h("span", { class: "mono muted", title: addr(m.sender) }, addr(m.sender)),
    h("span", { class: "mono", title: "Serial number" }, serial ? "SN " + serial : h("span", { class: "muted" }, "—")),
    h("span", { class: "muted", title: m.reason || "" },
      h("span", { class: "id" }, "#" + m.id + " "), `${m.topic} · ${m.size} B · ${m.reason || ""}`));
  const body = h("div", { class: "msg-body" });
  if (expanded.has(m.id)) append(body, messageDetails(m));
  head.addEventListener("click", () => {
    if (expanded.has(m.id)) {
      expanded.delete(m.id);
      item.classList.remove("open");
    } else {
      expanded.add(m.id);
      if (!body.firstChild) append(body, messageDetails(m));
      item.classList.add("open");
    }
  });
  item.append(head, body);
  return item;
}

// A list of messages that redraws only the rows that changed
function messageList({ filter, limit, emptyText, countEl }) {
  const container = h("div", {});
  const cache = new Map();      // id -> { version, node }
  const expanded = new Set();
  function render() {
    const all = S.sorted;
    const matching = all.filter(filter);
    const shown = matching.slice(0, limit());
    const nodes = shown.map((m) => {
      const v = S.versions.get(m.id);
      let c = cache.get(m.id);
      if (!c || c.version !== v) {
        c = { version: v, node: messageItem(m, expanded) };
        if (newMessageIds.has(m.id)) c.node.classList.add("flash");
        cache.set(m.id, c);
      }
      return c.node;
    });
    for (const id of cache.keys()) if (!S.messages.has(id)) { cache.delete(id); expanded.delete(id); }
    container.replaceChildren(...(nodes.length ? nodes : [h("div", { class: "empty" }, emptyText)]));
    if (countEl) countEl.textContent = `Showing ${shown.length} of ${matching.length} matching · ${all.length} stored (newest first)`;
  }
  liveRenderers.push(render);
  return { container, expanded, render };
}

// ================= Section: Live traffic =================

const filters = { outcome: "", source: "", client: "", serial: "", q: "" };

function matchesFilters(m) {
  if (filters.outcome && m.outcome !== filters.outcome) return false;
  if (filters.source === "real" && m.test) return false;
  if (filters.source === "test" && !m.test) return false;
  if (filters.client) {
    const who = `${m.sender.clientId} ${addr(m.sender)}`.toLowerCase();
    if (!who.includes(filters.client.toLowerCase())) return false;
  }
  if (filters.serial) {
    const s = (serialOf(m) || m.raw.text).toLowerCase();
    if (!s.includes(filters.serial.toLowerCase())) return false;
  }
  if (filters.q && !JSON.stringify(m).toLowerCase().includes(filters.q.toLowerCase())) return false;
  return true;
}

let trafficList;
function buildTraffic() {
  const count = h("div", { class: "count" });
  trafficList = messageList({ filter: matchesFilters, limit: () => MAX_MESSAGES, countEl: count,
    emptyText: "No messages match. New messages appear here live." });

  const onInput = (key) => (e) => { filters[key] = e.target.value.trim(); trafficList.render(); };
  const outcomeSel = h("select", { onchange: onInput("outcome"), title: "Outcome" },
    h("option", { value: "" }, "All outcomes"),
    ["saved", "failed", "rejected", "skipped", "dry-run", "processing"].map((o) => h("option", { value: o }, o)));
  const sourceSel = h("select", { onchange: onInput("source"), title: "Source" },
    h("option", { value: "" }, "HMI + tests"), h("option", { value: "real" }, "Real HMI only"),
    h("option", { value: "test" }, "Tests only"));
  const clientIn = h("input", { type: "text", placeholder: "Client ID or IP", oninput: onInput("client") });
  const serialIn = h("input", { type: "text", placeholder: "Serial number", oninput: onInput("serial") });
  const qIn = h("input", { type: "text", class: "grow", placeholder: "Search everything (payload, errors, …)", oninput: onInput("q") });
  const clear = h("button", { class: "btn small", type: "button" }, "Clear filters");
  clear.addEventListener("click", () => {
    for (const k of Object.keys(filters)) filters[k] = "";
    outcomeSel.value = ""; sourceSel.value = ""; clientIn.value = ""; serialIn.value = ""; qIn.value = "";
    trafficList.render();
  });
  const expandAll = h("button", { class: "btn small", type: "button" }, "Collapse all");
  expandAll.addEventListener("click", () => { trafficList.expanded.clear(); trafficList.render();
    for (const n of trafficList.container.querySelectorAll(".msg.open")) n.classList.remove("open"); });

  return h("div", {},
    h("div", { class: "filters" }, outcomeSel, sourceSel, clientIn, serialIn, qIn, clear, expandAll),
    count, trafficList.container);
}

// Jump from another section to a message in Live traffic and open it
function focusMessage(id) {
  for (const k of Object.keys(filters)) filters[k] = "";
  for (const el of document.querySelectorAll("#tag-traffic .filters input, #tag-traffic .filters select")) el.value = "";
  $("tag-traffic").classList.remove("closed");
  trafficList.expanded.add(id);
  trafficList.render();
  const node = trafficList.container.querySelector(`[data-id="${id}"]`);
  if (node) {
    node.classList.add("open");
    const body = node.querySelector(".msg-body");
    if (!body.firstChild && S.messages.has(id)) append(body, messageDetails(S.messages.get(id)));
    node.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

function msgLink(id) {
  const b = h("button", { class: "linkish", type: "button" }, "#" + id);
  b.addEventListener("click", (e) => { e.stopPropagation(); focusMessage(id); });
  return b;
}

// ================= Section: Connected clients =================

function buildClients() {
  const now = h("div", {});
  const history = h("div", {});
  liveRenderers.push(() => {
    const bridge = S.config ? S.config.bridgeClientId : "";
    const rows = [...S.clients].sort((a, b) => a.clientId.localeCompare(b.clientId)).map((c) => [
      h("span", { class: "mono" }, c.clientId, c.clientId === bridge ? h("span", { class: "muted" }, " (this bridge)") : null),
      h("span", { class: "mono" }, addr(c)),
      h("span", { title: fullTime(c.connectedAt) }, fullTime(c.connectedAt), h("span", { class: "muted" }, " · " + ago(c.connectedAt))),
      String(c.published)
    ]);
    now.replaceChildren(rows.length ? table(["Client ID", "IP:port", "Connected since", "Messages published"], rows)
      : h("div", { class: "empty" }, "No clients connected."));
    const hist = [...S.disconnects].reverse().map((c) => [
      h("span", { class: "mono" }, c.clientId), h("span", { class: "mono" }, addr(c)),
      fullTime(c.connectedAt), fullTime(c.disconnectedAt), String(c.published)
    ]);
    history.replaceChildren(hist.length ? table(["Client ID", "IP:port", "Connected", "Disconnected", "Messages"], hist)
      : h("div", { class: "empty" }, "No disconnects yet."));
  });
  return h("div", {},
    h("h4", { style: "margin:4px 0 6px" }, "Connected now"), now,
    h("h4", { style: "margin:18px 0 6px" }, "Recent disconnects (newest first)"), h("div", { class: "scroll" }, history));
}

// ================= Section: Bridge log =================

function buildLog() {
  const list = h("ul", { class: "log" });
  liveRenderers.push(() => {
    list.replaceChildren(...[...S.events].reverse().map((ev) =>
      h("li", {}, h("span", { class: "muted" }, clock(ev.time)), h("span", { class: ev.level }, ev.text))));
  });
  return list;
}

// ================= Operation: PUBLISH factory/fwl/defect_entry =================

const FIELD_DOCS = [
  ["operator_id", "Operator badge / ID", '["1336"]'],
  ["serial_number", "Serial number of the unit", '["SN-240611-0042"]'],
  ["department", "Department code", '["FWL"]'],
  ["defect_code", "Defect code", '["D17"]']
];
const EXAMPLE_ENTRY = { operator_id: ["1336"], serial_number: ["SN-240611-0042"], department: ["FWL"], defect_code: ["D17"] };
const ENTRY_SCHEMA = {
  type: "object",
  required: ["operator_id", "serial_number", "department", "defect_code"],
  properties: Object.fromEntries(FIELD_DOCS.map(([n, d]) => [n, {
    oneOf: [{ type: "string" }, { type: "number" }, { type: "array", items: { type: ["string", "number"] } }],
    description: d + " (arrays: first item is used; strings are trimmed)"
  }]))
};
const PRESETS = [
  ["Array-wrapped", JSON.stringify(EXAMPLE_ENTRY, null, 2)],
  ["Plain values", JSON.stringify({ operator_id: "1336", serial_number: "SN-240611-0042", department: "FWL", defect_code: "D17" }, null, 2)],
  ["Missing field", JSON.stringify({ operator_id: ["1336"], serial_number: ["SN-240611-0042"], department: [""] }, null, 2)],
  ["Invalid JSON", '{"operator_id": ["1336", '],
  ["Handshake", '{"hello":1}']
];

function buildPubEntry() {
  const c = S.config;
  const tryArea = h("div", { style: "display:none" });
  const responseArea = h("div", {});
  let trying = false;

  const tryBtn = h("button", { class: "btn try-out", type: "button" }, "Try it out");
  tryBtn.addEventListener("click", () => {
    trying = !trying;
    tryBtn.textContent = trying ? "Cancel" : "Try it out";
    tryBtn.classList.toggle("cancel", trying);
    tryArea.style.display = trying ? "block" : "none";
  });

  // ---- Try it out form ----
  const editor = h("textarea", { spellcheck: "false", "aria-label": "Payload" });
  editor.value = PRESETS[0][1];
  const dry = h("input", { type: "checkbox", checked: true, id: "dryRun" });
  const warn = h("div", { class: "warn-box", style: "display:none" },
    "Dry run is OFF: Execute will create a REAL record in the defect system at " + c.apiUrl + ".");
  dry.addEventListener("change", () => { warn.style.display = dry.checked ? "none" : "block"; });
  const exec = h("button", { class: "btn execute", type: "button" }, "Execute");
  const clear = h("button", { class: "btn", type: "button" }, "Clear");
  clear.addEventListener("click", () => responseArea.replaceChildren());

  exec.addEventListener("click", async () => {
    const dryRun = dry.checked;
    if (!dryRun && !confirm("Dry run is OFF.\n\nThis will send the entry to the REAL defect API and create a real record:\n" +
      c.apiUrl + "\n\nContinue?")) return;
    exec.disabled = true;
    exec.textContent = dryRun ? "Executing (dry run)…" : "Executing…";
    const reqBody = JSON.stringify({ payload: editor.value, dryRun });
    const started = performance.now();
    try {
      const res = await fetch("api/test/publish", { method: "POST", headers: { "Content-Type": "application/json" }, body: reqBody });
      const ms = Math.round(performance.now() - started);
      const data = await res.json().catch(() => ({ error: "Response was not JSON" }));
      responseArea.replaceChildren(serverResponse({
        method: "POST", url: new URL("api/test/publish", location.href).href, body: reqBody,
        status: res.status, ms, data, record: res.ok ? data : null
      }));
    } catch (err) {
      responseArea.replaceChildren(h("div", { class: "warn-box" }, "Request failed: " + err.message));
    } finally {
      exec.disabled = false;
      exec.textContent = "Execute";
    }
  });

  append(tryArea, [
    h("div", { class: "presets" }, h("span", { class: "muted" }, "Examples:"), PRESETS.map(([label, text]) => {
      const b = h("button", { class: "btn small", type: "button" }, label);
      b.addEventListener("click", () => { editor.value = text; });
      return b;
    })),
    editor,
    h("label", { style: "display:flex;gap:8px;align-items:center;margin-top:8px;font-weight:700" }, dry,
      "Dry run (run every step except the real API call)"),
    h("div", { class: "muted", style: "font-size:12px;margin-top:4px" },
      'The test goes through exactly the same validation as HMI messages. It is shown as "TEST" with sender "dashboard". ' +
      "The 1/0 result is NOT published to the HMIs, so real panels are not affected."),
    warn,
    h("div", { class: "btn-row" }, exec, clear)
  ]);

  // ---- Live list for this topic ----
  const liveCount = h("span", { class: "muted", style: "font-size:12px" });
  const live = messageList({ filter: (m) => m.topic === c.hmiTopic, limit: () => 15, countEl: liveCount,
    emptyText: "No messages on this topic yet." });

  return h("div", {},
    h("div", { class: "op-desc" },
      h("p", {}, "Published by the HMI touchscreens. The bridge cleans the values, checks the four required fields, POSTs the entry to the defect API and replies on ",
        h("code", {}, c.resultTopic), "."),
      h("ul", {},
        h("li", {}, "Arrays like [\"1336\"] are unwrapped to their first item; strings are trimmed; empty values count as missing."),
        h("li", {}, "Invalid JSON or a missing field → rejected, reply {\"value\":0}."),
        h("li", {}, "Valid JSON that has none of the four fields (e.g. a handshake) → skipped, no reply."),
        h("li", {}, "Any QoS is accepted. Sender is recorded from the broker connection (client ID, IP, port)."))),
    secHead("Payload schema", tryBtn),
    h("div", { class: "sec" },
      table(["Name", "Type", "Required", "Description", "Example"],
        FIELD_DOCS.map(([n, d, ex]) => fieldRow(n, "string | number | [string]", true, d, ex))),
      h("h4", { style: "margin:18px 0 8px" }, "Payload (application/json)"),
      exampleTabs(EXAMPLE_ENTRY, ENTRY_SCHEMA),
      tryArea),
    secHead("Responses (published on " + c.resultTopic + ")"),
    h("div", { class: "sec" },
      table(["Reply", "Outcome", "Description"], [
        [h("span", { class: "mono" }, '{"value":1}'), outcomeBadge("saved"), "API accepted the entry (HTTP 2xx)."],
        [h("span", { class: "mono" }, '{"value":0}'), outcomeBadge("rejected"), "Invalid JSON, or a required field is missing/empty. API not called."],
        [h("span", { class: "mono" }, '{"value":0}'), outcomeBadge("failed"), "API returned an error status, timed out (5 s) or could not be reached."],
        [h("span", { class: "muted" }, "(no reply)"), outcomeBadge("skipped"), "Not a defect entry (none of the four fields), e.g. {\"hello\":1} or 123."]
      ]),
      responseArea),
    secHead("Live messages on this topic", liveCount),
    h("div", { class: "sec" }, live.container,
      h("div", { style: "margin-top:8px" }, h("a", { href: "#tag-traffic" }, "Open full Live traffic with filters →"))));
}

// Swagger-like "Server response" for the Try it out call
function serverResponse({ method, url, body, status, ms, data, record }) {
  const req = { method, url, headers: { "Content-Type": "application/json" }, body };
  const out = [
    h("h4", { style: "margin:18px 0 6px" }, "Curl"),
    h("div", { class: "code-wrap" }, h("pre", { class: "code" }, curlFor(req)),
      h("div", { style: "margin-top:4px" }, copyButton("Copy curl", () => curlFor(req)))),
    h("h4", { style: "margin:14px 0 6px" }, "Request URL"),
    h("pre", { class: "code" }, url),
    h("h4", { style: "margin:14px 0 6px" }, "Server response"),
    table(["Code", "Details"], [[
      h("span", { style: "font-weight:700" }, String(status)),
      h("div", {}, h("div", { class: "muted", style: "font-size:12px" }, `Time taken: ${ms} ms`),
        record ? [h("div", { style: "margin:6px 0" }, "Processed as message ", msgLink(record.id), ":"),
          messageItem(record, new Set([record.id]))] : null,
        h("div", { class: "muted", style: "font-size:12px;margin:8px 0 4px" }, "Response body"),
        jsonBlock(data), h("div", { style: "margin-top:4px" }, copyButton("Copy", () => JSON.stringify(data, null, 2))))
    ]])
  ];
  return h("div", {}, out);
}

// ================= Operation: SUBSCRIBE factory/fwl/defect_result =================

function buildSubResult() {
  const c = S.config;
  const tableBox = h("div", {});
  liveRenderers.push(() => {
    const rows = S.sorted.filter((m) => m.resultToHmi).slice(0, 20).map((m) => [
      h("span", { class: "mono" }, clock(m.time)),
      h("span", { class: "mono", style: "font-weight:700" }, m.resultToHmi.payload),
      h("span", {}, msgLink(m.id), " ", outcomeBadge(m.outcome)),
      h("span", { class: "mono" }, m.test ? "dashboard (TEST)" : `${m.sender.clientId} · ${addr(m.sender)}`),
      m.resultToHmi.note
    ]);
    tableBox.replaceChildren(rows.length ? table(["Time", "Payload", "For message", "Original sender", "Published"], rows)
      : h("div", { class: "empty" }, "No results sent yet."));
  });
  return h("div", {},
    h("div", { class: "op-desc" },
      h("p", {}, "Published by the bridge (client ", h("code", {}, c.bridgeClientId), ") after each defect entry. HMIs subscribe to this topic to show success or failure."),
      h("p", {}, "QoS 1, retain false. Sent for saved, failed and rejected entries; not sent for skipped messages.")),
    secHead("Payload schema", h("span", { class: "muted", style: "font-size:12px" }, "Subscribe-only: nothing to execute. Use PUBLISH → Try it out.")),
    h("div", { class: "sec" },
      table(["Name", "Type", "Required", "Description", "Example"],
        [fieldRow("value", "integer (0 | 1)", true, "1 = saved in the defect system, 0 = not saved", "1")]),
      h("h4", { style: "margin:18px 0 8px" }, "Payload (application/json)"),
      exampleTabs({ value: 1 }, { type: "object", required: ["value"], properties: { value: { type: "integer", enum: [0, 1] } } })),
    secHead("Values"),
    h("div", { class: "sec" }, table(["Value", "Meaning"], [
      [h("span", { class: "mono" }, '{"value":1}'), "Entry saved (API answered with HTTP 2xx)."],
      [h("span", { class: "mono" }, '{"value":0}'), "Entry not saved: invalid JSON, missing field, API error status, timeout or API unreachable."],
      [h("span", { class: "muted" }, "(none)"), "Message was not a defect entry (handshake etc.)."]
    ])),
    secHead("Live: results sent (newest first)"),
    h("div", { class: "sec" }, tableBox));
}

// ================= Operation: POST upstream API =================

function buildUpstream() {
  const c = S.config;
  const example = { operator_id: "1336", serial_number: "SN-240611-0042", department: "FWL", defect_code: "D17" };
  const exBody = JSON.stringify(example);
  const callsBox = h("div", {});
  liveRenderers.push(() => {
    const rows = S.sorted.filter((m) => m.apiRequest).slice(0, 25).map((m) => {
      const r = m.apiResponse;
      return [
        h("span", { class: "mono" }, clock(m.time)),
        h("span", {}, msgLink(m.id), m.test ? h("span", { class: "badge test", style: "margin-left:4px" }, "TEST") : null),
        r ? h("span", {}, statusBadge(r), " ", r.error ? r.error : r.statusText || "") :
          m.apiRequest.sent ? "waiting…" : h("span", { class: "badge dry-run" }, "dry run"),
        r ? `${r.durationMs} ms` : "—",
        outcomeBadge(m.outcome)
      ];
    });
    callsBox.replaceChildren(rows.length ? table(["Time", "Message", "Status", "Time taken", "Outcome"], rows)
      : h("div", { class: "empty" }, "No API calls yet."));
  });
  return h("div", {},
    h("div", { class: "op-desc" },
      h("p", {}, "Called by the bridge for every valid defect entry. Timeout: ", `${c.apiTimeoutMs} ms`, "."),
      kvTable([["URL", h("span", { class: "mono" }, c.apiUrl)], ["Method", "POST"], ["Content-Type", "application/json"]])),
    secHead("Request body", h("span", { class: "muted", style: "font-size:12px" },
      "No Try it out here (it would create real records). Use PUBLISH → Try it out with Dry run off.")),
    h("div", { class: "sec" },
      table(["Name", "Type", "Required", "Description", "Example"],
        FIELD_DOCS.map(([n, d]) => fieldRow(n, "string | number", true, d + " (already cleaned)", JSON.stringify(example[n])))),
      h("h4", { style: "margin:18px 0 8px" }, "Example request body (exactly what the bridge sends)"),
      exampleTabs(example, { type: "object", required: Object.keys(example),
        properties: Object.fromEntries(Object.keys(example).map((k) => [k, { type: ["string", "number"] }])) }),
      h("div", { style: "margin-top:8px" }, copyButton("Copy as curl", () => curlFor({ method: "POST", url: c.apiUrl,
        headers: { "Content-Type": "application/json" }, body: exBody })))),
    secHead("Responses"),
    h("div", { class: "sec" }, table(["Code", "Bridge outcome", "Reply to HMI", "Description"], [
      ["2xx", outcomeBadge("saved"), h("span", { class: "mono" }, '{"value":1}'), "Entry stored in the defect system."],
      ["4xx / 5xx", outcomeBadge("failed"), h("span", { class: "mono" }, '{"value":0}'), "API refused the entry or had an error. Response body is recorded."],
      ["no response", outcomeBadge("failed"), h("span", { class: "mono" }, '{"value":0}'), `Timeout (${c.apiTimeoutMs} ms), connection refused, host unreachable…`]
    ])),
    secHead("Live: recent API calls (newest first)"),
    h("div", { class: "sec" }, callsBox));
}

// ================= Operations: GET dashboard endpoints =================

function buildGetOp({ path, description, params, responses }) {
  const inputs = {};
  const responseArea = h("div", {});
  let trying = false;
  const tryBtn = h("button", { class: "btn try-out", type: "button" }, "Try it out");
  const exec = h("button", { class: "btn execute", type: "button" }, "Execute");
  const clear = h("button", { class: "btn", type: "button" }, "Clear");
  const btnRow = h("div", { class: "btn-row", style: "display:none" }, exec, clear);
  tryBtn.addEventListener("click", () => {
    trying = !trying;
    tryBtn.textContent = trying ? "Cancel" : "Try it out";
    tryBtn.classList.toggle("cancel", trying);
    for (const el of Object.values(inputs)) el.disabled = !trying;
    btnRow.style.display = trying ? "flex" : "none";
  });
  clear.addEventListener("click", () => responseArea.replaceChildren());

  const rows = params.map((p) => {
    let input;
    if (p.enum) {
      input = h("select", { disabled: true }, h("option", { value: "" }, "--"), p.enum.map((v) => h("option", { value: v }, v)));
    } else {
      input = h("input", { type: p.type === "integer" ? "number" : "text", disabled: true, placeholder: p.name });
      if (p.example !== undefined) input.value = p.example;
    }
    inputs[p.name] = input;
    return [
      h("div", {}, h("div", { class: "name" }, p.name, p.required ? h("span", { class: "req" }, "* required") : null),
        h("div", { class: "type" }, p.type), h("div", { class: "in" }, `(${p.in})`)),
      h("div", {}, h("div", { style: "margin-bottom:6px" }, p.description), input)
    ];
  });

  exec.addEventListener("click", async () => {
    let url = path;
    const query = new URLSearchParams();
    for (const p of params) {
      const v = inputs[p.name].value.trim();
      if (p.in === "path") {
        if (!v) { inputs[p.name].focus(); alert(`"${p.name}" is required`); return; }
        url = url.replace(`{${p.name}}`, encodeURIComponent(v));
      } else if (v) query.set(p.name, v);
    }
    if ([...query].length) url += "?" + query.toString();
    const full = new URL(url.replace(/^\//, ""), location.href).href;
    exec.disabled = true;
    const started = performance.now();
    try {
      const res = await fetch(full, { headers: { accept: "application/json" } });
      const ms = Math.round(performance.now() - started);
      const text = await res.text();
      const headers = {};
      res.headers.forEach((v, k) => { headers[k] = v; });
      const req = { method: "GET", url: full, headers: { accept: "application/json" } };
      responseArea.replaceChildren(h("div", {},
        h("h4", { style: "margin:18px 0 6px" }, "Curl"), h("pre", { class: "code" }, curlFor(req)),
        h("div", { style: "margin-top:4px" }, copyButton("Copy curl", () => curlFor(req))),
        h("h4", { style: "margin:14px 0 6px" }, "Request URL"), h("pre", { class: "code" }, full),
        h("h4", { style: "margin:14px 0 6px" }, "Server response"),
        table(["Code", "Details"], [[h("span", { style: "font-weight:700" }, String(res.status)), h("div", {},
          h("div", { class: "muted", style: "font-size:12px" }, `Time taken: ${ms} ms · ${text.length} characters`),
          h("div", { class: "muted", style: "font-size:12px;margin:6px 0 4px" }, "Response body"),
          textBlock(text), h("div", { style: "margin-top:4px" }, copyButton("Copy", () => text)),
          h("div", { class: "muted", style: "font-size:12px;margin:8px 0 4px" }, "Response headers"),
          headersTable(headers))]])));
    } catch (err) {
      responseArea.replaceChildren(h("div", { class: "warn-box" }, "Request failed: " + err.message));
    } finally {
      exec.disabled = false;
    }
  });

  return h("div", {},
    h("div", { class: "op-desc" }, h("p", {}, description)),
    secHead("Parameters", tryBtn),
    h("div", { class: "sec" },
      rows.length ? table(["Name", "Description"], rows) : h("div", { class: "muted" }, "No parameters"),
      btnRow, responseArea),
    secHead("Responses"),
    h("div", { class: "sec" }, table(["Code", "Description", "Example"],
      responses.map(([code, desc, ex]) => [h("b", {}, String(code)), desc, ex ? jsonBlock(ex) : ""]))));
}

const GET_OPS = [
  { path: "/api/messages", summary: "List recorded messages (newest first)",
    description: "Returns stored message records with the same details as Live traffic. All filters are optional.",
    params: [
      { name: "outcome", in: "query", type: "string", enum: ["saved", "failed", "rejected", "skipped", "dry-run", "processing"], description: "Only this outcome" },
      { name: "client", in: "query", type: "string", description: "Client ID or IP contains this text" },
      { name: "serial", in: "query", type: "string", description: "Serial number contains this text" },
      { name: "q", in: "query", type: "string", description: "Text search in the whole record" },
      { name: "test", in: "query", type: "boolean", enum: ["true", "false"], description: "true = only tests, false = only real HMI messages" },
      { name: "limit", in: "query", type: "integer", example: "20", description: "Maximum records to return (default 100, max 500)" }
    ],
    responses: [[200, "OK", { total: 1, count: 1, messages: [{ id: 42, outcome: "saved", sender: { clientId: "HMI_panel_1", ip: "192.168.1.60", port: 50432 } }] }]] },
  { path: "/api/messages/{id}", summary: "One message record",
    description: "Returns the full record for one message, including API request and response.",
    params: [{ name: "id", in: "path", type: "integer", required: true, description: "Message number (the # shown in Live traffic)" }],
    responses: [[200, "OK: the message record"], [404, "Not found (only the last 500 are kept)", { error: "Message 7 not found" }]] },
  { path: "/api/clients", summary: "Connected MQTT clients and recent disconnects",
    description: "Clients currently connected to the broker, plus a short history of disconnects.",
    params: [],
    responses: [[200, "OK", { connected: [{ clientId: "HMI_panel_1", ip: "192.168.1.60", port: 50432, connectedAt: "2026-12-10T08:00:00.000Z", published: 3 }], recentDisconnects: [] }]] },
  { path: "/api/stats", summary: "Counters, last API call and configuration",
    description: "Message counters by outcome, bridge status, last API call and the bridge configuration.",
    params: [],
    responses: [[200, "OK", { counts: { total: 10, saved: 7, failed: 1, rejected: 1, skipped: 1, dryRun: 0, test: 0 }, bridgeConnected: true }]] }
];

// ================= Build the page (once, after the first snapshot) =================

function buildPage() {
  S.built = true;
  const c = S.config;
  const tags = $("tags");
  tags.append(
    tagSection("mqtt", "MQTT topics", `Broker mqtt://${c.serverAddress}:${c.mqttPort}`, [
      opblock({ method: "PUB", cls: "pub", path: c.hmiTopic, summary: "HMI → bridge: submit a defect entry", buildBody: buildPubEntry }),
      opblock({ method: "SUB", cls: "sub", path: c.resultTopic, summary: "Bridge → HMI: result {\"value\":1|0}", buildBody: buildSubResult })
    ]),
    tagSection("traffic", "Live traffic", "Every message received by the broker, newest first", buildTraffic()),
    tagSection("clients", "Connected clients", "MQTT clients connected to the broker", buildClients()),
    tagSection("api", "Upstream API", new URL(c.apiUrl).host, [
      opblock({ method: "POST", cls: "post", path: new URL(c.apiUrl).pathname, host: new URL(c.apiUrl).host,
        summary: "Bridge → defect system: store a defect entry", buildBody: buildUpstream })
    ]),
    tagSection("http", "Dashboard HTTP endpoints", "JSON endpoints served by this bridge",
      GET_OPS.map((op) => opblock({ method: "GET", cls: "get", path: op.path, summary: op.summary, buildBody: () => buildGetOp(op) }))),
    tagSection("log", "Bridge log", "Last 200 log lines", buildLog())
  );
  // Respect #tag-… links when the page is first opened
  if (location.hash) { const t = document.querySelector(location.hash); if (t) t.scrollIntoView(); }
}

// Refresh "x min ago" texts now and then
setInterval(scheduleRender, 30000);
connect();
