import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCourseGuide, courseGuideOrder } from "../src/lib/explainers/guide";
import type { LectureSummary } from "../src/lib/providers/types";

const neuron: LectureSummary = {
  title: "מבוא",
  overview: "נוירון",
  glossary: [{ term: "Neuron", explanation: "תא עצב" }],
  sections: [
    {
      heading: "Neuron",
      bullets: ["התא"],
      citation: "[t=3:11]",
      explainer: {
        term: "Neuron",
        lectureSec: 191,
        videoId: "neuronvid",
        title: "10-Minute Neuroscience: Neurons",
        channel: "Neuroscientifically Challenged",
        startSec: 77,
        url: "https://www.youtube.com/watch?v=neuronvid&t=77s",
      },
    },
    { heading: "Synapse", bullets: ["המרווח"], citation: "[t=0:27]" },
  ],
  explainers: [
    {
      term: "Neuron",
      lectureSec: 191,
      videoId: "neuronvid",
      title: "10-Minute Neuroscience: Neurons",
      channel: "Neuroscientifically Challenged",
      startSec: 77,
      url: "https://www.youtube.com/watch?v=neuronvid&t=77s",
    },
    {
      term: "Synapse",
      lectureSec: 27,
      videoId: "synvid",
      title: "10-Minute Neuroscience: Synapses",
      channel: "Neuroscientifically Challenged",
      startSec: 83,
      url: "https://www.youtube.com/watch?v=synvid&t=83s",
    },
    {
      term: "evil",
      lectureSec: 1,
      videoId: "nope",
      title: "Nope",
      channel: "x",
      startSec: null,
      url: "https://evil.example/watch",
    },
  ],
};

const later: LectureSummary = {
  title: "המשך",
  overview: "סינפסה",
  glossary: [],
  sections: [
    { heading: "Neuron", bullets: ["חזרה"], citation: "[t=1:00]" },
    {
      heading: "Action potential",
      bullets: ["ירי"],
      citation: "[t=4:02]",
      explainer: {
        term: "Action potential",
        lectureSec: 242,
        videoId: "apvid",
        title: "Action potential explained",
        channel: "Khan Academy",
        startSec: null,
        url: "https://youtu.be/apvid",
      },
    },
  ],
};

test("guide walks sections in teaching order and keeps lecture and chapter times", () => {
  const steps = buildCourseGuide([
    { lecture_id: "l1", title: "Lecture — 14/12", kind: "lecture", created_at: 2, recorded_at: "2026-12-14T06:00:00Z", summary: neuron },
    { lecture_id: "l2", title: "Lecture — 15/12", kind: "lecture", created_at: 1, recorded_at: "2026-12-15T08:00:00Z", summary: later },
  ]);
  assert.deepEqual(steps.map((s) => s.subject), ["Neuron", "Synapse", "Action potential"]);
  assert.equal(steps[0].n, 1);
  assert.equal(steps[0].lecture_sec, 191);
  assert.equal(steps[0].video?.start_sec, 77);
  assert.equal(steps[0].video?.url, "https://www.youtube.com/watch?v=neuronvid&t=77s");
  assert.equal(steps[1].lecture_id, "l1");
  assert.equal(steps[1].video?.title, "10-Minute Neuroscience: Synapses");
  assert.equal(steps[2].lecture_sec, 242);
  assert.equal(steps[2].video?.url, "https://youtu.be/apvid");
});

test("a repeated subject keeps the first lecture and fills a missing video", () => {
  const first: LectureSummary = {
    title: "א",
    overview: "",
    glossary: [],
    sections: [{ heading: "Neuron", bullets: ["בלי סרטון"], citation: "[t=0:10]" }],
  };
  const steps = buildCourseGuide([
    { lecture_id: "a", title: "Lecture A", kind: "lecture", created_at: 1, summary: first },
    { lecture_id: "b", title: "Lecture B", kind: "lecture", created_at: 2, summary: neuron },
  ]);
  assert.equal(steps.filter((s) => s.subject === "Neuron").length, 1);
  assert.equal(steps[0].lecture_id, "a");
  assert.equal(steps[0].lecture_sec, 10);
  assert.equal(steps[0].video?.title, "10-Minute Neuroscience: Neurons");
});

test("a section video is kept only when the heading names that concept", () => {
  const summary: LectureSummary = {
    title: "מבוא",
    overview: "",
    glossary: [],
    sections: [
      { heading: "מבוא לרכיבים התאיים במערכת העצבים", bullets: ["תא"], citation: "[t=0:00]" },
      { heading: "מבנה הנוירון: Soma, Dendrites ו-Axon", bullets: ["מבנה"], citation: "[t=0:36]" },
      { heading: "בחירת משתנה נכנס", bullets: ["סימפלקס"], citation: "[t=10:03]" },
    ],
    explainers: [
      {
        term: "Soma (סומה / גוף התא)",
        lectureSec: 36,
        videoId: "somavid",
        title: "Neuron Anatomy: Dendrites, Soma, and Axons Explained",
        channel: "Amoeba Sisters",
        startSec: null,
        url: "https://www.youtube.com/watch?v=somavid",
      },
      {
        term: "Entering variable / Leaving variable ratio test / מבחן היחס לבחירת משתנה יוצא",
        lectureSec: 1213,
        videoId: "ratiovid",
        title: "Simplex pivoting",
        channel: "OR",
        startSec: null,
        url: "https://www.youtube.com/watch?v=ratiovid",
      },
    ],
  };
  const steps = buildCourseGuide([
    { lecture_id: "n", title: "Lecture", kind: "lecture", created_at: 1, summary },
  ]);
  assert.equal(steps[0].video, null);
  assert.equal(steps[1].video?.title, "Neuron Anatomy: Dendrites, Soma, and Axons Explained");
  assert.equal(steps[2].video, null);
  const hebrew = buildCourseGuide([{
    lecture_id: "h", title: "Lecture", kind: "lecture", created_at: 1,
    summary: {
      title: "t", overview: "", glossary: [],
      sections: [
        { heading: "סיווג מבני של נוירונים", bullets: ["x"], citation: "[t=2:44]" },
        { heading: "מבוא לדואליות", bullets: ["x"], citation: "[t=70:29]" },
      ],
      explainers: [
        { term: "Neuron (נוירון)", lectureSec: 191, videoId: "neuronvid", title: "Neurons", channel: "n", startSec: 77, url: "https://www.youtube.com/watch?v=neuronvid&t=77s" },
        { term: "Strong Duality / דואליות חזקה", lectureSec: 5402, videoId: "dualvid", title: "Duality", channel: "n", startSec: null, url: "https://www.youtube.com/watch?v=dualvid" },
      ],
    },
  }]);
  assert.equal(hebrew[0].video?.title, "Neurons");
  assert.equal(hebrew[1].video?.title, "Duality");
});

test("a notes section does not inherit a clip whose concept it does not name", () => {
  const notes: LectureSummary = {
    title: "הערות",
    overview: "",
    glossary: [],
    sections: [{
      heading: "דגשים חשובים של המרצה",
      bullets: ["סינפסה"],
      citation: "[t=0:27]",
      explainer: neuron.explainers![1],
    }],
    explainers: neuron.explainers,
  };
  const steps = buildCourseGuide([
    { lecture_id: "n", title: "Lecture — 14/12", kind: "lecture", created_at: 1, summary: notes },
  ]);
  assert.equal(steps.some((s) => s.subject.startsWith("דגשים")), false);
  assert.equal(steps.find((s) => s.subject.startsWith("Synapse"))?.video?.title, "10-Minute Neuroscience: Synapses");
});

test("non-YouTube links are dropped and recorded time beats upload time", () => {
  const steps = buildCourseGuide([
    { lecture_id: "l1", title: "Lecture — 14/12", kind: "lecture", created_at: 1, summary: neuron },
  ]);
  assert.equal(steps.some((s) => s.subject === "evil"), false);
  const ordered = courseGuideOrder([
    { recorded_at: "2026-12-16T15:00:00Z", created_at: 1, id: "late" },
    { recorded_at: null, created_at: Date.parse("2026-12-15T08:00:00Z"), id: "upload-only" },
    { recorded_at: "2026-12-14T06:00:00Z", created_at: 9, id: "early" },
  ]);
  assert.deepEqual(ordered.map((r) => r.id), ["early", "upload-only", "late"]);
});
