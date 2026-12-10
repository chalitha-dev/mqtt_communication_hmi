// End-to-end test: starts a mock API and the bridge (on test ports), connects
// as a fake HMI and checks every message, reply and dashboard endpoint.
// Run with:  npm test
const { spawn } = require("child_process");
const path = require("path");
const http = require("http");
const mqtt = require("mqtt");
const { startMockApi } = require("./mock-api");

const API_PORT = 3999;
const MQTT_PORT = 18830;
const HTTP_PORT = 18080;
const USER = "tester";
const PASS = "s3cret:with:colons";
const AUTH = "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64");
const ENTRY_TOPIC = "factory/fwl/defect_entry";
const RESULT_TOPIC = "factory/fwl/defect_result";

let failures = 0;
function check(ok, label) {
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${label}`);
  if (!ok) failures++;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Small HTTP helper (no extra dependencies)
function request(method, urlPath, { body, headers = {}, auth = true } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: HTTP_PORT, path: urlPath, method,
      headers: { ...(auth ? { Authorization: AUTH } : {}), ...headers } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function main() {
  const mock = await startMockApi(API_PORT);
  console.log("Mock API started");

  const bridge = spawn(process.execPath, [path.join(__dirname, "..", "index.js")], {
    env: { ...process.env, API_URL: `http://127.0.0.1:${API_PORT}/api/v1/deffect/torepair`,
      MQTT_PORT: String(MQTT_PORT), DASHBOARD_PORT: String(HTTP_PORT),
      DASHBOARD_USER: USER, DASHBOARD_PASS: PASS },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let bridgeOutput = "";
  bridge.stdout.on("data", (d) => (bridgeOutput += d));
  bridge.stderr.on("data", (d) => (bridgeOutput += d));

  try {
    await wait(1500);

    // ---- Fake HMI ----
    const hmi = mqtt.connect(`mqtt://127.0.0.1:${MQTT_PORT}`, { clientId: "HMI_panel_1" });
    await new Promise((resolve, reject) => { hmi.on("connect", resolve); hmi.on("error", reject); });
    const replies = [];
    hmi.subscribe(RESULT_TOPIC, { qos: 1 });
    hmi.on("message", (topic, msg) => replies.push(msg.toString()));
    await wait(300);
    const localPort = hmi.stream.localPort;

    // Sends one message and waits for a reply (or quiet time for "no reply")
    async function send(payload, expectReply) {
      const before = replies.length;
      hmi.publish(ENTRY_TOPIC, payload, { qos: 1 });
      const deadline = Date.now() + (expectReply ? 7000 : 1200);
      while (Date.now() < deadline && replies.length === before) await wait(50);
      if (!expectReply) await wait(200);
      return replies.slice(before);
    }

    const cases = [
      { name: "valid entry → API 201", payload: '{"operator_id":"1336","serial_number":"SN-001","department":"FWL","defect_code":"D17"}',
        reply: ['{"value":1}'], outcome: "saved", status: 201 },
      { name: "array-wrapped entry → API 500", payload: '{"operator_id":["1336"],"serial_number":[" SN-002 "],"department":["FWL"],"defect_code":["D9"]}',
        reply: ['{"value":0}'], outcome: "failed", status: 500, cleanedSerial: "SN-002" },
      { name: "missing field", payload: '{"operator_id":["1336"],"serial_number":["SN-003"],"department":[""]}',
        reply: ['{"value":0}'], outcome: "rejected", reason: /Missing: department, defect_code/ },
      { name: "invalid JSON", payload: '{"operator_id": ["1336", ', reply: ['{"value":0}'], outcome: "rejected", reason: /Invalid JSON/ },
      { name: "non-object 123", payload: "123", reply: [], outcome: "skipped" },
      { name: "handshake {\"hello\":1}", payload: '{"hello":1}', reply: [], outcome: "skipped" },
      { name: "valid entry → API timeout", payload: '{"operator_id":1336,"serial_number":"SN-004","department":"FWL","defect_code":"D1"}',
        reply: ['{"value":0}'], outcome: "failed", timeout: true },
      { name: "HTML in payload is stored as text", payload: '{"operator_id":"<img src=x onerror=alert(1)>","serial_number":"SN-005"}',
        reply: ['{"value":0}'], outcome: "rejected" }
    ];

    console.log("\nSending HMI messages as HMI_panel_1…");
    for (const c of cases) c.got = await send(c.payload, c.reply.length > 0);

    const list = await request("GET", "/api/messages?client=HMI_panel_1&limit=500");
    const records = list.json.messages.slice().reverse();   // oldest first
    check(records.length === cases.length, `recorded ${records.length} HMI messages (expected ${cases.length})`);

    cases.forEach((c, i) => {
      const r = records[i] || {};
      console.log(`\n[${c.name}]`);
      check(JSON.stringify(c.got) === JSON.stringify(c.reply), `HMI got ${JSON.stringify(c.got)} (expected ${JSON.stringify(c.reply)})`);
      check(r.outcome === c.outcome, `outcome ${r.outcome} (expected ${c.outcome})`);
      check(r.sender && r.sender.clientId === "HMI_panel_1", `client ID ${r.sender && r.sender.clientId}`);
      check(r.sender && r.sender.ip === "127.0.0.1" && r.sender.port === localPort,
        `sender ${r.sender && r.sender.ip}:${r.sender && r.sender.port} (expected 127.0.0.1:${localPort}, no ::ffff:)`);
      check(r.raw && r.raw.text === c.payload, "raw payload stored exactly as sent");
      check(r.size === Buffer.byteLength(c.payload) && r.qos === 1 && r.retain === false, `size ${r.size} B, QoS ${r.qos}, retain ${r.retain}`);
      if (c.status) {
        check(r.apiRequest && r.apiRequest.sent && r.apiRequest.method === "POST", "API request recorded as sent");
        check(r.apiRequest && /content-type/i.test(Object.keys(r.apiRequest.headers).join()), `request headers recorded: ${r.apiRequest && Object.keys(r.apiRequest.headers).join(", ")}`);
        check(r.apiResponse && r.apiResponse.status === c.status, `API status ${r.apiResponse && r.apiResponse.status}`);
        check(r.apiResponse && r.apiResponse.headers["x-mock"], "API response headers recorded");
        check(r.apiResponse && r.apiResponse.body.text.length > 0 && r.apiResponse.durationMs >= 0, `API body + time (${r.apiResponse && r.apiResponse.durationMs} ms)`);
      }
      if (c.cleanedSerial) check(r.cleaned && r.cleaned.serial_number === c.cleanedSerial, `cleaned serial "${r.cleaned && r.cleaned.serial_number}"`);
      if (c.timeout) check(r.apiResponse && r.apiResponse.error && r.apiResponse.durationMs >= 4900,
        `timeout recorded: ${r.apiResponse && r.apiResponse.code} "${r.apiResponse && r.apiResponse.error}" after ${r.apiResponse && r.apiResponse.durationMs} ms`);
      if (c.reason) check(c.reason.test(r.reason), `reason "${r.reason}"`);
      if (c.reply.length) check(r.resultToHmi && r.resultToHmi.published && r.resultToHmi.payload === c.reply[0], "result to HMI recorded as published");
      else check(r.resultToHmi === null, "no result recorded");
      if (!c.status && !c.timeout) check(r.apiRequest === null, "API not called");
    });

    // The exact body the mock API received equals the recorded request body
    const first = records[0];
    check(mock.calls[0] && mock.calls[0].body === first.apiRequest.body, `API received exactly the recorded body: ${mock.calls[0] && mock.calls[0].body}`);
    check(mock.calls[0] && mock.calls[0].headers["user-agent"] === first.apiRequest.headers["user-agent"], "recorded headers match the headers the API received");
    check(mock.calls.length === 3, `API called ${mock.calls.length} times (expected 3)`);

    // ---- Dashboard "Try it out" ----
    console.log("\n[Try it out: dry run]");
    const repliesBefore = replies.length;
    const dry = await request("POST", "/api/test/publish", { headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payload: '{"operator_id":["7"],"serial_number":["SN-T1"],"department":["FWL"],"defect_code":["D2"]}', dryRun: true }) });
    check(dry.status === 200 && dry.json.outcome === "dry-run", `outcome ${dry.json && dry.json.outcome}`);
    check(dry.json.test === true && dry.json.sender.clientId === "dashboard", "marked TEST, sender = dashboard");
    check(dry.json.apiRequest && dry.json.apiRequest.sent === false && dry.json.apiRequest.body === '{"operator_id":"7","serial_number":"SN-T1","department":"FWL","defect_code":"D2"}',
      "shows the body it would have sent");
    check(mock.calls.length === 3, "API NOT called during dry run");
    const dryBad = await request("POST", "/api/test/publish", { headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payload: '{"operator_id":["7"]}' }) });
    check(dryBad.json.outcome === "rejected" && dryBad.json.dryRun === true, "test validated like real traffic; dry run is the default");
    await wait(500);
    check(replies.length === repliesBefore, "test results NOT published to the HMI topic");

    console.log("\n[Try it out: real call]");
    const real = await request("POST", "/api/test/publish", { headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payload: '{"operator_id":"7","serial_number":"SN-T2","department":"FWL","defect_code":"D2"}', dryRun: false }) });
    check(real.json.outcome === "saved" && real.json.apiResponse.status === 201 && mock.calls.length === 4, "real test call reached the API (201)");

    // ---- Endpoints, auth and protection ----
    console.log("\n[Dashboard endpoints]");
    const one = await request("GET", `/api/messages/${first.id}`);
    check(one.status === 200 && one.json.id === first.id, "GET /api/messages/:id");
    check((await request("GET", "/api/messages/999999")).status === 404, "unknown id → 404");
    const tests = await request("GET", "/api/messages?test=true");
    check(tests.json.count === 3, `filter test=true → ${tests.json.count}`);
    const bySerial = await request("GET", "/api/messages?serial=SN-002");
    check(bySerial.json.count === 1 && bySerial.json.messages[0].outcome === "failed", "filter by serial");
    const byOutcome = await request("GET", "/api/messages?outcome=skipped");
    check(byOutcome.json.count === 2, "filter by outcome");
    const clients = await request("GET", "/api/clients");
    const me = clients.json.connected.find((c) => c.clientId === "HMI_panel_1");
    check(me && me.ip === "127.0.0.1" && me.published === cases.length, `GET /api/clients: HMI_panel_1 published ${me && me.published}`);
    check(clients.json.connected.some((c) => c.clientId === "standalone_hmi_bridge_01"), "bridge client listed");
    const stats = await request("GET", "/api/stats");
    check(stats.json.counts.saved === 2 && stats.json.counts.failed === 2 && stats.json.counts.dryRun === 1, `GET /api/stats counts ${JSON.stringify(stats.json.counts)}`);
    const page = await request("GET", "/");
    check(page.status === 200 && page.text.includes("HMI Bridge Inspector") && !/https?:\/\/(?!127)/.test(page.text.replace(/http:\/\/www\.w3\.org[^"]*/g, "")),
      "page served, no external URLs");
    check(/script-src 'self'/.test(page.headers["content-security-policy"]), "CSP header set");
    const js = await request("GET", "/dashboard.js");
    check(js.status === 200 && !/\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=|document\.write|https?:\/\//i.test(js.text.replace(/http:\/\/www\.w3\.org[^"]*/g, "").replace(/https?:\/\/\$\{/g, "")), "dashboard.js: no innerHTML, no CDN");
    check((await request("GET", "/api/stats", { auth: false })).status === 401, "no password → 401");
    check((await request("GET", "/api/stats", { auth: false, headers: { Authorization: "Basic " + Buffer.from("tester:wrong").toString("base64") } })).status === 401, "wrong password → 401");
    const form = await request("POST", "/api/test/publish", { headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "payload=x" });
    check(form.status === 415, "form posts refused (415)");

    // Disconnect history
    hmi.end();
    await wait(500);
    const after = await request("GET", "/api/clients");
    check(after.json.recentDisconnects.some((c) => c.clientId === "HMI_panel_1" && c.disconnectedAt), "disconnect recorded in history");
  } finally {
    bridge.kill();
    mock.server.closeAllConnections && mock.server.closeAllConnections();
    mock.server.close();
  }

  if (failures) {
    console.log("\n---- bridge output ----\n" + bridgeOutput);
    console.log(`\n${failures} check(s) FAILED`);
    process.exit(1);
  }
  console.log("\nAll checks passed.");
  process.exit(0);
}

main().catch((err) => { console.error(err); process.exit(1); });
