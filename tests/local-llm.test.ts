import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { localJson, localLlmAvailable, preferLocalStage, resetLocalHealthCache, stripThinking } from "../src/lib/providers/local-llm";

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
