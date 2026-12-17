import { eq } from "drizzle-orm";
import { parseClock } from "../pipeline/coverage";
import type { ExplainerClip, LectureSummary, SummarySection } from "../providers/types";

const MAX_CLIPS = 6;
const MISS_MS = 14 * 24 * 60 * 60 * 1000;
/** YouTube Data API v3 free quota. Exceeding it is an error, not a bill, but we never spend up to the wall. */
export const YOUTUBE_FREE_DAILY_UNITS = 10_000;
/** Hard ceiling. Env cannot raise this. Search is 100 units, videos.list is 1. */
export const YOUTUBE_HARD_CAP_UNITS = 8_000;
export const YOUTUBE_SEARCH_UNITS = 100;
export const YOUTUBE_VIDEOS_UNITS = 1;

/** Pacific-time day, which is when Google resets the free quota. */
export function quotaDay(now = Date.now()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
}

/** Caps at 8,000 even if YOUTUBE_DAILY_UNITS is higher. A blank or invalid value uses the cap. */
export function budgetCap(raw = process.env.YOUTUBE_DAILY_UNITS): number {
  const n = Number(raw);
  const requested = Number.isFinite(n) && n >= 1 ? Math.floor(n) : YOUTUBE_HARD_CAP_UNITS;
  return Math.max(1, Math.min(requested, YOUTUBE_HARD_CAP_UNITS, YOUTUBE_FREE_DAILY_UNITS - 1));
}

export function unitsAllowed(used: number, cost: number, cap = budgetCap()): boolean {
  return cost > 0 && cost <= cap && used >= 0 && used + cost <= cap && cap <= YOUTUBE_HARD_CAP_UNITS && cap < YOUTUBE_FREE_DAILY_UNITS;
}
const CHAPTER = /^\s*(?:\d+\s*[).]\s*)?\(?((?:\d{1,2}:)?\d{1,2}:\d{2})\)?\s*[-–—:|]?\s+(\S.{0,80}?)\s*$/;
const INTRO = /\b(intro|introduction|overview|welcome)\b/i;
const NOISY = /\b(protocol preview|webinar|conference|#shorts|shorts)\b/i;
/** Bump when a better ranking should ignore videos chosen by the old one. */
const CACHE_VERSION = "4";

export interface CachedVideo {
  videoId: string;
  title: string;
  channel: string;
  startSec: number | null;
}

/** `undefined` means not cached. `null` is a recent search that found nothing. */
export interface ExplainerCache {
  get(key: string): Promise<CachedVideo | null | undefined>;
  set(key: string, value: CachedVideo | null): Promise<void>;
}

type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

/** `reserve` spends units before the HTTP call. `seal` marks the Pacific day as fully spent. */
export interface ExplainerBudget {
  reserve(units: number): Promise<boolean>;
  seal(): Promise<void>;
}

export interface ExplainerDeps {
  key?: string | null;
  fetch?: FetchLike;
  cache?: ExplainerCache;
  budget?: ExplainerBudget;
  translate?: (terms: string[]) => Promise<Record<string, string>>;
  now?: number;
}

class YoutubeQuotaHit extends Error {
  constructor() { super("youtube daily quota"); }
}

const STOP = new Set(["the", "a", "an", "of", "and", "to", "in", "on", "for"]);
/** Everyday words. A term made only of these ("basic variables") is a weak YouTube query. */
const PLAIN = new Set(["basic", "non", "variable", "variables", "solution", "solutions", "step", "steps", "form", "test", "rule", "rules", "type", "method", "function", "value", "system", "process", "general", "introduction", "program", "simple", "problem", "result", "part", "parts", "example", "case", "model", "data", "point", "line", "set", "group", "level", "state", "number", "code", "vector", "vectors", "dictionary", "hat"]);

export function explainerKey(phrase: string): string {
  return phrase.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/)
    .filter((w) => w.length > 1 && !STOP.has(w)).join(" ");
}

/** Latin tokens already in the term, or null when the term is Hebrew-only. */
export function searchPhrase(term: string): string | null {
  const latin = term.normalize("NFKC").match(/[A-Za-z][A-Za-z0-9+\-]*/g);
  if (!latin?.length) return null;
  const phrase = explainerKey(latin.join(" ")).slice(0, 80).trim();
  return phrase.length >= 2 ? phrase : null;
}

export function lectureSecOf(section: SummarySection): number | null {
  const m = `${section.citation ?? ""}`.match(/t=\s*(\d{1,3}(?::\d{2}){1,2})/);
  if (!m) return null;
  const sec = parseClock(m[1]);
  return Number.isFinite(sec) ? Math.round(sec) : null;
}

function tokens(s: string): string[] {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(/\s+/).filter((t) => t.length >= 3);
}

export interface ConceptPick {
  term: string;
  phrase: string | null;
  lectureSec: number | null;
  sectionIndex: number;
}

/** Terms with a rare word outrank generic ones, so "linear program" is chosen ahead of "basic variables". */
function specificity(phrase: string | null): number {
  if (!phrase) return 0;
  return phrase.split(/\s+/).filter((w) => w.length >= 4 && !PLAIN.has(w)).reduce((n, w) => n + 4 + Math.min(w.length, 10), 0);
}

/** Up to six concepts. Specific Latin terms come first; Hebrew-only terms fill the rest. */
export function pickConcepts(summary: LectureSummary): ConceptPick[] {
  const sections = summary.sections ?? [];
  const raw: { term: string; sectionIndex: number; latin: boolean }[] = [];
  for (const g of summary.glossary ?? []) if (g?.term?.trim()) raw.push({ term: g.term.trim(), sectionIndex: -1, latin: !!searchPhrase(g.term) });
  sections.forEach((s, i) => { if (s?.heading?.trim()) raw.push({ term: s.heading.trim(), sectionIndex: i, latin: !!searchPhrase(s.heading) }); });
  const seen = new Set<string>();
  const singular = (phrase: string) => phrase.split(/\s+/).map((w) => (w.length > 4 && w.endsWith("s") ? w.slice(0, -1) : w)).join(" ");
  const ranked = raw
    .map((c) => ({ ...c, key: singular(searchPhrase(c.term) ? explainerKey(searchPhrase(c.term)!) : c.term.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase()) }))
    .filter((c) => {
      if (c.key.length < 2 || seen.has(c.key)) return false;
      seen.add(c.key);
      return true;
    })
    .sort((a, b) => Number(b.latin) - Number(a.latin) || specificity(searchPhrase(b.term)) - specificity(searchPhrase(a.term)));
  return ranked.slice(0, MAX_CLIPS).map((c) => {
    const sectionIndex = c.sectionIndex >= 0 ? c.sectionIndex : sectionFor(sections, c.term);
    const section = sectionIndex >= 0 ? sections[sectionIndex] : undefined;
    return { term: c.term, phrase: searchPhrase(c.term), lectureSec: section ? lectureSecOf(section) : null, sectionIndex };
  });
}

function sectionFor(sections: SummarySection[], term: string): number {
  const keys = new Set(tokens(searchPhrase(term) ?? term));
  let best = 0, score = 0;
  sections.forEach((s, i) => {
    const bag = tokens(`${s.heading} ${s.citation ?? ""} ${(s.bullets ?? []).join(" ")}`);
    const n = bag.filter((t) => keys.has(t)).length;
    if (n > score) { score = n; best = i; }
  });
  return score > 0 ? best : -1;
}

export function parseChapters(description: string): { startSec: number; title: string }[] {
  const out: { startSec: number; title: string }[] = [];
  for (const line of description.split(/\r?\n/)) {
    const m = line.match(CHAPTER);
    if (!m) continue;
    const startSec = parseClock(m[1]);
    const title = m[2].replace(/\s+/g, " ").trim();
    if (!Number.isFinite(startSec) || title.length < 2) continue;
    out.push({ startSec: Math.round(startSec), title });
  }
  return out;
}

function domainHint(phrase: string, siblings: string[]): string | undefined {
  const own = new Set(phrase.split(/\s+/));
  const counts = new Map<string, number>();
  for (const sibling of siblings) {
    for (const word of sibling.split(/\s+/)) {
      if (word.length < 5 || PLAIN.has(word) || own.has(word)) continue;
      counts.set(word, (counts.get(word) ?? 0) + 1);
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)[0]?.[0];
}

/**
 * YouTube query. A short word ("soma") or a generic phrase ("basic variables")
 * gets one neighboring term from the same lecture so the search stays on subject.
 */
export function searchQuery(phrase: string, siblings: string[], term = ""): string {
  const words = phrase.split(/\s+/).filter(Boolean);
  const own = new Set(words);
  const short = words.length === 1 && words[0].length <= 5;
  const namedRule = /[A-Za-z]+'s\b/.test(term);
  const hint = short
    ? siblings.flatMap((s) => s.split(/\s+/)).find((w) => w.length >= 5 && !own.has(w))
    : !namedRule && words.some((w) => PLAIN.has(w)) ? domainHint(phrase, siblings) : undefined;
  return hint ? `${phrase} ${hint} explained` : `${phrase} explained`;
}

/** Plural-aware word match. Short words stay exact so "soma" does not hit "somatic". */
function wordHit(want: string, got: string): boolean {
  if (got === want || got === `${want}s` || got === `${want}es`) return true;
  if (want.length >= 6 && (got.includes(want) || want.includes(got))) return true;
  return false;
}

function titleHits(phrase: string, title: string): boolean {
  const all = tokens(phrase);
  const rare = all.filter((w) => !PLAIN.has(w));
  const concept = rare.length ? rare : all;
  if (!concept.length) return false;
  const bag = tokens(title);
  return concept.every((w) => bag.some((t) => wordHit(w, t)));
}

export function decodeTitle(value: string): string {
  return value
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&apos;/g, "'")
    .replace(/\s+/g, " ").trim();
}

/** Chapter timestamp only when the chapter title contains the concept. An intro at the start loses to a later match. */
export function matchingChapter(phrase: string, chapters: { startSec: number; title: string }[]): number | null {
  const concept = tokens(phrase);
  if (!concept.length) return null;
  const distinctive = concept.reduce((a, b) => (a.length >= b.length ? a : b));
  let best: { sec: number; score: number } | null = null;
  for (const ch of chapters) {
    const bag = tokens(ch.title);
    if (!bag.some((t) => wordHit(distinctive, t))) continue;
    let score = concept.filter((w) => bag.some((t) => wordHit(w, t))).length * 2;
    if (INTRO.test(ch.title)) score -= 3;
    if (score < 1) continue;
    if (!best || score > best.score) best = { sec: ch.startSec, score };
  }
  return best?.sec ?? null;
}

/**
 * Higher is a better explainer. YouTube's own order still matters, so an earlier hit keeps a lead.
 * A title that also names another concept from the same lecture ranks higher.
 */
export function scoreVideo(phrase: string, siblings: string[], video: { title: string; startSec: number | null; durationSec?: number | null }, index = 0): number {
  const named = titleHits(phrase, video.title);
  const neighbor = tokens(siblings.join(" ")).some((w) => w.length >= 5 && !PLAIN.has(w) && tokens(video.title).some((t) => wordHit(w, t)));
  const short = video.durationSec != null && video.durationSec > 0 && video.durationSec < 75;
  return (named ? 10 : 0) + (neighbor ? 10 : 0) + Math.max(0, 8 - index) - (short ? 20 : 0) - (NOISY.test(video.title) ? 15 : 0);
}

export function watchUrl(videoId: string, startSec: number | null): string {
  const id = videoId.trim();
  if (!/^[\w-]{6,}$/.test(id)) throw new Error("bad video id");
  const u = new URL("https://www.youtube.com/watch");
  u.searchParams.set("v", id);
  if (startSec != null && startSec > 0) u.searchParams.set("t", `${Math.floor(startSec)}s`);
  return u.toString();
}

function clipsOf(summary: LectureSummary): ExplainerClip[] {
  if (summary.explainers?.length) return summary.explainers.slice(0, MAX_CLIPS);
  return (summary.sections ?? []).map((s) => s.explainer).filter((c): c is ExplainerClip => !!c).slice(0, MAX_CLIPS);
}

function sectionMatches(section: SummarySection, clip: ExplainerClip): boolean {
  const keys = new Set(tokens(`${clip.term} ${searchPhrase(clip.term) ?? ""}`));
  if (!keys.size) return false;
  return tokens(`${section.heading} ${section.citation ?? ""}`).some((t) => keys.has(t));
}

/** Keep the detailed summary's clips when a shorter density is derived. The model rewrite drops unknown fields. */
export function copyExplainers<T extends LectureSummary>(derived: T, source: LectureSummary | null | undefined): T {
  const clips = source ? clipsOf(source) : [];
  if (!clips.length) return derived;
  return {
    ...derived,
    explainers: clips,
    sections: (derived.sections ?? []).map((sec) => {
      const clip = clips.find((c) => sectionMatches(sec, c));
      return clip ? { ...sec, explainer: clip } : sec;
    }),
  };
}

interface SearchHit { videoId: string; title: string; channel: string }
interface VideoDetail extends SearchHit { description: string; durationSec: number | null }

function durationSeconds(iso: string | undefined): number | null {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso ?? "");
  if (!m) return null;
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}

async function youtubeGet(fetch: FetchLike, key: string, path: string, params: Record<string, string>): Promise<unknown> {
  if (path !== "search" && path !== "videos") throw new Error("youtube endpoint blocked");
  const u = new URL(`https://www.googleapis.com/youtube/v3/${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set("key", key);
  const res = await fetch(u.toString(), { signal: AbortSignal.timeout(8000) });
  if (!res.ok) {
    let quota = res.status === 403;
    if (quota && res.json) {
      try {
        const body = await res.json() as { error?: { errors?: { reason?: string }[] } };
        const reasons = body.error?.errors?.map((e) => e.reason) ?? [];
        quota = reasons.includes("quotaExceeded") || reasons.includes("dailyLimitExceeded");
      } catch { quota = false; }
    }
    if (quota) throw new YoutubeQuotaHit();
    throw new Error(`youtube ${path} ${res.status}`);
  }
  return res.json();
}

function rankVideos(phrase: string, siblings: string[], details: VideoDetail[]): { video: CachedVideo; score: number }[] {
  return details
    .map((video, index) => {
      const startSec = matchingChapter(phrase, parseChapters(video.description));
      const chosen: CachedVideo = { videoId: video.videoId, title: video.title, channel: video.channel, startSec };
      const score = scoreVideo(phrase, siblings, { title: video.title, startSec, durationSec: video.durationSec }, index);
      return { video: chosen, score, index };
    })
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((row) => ({ video: row.video, score: row.score }));
}

async function searchVideos(fetch: FetchLike, key: string, phrase: string, query: string, siblings: string[], budget: ExplainerBudget): Promise<{ video: CachedVideo; score: number }[] | null> {
  if (!(await budget.reserve(YOUTUBE_SEARCH_UNITS))) return null;
  const search = await youtubeGet(fetch, key, "search", {
    part: "snippet", type: "video", maxResults: "15", safeSearch: "moderate", q: query,
  }) as { items?: { id?: { videoId?: string }; snippet?: { title?: string; channelTitle?: string } }[] };
  const hits: SearchHit[] = [];
  for (const item of search.items ?? []) {
    const videoId = item.id?.videoId?.trim() ?? "";
    const title = decodeTitle(item.snippet?.title ?? "");
    if (!/^[\w-]{6,}$/.test(videoId) || !title) continue;
    hits.push({ videoId, title, channel: decodeTitle(item.snippet?.channelTitle ?? "") });
  }
  if (!hits.length) return [];
  let details: VideoDetail[] = hits.map((h) => ({ ...h, description: "", durationSec: null }));
  if (await budget.reserve(YOUTUBE_VIDEOS_UNITS)) {
  try {
    const listed = await youtubeGet(fetch, key, "videos", { part: "snippet,contentDetails", id: hits.map((h) => h.videoId).join(",") }) as {
      items?: { id?: string; snippet?: { title?: string; channelTitle?: string; description?: string }; contentDetails?: { duration?: string } }[];
    };
    const byId = new Map((listed.items ?? []).map((item) => [item.id ?? "", item]));
    details = hits.map((h) => {
      const item = byId.get(h.videoId);
      return {
        videoId: h.videoId,
        title: decodeTitle(item?.snippet?.title ?? "") || h.title,
        channel: decodeTitle(item?.snippet?.channelTitle ?? "") || h.channel,
        description: item?.snippet?.description ?? "",
        durationSec: durationSeconds(item?.contentDetails?.duration),
      };
    });
  } catch (e) {
    if (e instanceof YoutubeQuotaHit) throw e;
    console.warn("youtube videos.list failed:", (e as Error).message);
  }
  }
  return rankVideos(phrase, siblings, details);
}

async function defaultCache(): Promise<ExplainerCache> {
  const { db, ensureDb, schema } = await import("../../db");
  await ensureDb();
  return {
    async get(key) {
      const rows = await db.select().from(schema.explainerCache).where(eq(schema.explainerCache.termKey, key)).limit(1);
      const row = rows[0];
      if (!row) return undefined;
      if (row.payload === "null") return Date.now() - row.updatedAt < MISS_MS ? null : undefined;
      try {
        const v = JSON.parse(row.payload) as CachedVideo;
        if (!v?.videoId || !v.title) return undefined;
        return { videoId: v.videoId, title: v.title, channel: v.channel ?? "", startSec: v.startSec ?? null };
      } catch { return undefined; }
    },
    async set(key, value) {
      const payload = JSON.stringify(value);
      const updatedAt = Date.now();
      await db.insert(schema.explainerCache).values({ termKey: key, payload, updatedAt })
        .onConflictDoUpdate({ target: schema.explainerCache.termKey, set: { payload, updatedAt } });
    },
  };
}

async function defaultTranslate(terms: string[]): Promise<Record<string, string>> {
  const { englishNames } = await import("../providers/gemini");
  return englishNames(terms);
}

/** Atomic daily counter. A call is reserved before it is sent, and the cap cannot be raised past 8,000. */
async function defaultBudget(): Promise<ExplainerBudget> {
  const { ensureDb, runSql } = await import("../../db");
  await ensureDb();
  const cap = budgetCap();
  const day = quotaDay();
  return {
    async reserve(units) {
      if (!unitsAllowed(0, units, cap)) return false;
      const result = await runSql(
        `INSERT INTO explainer_quota (day, units) VALUES (?, ?)
         ON CONFLICT(day) DO UPDATE SET units = units + ?
         WHERE units + ? <= ?`,
        [day, units, units, units, cap],
      );
      return result.rowsAffected > 0;
    },
    async seal() {
      await runSql(
        `INSERT INTO explainer_quota (day, units) VALUES (?, ?)
         ON CONFLICT(day) DO UPDATE SET units = ?`,
        [day, cap, cap],
      );
    },
  };
}

/**
 * Attach up to six YouTube explainers to a finished detailed summary.
 * No key, a search error, or a naming error leaves the summary unchanged for that concept.
 * Never calls the local model.
 */
export async function attachYoutubeExplainers(summary: LectureSummary, deps: ExplainerDeps = {}): Promise<LectureSummary> {
  const key = deps.key === undefined ? process.env.YOUTUBE_API_KEY?.trim() || null : deps.key;
  if (!key) return summary;
  try {
    const concepts = pickConcepts(summary);
    if (!concepts.length) return summary;
    const fetch = deps.fetch ?? ((url, init) => globalThis.fetch(url, init));
    const cache = deps.cache ?? await defaultCache();
    const budget = deps.budget ?? await defaultBudget();
    const missing = concepts.filter((c) => !c.phrase).map((c) => c.term);
    let names: Record<string, string> = {};
    if (missing.length) {
      try { names = await (deps.translate ?? defaultTranslate)(missing); }
      catch (e) { console.warn("youtube term names skipped:", (e as Error).message); }
    }
    const clips: ExplainerClip[] = [];
    const bySection = new Map<number, ExplainerClip>();
    const used = new Set<string>();
    const resolved = concepts.map((c) => ({ ...c, phrase: c.phrase ?? names[c.term] ?? null }));
    for (const concept of resolved) {
      const phrase = concept.phrase;
      const keyPhrase = phrase ? `${CACHE_VERSION}:${explainerKey(phrase)}` : "";
      if (!phrase || keyPhrase.length < 4) continue;
      const siblings = resolved.map((c) => c.phrase).filter((p): p is string => !!p && p !== phrase);
      let video: CachedVideo | null | undefined;
      try { video = await cache.get(keyPhrase); }
      catch (e) { console.warn("youtube cache read skipped:", (e as Error).message); video = undefined; }
      if (video === undefined) {
        let ranked: { video: CachedVideo; score: number }[] | null = null;
        try { ranked = await searchVideos(fetch, key, phrase, searchQuery(phrase, siblings, concept.term), siblings, budget); }
        catch (e) {
          if (e instanceof YoutubeQuotaHit) { await budget.seal().catch(() => {}); console.warn("youtube daily quota reached; stopping"); break; }
          console.warn("youtube search skipped:", (e as Error).message); ranked = null;
        }
        if (ranked) {
          const best = ranked[0] ?? null;
          const alt = ranked.find((row) => !used.has(row.video.videoId));
          video = best?.video ?? null;
          if (best && alt && used.has(best.video.videoId) && best.score - alt.score <= 2) video = alt.video;
          try { await cache.set(keyPhrase, best?.video ?? null); }
          catch (e) { console.warn("youtube cache write skipped:", (e as Error).message); }
        }
      }
      if (!video) continue;
      used.add(video.videoId);
      let url: string;
      try { url = watchUrl(video.videoId, video.startSec); }
      catch { continue; }
      const clip: ExplainerClip = {
        term: concept.term, lectureSec: concept.lectureSec, videoId: video.videoId,
        title: video.title, channel: video.channel, startSec: video.startSec, url,
      };
      clips.push(clip);
      if (concept.sectionIndex >= 0 && !bySection.has(concept.sectionIndex)) bySection.set(concept.sectionIndex, clip);
    }
    if (!clips.length) return summary;
    return {
      ...summary,
      explainers: clips,
      sections: summary.sections.map((sec, i) => bySection.has(i) ? { ...sec, explainer: bySection.get(i) } : sec),
    };
  } catch (e) {
    console.warn("youtube explainers skipped:", (e as Error).message);
    return summary;
  }
}
