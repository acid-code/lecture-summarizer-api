export interface Segment { start: number; end: number; text: string }
export interface Transcript { language: string; segments: Segment[] }
/** A proposed term fix with evidence — an edit list, never a rewritten transcript. */
export interface Repair { segment?: number; span: string; replacement: string; evidence: string; confidence: number }
export type StructureMode = "topics" | "questions";
/** A YouTube explainer for one ASR-backed concept. `lectureSec` is the moment in this lecture; `startSec` is a chapter in the video. */
export interface ExplainerClip {
  term: string;
  lectureSec: number | null;
  videoId: string;
  title: string;
  channel: string;
  startSec: number | null;
  url: string;
}
export interface SummarySection {
  heading: string;
  bullets: string[];
  citation?: string;
  /** Set after the detailed summary, when a YouTube search matched this section. */
  explainer?: ExplainerClip;
  /** style "prose": bullets are full paragraphs (rendered as <p>, not <li>). */
  style?: "prose";
  /** Present when structure_mode is "questions" (or inferred from heading). */
  kind?: "question" | "topic";
  /** Per-question solving tips / traps / exam hints (even at standard density). Same KaTeX rules as bullets. */
  important_notes?: string[];
}
export interface LectureSummary {
  title: string;
  /** Hebrew RTL prose with English technical terms inline. */
  overview: string;
  sections: SummarySection[];
  glossary: { term: string; explanation: string }[];
  /** Short, grounded matching cards generated inside the existing summary job. */
  memory_pairs?: {term:string;definition:string}[];
  /** True when the transcript was empty/very short vs slides (summary leans on slides). */
  transcript_thin?: boolean;
  /** Optional end-of-PDF "big picture" in English: main themes + what the lecture was trying to teach. Supplements, never replaces. */
  big_picture?: BigPicture | null;
  /** "questions" = drill/quiz walkthrough; omit or "topics" = usual spoken-topic sections. */
  structure_mode?: StructureMode;
  /** Up to six concept clips. Compact and standard copies keep the detailed summary's list. */
  explainers?: ExplainerClip[];
}
export interface BigPicture {
  /** 2-4 sentences: what the lecturer was trying to teach and why the examples were chosen. */
  intent: string;
  themes: { title: string; explanation: string }[];
  /** Key terms used in the lecture (e.g. "literal") that the main summary did not explain. */
  missed_terms?: { term: string; explanation: string }[];
}
export interface AudioInput {
  url: string; mime: string; offsetSec: number; durationSec?: number;
  /** Optional ASR window inside this file (seconds, file-relative). Long audio is transcribed in ~6 min windows. */
  windowStart?: number; windowEnd?: number;
  /** Tail of the transcript before windowStart, so the model continues after it instead of re-transcribing it. */
  prevText?: string;
}
/** `audioEnded` is set when a window starts past the end of the audio (unknown-duration files). */
export interface WindowTranscript extends Transcript { audioEnded?: boolean }
export interface LectureContext {
  title: string;
  slidesUrl?: string | null;
  /** Extracted slide text (cheap to put in prompts). */
  slidesText?: string | null;
  /** No audio: summarize from presentation/PDF materials only (no transcript, no [t=] cites). */
  slidesOnly?: boolean;
  /** Retrieved excerpts from the course-context pack (never the whole PDF). */
  courseExcerpts?: (query: string, budget?: number) => string;
  /** Summary density: compact (short review sheet), standard (default study notes), detailed (near-exhaustive). */
  density?: Density;
}
export type Density = "compact" | "standard" | "detailed";
export const DENSITIES: Density[] = ["compact", "standard", "detailed"];
export const parseDensity = (v: unknown): Density | undefined => DENSITIES.includes(v as Density) ? v as Density : undefined;

/** Behind an interface so ASR/LLM can move to ivrit-ai Whisper etc. via config later. */
export interface AiProvider {
  name: string;
  transcribe(audio: AudioInput, ctx: LectureContext): Promise<WindowTranscript>;
  repairTerms(t: Transcript, ctx: LectureContext): Promise<Repair[]>;
  summarize(t: Transcript, repairs: Repair[], ctx: LectureContext): Promise<LectureSummary>;
  /** Long lectures: resumable hierarchical summary step; null = not finished (state updated, call again). */
  hierarchicalStep?(t: Transcript, ctx: LectureContext, state: import("./hierarchical").HierState, deadline: number): Promise<LectureSummary | null>;
  /** Condense an existing detailed LectureSummary into a shorter density ("standard" or "compact") in one call. */
  deriveSummary?(source: LectureSummary, target: "compact" | "standard", ctx: LectureContext): Promise<LectureSummary>;
}
