const AedesLib = require("aedes");
const net = require("net");
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const mqtt = require("mqtt");
const axios = require("axios");

// ---- Configuration (environment variables override the defaults) ----
const BROKER_PORT = Number(process.env.MQTT_PORT) || 1883;
const BROKER_HOST = "0.0.0.0";
const BROKER_URL = `mqtt://127.0.0.1:${BROKER_PORT}`;
const DASHBOARD_PORT = Number(process.env.DASHBOARD_PORT) || 8080;   // http://<server>:8080
const SERVER_ADDRESS = process.env.SERVER_ADDRESS || "192.168.1.246"; // only shown on the page
const HMI_TOPIC = "factory/fwl/defect_entry";      // HMI publishes entries here
const RESULT_TOPIC = "factory/fwl/defect_result";  // Bridge publishes 1 or 0 here
const API_URL = process.env.API_URL || "http://192.168.2.128:3000/api/v1/deffect/torepair";
const API_TIMEOUT_MS = 5000;
const REQUIRED_FIELDS = ["operator_id", "serial_number", "department", "defect_code"];
const BRIDGE_CLIENT_ID = "standalone_hmi_bridge_01";
const DASHBOARD_USER = process.env.DASHBOARD_USER || "";
const DASHBOARD_PASS = process.env.DASHBOARD_PASS || "";
const AUTH_ENABLED = Boolean(DASHBOARD_USER && DASHBOARD_PASS);

// Memory limits: everything is kept in RAM and cleared on restart
const MAX_MESSAGES = 500;      // message records shown in Live traffic
const MAX_DISCONNECTS = 50;    // disconnect history entries
const MAX_EVENTS = 200;        // bridge log lines
const MAX_TEXT = 8192;         // longest payload / API body stored (characters)
const MAX_REQUEST_BODY = 65536; // largest body accepted by the dashboard's POST endpoint

// ---- Helpers ----
// ["1336"] -> "1336"; trims strings; "" / null / undefined -> null
function unwrap(value) {
  if (Array.isArray(value)) value = value[0];
  if (typeof value === "string") value = value.trim();
  return value === "" || value === undefined || value === null ? null : value;
}

function normalizeDefect(raw) {
  const out = {};
  for (const field of REQUIRED_FIELDS) {
    out[field] = unwrap(raw[field]);
  }
  return out;
}

function shorten(text, max = 500) {
  text = String(text);
  return text.length > max ? text.slice(0, max) + "…" : text;
}

// Cuts long text for storage and remembers that it was cut
function clip(text, max = MAX_TEXT) {
  text = String(text);
  if (text.length <= max) return { text, truncated: false, length: text.length };
  return { text: text.slice(0, max), truncated: true, length: text.length };
}

// "::ffff:192.168.1.50" -> "192.168.1.50"
function cleanIp(ip) {
  return ip ? String(ip).replace(/^::ffff:/, "") : null;
}

const now = () => new Date().toISOString();   // includes milliseconds

// ---- In-memory state ----
const state = {
  startedAt: now(),
  bridgeConnected: false,
  counts: { total: 0, saved: 0, failed: 0, rejected: 0, skipped: 0, dryRun: 0, test: 0 },
  lastApi: { ok: null, detail: null, at: null },
  messages: [],            // message records, oldest first
  clients: new Map(),      // aedes client object -> info about that connection
  disconnects: [],         // recent disconnects, oldest first
  events: []               // bridge log lines
};
let messageSeq = 0;
let eventSeq = 0;
const viewers = new Set(); // open /events streams (browser tabs)

function keepLast(list, max) {
  if (list.length > max) list.splice(0, list.length - max);
}

function clientList() {
  return [...state.clients.values()];
}

function getStats() {
  return {
    startedAt: state.startedAt,
    uptimeSeconds: Math.round((Date.now() - Date.parse(state.startedAt)) / 1000),
    bridgeConnected: state.bridgeConnected,
    connectedClients: state.clients.size,
    counts: state.counts,
    lastApi: state.lastApi,
    storedMessages: state.messages.length,
    config: {
      serverAddress: SERVER_ADDRESS,
      mqttPort: BROKER_PORT,
      dashboardPort: DASHBOARD_PORT,
      hmiTopic: HMI_TOPIC,
      resultTopic: RESULT_TOPIC,
      apiUrl: API_URL,
      apiTimeoutMs: API_TIMEOUT_MS,
      bridgeClientId: BRIDGE_CLIENT_ID,
      requiredFields: REQUIRED_FIELDS,
      authEnabled: AUTH_ENABLED,
      limits: { messages: MAX_MESSAGES, disconnects: MAX_DISCONNECTS, textChars: MAX_TEXT }
    }
  };
}

// Sends one update to every open dashboard tab
function pushToViewers(update) {
  const data = `data: ${JSON.stringify({ ...update, stats: getStats() })}\n\n`;
  for (const res of viewers) res.write(data);
}

// Writes to the console AND the dashboard's bridge log.
// level: "info" | "success" | "warn" | "error"
function log(level, text) {
  text = shorten(text);
  if (level === "error") console.error(text);
  else if (level === "warn") console.warn(text);
  else console.log(text);

  const event = { id: ++eventSeq, time: now(), level, text };
  state.events.push(event);
  keepLast(state.events, MAX_EVENTS);
  pushToViewers({ type: "log", event });
}

// ---- Message records ----
// One record per incoming message. It is filled in step by step while the
// bridge processes the message, and every change is streamed to the dashboard.
function newRecord({ topic, payload, qos, retain, sender, test = false, dryRun = false }) {
  const raw = clip(payload.toString("utf8"));
  const record = {
    id: ++messageSeq,
    time: now(),
    test,                    // true = sent from the dashboard's "Try it out"
    dryRun,                  // true = API call is skipped
    sender,                  // { clientId, ip, port }
    topic,
    qos,
    retain: Boolean(retain),
    size: payload.length,    // bytes
    raw,                     // { text, truncated, length }
    parseError: null,
    cleaned: null,           // payload after unwrap/trim (what goes to the API)
    missing: null,           // list of missing required fields
    apiRequest: null,        // { method, url, headers, body, sent }
    apiResponse: null,       // { status, statusText, durationMs, headers, body } or { error, code, durationMs }
    resultToHmi: null,       // { topic, payload, value, published, note }
    outcome: "processing",   // processing | saved | failed | rejected | skipped | dry-run
    reason: null
  };
  state.messages.push(record);
  keepLast(state.messages, MAX_MESSAGES);
  state.counts.total++;
  if (test) state.counts.test++;
  pushToViewers({ type: "message", message: record });
  return record;
}

function updateRecord(record) {
  pushToViewers({ type: "message", message: record });
}

function finishRecord(record, outcome, reason) {
  record.outcome = outcome;
  record.reason = reason;
  if (outcome === "dry-run") state.counts.dryRun++;
  else state.counts[outcome]++;
  updateRecord(record);
}

// ---- 1. Embedded MQTT broker ----
// Works with old (0.x) and new (1.x / 2.x) aedes versions.
// Newer versions must finish an async setup step before they accept clients.
async function createAedes() {
  if (typeof AedesLib.createBroker === "function") return await AedesLib.createBroker();
  if (AedesLib.Aedes) {
    const broker = new AedesLib.Aedes();
    if (typeof broker.listen === "function") await broker.listen();
    return broker;
  }
  return AedesLib();
}

function pushClients() {
  pushToViewers({ type: "clients", clients: clientList(), disconnects: state.disconnects });
}

async function startBroker() {
  const aedes = await createAedes();

  aedes.on("client", (c) => {
    const conn = c.conn || {};
    // Keyed by the client object (not the id), so a reconnect with the same
    // id doesn't get removed when the old connection's disconnect arrives.
    state.clients.set(c, {
      clientId: c.id,
      ip: cleanIp(conn.remoteAddress),
      port: conn.remotePort || null,
      connectedAt: now(),
      published: 0
    });
    log("info", `[Broker] Client connected: ${c.id} (${cleanIp(conn.remoteAddress)})`);
    pushClients();
  });

  aedes.on("clientDisconnect", (c) => {
    const info = state.clients.get(c);
    state.clients.delete(c);
    if (info) {
      state.disconnects.push({ ...info, disconnectedAt: now() });
      keepLast(state.disconnects, MAX_DISCONNECTS);
    }
    log("info", `[Broker] Client disconnected: ${c.id}`);
    pushClients();
  });

  aedes.on("clientError", (c, err) => log("error", `[Broker] Client error (${c && c.id}): ${err.message}`));
  aedes.on("connectionError", (c, err) => log("error", `[Broker] Connection error: ${err.message}`));

  // Every publish that reaches the broker passes through here, together with
  // the client that sent it. This is where HMI messages are processed, so the
  // sender (client ID, IP, port) is always linked to the right message.
  aedes.on("publish", (packet, c) => {
    try {
      if (!c) return;                          // broker's own messages ($SYS etc.)
      const info = state.clients.get(c);
      if (info) {
        info.published++;
        pushClients();
      }
      if (c.id === BRIDGE_CLIENT_ID) return;   // the bridge's own 1/0 replies

      const sender = info
        ? { clientId: info.clientId, ip: info.ip, port: info.port }
        : { clientId: c.id, ip: cleanIp(c.conn && c.conn.remoteAddress), port: (c.conn && c.conn.remotePort) || null };

      const payload = Buffer.isBuffer(packet.payload) ? packet.payload : Buffer.from(packet.payload || "");
      const record = newRecord({
        topic: packet.topic,
        payload,
        qos: packet.qos,
        retain: packet.retain,
        sender
      });
      processRecord(record, payload.toString("utf8")).catch((err) => log("error", `[Bridge] Unexpected error: ${err.message}`));
    } catch (err) {
      log("error", `[Broker] Publish handler error: ${err.message}`);
    }
  });

  const brokerServer = net.createServer(aedes.handle);

  brokerServer.on("error", (err) => {
    console.error(`[Broker] Failed to start on port ${BROKER_PORT}: ${err.message}`);
    if (err.code === "EADDRINUSE") {
      console.error("[Broker] Another process is using this port. Stop it or set MQTT_PORT.");
    }
    process.exit(1);
  });

  await new Promise((resolve) => brokerServer.listen(BROKER_PORT, BROKER_HOST, resolve));
  log("info", `[Broker] MQTT broker listening on ${BROKER_HOST}:${BROKER_PORT}`);
}

// ---- 2. Bridge client: only used to publish the 1/0 results ----
let client;

function startBridge() {
  client = mqtt.connect(BROKER_URL, {
    clientId: BRIDGE_CLIENT_ID,
    reconnectPeriod: 2000,
    connectTimeout: 5000
  });

  client.on("error", (err) => {
    log("error", `[MQTT] Client error: ${err.message}`);
  });

  client.on("close", () => {
    if (state.bridgeConnected) {
      state.bridgeConnected = false;
      log("warn", "[MQTT] Bridge lost its broker connection, retrying…");
    }
  });

  client.on("connect", () => {
    state.bridgeConnected = true;
    log("success", `[MQTT] Bridge connected to ${BROKER_URL}`);
    log("info", `[MQTT] Listening for HMI inputs on: ${HMI_TOPIC}`);
  });
}

// Send 1 (success) or 0 (failure) back to the HMI as JSON: {"value":1} or {"value":0}.
// Test messages from the dashboard never publish, so a real HMI panel
// doesn't show a result for an entry it never sent.
function sendResult(record, ok) {
  const message = JSON.stringify({ value: ok ? 1 : 0 });
  record.resultToHmi = {
    topic: RESULT_TOPIC,
    payload: message,
    value: ok ? 1 : 0,
    published: false,
    note: record.test ? "Test message: not published to the HMI" : "Publishing…"
  };
  updateRecord(record);
  if (record.test) return;

  client.publish(RESULT_TOPIC, message, { qos: 1, retain: false }, (err) => {
    if (err) {
      record.resultToHmi.note = `Could not publish: ${err.message}`;
      log("error", `[MQTT] Could not publish result: ${err.message}`);
    } else {
      record.resultToHmi.published = true;
      record.resultToHmi.note = "Published (QoS 1)";
      log("info", `[MQTT] Result sent to ${RESULT_TOPIC}: ${message}`);
    }
    updateRecord(record);
  });
}

// Headers axios sends for a JSON POST. Used to show a dry run; real calls
// show the headers that were actually sent.
function expectedHeaders(body) {
  return {
    Accept: "application/json, text/plain, */*",
    "Content-Type": "application/json",
    "User-Agent": `axios/${axios.VERSION}`,
    "Content-Length": String(Buffer.byteLength(body)),
    "Accept-Encoding": "gzip, compress, deflate, br"
  };
}

// Reads the headers that were really sent, from Node's request object
function sentHeaders(req, fallback) {
  const r = req && typeof req.getHeaders === "function" ? req
    : req && req._currentRequest && typeof req._currentRequest.getHeaders === "function" ? req._currentRequest
    : null;
  if (!r) return fallback;
  const out = {};
  for (const name of r.getHeaderNames ? r.getHeaderNames() : Object.keys(r.getHeaders())) {
    const value = r.getHeader(name);
    out[name] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  return out;
}

function bodyToText(data) {
  if (data === undefined || data === null || data === "") return clip("");
  return clip(typeof data === "string" ? data : JSON.stringify(data, null, 2));
}

function plainHeaders(headers) {
  if (!headers) return {};
  const obj = typeof headers.toJSON === "function" ? headers.toJSON() : headers;
  const out = {};
  for (const [k, v] of Object.entries(obj)) out[k] = Array.isArray(v) ? v.join(", ") : String(v);
  return out;
}

// ---- 3. Process one message: validate, forward to the API, reply to the HMI ----
// The same function handles real HMI messages and dashboard tests, so tests
// are validated exactly like real traffic.
// `text` is the full payload; record.raw may be a truncated copy for display.
async function processRecord(record, text) {
  const tag = record.test ? "[TEST] " : "";

  // Only the HMI topic is processed; other topics are just recorded.
  if (record.topic !== HMI_TOPIC) {
    finishRecord(record, "skipped", "Topic is not handled by the bridge");
    return record;
  }

  log("info", `${tag}[HMI -> MQTT] Received on ${record.topic} from ${record.sender.clientId}: ${text}`);

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    record.parseError = err.message;
    log("error", `${tag}[Bridge] Invalid JSON, dropped: ${err.message}`);
    finishRecord(record, "rejected", `Invalid JSON: ${err.message}`);
    sendResult(record, false);
    return record;
  }

  // Handshake/config messages are not entries, so no result is sent for them.
  // The object check also prevents a crash: `"x" in 123` throws an error.
  if (!parsed || typeof parsed !== "object" || !REQUIRED_FIELDS.some((f) => f in parsed)) {
    log("info", `${tag}[Bridge] Not a defect entry, skipped.`);
    finishRecord(record, "skipped", "Not a defect entry (no defect fields), no reply sent");
    return record;
  }

  const payload = normalizeDefect(parsed);
  record.cleaned = payload;

  const missing = REQUIRED_FIELDS.filter((f) => payload[f] === null);
  if (missing.length > 0) {
    record.missing = missing;
    log("warn", `${tag}[Bridge] Incomplete entry, missing: ${missing.join(", ")}. Not sent.`);
    finishRecord(record, "rejected", `Missing: ${missing.join(", ")}`);
    sendResult(record, false);
    return record;
  }

  const body = JSON.stringify(payload);
  record.apiRequest = {
    method: "POST",
    url: API_URL,
    headers: expectedHeaders(body),
    body,
    sent: !record.dryRun
  };
  updateRecord(record);

  // Dry run: stop before the real API call and show what would have been sent
  if (record.dryRun) {
    log("info", `${tag}[Bridge] Dry run, API not called. Would send: ${body}`);
    record.resultToHmi = {
      topic: RESULT_TOPIC,
      payload: JSON.stringify({ value: 1 }),
      value: 1,
      published: false,
      note: 'Dry run: would send {"value":1} if the API accepts the entry, {"value":0} if not'
    };
    finishRecord(record, "dry-run", "Valid entry. API call skipped (dry run)");
    return record;
  }

  log("info", `${tag}[Bridge] Sending payload: ${body}`);
  const started = process.hrtime.bigint();
  const elapsed = () => Number((process.hrtime.bigint() - started) / 1000000n);

  try {
    const response = await axios.post(API_URL, payload, {
      headers: { "Content-Type": "application/json" },
      timeout: API_TIMEOUT_MS
    });
    record.apiRequest.headers = sentHeaders(response.request, record.apiRequest.headers);
    record.apiResponse = {
      status: response.status,
      statusText: response.statusText,
      durationMs: elapsed(),
      headers: plainHeaders(response.headers),
      body: bodyToText(response.data)
    };
    state.lastApi = { ok: true, detail: `HTTP ${response.status}`, at: now() };
    log("success", `${tag}[MQTT -> API] Success (${response.status}): ${JSON.stringify(response.data)}`);
    finishRecord(record, "saved", `HTTP ${response.status}`);
    sendResult(record, true);
  } catch (error) {
    let reason;
    record.apiRequest.headers = sentHeaders(error.request, record.apiRequest.headers);
    if (error.response) {
      reason = `API returned HTTP ${error.response.status}`;
      record.apiResponse = {
        status: error.response.status,
        statusText: error.response.statusText,
        durationMs: elapsed(),
        headers: plainHeaders(error.response.headers),
        body: bodyToText(error.response.data)
      };
      log("error", `${tag}[API Error] Status ${error.response.status}: ${JSON.stringify(error.response.data)}`);
    } else {
      reason = `Could not reach API: ${error.message}`;
      record.apiResponse = { error: error.message, code: error.code || null, durationMs: elapsed() };
      log("error", `${tag}[Bridge Error] Could not reach API at ${API_URL}: ${error.message}`);
    }
    state.lastApi = { ok: false, detail: reason, at: now() };
    finishRecord(record, "failed", reason);
    sendResult(record, false);
  }
  return record;
}

// ---- 4. Dashboard web server ----
const DASHBOARD_FILES = {
  "/": { file: "dashboard.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "dashboard.html", type: "text/html; charset=utf-8" },
  "/dashboard.js": { file: "dashboard.js", type: "text/javascript; charset=utf-8" }
};

// Applied to every response. The CSP only allows our own script file, which
// is a second line of defence against injected HTML.
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'"
};

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data, null, 2));
}

// Compares two strings without leaking how many characters matched
function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Optional HTTP Basic Auth (only when DASHBOARD_USER and DASHBOARD_PASS are set)
function isAuthorized(req) {
  if (!AUTH_ENABLED) return true;
  const header = req.headers.authorization || "";
  if (!header.startsWith("Basic ")) return false;
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon < 0) return false;
  const userOk = safeEqual(decoded.slice(0, colon), DASHBOARD_USER);
  const passOk = safeEqual(decoded.slice(colon + 1), DASHBOARD_PASS);
  return userOk && passOk;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_REQUEST_BODY) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// GET /api/messages filters: outcome, client (ID or IP), serial, q (text search), test, limit
function filterMessages(params) {
  const outcome = params.get("outcome");
  const clientQ = (params.get("client") || "").toLowerCase();
  const serial = (params.get("serial") || "").toLowerCase();
  const q = (params.get("q") || "").toLowerCase();
  const test = params.get("test");
  let limit = parseInt(params.get("limit"), 10);
  if (!(limit > 0)) limit = 100;
  limit = Math.min(limit, MAX_MESSAGES);

  const matches = [...state.messages].reverse().filter((m) => {
    if (outcome && m.outcome !== outcome) return false;
    if (test === "true" && !m.test) return false;
    if (test === "false" && m.test) return false;
    if (clientQ) {
      const who = `${m.sender.clientId} ${m.sender.ip}:${m.sender.port}`.toLowerCase();
      if (!who.includes(clientQ)) return false;
    }
    if (serial) {
      const s = m.cleaned && m.cleaned.serial_number != null ? String(m.cleaned.serial_number) : m.raw.text;
      if (!s.toLowerCase().includes(serial)) return false;
    }
    if (q && !JSON.stringify(m).toLowerCase().includes(q)) return false;
    return true;
  });
  return { total: matches.length, count: Math.min(limit, matches.length), messages: matches.slice(0, limit) };
}

async function handleRequest(req, res) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);

  if (!isAuthorized(req)) {
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="HMI Bridge", charset="UTF-8"', "Content-Type": "text/plain" });
    res.end("Login required");
    return;
  }

  const url = new URL(req.url, "http://localhost");
  const route = url.pathname;

  // Static page files
  if (req.method === "GET" && DASHBOARD_FILES[route]) {
    const { file, type } = DASHBOARD_FILES[route];
    fs.readFile(path.join(__dirname, file), (err, content) => {
      if (err) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end(`${file} was not found next to index.js`);
        return;
      }
      res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" });
      res.end(content);
    });
    return;
  }

  // Browsers ask for this automatically; answer "nothing" instead of a 404
  if (route === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }

  // Live stream: the browser stays connected and receives every change
  if (req.method === "GET" && route === "/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive"
    });
    const snapshot = {
      type: "snapshot",
      messages: state.messages,
      clients: clientList(),
      disconnects: state.disconnects,
      events: state.events,
      stats: getStats()
    };
    res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
    viewers.add(res);
    req.on("close", () => viewers.delete(res));
    return;
  }

  // JSON endpoints
  if (req.method === "GET" && route === "/api/messages") {
    return sendJson(res, 200, filterMessages(url.searchParams));
  }
  const byId = route.match(/^\/api\/messages\/([^/]+)$/);
  if (req.method === "GET" && byId) {
    const id = Number(byId[1]);
    const message = state.messages.find((m) => m.id === id);
    if (!message) return sendJson(res, 404, { error: `Message ${byId[1]} not found (only the last ${MAX_MESSAGES} are kept)` });
    return sendJson(res, 200, message);
  }
  if (req.method === "GET" && route === "/api/clients") {
    return sendJson(res, 200, { connected: clientList(), recentDisconnects: [...state.disconnects].reverse() });
  }
  if (req.method === "GET" && route === "/api/stats") {
    return sendJson(res, 200, getStats());
  }

  // "Try it out" for the HMI topic: runs a test message through the bridge.
  // Body: { "payload": "<text exactly as an HMI would send it>", "dryRun": true }
  if (route === "/api/test/publish") {
    if (req.method !== "POST") return sendJson(res, 405, { error: "Use POST" });
    // Requiring JSON blocks other websites from posting here with a plain form
    if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
      return sendJson(res, 415, { error: "Content-Type must be application/json" });
    }
    let input;
    try {
      input = JSON.parse(await readBody(req));
    } catch (err) {
      return sendJson(res, 400, { error: `Bad request body: ${err.message}` });
    }
    if (!input || typeof input.payload !== "string") {
      return sendJson(res, 400, { error: '"payload" must be a string' });
    }
    const dryRun = input.dryRun !== false;   // dry run unless explicitly turned off
    const record = newRecord({
      topic: HMI_TOPIC,
      payload: Buffer.from(input.payload, "utf8"),
      qos: 1,
      retain: false,
      sender: { clientId: "dashboard", ip: cleanIp(req.socket.remoteAddress), port: req.socket.remotePort },
      test: true,
      dryRun
    });
    await processRecord(record, input.payload);
    return sendJson(res, 200, record);
  }

  sendJson(res, 404, { error: "Not found" });
}

const webServer = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    log("error", `[Dashboard] Request failed: ${err.message}`);
    if (!res.headersSent) sendJson(res, 500, { error: err.message });
    else res.end();
  });
});

// Keeps idle browser connections from timing out
setInterval(() => {
  for (const res of viewers) res.write(": ping\n\n");
}, 25000);

webServer.on("error", (err) => {
  // The bridge keeps working even if the dashboard can't start
  console.error(`[Dashboard] Could not start on port ${DASHBOARD_PORT}: ${err.message}`);
});

webServer.listen(DASHBOARD_PORT, BROKER_HOST, () => {
  log("info", `[Dashboard] Open http://${SERVER_ADDRESS}:${DASHBOARD_PORT} in a browser`);
  if (AUTH_ENABLED) log("info", "[Dashboard] Login required (DASHBOARD_USER / DASHBOARD_PASS)");
  else if (DASHBOARD_USER || DASHBOARD_PASS) {
    log("warn", "[Dashboard] Only one of DASHBOARD_USER / DASHBOARD_PASS is set, so the login is OFF");
  }
  log("info", `[Bridge] Forwarding entries to ${API_URL}`);
});

// ---- Start everything ----
startBroker()
  .then(startBridge)
  .catch((err) => {
    console.error(`[Broker] Could not start: ${err.message}`);
    process.exit(1);
  });
