// 真模板全量导出：每份有训练单的成品、每种段型、每一周、每一天（含半量、条件两边、轮换两次）都能导出，
// 而且课程检查 0 错误。模板不在（或没有训练单）时跳过。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkCourse } from "../src/check.ts";
import { loadTemplates, templatesDir } from "../src/node.ts";
import { dayRows, exportCourse, figureFor, maxWeek, NO_TEMPO_REASON, stableParam } from "../src/plan.ts";
import { PROFILE_FORMAT } from "../src/profile.ts";
import { directEntry, reducedFirstRound, sweepCases } from "./sweep.ts";

const t = (await templatesDir()) ? await loadTemplates() : null;
const START = "2025-01-06";
const plus = (d: string, k: number) => new Date(new Date(`${d}T12:00:00Z`).getTime() + k * 86_400_000).toISOString().slice(0, 10);
const STAGE: Record<string, string> = { a06: "小学", a13: "初中", a18: "18–39 岁", a40: "40–64 岁", a65: "65 岁以上" };

describe.skipIf(!t?.plans || !t?.rules)("真模板：每份成品每段每周每天都能导出", () => {
  const plans = t!.plans!;
  const rules = t!.rules!;
  for (const [name, p] of Object.entries(plans.products)) {
    it(name, () => {
      const prod = t!.manifest.products.find((x) => x.name === name)!;
      const items = t!.manifest.intake.screening.find((s) => s.age === prod.age)!.items;
      const phase = p.phase === "稳定" ? "稳定" : "起始";
      const bad: string[] = [];
      let n = 0;
      for (const type of Object.keys(p.segments)) {
        for (const side of [true, false]) {
          const conditions = Object.fromEntries(Object.entries(rules.conditions).map(([k, v]) => [k, side ? v.text : !v.text]));
          for (let w = 1; w <= maxWeek(phase, rules); w++) {
            const segments = Array.from({ length: w }, (_, i) => ({ n: 1, ...(phase === "稳定" ? { phase } : {}), type: type === "稳定" ? "标准" : type, week: i + 1, start: plus(START, 7 * i), product: name }));
            const profile: Record<string, unknown> = {
              schema: PROFILE_FORMAT, code: "sweep", stage: STAGE[prod.age], age: prod.age, venue: prod.venue, product: name, startDate: START,
              screening: { answers: items.map((item) => ({ item, answer: "否" })), doctorCleared: true, date: START, doctorDate: START },
              segments, conditions, choices: ["table-row", "door-row", "a13-bar-row"], progress: {}, progressLog: [],
              ...(prod.age === "a13" ? { school: { stage: "初中", entry: 2024 } } : { birth: { a18: "1996-05", a40: "1976-05", a65: "1950-05" }[prod.age] }),
              ...(prod.age === "a65" ? { habitBase: { 散步: 20 } } : {}), ...(prod.age === "a18" || prod.age === "a40" ? { body: "不记" } : {}),
            };
            for (const day of p.segments[type].days) {
              for (const [half, sessionsDone] of [[false, 0], [false, 1], [true, 0]] as [boolean, number][]) {
                {
                  n++;
                  const r = exportCourse({ plans, rules, manifest: t!.manifest, profile, week: w, day, half, sessionsDone });
                  const errs = r.issues.filter((i) => i.level === "error");
                  const chk = r.course ? checkCourse(r.course, { manifest: t!.manifest, readProduct: t!.readProduct, profile, plans, rules }).filter((i) => i.level === "error") : [];
                  if (errs.length || chk.length) bad.push(`${type} ${side ? "正文那一边" : "另一边"} 第${w}周 ${day}${half ? " 半量" : ""}：${[...errs, ...chk].map((i) => i.message).join(" | ").slice(0, 200)}`);
                }
              }
            }
          }
        }
      }
      expect(n).toBeGreaterThan(0);
      expect(bad.slice(0, 5)).toEqual([]);
    }, 60_000);
  }
});

// 分层：日常只跑下面这些（全部情形导出，每个选项、每个可用级过一次课程检查）；
// 全部情形都过课程检查要几分钟，发版前用 npm run snapshot -- check。
describe.skipIf(!t?.plans || !t?.rules)("真模板：每个选项、每个可用级", () => {
  const src = { plans: t!.plans!, rules: t!.rules!, manifest: t!.manifest };
  const cases = [...sweepCases(src)];

  it("只枚举档案走得到的组合：稳定期第 1 轮只给能直接进入的，减量段第 1 轮只给跨年龄段换版来得了的；升上来的稳定期有培训期之后", () => {
    const has = (product: string, part: string, variant?: string) => cases.some((c) => c.product === product && c.key.includes(part) && (!variant || c.variant === variant));
    const trained = (src.rules as { training?: { products?: string[] } }).training?.products ?? [];
    for (const [name, p] of Object.entries(src.plans.products)) {
      if (p.phase === "稳定") {
        // 档案检查认的门槛（三个"有基础"参数）和模板登记的"直接进入"是 / 否要一致
        const dp = stableParam(src.rules, p.code, "直接进入");
        if (dp) expect(directEntry(src.rules, p.code), `${name} 直接进入登记的是"${dp.value}"`).toBe(dp.value === "是");
        expect(has(name, "|第1轮|"), `${name} 第 1 轮`).toBe(directEntry(src.rules, p.code));
        expect(has(name, "|第2轮|", "培训期之后"), `${name} 第 2 轮培训期之后`).toBe(trained.includes(p.code));
        expect(has(name, "|第1轮|", "培训期之后"), `${name} 第 1 轮（直接进入）没有过培训期`).toBe(false);
      } else if (p.segments["减量"]) {
        expect(has(name, "|减量|第1轮|"), `${name} 减量段第 1 轮`).toBe(reducedFirstRound(src.rules, p.age));
      }
    }
    // 两种排除都真的起作用（模板改了导致一个都不排除，这里会提醒回头看枚举）
    expect(Object.values(src.plans.products).some((p) => p.phase === "稳定" && !directEntry(src.rules, p.code))).toBe(true);
    expect(Object.values(src.plans.products).some((p) => p.phase !== "稳定" && p.segments["减量"] && !reducedFirstRound(src.rules, p.age))).toBe(true);
  });

  it("全部情形都能导出；标了可导出的动作都读得出节奏", () => {
    const bad: string[] = [];
    for (const c of cases) {
      const r = exportCourse(c.input);
      for (const i of r.issues.filter((x) => x.level === "error")) bad.push(`${c.key}：${i.message}`);
      // 读不出节奏的动作要在训练单标"照成品做"（原因相同）；还标着可导出就是模板的错
      const rows = dayRows(src.plans.products[c.product], src.rules, c.input.profile, c.type, c.input.week, c.input.day);
      for (const f of r.follow.filter((x) => x.reason === NO_TEMPO_REASON)) {
        if (rows.some((x) => x.moves.includes(f.name) && x.export.ok)) bad.push(`${c.key}：${f.name} 标了可导出，但读不出节奏`);
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
  }, 60_000);

  it("每份成品的每个选项、每个级、每个加项，至少有一次通过课程检查", () => {
    const seen = new Set<string>();
    const bad: string[] = [];
    for (const c of cases) {
      const id = `${c.product}|${c.variant}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const r = exportCourse(c.input);
      if (!r.course) continue;
      // 培训期的变体：核对按同一个培训期输入重新导出；拆成几部分的每部分各自核对
      const training = c.input.training ?? { keep: false, group: "untrained" as const };
      const errs = (r.parts ?? [r.course]).flatMap((x) => checkCourse(x, { manifest: src.manifest, readProduct: t!.readProduct, profile: c.input.profile, plans: src.plans, rules: src.rules, addOns: c.input.addOns, trainingFor: () => training }))
        .filter((i) => i.level === "error");
      if (errs.length) bad.push(`${c.key}：${errs.map((i) => i.message).join(" | ").slice(0, 200)}`);
    }
    expect(seen.size).toBeGreaterThan(100);
    expect(bad.slice(0, 5)).toEqual([]);
  }, 60_000);
});

describe.skipIf(!t)("真模板：动图数据读得出", () => {
  it("有 motions.json 就要读得出：格式不认识、文件坏了，不能让下面的双向核对悄悄跳过", () => {
    const f = join(t!.dir, "dist", "data", "motions.json");
    if (existsSync(f)) expect(t!.motions, `${f} 读不出：格式不认识或文件坏了`).not.toBeNull();
  });
});

describe.skipIf(!t?.plans || !t?.rules || !t?.motions)("真模板：动作示意动图和训练单双向对得上", () => {
  it("能导出的动作和级，写的 figure 都有片段；每段片段都有人用", () => {
    const { plans, rules, motions, manifest } = { plans: t!.plans!, rules: t!.rules!, motions: t!.motions!, manifest: t!.manifest };
    const byId = new Map(manifest.exercises.map((e) => [e.id, e]));
    const used = new Set<string>();
    const bad: string[] = [];
    const see = (name: string, id: string, move: string, lv: Parameters<typeof figureFor>[4], ladder: Parameters<typeof figureFor>[5], row: Parameters<typeof figureFor>[6]) => {
      const ex = byId.get(id);
      if (!ex) return void bad.push(`${name} ${id}：不在动作索引里`);
      const fig = figureFor(rules, plans.products[name].code, ex, move, lv, ladder, row);
      if (!fig) return;
      used.add(fig);
      const clip = motions.clips[fig];
      if (!clip) bad.push(`${name} ${id}：片段 ${fig} 不存在`);
      else if (!clip.exercises.includes(id)) bad.push(`${name} ${id}：片段 ${fig} 不是给它用的`);
      else if (ex.mode === "reps" ? !(clip.phases?.up && clip.phases?.down) : !(clip.loop || Number.isFinite(clip.hold))) bad.push(`${name} ${id}：片段 ${fig} 计次方式不对`);
    };
    for (const [name, p] of Object.entries(plans.products)) {
      for (const r of p.rows) {
        if (!r.export.ok) continue;
        for (const m of r.moves) {
          if (m.startsWith("（")) continue;
          const ladder = r.levels ? p.ladders[m] ?? null : null;
          if (!ladder) see(name, m, m, null, null, r);
          else for (const lv of ladder) if (lv.export.ok && (lv.usable || Object.keys(lv.later ?? {}).length)) see(name, lv.exercise, m, lv, ladder, r);
        }
      }
    }
    expect(bad.slice(0, 10)).toEqual([]);
    expect(Object.keys(motions.clips).filter((id) => !used.has(id))).toEqual([]);
  });
});
