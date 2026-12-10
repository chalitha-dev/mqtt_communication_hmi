# HMI defect bridge

MQTT bridge between the factory HMI touchscreens and the defect-tracking REST API,
with a built-in inspector page (Swagger-style) that shows every message, its sender
and what happened to it.

```
HMI ──MQTT──> factory/fwl/defect_entry ──> bridge ──HTTP POST──> defect API
HMI <──MQTT── factory/fwl/defect_result <── {"value":1} saved / {"value":0} not saved
```

## Run

```
npm install          # first time only (no internet needed afterwards)
npm start            # same as: node index.js
```

Open the inspector at **http://192.168.1.246:8080**

HMIs connect to the MQTT broker at **192.168.1.246:1883**.

### With pm2

```
pm2 start index.js --name hmi-mqtt-bridge   # first time
pm2 stop all
pm2 start hmi-mqtt-bridge
pm2 restart hmi-mqtt-bridge
pm2 logs hmi-mqtt-bridge
```

To pass environment variables with pm2, set them in the shell before `pm2 start`
(or `pm2 restart hmi-mqtt-bridge --update-env` after changing them).

## Environment variables

All are optional. Without any of them the bridge behaves as before.

| Variable | Default | Meaning |
|---|---|---|
| `API_URL` | `http://192.168.2.128:3000/api/v1/deffect/torepair` | Where defect entries are POSTed |
| `DASHBOARD_USER` / `DASHBOARD_PASS` | *(not set)* | When **both** are set, the inspector asks for this username/password (HTTP Basic Auth). When not set, the page is open to anyone on the network. |
| `MQTT_PORT` | `1883` | MQTT broker port |
| `DASHBOARD_PORT` | `8080` | Inspector web page port |
| `SERVER_ADDRESS` | `192.168.1.246` | Address shown on the page (display only) |

Windows PowerShell example:

```
$env:DASHBOARD_USER = "admin"; $env:DASHBOARD_PASS = "choose-a-password"; node index.js
```

Basic Auth over plain http is not encrypted, so only use it on the trusted factory LAN.

## The inspector page

- **MQTT topics**: the HMI topic and the result topic, with payload schema, example, possible replies and the latest messages.
  *Try it out* on `PUBLISH factory/fwl/defect_entry` sends a test entry through the real bridge logic.
  **Dry run** is on by default: every step runs except the real API call. With dry run off a real record is created (you are asked to confirm).
  Test results are never published to the HMIs.
- **Live traffic**: every message received by the broker, newest first, with filters. Click one to see
  Request from HMI → Cleaned payload → API request → API response → Result to HMI, with Copy / Copy as curl buttons.
- **Connected clients**: who is connected (client ID, IP:port, since when, messages published) and recent disconnects.
- **Upstream API**: the exact request the bridge sends and the recent calls.
- **Dashboard HTTP endpoints**: JSON endpoints you can call from the page or with curl:
  - `GET /api/messages` (filters: `outcome`, `client`, `serial`, `q`, `test`, `limit`)
  - `GET /api/messages/:id`
  - `GET /api/clients`
  - `GET /api/stats`
  - `GET /events` (live stream used by the page)
  - `POST /api/test/publish` (used by *Try it out*: `{"payload":"<text>","dryRun":true}`)

Everything is kept in memory (last 500 messages, 50 disconnects, 200 log lines) and cleared on restart.
Payloads and API bodies longer than 8192 characters are stored truncated and marked as such.

## Tests

```
npm test
```

Starts a mock API (answers 201, then 500, then times out) and the bridge on test ports
(MQTT 18830, HTTP 18080), connects as a fake HMI `HMI_panel_1` and checks every message, reply and endpoint.
The mock API can also be run alone: `npm run mock-api` (port 3999), then start the bridge with
`API_URL=http://127.0.0.1:3999/api/v1/deffect/torepair`.

## Firewall

Allow inbound TCP **1883** (MQTT, from the HMIs) and **8080** (inspector, from browsers) on the server.
The server also needs outbound access to 192.168.2.128:3000.
