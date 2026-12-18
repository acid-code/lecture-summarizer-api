import { sqliteTable, text, integer, real } from "drizzle-orm/sqlite-core";

export const courses = sqliteTable("courses", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  langPrimary: text("lang_primary").notNull().default("he"),
  /** Optional old course summary PDF (~150-200p) — background context only. */
  contextPdfUrl: text("context_pdf_url"),
  /** Extracted plain text of the context PDF, page-delimited by \f. Excerpts are retrieved per prompt. */
  contextText: text("context_text"),
  examPdfUrl: text("exam_pdf_url"),
  examJsonUrl: text("exam_json_url"),
  examFingerprint: text("exam_fingerprint"),
  guideJsonUrl: text("guide_json_url"),
  guideFingerprint: text("guide_fingerprint"),
  createdAt: integer("created_at").notNull(),
  /** Owning install (X-Device-Id). NULL = legacy, unclaimed (claimable via POST /v1/devices/claim). */
  deviceId: text("device_id"),
});

export const lectures = sqliteTable("lectures", {
  id: text("id").primaryKey(),
  courseId: text("course_id").notNull().references(() => courses.id),
  title: text("title").notNull(),
  recordedAt: text("recorded_at"),
  /** Legacy single-file audio (web client). Android uploads segments instead. */
  audioUrl: text("audio_url"),
  /** Optional lecture slides (PDF/PPTX). */
  slidesUrl: text("slides_url"),
  slidesText: text("slides_text"),
  /** JSON [{t_sec,page,label}] */
  markers: text("markers").notNull().default("[]"),
  createdAt: integer("created_at").notNull(),
});

export const segments = sqliteTable("segments", {
  id: text("id").primaryKey(),
  lectureId: text("lecture_id").notNull().references(() => lectures.id),
  seq: integer("seq").notNull(),
  startedAt: text("started_at"),
  duration: real("duration"),
  url: text("url"), // null after raw-audio cleanup
  mime: text("mime").notNull().default("audio/mp4"),
  createdAt: integer("created_at").notNull(),
});

/**
 * Lecture materials: several slide decks / PDFs per lecture (added 2026-10). Legacy lectures.slides_url stays
 * as "first deck" for old readers; lectures.slides_text is the concatenation of all decks' text.
 */
export const lectureFiles = sqliteTable("lecture_files", {
  slideRange: text("slide_range"),
  id: text("id").primaryKey(),
  lectureId: text("lecture_id").notNull().references(() => lectures.id),
  kind: text("kind").notNull().default("slides"),
  name: text("name").notNull(),
  mime: text("mime").notNull(),
  url: text("url").notNull(),
  text: text("text"),
  size: integer("size"),
  createdAt: integer("created_at").notNull(),
});

/**
 * Course context materials: up to 3 PDFs/PPTX per course (added 2026-10). courses.context_pdf_url stays as the
 * "first file" for old readers; courses.context_text is the concatenation of all files' text (pages split by \f).
 */
export const courseFiles = sqliteTable("course_files", {
  id: text("id").primaryKey(),
  courseId: text("course_id").notNull().references(() => courses.id),
  name: text("name").notNull(),
  mime: text("mime").notNull(),
  url: text("url").notNull(),
  text: text("text"),
  size: integer("size"),
  createdAt: integer("created_at").notNull(),
});

export const STAGES = ["queued", "asr", "repair", "summary", "pdf", "done"] as const;
export type Stage = (typeof STAGES)[number];

export const jobs = sqliteTable("jobs", {
  id: text("id").primaryKey(),
  lectureId: text("lecture_id").notNull().references(() => lectures.id),
  stage: text("stage").$type<Stage | "failed">().notNull().default("queued"),
  error: text("error"),
  /** JSON map stage -> artifact (inline JSON or URL). */
  artifacts: text("artifacts").notNull().default("{}"),
  updatedAt: integer("updated_at").notNull(),
});

/** Ephemeral tutor request counters only; no questions, answers or raw device IDs. */
export const tutorBuckets=sqliteTable("tutor_buckets",{bucketKey:text("bucket_key").primaryKey(),hits:integer("hits").notNull(),expiresAt:integer("expires_at").notNull()});

/** YouTube search results keyed by the English concept, so the next lecture does not spend search quota again. */
export const explainerCache = sqliteTable("explainer_cache", {
  termKey: text("term_key").primaryKey(),
  /** JSON video match, or the string "null" when a search found nothing. */
  payload: text("payload").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/** Units spent on YouTube Data API for one Pacific-time day. Stops calls before the free quota. */
export const explainerQuota = sqliteTable("explainer_quota", {
  day: text("day").primaryKey(),
  units: integer("units").notNull(),
});
