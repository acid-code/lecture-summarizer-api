/**
 * Optional local OpenAI-compatible LLM client (e.g. llama-server running Qwen3.6-35B-A3B on the mini-PC).
 * - Configured via LOCAL_LLM_URL (e.g. http://host.docker.internal:8080). Unset = disabled.
 * - LOCAL_LLM_STAGES (default "repair,derive"): stages that try local LLM first before Gemini.
 * - Also acts as an automatic fallback whenever Gemini hits daily quota (RPD) or overload (503/RPM).
 * - Fast cached health check (2s timeout, 15s TTL) so a stopped llama-server never stalls Gemini.
 */
import { extractJson, repairJsonEscapes } from "./gemini";

export type LocalStage = "repair" | "derive" | "summary";

const baseUrl = () => (process.env.LOCAL_LLM_URL || "").trim().replace(/\/+$/, "");
const modelName = () => (process.env.LOCAL_LLM_MODEL || "local").trim();
const timeoutMs = () => Math.max(15_000, Number(process.env.LOCAL_LLM_TIMEOUT_MS || 180_000));

export function localLlmConfigured(): boolean {
  return !!baseUrl();
}

export function preferLocalStage(stage: LocalStage): boolean {
  if (!baseUrl()) return false;
  const raw = (process.env.LOCAL_LLM_STAGES ?? "derive").toLowerCase();
  if (/^(0|off|false|none)$/.test(raw.trim())) return false;
  return raw.split(",").map((s) => s.trim()).includes(stage);
}

let healthCache: { url: string; ok: boolean; at: number } | null = null;

/** Fast cached health probe so an offline llama-server is skipped immediately. */
export async function localLlmAvailable(force = false): Promise<boolean> {
  const url = baseUrl();
  if (!url) return false;
  const now = Date.now();
  if (!force && healthCache && healthCache.url === url && now - healthCache.at < 15_000) {
    return healthCache.ok;
  }
  let ok = false;
  try {
    const r = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2_000) });
    if (r.ok) ok = true;
    else {
      const m = await fetch(`${url}/v1/models`, { signal: AbortSignal.timeout(2_000) });
      ok = m.ok;
    }
  } catch {
    ok = false;
  }
  healthCache = { url, ok, at: now };
  return ok;
}

/** Strip Qwen `<think>...</think>` blocks if a server ignores enable_thinking: false. */
export function stripThinking(s: string): string {
  return s.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

export async function localJson<T>(prompt: string, opts: { maxTokens?: number; expectArray?: boolean } = {}): Promise<T> {
  const url = baseUrl();
  if (!url) throw new Error("LOCAL_LLM_URL not configured");
  const r = await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    signal: AbortSignal.timeout(timeoutMs()),
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: modelName(),
      temperature: 0.2,
      max_tokens: opts.maxTokens ?? 16384,
      // json_object grammar in llama-server forbids top-level JSON arrays (e.g. Repair[]).
      ...(opts.expectArray ? {} : { response_format: { type: "json_object" } }),
      // llama-server / Qwen3.5+ Jinja template switch to disable reasoning tokens for fast JSON.
      chat_template_kwargs: { enable_thinking: false },
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!r.ok) {
    healthCache = null;
    throw new Error(`local-llm HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  }
  const j = (await r.json()) as { choices?: { message?: { content?: string } }[] };
  const raw = stripThinking(j.choices?.[0]?.message?.content ?? "");
  if (!raw) throw new Error("local-llm returned empty content");
  const extracted = extractJson(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(extracted);
  } catch {
    parsed = JSON.parse(repairJsonEscapes(extracted));
  }
  if (opts.expectArray && !Array.isArray(parsed) && parsed && typeof parsed === "object") {
    const arr = Object.values(parsed as Record<string, unknown>).find(Array.isArray);
    if (arr) return arr as T;
  }
  return parsed as T;
}

export function resetLocalHealthCache() {
  healthCache = null;
}
