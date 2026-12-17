import { test } from "node:test";
import assert from "node:assert/strict";
import {
  attachYoutubeExplainers,
  budgetCap,
  copyExplainers,
  explainerKey,
  matchingChapter,
  parseChapters,
  pickConcepts,
  quotaDay,
  searchPhrase,
  searchQuery,
  scoreVideo,
  decodeTitle,
  unitsAllowed,
  watchUrl,
  YOUTUBE_FREE_DAILY_UNITS,
  YOUTUBE_HARD_CAP_UNITS,
  type ExplainerBudget,
  type ExplainerCache,
  type CachedVideo,
} from "../src/lib/explainers/youtube";
import type { LectureSummary } from "../src/lib/providers/types";

const summary: LectureSummary = {
  title: "תרגול",
  overview: "אופרון",
  glossary: [
    { term: "lac operon", explanation: "בקרת ביטוי" },
    { term: "אופרון הלקטוז", explanation: "אותו רעיון בעברית" },
    { term: "RNA polymerase", explanation: "האנזים שמתעתק" },
  ],
  sections: [
    { heading: "The lac operon", bullets: ["הבקרה"], citation: "[t=12:40]" },
    { heading: "RNA polymerase", bullets: ["שעתוק"], citation: "[t=1:02:03]" },
  ],
};

test("concepts prefer English terms and keep the lecture timestamp from the citation", () => {
  const picks = pickConcepts(summary);
  const lac = picks.find((p) => p.phrase === "lac operon");
  assert.equal(lac?.lectureSec, 12 * 60 + 40);
  const generic = pickConcepts({
    title: "אלגוריתמים", overview: "", sections: [],
    glossary: [{ term: "Basic variables", explanation: "" }, { term: "Linear program", explanation: "" }, { term: "Duality", explanation: "" }],
  });
  assert.equal(generic[0].phrase, "duality");
  assert.equal(generic.map((p) => p.phrase).includes("basic variables"), true);
  assert.ok(generic.findIndex((p) => p.phrase === "linear program") < generic.findIndex((p) => p.phrase === "basic variables"));
  assert.ok(picks.some((p) => p.phrase === "rna polymerase" && p.lectureSec === 62 * 60 + 3));
  assert.ok(picks.some((p) => p.term === "אופרון הלקטוז" && p.phrase === null));
  assert.equal(searchPhrase("אופרון"), null);
  assert.equal(explainerKey("Lac Operon"), "lac operon");
});

test("chapters become a timestamp only when the title overlaps the concept", () => {
  const chapters = parseChapters("0:00 Introduction\n4:12 Lac operon\n1:02:03 Something else\nnot a chapter");
  assert.deepEqual(chapters.map((c) => c.startSec), [0, 252, 3723]);
  assert.equal(matchingChapter("lac operon", chapters), 252);
  assert.equal(matchingChapter("mitochondria", chapters), null);
  assert.equal(watchUrl("dQw4w9WgxcQ", 252), "https://www.youtube.com/watch?v=dQw4w9WgxcQ&t=252s");
  assert.equal(watchUrl("dQw4w9WgxcQ", null), "https://www.youtube.com/watch?v=dQw4w9WgxcQ");
});

test("a missing key leaves the summary untouched", async () => {
  const out = await attachYoutubeExplainers(summary, { key: null });
  assert.equal(out.explainers, undefined);
});

test("search uses the cache and a chapter timestamp, and copies onto a derived summary", async () => {
  const store = new Map<string, CachedVideo | null>();
  const cache: ExplainerCache = {
    async get(key) { return store.has(key) ? store.get(key)! : undefined; },
    async set(key, value) { store.set(key, value); },
  };
  let searches = 0;
  const fetch: ExplainerCache extends never ? never : (url: string) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }> = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/search")) {
      searches++;
      const q = u.searchParams.get("q") ?? "";
      const videoId = q.includes("polymerase") ? "polymer1" : "lacoper1";
      return { ok: true, status: 200, json: async () => ({ items: [{ id: { videoId }, snippet: { title: q, channelTitle: "Khan Academy" } }] }) };
    }
    return { ok: true, status: 200, json: async () => ({ items: [
      { id: "lacoper1", snippet: { title: "Lac operon explained", channelTitle: "Khan Academy", description: "0:00 Intro\n4:12 Lac operon" } },
      { id: "polymer1", snippet: { title: "RNA polymerase", channelTitle: "Khan Academy", description: "Introduction only" } },
    ] }) };
  };
  const translate = async () => ({ "אופרון הלקטוז": "lactose operon" });
  const budget: ExplainerBudget = { async reserve() { return true; }, async seal() {} };
  const out = await attachYoutubeExplainers(summary, { key: "test-key", cache, fetch, translate, budget });
  const searched = searches;
  assert.ok(searched >= 2);
  const lac = out.explainers?.find((c) => c.term === "lac operon");
  assert.equal(lac?.startSec, 252);
  assert.equal(lac?.lectureSec, 760);
  assert.match(lac?.url ?? "", /t=252s/);
  assert.equal(out.sections[0].explainer?.videoId, "lacoper1");
  const pol = out.explainers?.find((c) => c.term === "RNA polymerase");
  assert.equal(pol?.startSec, null);
  assert.equal(store.has("4:lac operon"), true);

  const again = await attachYoutubeExplainers(summary, { key: "test-key", cache, fetch, translate, budget });
  assert.equal(searches, searched);
  assert.equal(again.explainers?.length, out.explainers?.length);

  const derived = copyExplainers({
    title: "קצר", overview: "", glossary: [], sections: [{ heading: "lac operon בקצרה", bullets: ["עיקר"] }],
  }, out);
  assert.equal(derived.explainers?.length, out.explainers?.length);
  assert.equal(derived.sections[0].explainer?.videoId, "lacoper1");
});

test("the daily cap stays under the free quota and blocks another search", async () => {
  assert.equal(budgetCap("100000"), YOUTUBE_HARD_CAP_UNITS);
  assert.equal(budgetCap(""), YOUTUBE_HARD_CAP_UNITS);
  assert.ok(YOUTUBE_HARD_CAP_UNITS < YOUTUBE_FREE_DAILY_UNITS);
  assert.equal(unitsAllowed(7_901, 100), false);
  assert.equal(unitsAllowed(7_900, 100), true);
  assert.equal(quotaDay(Date.parse("2026-12-17T07:30:00Z")), "2026-12-16");
  assert.equal(quotaDay(Date.parse("2026-12-17T08:30:00Z")), "2026-12-17");
  let calls = 0;
  let used = 7_901;
  const budget: ExplainerBudget = {
    async reserve(n) { if (!unitsAllowed(used, n)) return false; used += n; return true; },
    async seal() { used = YOUTUBE_HARD_CAP_UNITS; },
  };
  const cache: ExplainerCache = { async get() { return undefined; }, async set() {} };
  const fetch = async () => { calls++; return { ok: true, status: 200, json: async () => ({ items: [] }) }; };
  const out = await attachYoutubeExplainers(summary, { key: "test-key", cache, fetch, budget, translate: async () => ({}) });
  assert.equal(calls, 0);
  assert.equal(out.explainers, undefined);
  assert.equal(used, 7_901);
});

test("a short ambiguous term is searched with a neighbor and prefers a title that names it", async () => {
  assert.equal(searchQuery("soma", ["neuron", "dendrites"]), "soma neuron explained");
  assert.equal(searchQuery("lac operon", ["rna polymerase"]), "lac operon explained");
  assert.equal(searchQuery("basic variables", ["linear program", "slack form"]), "basic variables linear explained");
  assert.equal(searchQuery("dantzig rule", ["strong duality"], "Dantzig's rule"), "dantzig rule explained");
  assert.equal(searchQuery("degenerate step", ["strong duality", "linear program"], "Degenerate step"), "degenerate step duality explained");
  const one = {
    title: "נוירון", overview: "", glossary: [{ term: "Soma", explanation: "cell body" }, { term: "Neuron", explanation: "nerve cell" }],
    sections: [{ heading: "Soma", bullets: ["גוף התא"], citation: "[t=0:36]" }],
  };
  const queries: string[] = [];
  const fetch = async (url: string) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/search")) {
      queries.push(u.searchParams.get("q") ?? "");
      return { ok: true, status: 200, json: async () => ({ items: [
        { id: { videoId: "gamevid1" }, snippet: { title: "SOMA - Story Explained", channelTitle: "Gaming Harry" } },
        { id: { videoId: "cellvid1" }, snippet: { title: "Neuron Anatomy: Dendrites, Soma, and Axons Explained", channelTitle: "Bio" } },
      ] }) };
    }
    return { ok: true, status: 200, json: async () => ({ items: [
      { id: "gamevid1", snippet: { title: "SOMA - Story Explained", channelTitle: "Gaming Harry", description: "1:30 SOMA" } },
      { id: "cellvid1", snippet: { title: "Neuron Anatomy: Dendrites, Soma, and Axons Explained", channelTitle: "Bio", description: "0:00 Intro" } },
    ] }) };
  };
  const budget: ExplainerBudget = { async reserve() { return true; }, async seal() {} };
  const cache: ExplainerCache = { async get() { return undefined; }, async set() {} };
  const out = await attachYoutubeExplainers(one, { key: "test-key", cache, fetch, budget, translate: async () => ({}) });
  assert.deepEqual(queries, ["neuron explained", "soma neuron explained"]);
  const soma = out.explainers?.find((c) => c.term === "Soma");
  assert.equal(soma?.videoId, "cellvid1");
  assert.equal(soma?.startSec, null);
});

test("an intro chapter loses to a later chapter that names the concept", () => {
  const chapters = parseChapters("00:00 General introduction to synapses\n1:23 Different components of a chemical synapse\n6:55 Electrical synapses");
  assert.equal(matchingChapter("synapse", chapters), 83);
  assert.equal(decodeTitle("Axon &amp; Myelin"), "Axon & Myelin");
  const generic = scoreVideo("dendrites", ["neuron"], { title: "2-Minute Neuroscience: The Neuron", startSec: null }, 0);
  const named = scoreVideo("dendrites", ["neuron"], { title: "Neuron Structure Explained: Dendrites, Axon & Myelin", startSec: null }, 3);
  const advanced = scoreVideo("dendrites", ["neuron"], { title: "Dendrites: Why Biological Neurons Are Deep Neural Networks", startSec: 432 }, 12);
  const course = scoreVideo("dendritic spines", ["neuron"], { title: "4.5 Dendritic spines", startSec: null }, 0);
  const protocol = scoreVideo("dendritic spines", ["neuron"], { title: "Analysis Of Dendritic Spine Morphology Protocol Preview", startSec: null }, 3);
  assert.ok(named > generic);
  assert.ok(named > advanced);
  assert.ok(course > protocol);
});
