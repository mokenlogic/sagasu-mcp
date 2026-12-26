import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import test from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_ENTRY = path.resolve(__dirname, "../dist/index.js");

function sendRpc(proc, msg) {
  proc.stdin.write(JSON.stringify(msg) + "\n");
}

function startMockSagasuApi() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/health") {
          res.end(JSON.stringify({ status: "ok", uptime_seconds: 1234, report_index: "ok" }));
          return;
        }
        if (req.headers.authorization !== "Bearer sg_live_test_mock_key_1234567890") {
          res.statusCode = 401;
          res.end(JSON.stringify({ detail: "Unauthorized" }));
          return;
        }
        if (req.url === "/v1/predict" && req.method === "POST") {
          const parsed = JSON.parse(body || "{}");
          res.end(JSON.stringify({
            model_version: "sagasu-v1",
            site_id: parsed.site?.site_id || "demo.example.com",
            bot_filtered: false,
            latency_ms: 4.8,
            n_questions: (parsed.questions || []).length,
            prefix_scrubbed_ok: true,
            usage: { input_tokens: 112, output_tokens: 0, total_tokens: 112 },
            predictions: (parsed.questions || []).map((q) => ({
              question_id: q.question_id || "custom",
              question_text: q.question_text,
              lang: q.lang || "en",
              probability: 0.71,
              logit: 0.89,
              verifiable_against_events: true,
              route: "fast_site_model",
              disclaimer: null,
              prior_used: true,
              compiled_rule_type: "leave_immediately",
              confirmation_hint: "Verifiable behavioral event prediction.",
            })),
          }));
          return;
        }
        if (req.url === "/v1/compile-question" && req.method === "POST") {
          const parsed = JSON.parse(body || "{}");
          res.end(JSON.stringify({
            question_text: parsed.question_text,
            lang: parsed.lang || "en",
            status: "verifiable",
            verifiable_against_events: true,
            route: "general_model",
            disclaimer: null,
            rule: { type: "visit_dest", dest: "cart_checkout" },
            confirmation_hint: "Verifiable checkout intent.",
          }));
          return;
        }
        if (req.url && req.url.startsWith("/v1/shadow/report")) {
          res.end(JSON.stringify({
            site_id: "demo.example.com",
            n_completed_human_sessions: 420,
            n_bot_sessions_filtered: 12,
            questions: {
              will_leave_immediately: { n_snapshots: 840, actual_rate: 0.42, mean_pred: 0.43, auc: 0.84, bias: 0.01 },
            },
            ad_tag_breakdown: [
              { tag: "ctx:promotion", n_sessions: 45, n_snapshots: 90, questions: { will_leave_immediately: { n_snapshots: 90, actual_rate: 0.31, mean_pred: 0.32, bias: 0.01 } } },
              { tag: "src:small", n_sessions: 3, n_snapshots: 5, questions: {} },
            ],
          }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ detail: "Not found" }));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test("Sagasu MCP server initializes, lists all 6 tools, and executes all 6 tools end-to-end", async () => {
  const mock = await startMockSagasuApi();
  const proc = spawn(process.execPath, [DIST_ENTRY], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      SAGASU_API_URL: mock.url,
      SAGASU_API_KEY: "sg_live_test_mock_key_1234567890",
    },
  });

  const responses = new Map();
  let buf = "";
  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const obj = JSON.parse(line);
      if (obj.id !== undefined) responses.set(obj.id, obj);
    }
  });

  const waitFor = (id, timeoutMs = 10_000) =>
    new Promise((resolve, reject) => {
      const start = Date.now();
      const iv = setInterval(() => {
        if (responses.has(id)) {
          clearInterval(iv);
          resolve(responses.get(id));
        } else if (Date.now() - start > timeoutMs) {
          clearInterval(iv);
          reject(new Error(`Timeout waiting for RPC id=${id}`));
        }
      }, 20);
    });

  try {
    sendRpc(proc, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke-test", version: "1.0.0" } },
    });
    const initRes = await waitFor(1);
    assert.equal(initRes.result.serverInfo.name, "sagasu-mcp-server");

    sendRpc(proc, { jsonrpc: "2.0", method: "notifications/initialized" });
    sendRpc(proc, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const listRes = await waitFor(2);
    const names = listRes.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "sagasu_compile_question",
      "sagasu_generate_probe",
      "sagasu_get_report",
      "sagasu_get_utm_cohorts",
      "sagasu_health_check",
      "sagasu_predict_intent",
    ]);

    // 1. sagasu_health_check
    sendRpc(proc, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "sagasu_health_check", arguments: {} } });
    const r3 = await waitFor(3);
    assert.ok(!r3.result.isError);
    assert.match(r3.result.content[0].text, /"status":\s*"ok"/);

    // 2. sagasu_predict_intent
    sendRpc(proc, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "sagasu_predict_intent",
        arguments: {
          site_id: "demo.example.com",
          ad_tags: ["ctx:promotion"],
          pages: [{ url: "/products/a", title: "Shoe", dwell_ms: 5000 }],
          questions: [{ question_id: "will_leave_immediately", question_text: "Will they leave?", lang: "en" }],
        },
      },
    });
    const r4 = await waitFor(4);
    assert.ok(!r4.result.isError);
    assert.match(r4.result.content[0].text, /"input_tokens":\s*112/);

    // 3. sagasu_compile_question
    sendRpc(proc, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "sagasu_compile_question", arguments: { question_text: "Will they checkout?", lang: "en" } },
    });
    const r5 = await waitFor(5);
    assert.ok(!r5.result.isError);
    assert.match(r5.result.content[0].text, /"verifiable_against_events":\s*true/);

    // 4. sagasu_get_report
    sendRpc(proc, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "sagasu_get_report", arguments: { site_id: "demo.example.com", since_hours: 24 } },
    });
    const r6 = await waitFor(6);
    assert.ok(!r6.result.isError);
    assert.match(r6.result.content[0].text, /"n_completed_human_sessions":\s*420/);

    // 5. sagasu_get_utm_cohorts (filters min_sessions=10 -> keeps ctx:promotion, drops src:small)
    sendRpc(proc, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "sagasu_get_utm_cohorts", arguments: { site_id: "demo.example.com", min_sessions: 10, prefix: "ctx" } },
    });
    const r7 = await waitFor(7);
    assert.ok(!r7.result.isError);
    assert.match(r7.result.content[0].text, /ctx:promotion/);
    assert.doesNotMatch(r7.result.content[0].text, /src:small/);

    // 6. sagasu_generate_probe
    sendRpc(proc, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "sagasu_generate_probe", arguments: { site_id: "demo.example.com", framework: "shopify", lang: "en" } },
    });
    const r8 = await waitFor(8);
    assert.ok(!r8.result.isError);
    assert.match(r8.result.content[0].text, /sagasu\.ai\/sdk\/probe\.js/);
  } finally {
    proc.kill();
    mock.server.close();
  }
});
