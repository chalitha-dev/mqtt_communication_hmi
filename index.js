const AedesLib = require("aedes");
const net = require("net");
const mqtt = require("mqtt");
const axios = require("axios");

// ---- Configuration ----
const BROKER_PORT = 1883;
const BROKER_HOST = "0.0.0.0";
const BROKER_URL = `mqtt://127.0.0.1:${BROKER_PORT}`;
const HMI_TOPIC = "factory/fwl/defect_entry";      // HMI publishes entries here
const RESULT_TOPIC = "factory/fwl/defect_result";  // Bridge publishes 1 or 0 here
const API_URL = "http://192.168.2.128:3000/api/v1/deffect/torepair";
const REQUIRED_FIELDS = ["operator_id", "serial_number", "department", "defect_code"];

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

// ---- 1. Embedded MQTT broker ----
const aedes =
  typeof AedesLib.createBroker === "function" ? AedesLib.createBroker()
  : AedesLib.Aedes ? new AedesLib.Aedes()
  : AedesLib();

aedes.on("client", (c) => console.log(`[Broker] Client connected: ${c.id}`));
aedes.on("clientDisconnect", (c) => console.log(`[Broker] Client disconnected: ${c.id}`));
aedes.on("clientError", (c, err) => console.error(`[Broker] Client error (${c && c.id}): ${err.message}`));
aedes.on("connectionError", (c, err) => console.error(`[Broker] Connection error: ${err.message}`));

const brokerServer = net.createServer(aedes.handle);

brokerServer.on("error", (err) => {
  console.error(`[Broker] Failed to start on port ${BROKER_PORT}: ${err.message}`);
  if (err.code === "EADDRINUSE") {
    console.error("[Broker] Another process is using this port. Stop it or change BROKER_PORT.");
  }
  process.exit(1);
});

brokerServer.listen(BROKER_PORT, BROKER_HOST, () => {
  console.log(`[Broker] MQTT broker listening on ${BROKER_HOST}:${BROKER_PORT}`);
});

// ---- 2. Bridge client ----
const client = mqtt.connect(BROKER_URL, {
  clientId: "standalone_hmi_bridge_01",
  reconnectPeriod: 2000,
  connectTimeout: 5000
});

client.on("error", (err) => {
  console.error(`[MQTT] Client error: ${err.message}`);
});

client.on("connect", () => {
  console.log(`[MQTT] Bridge connected to ${BROKER_URL}`);
  client.subscribe(HMI_TOPIC, { qos: 1 }, (err) => {
    if (err) {
      console.error(`[MQTT] Subscribe failed: ${err.message}`);
    } else {
      console.log(`[MQTT] Listening for HMI inputs on: ${HMI_TOPIC}`);
    }
  });
});

// Send 1 (success) or 0 (failure) back to the HMI as JSON: {"value":1} or {"value":0}
function sendResult(ok) {
  const message = JSON.stringify({ value: ok ? 1 : 0 });
  client.publish(RESULT_TOPIC, message, { qos: 1, retain: false }, (err) => {
    if (err) {
      console.error(`[MQTT] Could not publish result: ${err.message}`);
    } else {
      console.log(`[MQTT] Result sent to ${RESULT_TOPIC}: ${message}`);
    }
  });
}

// ---- 3. Extract defect data, forward to the API, reply to the HMI ----
client.on("message", async (topic, message) => {
  const raw = message.toString();
  console.log(`\n[HMI -> MQTT] Received on ${topic}: ${raw}`);

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.error("[Bridge] Invalid JSON, dropped:", err.message);
    sendResult(false);
    return;
  }

  // Handshake/config messages are not entries, so no result is sent for them
  if (!REQUIRED_FIELDS.some((f) => f in parsed)) {
    console.warn("[Bridge] Not a defect entry, skipped.");
    return;
  }

  const payload = normalizeDefect(parsed);

  const missing = REQUIRED_FIELDS.filter((f) => payload[f] === null);
  if (missing.length > 0) {
    console.warn(`[Bridge] Incomplete entry, missing: ${missing.join(", ")}. Not sent.`);
    sendResult(false);
    return;
  }

  console.log("[Bridge] Sending payload:", JSON.stringify(payload));

  try {
    const response = await axios.post(API_URL, payload, {
      headers: { "Content-Type": "application/json" },
      timeout: 5000
    });
    console.log(`[MQTT -> API] Success (${response.status}):`, response.data);
    sendResult(true);
  } catch (error) {
    if (error.response) {
      console.error(`[API Error] Status ${error.response.status}:`, error.response.data);
    } else {
      console.error(`[Bridge Error] Could not reach API at ${API_URL}: ${error.message}`);
    }
    sendResult(false);
  }
});