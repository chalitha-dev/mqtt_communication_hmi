// Mock defect API for testing. Answers POST /api/v1/deffect/torepair in turn with:
//   1st call: 201 Created, 2nd call: 500 error, 3rd call: no answer (bridge times out), then repeats.
// Run on its own:  node test/mock-api.js 3999
// then start the bridge with API_URL=http://127.0.0.1:3999/api/v1/deffect/torepair
const http = require("http");

function startMockApi(port = 3999) {
  const calls = [];   // every request received: { method, url, headers, body }
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const n = calls.length % 3;
      calls.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (n === 0) {
        res.writeHead(201, { "Content-Type": "application/json", "X-Mock": "created" });
        res.end(JSON.stringify({ ok: true, id: calls.length, received: JSON.parse(body || "null") }));
      } else if (n === 1) {
        res.writeHead(500, { "Content-Type": "application/json", "X-Mock": "error" });
        res.end(JSON.stringify({ ok: false, error: "Simulated database failure" }));
      }
      // n === 2: never answer, so the bridge's 5 s timeout fires
    });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ server, calls })));
}

module.exports = { startMockApi };

if (require.main === module) {
  const port = Number(process.argv[2]) || 3999;
  startMockApi(port).then(() => console.log(`Mock API on http://127.0.0.1:${port}/api/v1/deffect/torepair (201 → 500 → timeout)`));
}
