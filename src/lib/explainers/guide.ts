import { explainerKey, lectureSecOf, searchPhrase } from "./youtube";
import type { ExplainerClip, LectureSummary } from "../providers/types";

export type GuideVideo = {
  title: string;
  channel: string;
  url: string;
  start_sec: number | null;
};

export type GuideStep = {
  n: number;
  subject: string;
  lecture_id: string;
  lecture_title: string;
  kind: string;
  lecture_sec: number | null;
  video: GuideVideo | null;
};

export type GuideSource = {
  lecture_id: string;
  title: string;
  kind: string;
  recorded_at?: string | null;
  created_at: number;
  summary: LectureSummary;
};

const MAX_STEPS = 2_000;

function orderMs(row: { recorded_at?: string | null; created_at: number }): number {
  const recorded = Date.parse(row.recorded_at ?? "");
  return Number.isFinite(recorded) ? recorded : row.created_at;
}

/** Teaching order: recorded time when present, otherwise upload time. */
export function courseGuideOrder<T extends { recorded_at?: string | null; created_at: number }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => orderMs(a) - orderMs(b) || a.created_at - b.created_at);
}

function conceptKey(term: string): string {
  const phrase = searchPhrase(term);
  if (phrase) return explainerKey(phrase);
  return term.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

function youtubeVideo(clip: ExplainerClip | null | undefined): GuideVideo | null {
  if (!clip?.title?.trim() || !clip.url?.trim()) return null;
  let host = "";
  try {
    const url = new URL(clip.url);
    if (url.protocol !== "https:") return null;
    host = url.hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host !== "www.youtube.com" && host !== "youtube.com" && host !== "youtu.be") return null;
  return {
    title: clip.title.trim(),
    channel: (clip.channel ?? "").trim(),
    url: clip.url.trim(),
    start_sec: typeof clip.startSec === "number" && clip.startSec >= 0 ? clip.startSec : null,
  };
}

const FILLER = /^(דגשים חשובים|סיכום מהמצגת|important notes|slide summary)(?:\s|$|[:：])/i;

const FINAL: Record<string, string> = { "ך": "כ", "ם": "מ", "ן": "נ", "ף": "פ", "ץ": "צ" };

function foldHebrew(word: string): string {
  return [...word].map((ch) => FINAL[ch] ?? ch).join("");
}

function hebrewForms(word: string): string[] {
  const folded = foldHebrew(word);
  const forms = new Set<string>([folded]);
  if (folded.endsWith("ימ") && folded.length > 4) forms.add(folded.slice(0, -2));
  if (folded.endsWith("ות") && folded.length > 4) forms.add(folded.slice(0, -2));
  if (folded.endsWith("ה") && folded.length > 4) forms.add(folded.slice(0, -1));
  return [...forms];
}

function headingHas(headingForms: Set<string>, termForm: string): boolean {
  if (headingForms.has(termForm)) return true;
  return ["ב", "ל", "מ", "ה", "ו", "כ", "ש"].some((p) => headingForms.has(p + termForm));
}

function words(text: string): string[] {
  const latin = text.normalize("NFKC").toLowerCase().match(/[a-z][a-z0-9+\-]{2,}/g) ?? [];
  const hebrew = (text.normalize("NFKC").match(/[\u0590-\u05ff]{3,}/g) ?? []).flatMap(hebrewForms);
  return [...latin, ...hebrew];
}

const GENERIC = new Set(["משתנה", "משתנים", "משתנ", "צעד", "צעדים", "כלל", "כללי", "תוכנית", "תוכניות", "גוף", "התא", "תא", "בחירת", "step", "steps", "variable", "variables", "program", "rule", "rules", "test", "method"]);

function stem(word: string): string {
  if (/^[a-z]/.test(word) && word.endsWith("s") && word.length > 4) return word.slice(0, -1);
  return word;
}

/** A section keeps a clip only when its heading names that concept as a whole word. */
function headingNames(heading: string, term: string): boolean {
  if (conceptKey(heading) && conceptKey(heading) === conceptKey(term)) return true;
  const hw = new Set(words(heading).map(stem).filter((w) => w.length >= 3 && !GENERIC.has(w)));
  return words(term).map(stem).some((t) => t.length >= 3 && !GENERIC.has(t) && headingHas(hw, t));
}

function clipFor(subject: string, summary: LectureSummary, sectionClip?: ExplainerClip): GuideVideo | null {
  if (sectionClip && headingNames(subject, sectionClip.term)) {
    const direct = youtubeVideo(sectionClip);
    if (direct) return direct;
  }
  let best: { video: GuideVideo; hits: number } | null = null;
  for (const clip of summary.explainers ?? []) {
    if (!headingNames(subject, clip.term)) continue;
    const video = youtubeVideo(clip);
    if (!video) continue;
    const hits = words(clip.term).map(stem).filter((t) => words(subject).map(stem).includes(t)).length;
    if (!best || hits > best.hits) best = { video, hits };
  }
  return best?.video ?? null;
}

/**
 * One step per subject, in the order the course taught it.
 * A repeated subject keeps the first lecture moment and fills in a video if a later lecture has one.
 */
export function buildCourseGuide(sources: GuideSource[]): GuideStep[] {
  const steps: GuideStep[] = [];
  const seen = new Map<string, number>();

  const remember = (key: string, step: GuideStep) => {
    if (!key) return;
    const prev = seen.get(key);
    if (prev == null) {
      seen.set(key, steps.length);
      steps.push(step);
      return;
    }
    if (!steps[prev].video && step.video) steps[prev] = { ...steps[prev], video: step.video };
  };

  for (const source of sources) {
    const summary = source.summary;
    if (!summary) continue;
    for (const section of summary.sections ?? []) {
      const subject = section?.heading?.trim();
      if (!subject || FILLER.test(subject)) continue;
      remember(conceptKey(subject) || subject.toLowerCase(), {
        n: 0,
        subject,
        lecture_id: source.lecture_id,
        lecture_title: source.title,
        kind: source.kind,
        lecture_sec: lectureSecOf(section),
        video: clipFor(subject, summary, section.explainer),
      });
    }
    for (const clip of summary.explainers ?? []) {
      const subject = clip?.term?.trim();
      const video = youtubeVideo(clip);
      if (!subject || !video) continue;
      remember(conceptKey(subject) || subject.toLowerCase(), {
        n: 0,
        subject,
        lecture_id: source.lecture_id,
        lecture_title: source.title,
        kind: source.kind,
        lecture_sec: typeof clip.lectureSec === "number" ? clip.lectureSec : null,
        video,
      });
    }
  }

  return steps.slice(0, MAX_STEPS).map((step, i) => ({ ...step, n: i + 1 }));
}
