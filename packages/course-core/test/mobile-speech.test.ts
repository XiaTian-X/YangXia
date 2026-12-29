import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { mobileSpeechSeconds } from "../src/mobile-speech.ts";
import { buildPlayerPlan } from "../src/player.ts";
import { checkPlanCourse, exportCourse, type TrainingExport } from "../src/plan.ts";
import { clone, fixtureManifest, fixturePlans, fixtureRules, okCourse } from "./helpers.ts";

const original = { plans: fixturePlans(), rules: fixtureRules(), manifest: fixtureManifest() };
const product = "18-39岁-居家版";
const sample = (group: TrainingExport["group"], playback = {}, rules = original.rules) => {
  const profile = { product, age: "a18", progress: {}, progressLog: [], conditions: { 高血压: false },
    segments: [{ n: 1, product, type: "标准", week: 1, start: "2026-12-14" }], playback };
  const training = { keep: group === "training", group };
  const result = exportCourse({ ...original, rules, day: "A", profile, week: 1, training });
  return { result, profile, training };
};
const opening = (plan: ReturnType<typeof buildPlayerPlan>) =>
  plan.timeline.events.filter(e => e.state === "action").slice(0, 9);

it("安卓离线时间预算来自当前 PCM，数字内部拼接与独立口令间距分开算", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../../apps/android/app/src/main/assets/audio/audio_manifest.json", import.meta.url), "utf8"));
  const n = (token: string) => manifest.entries["tok:" + token].lengthSamples;
  const hz = manifest.sampleRate;
  expect(hz).toBe(22050);
  for (const token of ["吸", "呼", "本组完成", ...Array.from({ length: 10 }, (_, i) => String(i + 1))])
    expect(mobileSpeechSeconds(token, 60)).toBe(n(token) / hz);
  // 0 是“百零一”内部音节。计时走完不另报零。
  expect(mobileSpeechSeconds("0", 60)).toBe(Infinity);
  expect(mobileSpeechSeconds("101", 60)).toBe((n("1") + n("百") + n("0") + n("1") - 3 * Math.round(hz * .012)) / hz);
  for (const bpm of [60, 90, 110]) {
    const rate = Math.round(hz / Math.max(.78, Math.min(1, 76 / bpm)));
    expect(mobileSpeechSeconds("12", bpm)).toBe((n("10_short") + n("2") - Math.round(hz * .012)) / rate);
  }
  expect(mobileSpeechSeconds("未知口令", 60)).toBe(Infinity);
});

it("同样的前两次，随课与明确选择分开；只选时机不会把默认写成选择", () => {
  const auto = sample("after").result.course!;
  const mine = sample("after", { breathLead: 2 }).result.course!;
  expect(auto.coaching?.prefs).toEqual(mine.coaching?.prefs);
  expect(auto.coaching?.speech).toBe("digits");
  expect(mine.coaching?.speech).toBe("separate");
  const a = buildPlayerPlan(auto);
  expect(opening(a).map(e => e.voice)).toEqual(["1", null, null, "2", null, null, "3", null, null]);
  expect(opening(a).map(e => e.breathPluck?.direction ?? null))
    .toEqual(["inhale", null, "exhale", "inhale", null, "exhale", null, null, null]);
  const onRep = buildPlayerPlan(auto, {}, { countTiming: "on-rep" });
  expect(onRep.speech).toBe("digits");
  expect(opening(onRep)[2].voice).toBe("1");
  const chosen = buildPlayerPlan(auto, {}, { breathLead: 2 });
  expect(chosen.speech).toBe("separate");
  expect(chosen.course).toBe(auto);
  expect(opening(chosen)).toEqual(opening(buildPlayerPlan(mine)));
  expect(opening(chosen).map(e => e.voice)).toEqual(["吸", null, "呼", "吸", null, "呼", "3", null, null]);
  expect(opening(chosen).flatMap(e => e.screenCount ?? [])).toEqual([1, 2]);
  expect(opening(chosen).every(e => !e.voice2)).toBe(true);
  expect(opening(buildPlayerPlan(mine, {}, { breathLead: 0 }))[0].breathPluck).toBeNull();
});

it("同一份档案的旧课继续合读，配套残缺不能冒领新规则，培训也不能冒充普通课", () => {
  const rules = clone(original.rules) as any;
  const rep = rules.breathCue.repSpeech;
  expect(rep).toBeDefined();
  delete rules.breathCue.repSpeech;
  const old = sample("untrained", {}, rules).result.course!;
  expect(buildPlayerPlan(old).speech).toBeUndefined();
  expect(opening(buildPlayerPlan(old))[0].voice).toBe("1，吸");
  expect(buildPlayerPlan(okCourse("ok-a18-home-w1-a.json")).speech).toBeUndefined();
  for (const patch of [{ noRoom: "displayOnly" }, { lead: "breathFirstSamePhase" }, { countWhileLeading: null },
    { directionReps: 1 }, { quotes: [] }, { timedCountdown: null }, { products: [] }]) {
    rules.breathCue.repSpeech = { ...rep, ...patch };
    const bad = sample("untrained", {}, rules).result;
    expect(bad.course).toBeNull();
    expect(bad.issues).toContainEqual(expect.objectContaining({ level: "error", path: "templates.breathCue.repSpeech" }));
  }
  for (const path of ["item", "course", "training", "after", "untrained"]) {
    const malformed = clone(original.rules) as any;
    const cue = malformed.breathCue;
    if (path === "item" || path === "course") cue.floor = cue.floor.filter((r: any) => r.scope !== path);
    else delete cue.byProduct["a18·home"][path];
    expect(sample("after", {}, malformed).result.course).toBeNull();
  }
  const { result, profile, training } = sample("training");
  const edit = clone(result.course!);
  edit.coaching!.speech = "digits";
  expect(checkPlanCourse(edit, original.plans, original.rules, original.manifest, profile, undefined, training))
    .toContainEqual(expect.objectContaining({ level: "error", path: "coaching.speech" }));
});

it("领呼锁定，真实倒数 4 和 2 的数字完整且带方向音，整课动作时钟与旧版相同", () => {
  const c = sample("training").result.course!;
  const current = buildPlayerPlan(c, {}, { breathLead: 0, breathAfter: "quiet" });
  const prior = clone(c);
  delete prior.coaching!.speech;
  const old = buildPlayerPlan(prior);
  expect(current.speech).toBe("separate");
  expect(current.effectiveSettings).toMatchObject({ breathLead: "all", breathAfter: "pluck" });
  expect(current.timeline.totalDuration).toBe(old.timeline.totalDuration);
  const beats = (p: typeof current) => p.timeline.events.map(e => [e.time, e.beatDur, e.itemIndex, e.phaseGroup, e.view.rep, e.cueType]);
  expect(beats(current)).toEqual(beats(old));
  const last = current.timeline.events.filter(e => e.isTimedMode && (e.view.secLeft ?? 0) > 0 && e.view.secLeft! <= 5).slice(0, 5);
  expect(last.map(e => e.voice)).toEqual(["5", "4", "3", "2", "1"]);
  expect(last.map(e => e.breathPluck?.direction ?? null)).toEqual([null, "inhale", null, "exhale", null]);
  expect(current.timeline.events.filter(e => e.state === "action").some(e => /，(吸|呼)/.test(e.voice ?? ""))).toBe(false);
});
