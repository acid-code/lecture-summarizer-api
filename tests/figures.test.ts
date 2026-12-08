// Run: npx tsx --test tests/figures.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderStudyHtml } from "../src/lib/pipeline/render";
import { matchSection } from "../src/lib/figures";

const s = { title: "t", overview: "o", glossary: [], sections: [{ heading: "רקע", bullets: ["מבוא"] }, { heading: "תדירות אללים", bullets: ["גרף"] }] };
const fig = (section: number) => ({ page: 3, caption: "גרף תדירות", section, src: "data:image/jpeg;base64,AA==" });

test("figure is placed under its section, not at the end", () => {
  const h = renderStudyHtml(s, [fig(0)]);
  assert.ok(h.indexOf("<figure") > h.indexOf("רקע") && h.indexOf("<figure") < h.indexOf("תדירות אללים"), h);
  assert.ok(h.includes('figcaption dir="rtl"') && h.includes("שקף 3"));
});
test("unmatched figure goes after last section; no figures = unchanged", () => {
  const h = renderStudyHtml(s, [fig(-1)]);
  assert.ok(h.indexOf("<figure") > h.indexOf("תדירות אללים") && h.indexOf("<figure") < h.indexOf("מילון מונחים"));
  assert.ok(!renderStudyHtml(s).includes("<figure"));
});
test("lexical section match", () => { assert.equal(matchSection(s, "תדירות אללים באוכלוסייה"), 1); });
import { finalizePicks, citedSections, visionBackends, localVisionBase, deckLectureIndex, filterDecksForFigures } from "../src/lib/figures";
const g = { title: "t", overview: "o", glossary: [], sections: [
  { heading: "intro", bullets: ["x [slide 3]"] }, { heading: "linkage", bullets: ["y [slide 6]"], citation: "slide 5-7" }, { heading: "RF", bullets: ["z"], citation: "slides 18, 21" }] };
const pk = (page: number, section: number, relevance: number, sha = `h${page}`, dh: bigint | null = null) => ({ c: { page, sha, dhash: dh }, section, relevance, caption: "" });
test("cited slide ranges", () => { assert.deepEqual(citedSections(g, 6), [1]); assert.deepEqual(citedSections(g, 21), [2]); });
test("no duplicate image, one per section, cited section wins, weak dropped", () => {
  const out = finalizePicks(g, [pk(16, 0, 7, "A", 0n), pk(21, 0, 9, "B", 1n), pk(6, 0, 8), pk(40, 2, 3), pk(30, 0, 6.5)], 6, 1, 6);
  assert.deepEqual(out.map((p) => [p.c.page, p.section]), [[21, 2], [6, 1], [30, 0]]); // 16 ≈ 21 (dhash dist 1) dropped
});
test("empty picks ok", () => { assert.deepEqual(finalizePicks(g, [], 6), []); });
test("deckLectureIndex reads lecture/recitation numbers", () => {
  assert.equal(deckLectureIndex("58472_Lecture 7_26_27_Mutation2.pptx"), 7);
  assert.equal(deckLectureIndex("58468_Lecture 6_26_27_Operon3 yeast.pptx"), 6);
  assert.equal(deckLectureIndex("תרגול 3 - מרחקי מפה.pdf"), 3);
  assert.equal(deckLectureIndex("הרצאה 3 - סיום נושא"), 3);
  assert.equal(deckLectureIndex("General Genetics"), null);
});

test("filterDecksForFigures drops prior-week deck without slide_range", () => {
  const empty = new Uint8Array();
  const d6 = { name: "Lecture 6_Operon.pptx", mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", data: empty };
  const d7 = { name: "Lecture 7_Mutation.pptx", mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", data: empty };
  const kept = filterDecksForFigures([d6, d7], "General Genetics");
  assert.deepEqual(kept.map((d) => d.name), ["Lecture 7_Mutation.pptx"]);
  const titled = filterDecksForFigures([d6, d7], "הרצאה 7 mutations");
  assert.deepEqual(titled.map((d) => d.name), ["Lecture 7_Mutation.pptx"]);
  const ranged = filterDecksForFigures(
    [ { ...d6, range: { start: 40, end: 55, approximate: true } }, d7 ],
    "General Genetics",
  );
  assert.equal(ranged.length, 2);
});

test("visionBackends prefers local then optional mistral", () => {
  const prevUrl = process.env.FIGURES_VISION_URL;
  const prevModel = process.env.FIGURES_VISION_MODEL;
  const prevKey = process.env.MISTRAL_API_KEY;
  const prevKry = process.env.MISTRAL_API_KRY;
  try {
    process.env.FIGURES_VISION_URL = "http://127.0.0.1:11434/v1";
    process.env.FIGURES_VISION_MODEL = "qwen3.5:4b";
    delete process.env.MISTRAL_API_KEY;
    delete process.env.MISTRAL_API_KRY;
    assert.equal(localVisionBase(), "http://127.0.0.1:11434/v1");
    const localOnly = visionBackends();
    assert.equal(localOnly.length, 1);
    assert.equal(localOnly[0].label, "local");
    assert.equal(localOnly[0].model, "qwen3.5:4b");
    assert.match(localOnly[0].url, /\/chat\/completions$/);
    process.env.MISTRAL_API_KEY = "test-key";
    const both = visionBackends();
    assert.equal(both.length, 2);
    assert.equal(both[0].label, "local");
    assert.equal(both[1].label, "mistral");
  } finally {
    if (prevUrl === undefined) delete process.env.FIGURES_VISION_URL; else process.env.FIGURES_VISION_URL = prevUrl;
    if (prevModel === undefined) delete process.env.FIGURES_VISION_MODEL; else process.env.FIGURES_VISION_MODEL = prevModel;
    if (prevKey === undefined) delete process.env.MISTRAL_API_KEY; else process.env.MISTRAL_API_KEY = prevKey;
    if (prevKry === undefined) delete process.env.MISTRAL_API_KRY; else process.env.MISTRAL_API_KRY = prevKry;
  }
});
