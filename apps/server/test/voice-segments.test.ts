// 同一课名跨周、跨段。由真实评估、开段和课程导出决定教学状态，不在样例里预填 coaching。
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { beforeAll, describe, expect, it } from "vitest";
import {
  addDays, assessmentForm, buildAssessmentRecord, buildReviewRecord, DECLARATION, evaluateAssessment,
  exportProfileCourse, openNextSegment, PROFILE_FORMAT, reviewForm, type Course, type PlaybackSettings, type ProfileBundle, type TemplateBundle,
} from "@yangxia/course-core";
import { buildPlayerPlan } from "@yangxia/course-core/player";
import { loadTemplates, templatesDir } from "@yangxia/course-core/node";
import { fixtureManifest, fixturePlans, fixtureReadProduct, fixtureRules } from "../../../packages/course-core/test/helpers.ts";
import { matchVoiceWindow } from "../src/domain/voice-match.ts";

let t: TemplateBundle;
// 对照真正随安卓安装的脚本。仅传入课程与已有播报偏好，不依赖手机或本机中文语音。
const runtime = new URL("../../android/app/src/main/assets/player-runtime.js", import.meta.url);
const mobile = runInNewContext(readFileSync(runtime, "utf8") + "\nYangXiaPlayer") as { buildPlayerPlan: typeof buildPlayerPlan };
beforeAll(async () => {
  t = await templatesDir() ? await loadTemplates() : {
    manifest: fixtureManifest(), plans: fixturePlans(), rules: fixtureRules(), readProduct: fixtureReadProduct,
  };
});
const noon = (day: string) => new Date(day + "T04:00:00Z");
const products = ["18-39岁-居家版", "18-39岁-纯徒手版", "40-64岁-居家版", "40-64岁-纯徒手版"];
type Route = "未参训" | "已掌握" | "保留教学";

function assess(bundle: ProfileBundle, kind: "入门" | "培训" | "段末", date: string, values: Record<string, unknown>) {
  const now = noon(date);
  const form = assessmentForm(bundle, t, kind, { now });
  if ("error" in form) throw Error(form.error);
  const name = `评估/${date}-${kind}.json`;
  const raw = buildAssessmentRecord(form, values, date);
  const { conclusion } = evaluateAssessment(bundle, t, kind, { name, raw }, { now });
  bundle.assessments.push({ name, raw: { ...raw, conclusion } });
}

function weekOne(product: string, route: Route): ProfileBundle {
  const { age, venue } = t.manifest.products.find(p => p.name === product)!;
  const start = route === "保留教学" ? "2026-10-19" : "2026-11-02";
  const items = t.manifest.intake.screening.find(s => s.age === age)!.items;
  const profile = {
    schema: PROFILE_FORMAT, code: "试音甲", stage: age === "a18" ? "18–39 岁" : "40–64 岁", age, venue, product,
    birth: age === "a18" ? "1995-05" : "1975-05", body: "不记", timezone: "Asia/Shanghai",
    startDate: start, trainingSince: start, conditions: { 高血压: false, 没地方跳: false }, choices: ["table-row"],
    screening: { answers: items.map(item => ({ item, answer: "否" })), doctorCleared: false, date: start },
    segments: [{ n: 1, type: "标准", product, start, week: 1, training: route !== "未参训" }],
    progress: {}, progressLog: [],
  };
  const bundle: ProfileBundle = {
    profile, timeZone: profile.timezone, sessions: [], courses: [], docs: [], assessments: [], reviewData: {},
  };
  assess(bundle, "入门", start, {
    base: route === "未参训" ? 2 : 0, "prereqs.checkup": true, "prereqs.bpOk": true,
    "tests.pushup-test.level": 2, "tests.pushup-test.value": 8, "tests.wallsit-test.value": 20,
  });
  return bundle;
}

function review(bundle: ProfileBundle, route: Route) {
  const { week, start } = bundle.profile.segments.at(-1);
  const end = addDays(start, 6);
  if (week === 1 && route !== "未参训") {
    assess(bundle, "培训", end, {
      "tests.covered.value": true, "tests.breath.value": route === "已掌握",
      "tests.form.value": true, "tests.force.value": true,
    });
  }
  const form = reviewForm(bundle, t, { now: noon(end), symptoms: false });
  if ("error" in form) throw Error(form.error);
  const name = `${start}-第${week}周`;
  bundle.reviewData[name + ".json"] = buildReviewRecord(form, {
    trainings: 4, checkinDays: 6, symptoms: false, "habits.散步": 5, "habits.冥想": 5, steadyCheck: false,
  });
  bundle.docs.push({ name: `复盘/${name}.md`, kind: "review", text: DECLARATION + "\n\n测试" });
}

function legs(bundle: ProfileBundle, offline = false) {
  const { start, week } = bundle.profile.segments.at(-1);
  const result = exportProfileCourse(bundle, t, { day: "A", week, offline, now: noon(start) });
  expect(result.issues.filter(i => i.level === "error")).toEqual([]);
  expect(result.envelopes?.length).toBeGreaterThan(0);
  return result.envelopes!.map(e => e.course);
}

function checkPlan(c: Course, prefs?: Partial<PlaybackSettings>) {
  const server = buildPlayerPlan(c, undefined, prefs);
  const local = mobile.buildPlayerPlan(c, { music: "none" }, prefs);
  // 与服务端预计算比较实际时间、声源词元、原文、画面、打点和换气。跳过两端不同的伴奏设置。
  expect(local.timeline.totalDuration).toBe(server.timeline.totalDuration);
  const events = local.timeline.events;
  expect(events).toHaveLength(server.timeline.events.length);
  const mismatch = events.findIndex((e, i) => JSON.stringify(e) !== JSON.stringify(server.timeline.events[i]));
  expect(mismatch, `${c.name} 两端首次不一致的事件下标`).toBe(-1);
  expect(local.floor).toBe(server.floor);
  expect(local.speech).toBe(server.speech);
  return server;
}

function checkTeaching(c: Course, expected: "training" | "after" | "untrained") {
  const training = expected === "training";
  const split = !!(t.rules as any).breathCue?.repSpeech;
  expect(c.coaching?.speech).toBe(split ? training ? "separate" : "digits" : undefined);
  expect(!!c.coaching?.training).toBe(training);
  const { effectiveSettings, timeline } = checkPlan(c);
  expect(effectiveSettings.breathLead).toBe(training ? "all" : 2);
  expect(effectiveSettings.breathAfter).toBe(expected === "after" ? "quiet" : "pluck");
  const practice = timeline.events.filter(e => e.state === "breathing");
  const narration = timeline.events.filter(e => e.state === "explain" && e.narration);
  if (training) {
    const original = c.coaching!.breathing!;
    expect(practice[0]).toBe(timeline.events[0]);
    expect(practice[0].narration).toBe(original.text + original.reminders!.map(r => r.text).join(""));
    expect(practice.filter(e => e.isCountJumpBeat).map(e => e.voice))
      .toEqual(Array.from({ length: original.count }, () => ["吸", "呼"]).flat());
    expect(narration.map(e => e.itemIndex)).toEqual(c.blocks.flatMap(b => b.items).map((_, i) => i));
  } else {
    expect(practice).toHaveLength(0);
    expect(narration).toHaveLength(0);
  }
  const move = c.blocks[0].items[0];
  if (move.exercise === "squat") {
    // 第 3、4 周的下放比第 1 周长。按动作的报数拍定位，核对原节奏而非固定取每三拍。
    const first = timeline.events.filter(e => e.state === "action" && e.itemIndex === 0 && e.isCountJumpBeat).slice(0, 3);
    const { down, up, top = 0, bottom = 0 } = move.tempo!;
    expect(first.map(e => e.view.rep?.n)).toEqual([1, 2, 3]);
    for (const [i, beat] of first.entries()) {
      expect(beat.time - first[0].time).toBeCloseTo(i * (down + up + top + bottom), 6);
      if (!split) {
        expect(beat.voiceTokens).toEqual(i < 2 || training ? [String(i + 1), "吸"] : ["3"]);
        expect(beat.breathPluck?.direction).toBe(i === 2 && expected === "untrained" ? "inhale" : undefined);
      } else if (training) {
        expect(beat.voiceTokens).toEqual(["吸"]);
        expect(beat.screenCount).toBe(i + 1);
        expect(beat.voice2).toBeUndefined();
        expect(beat.breathPluck).toBeNull();
      } else {
        expect(beat.voiceTokens).toEqual([String(i + 1)]);
        expect(beat.voice2).toBeUndefined();
        expect(beat.breathPluck?.direction).toBe(i < 2 || expected === "untrained" ? "inhale" : undefined);
      }
    }
  }
  const end = timeline.events.at(-1)!;
  expect([end.voice, end.label, end.srtText].join(" ")).not.toContain("全部完成");
}

describe.each(products)("%s · 同名腿臀训练的声音", product => {
  it.each(["未参训", "已掌握", "保留教学"] as const)("%s，从第 1 周走到两种下一段", route => {
    const b = weekOne(product, route);
    const after = route === "未参训" ? "untrained" : "after";
    const [first] = legs(b);
    checkTeaching(first, route === "未参训" ? "untrained" : "training");
    expect(!!matchVoiceWindow(first)).toBe(route !== "未参训");
    for (const week of route === "保留教学" ? [1, 1, 2, 3, 4] : [2, 3, 4]) {
      review(b, route);
      const start = addDays(b.profile.segments.at(-1).start, 7);
      b.profile.segments.push({ n: 1, type: "标准", week, start, product });
      if (week === 1) continue;
      const parts = legs(b);
      expect(parts).toHaveLength(route === "保留教学" ? 2 : 1);
      for (const [i, course] of parts.entries()) {
        if (parts.length > 1) expect(course.coaching?.part).toEqual({ n: i + 1, of: parts.length });
        checkTeaching(course, route === "保留教学" ? "training" : after);
        expect(matchVoiceWindow(course)).toBeNull();
      }
    }
    review(b, route);
    assess(b, "段末", "2026-11-29", {
      "tests.pushup-test.level": 2, "tests.pushup-test.value": 8, "tests.wallsit-test.value": 20,
      "tests.bike-test.mode": "稳态分钟", "tests.bike-test.value": 20,
    });
    for (const optionId of ["repeat-standard", "enter-stable"]) {
      const choice = optionId === "repeat-standard" && route !== "保留教学" ? { trainingChoice: false } : {};
      const next = openNextSegment(b, t, { now: noon("2026-11-29"), start: "2026-11-30", optionId, ...choice });
      if ("error" in next) throw Error(next.error);
      const retrain = optionId === "repeat-standard" && route === "保留教学";
      expect(next.option.training).toBe(optionId === "enter-stable" ? "none" : retrain ? "required" : "choose");
      const courses = legs({ ...b, profile: next.profile });
      expect(courses).toHaveLength(1);
      const [course] = courses;
      expect(course.source).toMatchObject({ segment: 2, week: 1, phase: optionId === "enter-stable" ? "稳定" : "起始" });
      expect(course.name).toBe(first.name);
      checkTeaching(course, retrain ? "training" : after);
      expect(!!matchVoiceWindow(course)).toBe(retrain);
    }
  });

  it("仅改报数时机不改培训要求，完成培训后普通计次和计时各守原下限", () => {
    const b = weekOne(product, "已掌握");
    const timing = { countTiming: "on-rep" } as const;
    b.profile.playback = timing;
    const [first] = legs(b);
    const initial = checkPlan(first, timing);
    expect(initial.effectiveSettings).toMatchObject({ ...timing, breathLead: "all", breathAfter: "pluck" });
    const end = initial.timeline.events.filter(e => e.state === "action")[2];
    if ((t.rules as any).breathCue?.repSpeech) {
      expect(end.voiceTokens).toEqual(["呼"]);
      expect(end.screenCount).toBe(1);
      expect(end.voice2).toBeUndefined();
    } else {
      expect(end.voiceTokens).toEqual(["1", "呼"]);
    }
    review(b, "已掌握");
    b.profile.segments.push({ n: 1, type: "标准", week: 2, start: "2026-11-09", product });
    expect(legs(b)[0].coaching?.prefs).toEqual({ ...timing, breathLead: 2, breathAfter: "quiet" });

    const prefs = { ...timing, breathLead: 0, breathAfter: "quiet" } as const;
    b.profile.playback = prefs;
    for (const htn of [false, true, undefined]) {
      b.profile.conditions = htn === undefined ? { 没地方跳: false } : { 没地方跳: false, 高血压: htn };
      const [course] = legs(b);
      const [offline] = legs(b, true);
      expect(offline.coaching).toEqual(course.coaching);
      expect(course.coaching?.timedFloor).toBe("pluck");
      const plan = checkPlan(course, prefs);
      expect(plan.floor).toBe(htn === false ? null : "pluck");
      expect(plan.effectiveSettings).toMatchObject({ ...prefs, breathAfter: htn === false ? "quiet" : "pluck" });
      const beats = plan.timeline.events.filter(e => e.state === "action");
      expect(beats[2].voiceTokens).toEqual(["1"]);
      expect(beats.slice(0, 3).map(e => e.breathPluck?.direction ?? null))
        .toEqual(htn === false ? [null, null, null] : ["inhale", null, "exhale"]);
      expect(beats.filter(e => e.isTimedMode).slice(0, 5).map(e => e.breathPluck?.direction ?? null))
        .toEqual(["exhale", null, "inhale", null, "exhale"]);
      expect(b.profile.playback).toEqual({ countTiming: "on-rep", breathLead: 0, breathAfter: "quiet" });
    }
  });
});
