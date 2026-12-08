import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { ensureLocalLlm, localJson, localLlmAvailable, preferLocalStage, resetLocalHealthCache, setLocalProgressHook, stripThinking } from "../src/lib/providers/local-llm";

test("stripThinking removes Qwen think blocks", () => {
  assert.equal(stripThinking("<think>reasoning\nhere</think>\n{\"ok\":true}"), "{\"ok\":true}");
});

test("preferLocalStage respects LOCAL_LLM_URL and LOCAL_LLM_STAGES", () => {
  const prevUrl = process.env.LOCAL_LLM_URL;
  const prevStages = process.env.LOCAL_LLM_STAGES;
  try {
    delete process.env.LOCAL_LLM_URL;
    assert.equal(preferLocalStage("repair"), false);
    process.env.LOCAL_LLM_URL = "http://127.0.0.1:8080";
    delete process.env.LOCAL_LLM_STAGES;
    assert.equal(preferLocalStage("derive"), true);
    assert.equal(preferLocalStage("repair"), false);
    assert.equal(preferLocalStage("summary"), false);
  } finally {
    if (prevUrl === undefined) delete process.env.LOCAL_LLM_URL; else process.env.LOCAL_LLM_URL = prevUrl;
    if (prevStages === undefined) delete process.env.LOCAL_LLM_STAGES; else process.env.LOCAL_LLM_STAGES = prevStages;
  }
});

test("ensureLocalLlm waits then switches via fallback-control", async () => {
  const phases: string[] = [];
  let switching = true;
  let qwenUp = false;
  const control = http.createServer((req, res) => {
    if (req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ qwen: qwenUp, switching, target: switching ? "qwen" : null, locked: switching }));
      return;
    }
    if (req.url === "/switch-qwen" && req.method === "POST") {
      switching = false;
      qwenUp = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404); res.end();
  });
  const llama = http.createServer((req, res) => {
    if (req.url === "/health") {
      if (!qwenUp) { res.writeHead(503); res.end("down"); return; }
      res.writeHead(200); res.end("ok"); return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => control.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => llama.listen(0, "127.0.0.1", r));
  const cPort = (control.address() as { port: number }).port;
  const lPort = (llama.address() as { port: number }).port;
  const prev = {
    url: process.env.LOCAL_LLM_URL,
    ensure: process.env.LOCAL_LLM_ENSURE_QWEN,
    fb: process.env.LLAMA_FALLBACK_CONTROL_URL,
    tok: process.env.LLAMA_FALLBACK_TOKEN,
    timeout: process.env.LOCAL_LLM_ENSURE_TIMEOUT_MS,
  };
  try {
    process.env.LOCAL_LLM_URL = `http://127.0.0.1:${lPort}`;
    process.env.LOCAL_LLM_ENSURE_QWEN = "1";
    process.env.LLAMA_FALLBACK_CONTROL_URL = `http://127.0.0.1:${cPort}`;
    process.env.LLAMA_FALLBACK_TOKEN = "";
    process.env.LOCAL_LLM_ENSURE_TIMEOUT_MS = "15000";
    resetLocalHealthCache();
    setLocalProgressHook(async (phase) => { phases.push(phase); });
    // After one queued poll, unlock so ensure proceeds to switch.
    setTimeout(() => { switching = false; }, 50);
    assert.equal(await ensureLocalLlm(), true);
    assert.ok(phases.includes("queued") || phases.includes("switching") || phases.includes("running"));
    assert.ok(phases.includes("running"));
  } finally {
    setLocalProgressHook(null);
    resetLocalHealthCache();
    if (prev.url === undefined) delete process.env.LOCAL_LLM_URL; else process.env.LOCAL_LLM_URL = prev.url;
    if (prev.ensure === undefined) delete process.env.LOCAL_LLM_ENSURE_QWEN; else process.env.LOCAL_LLM_ENSURE_QWEN = prev.ensure;
    if (prev.fb === undefined) delete process.env.LLAMA_FALLBACK_CONTROL_URL; else process.env.LLAMA_FALLBACK_CONTROL_URL = prev.fb;
    if (prev.tok === undefined) delete process.env.LLAMA_FALLBACK_TOKEN; else process.env.LLAMA_FALLBACK_TOKEN = prev.tok;
    if (prev.timeout === undefined) delete process.env.LOCAL_LLM_ENSURE_TIMEOUT_MS; else process.env.LOCAL_LLM_ENSURE_TIMEOUT_MS = prev.timeout;
    control.close(); llama.close();
  }
});

test("localJson parses OpenAI-compatible response with think block and LaTeX escapes", async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = JSON.parse(body);
      assert.equal(parsed.chat_template_kwargs.enable_thinking, false);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { content: '<think>skip</think>{"title":"SVM","expr":"\\alpha + \\sum_i x_i"}' } }],
      }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address() as { port: number };
  const prevUrl = process.env.LOCAL_LLM_URL;
  try {
    process.env.LOCAL_LLM_URL = `http://127.0.0.1:${port}`;
    resetLocalHealthCache();
    assert.equal(await localLlmAvailable(true), true);
    const out = await localJson<{ title: string; expr: string }>("test prompt");
    assert.equal(out.title, "SVM");
    assert.equal(out.expr, "\\alpha + \\sum_i x_i");
  } finally {
    if (prevUrl === undefined) delete process.env.LOCAL_LLM_URL; else process.env.LOCAL_LLM_URL = prevUrl;
    resetLocalHealthCache();
    srv.close();
  }
});
