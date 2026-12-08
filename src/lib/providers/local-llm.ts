/**
 * Optional local OpenAI-compatible LLM client (e.g. llama-server running Qwen3.6-35B-A3B on the mini-PC).
 * - Configured via LOCAL_LLM_URL (e.g. http://host.docker.internal:8080). Unset = disabled.
 * - LOCAL_LLM_STAGES (default "repair,derive"): stages that try local LLM first before Gemini.
 * - Also acts as an automatic fallback whenever Gemini hits daily quota (RPD) or overload (503/RPM).
 * - When Qwen is down, optionally calls fallback-control (/switch-qwen) and reports queued/switching/running.
 * - Fast cached health check (2s timeout, 15s TTL) so a stopped llama-server never stalls Gemini
 *   unless LOCAL_LLM_ENSURE_QWEN=1 (then we wait/switch instead of skipping).
 */
import { readFileSync } from "node:fs";
import { extractJson, repairJsonEscapes } from "./gemini";

export type LocalStage = "repair" | "derive" | "summary";
/** Pending GPU states surfaced into job progress_detail.label for the Android UI. */
export type LocalLlmPhase = "queued" | "switching" | "running" | "gemini";

export type LocalProgress = (phase: LocalLlmPhase, label: string) => void | Promise<void>;

const baseUrl = () => (process.env.LOCAL_LLM_URL || "").trim().replace(/\/+$/, "");
const modelName = () => (process.env.LOCAL_LLM_MODEL || "local").trim();
const timeoutMs = () => Math.max(15_000, Number(process.env.LOCAL_LLM_TIMEOUT_MS || 180_000));
const ensureQwen = () => !/^(0|off|false|no)$/i.test((process.env.LOCAL_LLM_ENSURE_QWEN ?? "1").trim());
const fallbackControlUrl = () =>
  (process.env.LLAMA_FALLBACK_CONTROL_URL || process.env.FALLBACK_CONTROL_URL || "").trim().replace(/\/+$/, "");
const fallbackToken = () => {
  const inline = (process.env.LLAMA_FALLBACK_TOKEN || process.env.FALLBACK_CONTROL_TOKEN || "").trim();
  if (inline) return inline;
  const file = (process.env.LLAMA_FALLBACK_TOKEN_FILE || process.env.FALLBACK_CONTROL_TOKEN_FILE || "").trim();
  if (!file) return "";
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
};
const ensureTimeoutMs = () => Math.max(30_000, Number(process.env.LOCAL_LLM_ENSURE_TIMEOUT_MS || 300_000));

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

/** Optional progress hook set by the pipeline for the current job tick. */
let progressHook: LocalProgress | null = null;

export function setLocalProgressHook(hook: LocalProgress | null) {
  progressHook = hook;
}

export async function reportLocalPhase(phase: LocalLlmPhase, label: string) {
  try {
    await progressHook?.(phase, label);
  } catch (e) {
    console.warn("local-llm progress hook failed:", (e as Error).message);
  }
}

async function report(phase: LocalLlmPhase, label: string) {
  await reportLocalPhase(phase, label);
}

/** Fast cached health probe so an offline llama-server is skipped immediately (unless ensure is on). */
export async function localLlmAvailable(force = false): Promise<boolean> {
  const url = baseUrl();
  if (!url) return false;
  const now = Date.now();
  if (!force && healthCache && healthCache.url === url && now - healthCache.at < 15_000) {
    return healthCache.ok;
  }
  let ok = false;
  try {
    const root = url.replace(/\/v1$/, "");
    const modelsUrl = /\/v1$/.test(url) ? `${url}/models` : `${url}/v1/models`;
    const r = await fetch(`${root}/health`, { signal: AbortSignal.timeout(2_000) });
    if (r.ok) ok = true;
    else {
      const m = await fetch(modelsUrl, { signal: AbortSignal.timeout(2_000) });
      ok = m.ok;
    }
  } catch {
    ok = false;
  }
  healthCache = { url, ok, at: now };
  return ok;
}

function controlHeaders(): HeadersInit {
  const token = fallbackToken();
  return token ? { "X-Fallback-Token": token, "content-type": "application/json" } : { "content-type": "application/json" };
}

async function fallbackStatus(): Promise<{
  qwen?: boolean;
  switching?: boolean;
  target?: string | null;
  active?: string | null;
  locked?: boolean;
} | null> {
  const base = fallbackControlUrl();
  if (!base) return null;
  try {
    const r = await fetch(`${base}/status`, {
      method: "GET",
      headers: controlHeaders(),
      signal: AbortSignal.timeout(3_000),
    });
    if (!r.ok) {
      // Older fallback-control only accepted POST /status.
      const p = await fetch(`${base}/status`, {
        method: "POST",
        headers: controlHeaders(),
        signal: AbortSignal.timeout(3_000),
      });
      if (!p.ok) return null;
      return (await p.json()) as { qwen?: boolean; switching?: boolean; target?: string | null; active?: string | null; locked?: boolean };
    }
    return (await r.json()) as { qwen?: boolean; switching?: boolean; target?: string | null; active?: string | null; locked?: boolean };
  } catch {
    return null;
  }
}

/**
 * Make Qwen (:8080) healthy when possible: wait if another switch is in flight, else /switch-qwen.
 * Returns false if ensure is disabled, control URL missing, or the deadline expires.
 */
export async function ensureLocalLlm(onProgress: LocalProgress = report): Promise<boolean> {
  if (!baseUrl()) return false;
  if (await localLlmAvailable(true)) {
    await onProgress("running", "Local Qwen ready");
    return true;
  }
  if (!ensureQwen() || !fallbackControlUrl()) return false;

  const deadline = Date.now() + ensureTimeoutMs();
  // If a switch is already running (local-agent or another job), wait without stacking another switch.
  while (Date.now() < deadline) {
    const st = await fallbackStatus();
    if (await localLlmAvailable(true)) {
      await onProgress("running", "Local Qwen ready");
      return true;
    }
    if (st?.switching || st?.locked) {
      const who = st.target || st.active || "another model";
      await onProgress("queued", `Waiting for GPU (${who})`);
      await new Promise((r) => setTimeout(r, 2_000));
      continue;
    }
    break;
  }

  if (await localLlmAvailable(true)) return true;
  if (Date.now() >= deadline) return false;

  await onProgress("switching", "Switching to Qwen…");
  try {
    const r = await fetch(`${fallbackControlUrl()}/switch-qwen`, {
      method: "POST",
      headers: controlHeaders(),
      signal: AbortSignal.timeout(Math.max(60_000, deadline - Date.now())),
    });
    if (!r.ok) {
      console.warn(`fallback-control switch-qwen HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
      return false;
    }
  } catch (e) {
    console.warn("fallback-control switch-qwen failed:", (e as Error).message);
    return false;
  }

  while (Date.now() < deadline) {
    if (await localLlmAvailable(true)) {
      await onProgress("running", "Local Qwen ready");
      return true;
    }
    await onProgress("switching", "Loading Qwen into GTT…");
    await new Promise((r) => setTimeout(r, 2_000));
  }
  return false;
}

/** Strip Qwen `<think>...</think>` blocks if a server ignores enable_thinking: false. */
export function stripThinking(s: string): string {
  return s.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

export async function localJson<T>(prompt: string, opts: { maxTokens?: number; expectArray?: boolean } = {}): Promise<T> {
  const url = baseUrl();
  if (!url) throw new Error("LOCAL_LLM_URL not configured");
  const root = url.replace(/\/v1$/, "");
  await report("running", "Local Qwen…");
  const r = await fetch(`${root}/v1/chat/completions`, {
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
