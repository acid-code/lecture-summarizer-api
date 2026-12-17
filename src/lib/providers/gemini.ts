import { slidesForSummary } from "./prompts";
import { GoogleGenAI, createPartFromUri, type Part } from "@google/genai";
import { readFileUrl } from "../storage";
import { clipper } from "./clip";
import { applyRepairs, repairPrompt, spellingPrompt, summaryPrompt, deriveSummaryPrompt, NO_NIQQUD, summaryTooShort, summaryOvergrown, spokenSectionCount, expandNote, shrinkNote, depthTargets } from "./prompts";
import { hierarchicalStep } from "./hierarchical";
import type { AiProvider, Repair, LectureSummary, Transcript, WindowTranscript } from "./types";

/**
 * Model ladder, smartest first (flash before flash-lite). The flash models have the smaller free-tier daily quota
 * (~5 RPM / 20 RPD vs ~15 RPM / 500 RPD for lite), so an RPD-exhausted flash model is skipped (persisted cooldown)
 * and the lite models remain the fallback. GEMINI_MODEL / GEMINI_FALLBACK_MODELS override.
 */
export const DEFAULT_LADDER = ["gemini-3.8-flash", "gemini-flash-latest", "gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"];
export const models = () => {
  const primary = process.env.GEMINI_MODEL || DEFAULT_LADDER[0];
  const fb = process.env.GEMINI_FALLBACK_MODELS !== undefined
    ? process.env.GEMINI_FALLBACK_MODELS.split(",").map((m) => m.trim()).filter(Boolean)
    : DEFAULT_LADDER;
  return [...new Set([primary, ...fb])];
};
export const QUOTA_MSG = "All Gemini models have hit their daily quota (RPD); retry after 00:00 UTC";
export class QuotaError extends Error { constructor() { super(QUOTA_MSG); } }
import { availableModels, markExhausted, isDailyQuota, isQuotaError, retryDelaySec } from "./quota";
export { cooldowns } from "./quota";
const INLINE_MAX = 15 * 1024 * 1024; // inline small files (request limit ~20 MB); larger go through the Files API
import { geminiKeys, keyId, keyPool, maskKey } from "./keys";
import { backoffMs, classifyGeminiError, GeminiOverloadedError, overloadFallback } from "./overload";
import { ensureLocalLlm, localJson, localLlmAvailable, preferLocalStage, reportLocalPhase, type LocalStage } from "./local-llm";
export { GeminiOverloadedError } from "./overload";
const clients = new Map<string, GoogleGenAI>();
const clientFor = (key: string) => { let c = clients.get(key); if (!c) clients.set(key, c = new GoogleGenAI({ apiKey: key })); return c; };
/** Client for the first non-skipped key (used for Files API uploads). */
const client = () => { const k = keyPool.available(geminiKeys())[0] ?? geminiKeys()[0]; if (!k) throw new Error("GEMINI_API_KEY(S) not set"); return clientFor(k); };

/** Upload a stored file (Blob URL or local:) to the Gemini Files API and wait until ACTIVE. */
async function uploadToGemini(ai: GoogleGenAI, url: string, fallbackMime: string): Promise<Part> {
  const { data, mime } = await readFileUrl(url);
  const mimeType = mime && mime !== "application/octet-stream" ? mime : fallbackMime;
  if (data.length <= INLINE_MAX) return { inlineData: { mimeType, data: data.toString("base64") } };
  const file = await ai.files.upload({ file: new Blob([new Uint8Array(data)], { type: mimeType }), config: { mimeType } });
  let f = file;
  for (let i = 0; i < 60 && f.state === "PROCESSING"; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    f = await ai.files.get({ name: file.name! });
  }
  if (f.state === "FAILED") throw new Error("Gemini file processing failed");
  return createPartFromUri(f.uri!, f.mimeType || mimeType);
}

/**
 * Model-major, key-minor: for each model on the ladder (smartest first), every key is tried before moving down to
 * the next model. The starting key rotates round-robin per request, so all keys share the load.
 * - Daily quota (RPD) 429 → persist cooldown for that model#key, next key (same model).
 * - RPM 429, 503/overloaded, transient 5xx → next key (same model) right away; next model once every key failed.
 * - Invalid/revoked key → next key.
 * - Every model#key exhausted by daily quota → QuotaError. Anything busy/rate-limited → GeminiOverloadedError
 *   (the pipeline soft-holds the job and auto-retries; never a hard failure).
 * Cooldown rows are per key (`model#keyId`), so one key's RPD doesn't block the others.
 */
let rrStart = 0;
async function withRetry<T>(f: (model: string, ai: GoogleGenAI) => Promise<T>): Promise<T> {
  const pool = keyPool.available(geminiKeys());
  if (!pool.length) throw new QuotaError();
  const off = rrStart++ % pool.length;
  const keys = [...pool.slice(off), ...pool.slice(0, off)];
  const ladder = models();
  const { available } = await availableModels(ladder.flatMap((m) => keys.map((k) => `${m}#${keyId(k)}`)));
  let authErr: Error | undefined, sawDaily = false, sawBusy = false;
  for (const model of ladder) {
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i], kid = keyId(key), slot = `${model}#${kid}`;
      if (!available.includes(slot)) { sawDaily = true; continue; }
      const tag = `gemini model=${model} key#${i}(${kid})`;
      try { return await f(model, clientFor(key)); } catch (e) {
        const msg = (e as Error).message ?? "";
        const kind = classifyGeminiError(msg);
        if (kind === "auth") { authErr = new KeyAuthError(`${tag}: ${msg.slice(0, 200)}`); console.warn(`${tag}: auth error, trying next key`); continue; }
        if (kind === "daily_quota") {
          sawDaily = true;
          await markExhausted(slot, msg);
          console.warn(`${tag}: daily quota (RPD) hit, trying next key (same model)`);
          continue;
        }
        if (kind === "rpm" || kind === "overloaded" || kind === "transient") {
          sawBusy = true;
          console.warn(`${tag}: ${kind}, trying next key (same model)`);
          continue;
        }
        throw e;
      }
    }
  }
  if (authErr && !sawDaily && !sawBusy) throw new Error(authErr.message);
  if (sawBusy) throw new GeminiOverloadedError(ladder);
  throw new QuotaError();
}
class KeyAuthError extends Error {}

/** Strip markdown fences and extract the first balanced JSON object/array from model text. */
export function extractJson(text: string): string {
  const t = text.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "").trim();
  const start = t.search(/[[{]/);
  if (start < 0) return t;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < t.length; i++) {
    const c = t[i];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "{" || c === "[") depth++;
    else if ((c === "}" || c === "]") && --depth === 0) return t.slice(start, i + 1);
  }
  return t.slice(start); // unbalanced (truncated) — let JSON.parse report it
}

export class BadJsonError extends Error {
  constructor(message: string, public raw: string) { super(message); }
}

async function rawJson(contents: (Part | string)[], schema?: object, maxOutputTokens = 65536): Promise<string> {
  const r = await withRetry((model, ai) => ai.models.generateContent({
    model, contents, config: { responseMimeType: "application/json", maxOutputTokens, ...(schema ? { responseSchema: schema } : {}) },
  }));
  return r.text ?? "";
}

/** Gemini sometimes wraps the summary object in a top-level array (`[{title,sections,...}]`); the renderer then saw no
 * title/sections and emitted a one-page PDF with only the empty glossary heading. Unwrap to the first object. */
export function unwrapSummary<T>(x: T): T {
  let v: unknown = x;
  while (Array.isArray(v) && v.length && typeof v[0] === "object") v = v.find((o) => o && typeof o === "object" && "sections" in o) ?? v[0];
  return v as T;
}

/**
 * Fix invalid backslash escapes (e.g. LaTeX `\alpha`, `\sum`, `\left`, `\(`, `\underline`) and raw control
 * characters inside JSON string literals. Only called as a fallback when strict `JSON.parse` fails.
 */
export function repairJsonEscapes(s: string): string {
  let out = "";
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (!inStr) {
      out += c;
      if (c === '"') inStr = true;
      continue;
    }
    if (c === '"') {
      out += c;
      inStr = false;
      continue;
    }
    if (c === "\\") {
      const nx = s[i + 1];
      if (nx === undefined) { out += "\\\\"; continue; }
      if (nx === '"' || nx === "\\" || nx === "/" || nx === "b" || nx === "f" || nx === "n" || nx === "r" || nx === "t") {
        out += "\\" + nx; i++; continue;
      }
      if (nx === "u" && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) {
        out += s.slice(i, i + 6); i += 5; continue;
      }
      // Invalid escape (typically LaTeX like \alpha, \sum, \left, \(, \underline): double the backslash.
      out += "\\\\" + nx; i++; continue;
    }
    if (c === "\n") { out += "\\n"; continue; }
    if (c === "\r") { out += "\\r"; continue; }
    if (c === "\t") { out += "\\t"; continue; }
    out += c;
  }
  return out;
}

function parse<T>(raw: string): T {
  const extracted = extractJson(raw);
  try { return JSON.parse(extracted) as T; } catch (firstErr) {
    try { return JSON.parse(repairJsonEscapes(extracted)) as T; } catch {
      throw new BadJsonError(`invalid JSON from Gemini (${raw.length} chars): ${(firstErr as Error).message}`, raw);
    }
  }
}

/** Generate + parse JSON; on invalid/truncated JSON re-ask (GEMINI_JSON_RETRIES, default 2) then try a repair prompt. */
async function json<T>(contents: (Part | string)[], schema?: object, opts: { repair?: boolean; maxOutputTokens?: number } = {}): Promise<T> {
  const tries = Number(process.env.GEMINI_JSON_RETRIES || 2);
  let last: BadJsonError | undefined;
  for (let i = 0; i < tries; i++) {
    const raw = await rawJson(contents, schema, opts.maxOutputTokens);
    try { return parse<T>(raw); } catch (e) { if (!(e instanceof BadJsonError)) throw e; last = e; console.warn(e.message); }
  }
  if (opts.repair !== false && last && last.raw.length < 200_000) {
    const fixed = await rawJson([`The following JSON is invalid or truncated. Return ONLY the corrected, complete, valid JSON with the same ` +
      `structure (close any truncated arrays/objects; drop an incomplete last item). Do not add commentary.\n\n${last.raw}`], schema);
    try { return parse<T>(fixed); } catch (e) { if (!(e instanceof BadJsonError)) throw e; last = e; }
  }
  throw last!;
}

const transcriptSchema = {
  type: "OBJECT",
  properties: {
    language: { type: "STRING" },
    audioEnded: { type: "BOOLEAN" },
    segments: { type: "ARRAY", items: { type: "OBJECT", properties: {
      start: { type: "NUMBER" }, end: { type: "NUMBER" }, text: { type: "STRING" } }, required: ["start", "end", "text"] } },
  },
  required: ["language", "segments"],
};
const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const MIN_SPLIT_SEC = 60;
/** Output cap for one ASR call: generous for real speech (~10 tokens/s incl. JSON) but stops degenerate repetition
 *  loops (seen: 70k+ chars of a repeated phrase over a silent tail) from running for minutes and burning quota. */
const asrTokenCap = (ws?: number, we?: number) => ws !== undefined && we !== undefined ? Math.min(65536, Math.max(4096, Math.round((we - ws) * 30))) : 65536;
/** Pull every complete {start,end,text} object out of truncated/invalid transcript JSON. */
export function salvageSegments(raw: string): { start: number; end: number; text: string }[] {
  const out: { start: number; end: number; text: string }[] = [];
  const re = /\{\s*"start"\s*:\s*([\d.]+)\s*,\s*"end"\s*:\s*([\d.]+)\s*,\s*"text"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/g;
  for (const m of raw.matchAll(re)) { try { out.push({ start: +m[1], end: +m[2], text: JSON.parse(`"${m[3]}"`) }); } catch { /* skip */ } }
  // Drop a degenerate loop: stop at the 3rd consecutive repeat of the same text.
  return out.filter((s, i) => !(i >= 2 && s.text === out[i - 1].text && s.text === out[i - 2].text));
}

/** Route a JSON text prompt through local LLM when preferred (or as fallback on Gemini quota/overload). */
async function hybridJson<T>(stage: LocalStage, prompt: string, opts: { maxTokens?: number; expectArray?: boolean } = {}): Promise<T> {
  if (preferLocalStage(stage)) {
    const ready = (await localLlmAvailable()) || (await ensureLocalLlm());
    if (ready) {
      try {
        return await localJson<T>(prompt, opts);
      } catch (e) {
        console.warn(`local-llm ${stage} failed, falling back to Gemini: ${(e as Error).message}`);
      }
    }
  }
  try {
    await reportLocalPhase("gemini", "Gemini fallback…");
    return await json<T>([prompt]);
  } catch (e) {
    if (e instanceof QuotaError || e instanceof GeminiOverloadedError) {
      const ready = (await localLlmAvailable(true)) || (await ensureLocalLlm());
      if (ready) {
        console.warn(`gemini ${stage} unavailable (${(e as Error).message.slice(0, 80)}), falling back to local-llm`);
        return await localJson<T>(prompt, opts);
      }
    }
    throw e;
  }
}

export const geminiProvider: AiProvider = {
  name: "gemini",
  async transcribe(audio, ctx): Promise<WindowTranscript> {
    const ai = client();
    const hints = slidesForSummary(ctx.slidesText,4000,2000);
    const LANG = `Transcribe this university lecture audio ("${ctx.title}"). The speaker mixes Hebrew and English, often inside ` +
      `the same sentence (Hebrew with English technical terms/phrases, sometimes whole English sentences): write Hebrew words in ` +
      `Hebrew script and English words in Latin script exactly as spoken; never translate or transliterate either way. ` +
      `${NO_NIQQUD} Slide text for spelling hints:\n${hints}\n`;
    const TAIL = `Return JSON {"language":"he","segments":[{"start":seconds,"end":seconds,"text":string}]} with one segment per ` +
      `sentence (~5-15s each). Transcribe every word verbatim (no summarizing, no skipping). start/end must be the real ` +
      `moments the words are spoken, measured from the audio itself; do not space timestamps evenly. ` +
      `If there is no speech, return {"language":"he","segments":[]}.`;
    // Preferred path: cut each window with ffmpeg and send only that clip (timestamps clip-relative, offset by ws here).
    // Fallback (no ffmpeg / ffmpeg error): whole file + "transcribe only MM:SS-MM:SS" prompt as before.
    const windowed = audio.windowStart !== undefined && audio.windowEnd !== undefined;
    let src: { data: Buffer; mime?: string } | undefined;
    let clip: Awaited<ReturnType<typeof clipper>> | null = null;
    if (windowed) {
      try { src = await readFileUrl(audio.url); clip = await clipper(src.data); }
      catch (e) { clip = null; console.warn(`ASR clip: ffmpeg unavailable, falling back to whole-file time-range prompt: ${(e as Error).message}`); }
    }
    let wholePart: Part | undefined;
    const whole = async () => (wholePart ??= await uploadToGemini(ai, audio.url, audio.mime));
    const askClip = async (ws: number, we: number): Promise<WindowTranscript | null> => {
      if (!clip) return null;
      let bytes: Buffer | null;
      try { bytes = await clip.cut(ws, we); }
      catch (e) { console.warn(`ASR clip ${fmt(ws)}-${fmt(we)}: cut failed, falling back to whole-file prompt: ${(e as Error).message}`); return null; }
      if (!bytes) return { language: "he", segments: [], audioEnded: true };
      const part: Part = { inlineData: { mimeType: "audio/mp4", data: bytes.toString("base64") } };
      const call = () => json<WindowTranscript>([part, LANG +
        `This clip is ${Math.round(we - ws)}s long. Transcribe ALL speech in this clip from its very beginning to its end; ` +
        `timestamps are seconds from the start of THIS clip (0 = clip start). ` +
        (audio.prevText ? `The clip may begin mid-sentence; the previous part ended with: «${audio.prevText}». Do not repeat those words. ` : "") +
        TAIL], transcriptSchema, { repair: false, maxOutputTokens: asrTokenCap(ws, we) });
      let t: WindowTranscript;
      try { t = await call(); } catch (e) {
        // Salvage/repair here so clip-relative times get offset; otherwise let run() split the window.
        if (!(e instanceof BadJsonError)) throw e;
        const salvaged = salvageSegments(e.raw);
        if (salvaged.length >= 2) { console.warn(`ASR clip: salvaged ${salvaged.length} segments from invalid JSON`); t = { language: "he", segments: salvaged }; }
        else if (we - ws > MIN_SPLIT_SEC * 2) throw e;
        else t = parse<WindowTranscript>(await rawJson([`The following JSON is invalid or truncated. Return ONLY corrected, complete, ` +
          `valid JSON with the same structure (drop an incomplete last item).\n\n${e.raw}`], transcriptSchema));
      }
      const segs = (t.segments ?? []).map((s) => typeof s.start === "number" && typeof s.end === "number"
        ? { ...s, start: Math.min(we, s.start + ws), end: Math.min(we, s.end + ws) } : s);
      return { ...t, segments: segs, audioEnded: t.audioEnded };
    };
    const ask = async (ws?: number, we?: number) => (ws !== undefined && we !== undefined ? await askClip(ws, we) : null) ??
      json<WindowTranscript>([await whole(), LANG +
        (ws !== undefined && we !== undefined
          ? `ONLY transcribe the part of the audio from ${fmt(ws)} to ${fmt(we)} (${ws}s-${we}s). Timestamps must be absolute ` +
            `seconds from the start of the file. If the audio ends before ${fmt(ws)}, return {"language":"he","segments":[],"audioEnded":true}. `+
            (audio.prevText ? `Everything before ${fmt(ws)} is ALREADY transcribed; it ended with: «${audio.prevText}». Do NOT transcribe ` +
              `those words again: start with the speech that follows them, at or after ${fmt(ws)}. ` : "")
          : "") + TAIL,
    ], transcriptSchema, { repair: false, maxOutputTokens: asrTokenCap(ws, we) });

    // On persistent bad JSON: split the window in half and merge; at the minimum size try the repair path.
    const run = async (ws?: number, we?: number): Promise<WindowTranscript> => {
      try { return await ask(ws, we); } catch (e) {
        if (!(e instanceof BadJsonError)) throw e;
        // Truncated output (often a repetition loop hitting the token cap): keep the complete segments, no extra calls.
        const salvaged = salvageSegments(e.raw);
        if (salvaged.length >= 2) { console.warn(`ASR: salvaged ${salvaged.length} segments from invalid JSON`); return { language: "he", segments: salvaged }; }
        if (ws !== undefined && we !== undefined && we - ws > MIN_SPLIT_SEC * 2) {
          const mid = Math.round((ws + we) / 2);
          const [x, y] = [await run(ws, mid), await run(mid, we)];
          return { language: x.language || y.language, segments: [...(x.segments ?? []), ...(y.segments ?? [])], audioEnded: x.audioEnded };
        }
        try {
          const fixed = await rawJson([`The following JSON is invalid or truncated. Return ONLY corrected, complete, valid JSON with the same ` +
            `structure (drop an incomplete last item).\n\n${e.raw}`], transcriptSchema);
          return parse<WindowTranscript>(fixed);
        } catch (e2) {
          if (!(e2 instanceof BadJsonError)) throw e2;
          throw new Error(`Gemini returned invalid transcript JSON` + (ws !== undefined ? ` for ${fmt(ws)}-${fmt(we!)}` : "") +
            ` after retries, splitting and repair (${e2.message}). Retry the job later.`);
        }
      }
    };
    const clean = (t: WindowTranscript, ws?: number, we?: number) => {
      if (process.env.ASR_DEBUG) console.warn("raw window", ws, we, JSON.stringify(t.segments?.map((s) => [s.start, s.end, s.text.slice(0, 30)])));
      let segs = (t.segments ?? []).filter((s) => typeof s.start === "number" && typeof s.end === "number" && s.text);
      if (ws !== undefined && we !== undefined) {
        // Model sometimes returns window-relative times; detect and shift. Then keep only segments starting inside the window.
        if (segs.length && ws > 0 && segs[0].start < ws - 5 && segs.every((s) => s.start <= we - ws + 5)) segs = segs.map((s) => ({ ...s, start: s.start + ws, end: s.end + ws }));
        const inside = (x: typeof segs) => x.filter((s) => s.start >= ws - 2 && s.start < we);
        // Seen on short clips: the model returns the right window's speech with times shifted past the window
        // (e.g. 202-302s for 120-192s), so the filter would silently drop the whole window. If most segments fall
        // outside but the returned span fits the window, rebase the block to the window start instead of losing it.
        const kept = inside(segs);
        const span = segs.length ? segs[segs.length - 1].start - segs[0].start : 0;
        if (segs.length >= 2 && kept.length < segs.length / 2 && span <= we - ws + 10) {
          const shift = ws - segs[0].start;
          segs = segs.map((s) => ({ ...s, start: Math.max(ws, s.start + shift), end: Math.min(we, Math.max(ws, s.end + shift)) }));
          console.warn(`ASR window ${fmt(ws)}-${fmt(we)}: rebased ${segs.length} off-window segments by ${shift.toFixed(0)}s`);
        }
        segs = inside(segs);
      }
      return segs;
    };
    // Fabricated timing check: flash-lite sometimes transcribes only part of a window and spreads it evenly over the whole
    // range (≈half the normal text density, long uniform segments) which stretches time ~2x vs the audio. Re-ask in halves.
    const suspicious = (segs: { start: number; end: number; text: string }[], ws: number, we: number) => {
      if (segs.length < 3 || we - ws < MIN_SPLIT_SEC * 2) return false;
      const span = Math.max(1, segs[segs.length - 1].end - segs[0].start);
      const chars = segs.reduce((n, s) => n + s.text.length, 0);
      const avgLen = span / segs.length;
      return chars / span < 6 && avgLen > 25;
    };
    const runChecked = async (ws?: number, we?: number, depth = 0): Promise<{ t: WindowTranscript; segs: ReturnType<typeof clean> }> => {
      const t = await run(ws, we);
      const segs = clean(t, ws, we);
      if (ws !== undefined && we !== undefined && depth < 2 && suspicious(segs, ws, we)) {
        const mid = Math.round((ws + we) / 2);
        const a = await runChecked(ws, mid, depth + 1), b = await runChecked(mid, we, depth + 1);
        return { t: { language: a.t.language || b.t.language, segments: [], audioEnded: a.t.audioEnded && b.t.audioEnded }, segs: [...a.segs, ...b.segs] };
      }
      return { t, segs };
    };
    let res: Awaited<ReturnType<typeof runChecked>>;
    try { res = await runChecked(audio.windowStart, audio.windowEnd); } finally { await clip?.dispose(); }
    const { t, segs: raw } = res;
    const segs = raw.sort((a, b) => a.start - b.start);
    // Shift into lecture time (multi-segment uploads).
    return { language: t.language || "he", audioEnded: t.audioEnded, segments: segs.map((s) => ({ ...s, start: s.start + audio.offsetSec, end: s.end + audio.offsetSec })) };
  },
  async repairTerms(t, ctx): Promise<Repair[]> {
    if (!t.segments.length) return [];
    // Chunk long transcripts so each call sees a manageable slice (indices stay absolute).
    const size = Number(process.env.REPAIR_CHUNK_SEGMENTS || 120);
    const run = async (mk: typeof repairPrompt, tr: Transcript) => {
      const out: Repair[] = [];
      for (let o = 0; o < tr.segments.length; o += size) {
        const part = { ...tr, segments: tr.segments.slice(o, o + size) };
        try { const r = await hybridJson<Repair[]>("repair", mk(part, ctx, o), { maxTokens: 8192, expectArray: true }); if (Array.isArray(r)) out.push(...r); }
        catch (e) { if (o === 0 && mk === repairPrompt) throw e; console.warn(`repair chunk ${o} skipped: ${(e as Error).message}`); }
      }
      return out;
    };
    const first = await run(repairPrompt, t);
    if (process.env.REPAIR_SPELLING_PASS === "0") return first;
    // Light second pass focused only on Hebrew spelling, over the text after pass-1 fixes.
    const second = await run(spellingPrompt, applyRepairs(t, first)).catch(() => [] as Repair[]);
    return [...first, ...second.map((r) => ({ ...r, evidence: r.evidence || "spelling" }))];
  },
  async summarize(t, repairs, ctx): Promise<LectureSummary> {
    const prompt = summaryPrompt(t, repairs, ctx);
    const first = unwrapSummary(await hybridJson<LectureSummary>("summary", prompt));
    const dn = ctx.density ?? "standard";
    if (!ctx.slidesOnly && summaryOvergrown(first, t, dn)) {
      console.warn(`summary overgrew thin transcript (${spokenSectionCount(first)} sections, ${dn}); retrying with shrink`);
      const shrunk = await hybridJson<LectureSummary>("summary", prompt + shrinkNote(t, dn)).then(unwrapSummary).catch(() => null);
      if (shrunk && (spokenSectionCount(shrunk) < spokenSectionCount(first) || !summaryOvergrown(shrunk, t, dn))) return shrunk;
    }
    if (ctx.slidesOnly || !summaryTooShort(first, t, dn)) return first;
    console.warn(`summary too short (${spokenSectionCount(first)} sections, target ${depthTargets(t, dn).sections}, ${dn}); retrying with expand`);
    const second = await hybridJson<LectureSummary>("summary", prompt + expandNote(spokenSectionCount(first), t, dn)).then(unwrapSummary).catch(() => null);
    return second && spokenSectionCount(second) > spokenSectionCount(first) ? second : first;
  },
  hierarchicalStep(t, ctx, state, deadline) {
    return hierarchicalStep(t, ctx, <T,>(p: string) => hybridJson<T>("summary", p), state, deadline);
  },
  async deriveSummary(source, target, ctx): Promise<LectureSummary> {
    const derived = unwrapSummary(await hybridJson<LectureSummary>("derive", deriveSummaryPrompt(source, target, ctx)));
    if (!derived.structure_mode && source.structure_mode) derived.structure_mode = source.structure_mode;
    if (!derived.big_picture && source.big_picture) derived.big_picture = source.big_picture;
    if (derived.transcript_thin === undefined && source.transcript_thin !== undefined) derived.transcript_thin = source.transcript_thin;
    return derived;
  },
};

const englishNameSchema = {
  type: "OBJECT",
  properties: {
    items: { type: "ARRAY", items: { type: "OBJECT", properties: {
      he: { type: "STRING" }, en: { type: "STRING" },
    }, required: ["he", "en"] } },
  },
  required: ["items"],
};

/** English YouTube search phrase for Hebrew-only terms. Gemini only — never the local model. */
export async function englishNames(terms: string[]): Promise<Record<string, string>> {
  const unique = [...new Set(terms.map((t) => t.trim()).filter(Boolean))].slice(0, 6);
  if (!unique.length) return {};
  const raw = await rawJson([
    `Give a short English YouTube search name for each academic term. ` +
    `Return JSON {"items":[{"he":"<the original term>","en":"<2-6 English words>"}]}. No commentary.\n` +
    JSON.stringify(unique),
  ], englishNameSchema, 512);
  const parsed = parse<{ items?: { he?: string; en?: string }[] }>(raw);
  const out: Record<string, string> = {};
  for (const item of parsed.items ?? []) {
    const he = (item.he ?? "").trim();
    const en = (item.en ?? "").replace(/\s+/g, " ").trim();
    if (he && /^[A-Za-z0-9][A-Za-z0-9 +\-]{1,78}$/.test(en)) out[he] = en;
  }
  return out;
}

/** Lecture tutor uses the SAME key/model retry ladder as ASR and summaries. No tools/web access. */
export async function tutorJson(system:string,payload:unknown):Promise<unknown>{
  const signal=AbortSignal.timeout(25000);
  const result=await withRetry((model,ai)=>{
    if(signal.aborted)throw new Error("tutor_deadline");
    return ai.models.generateContent({model,contents:JSON.stringify(payload),config:{
      systemInstruction:system,responseMimeType:"application/json",temperature:0.25,maxOutputTokens:2400,httpOptions:{timeout:20000},abortSignal:signal,
    }});
  });
  return JSON.parse(extractJson(result.text ?? ""));
}
