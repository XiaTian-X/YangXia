// 日常真模板和发版快照共用代表输入。模板不在时跳过，档案拒绝路径另测。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { loadTemplates, templatesDir } from "../src/node.ts";
import { gymSlotSwap } from "../src/day.ts";
import { dayRows, exportCourse, figureFor, NO_TEMPO_REASON, stableParam } from "../src/plan.ts";
import { checkParts, expectedSlotSwaps, expectsCourse, outputErrors, directEntry, reducedFirstRound, sweepCases, type SweepCase, type SweepSource } from "./sweep.ts";

const t = (await templatesDir()) ? await loadTemplates() : null;
// 分层：日常只跑下面这些（全部情形导出，每个选项、每个可用级过一次课程检查）；
// 全部情形都过课程检查要几分钟，发版前用 npm run snapshot -- check。
describe.skipIf(!t?.plans || !t?.rules)("真模板：每个选项、每个可用级", () => {
  // Vitest 即使跳过套件也会先收集用例。只在真正执行时读取模板。
  let src: SweepSource;
  let cases: SweepCase[];
  beforeAll(() => {
    src = { plans: t!.plans!, rules: t!.rules!, manifest: t!.manifest };
    cases = [...sweepCases(src)];
  });

  it("轮次约束：稳定期第 1 轮只给能直接进入的，减量段第 1 轮只给跨年龄段换版来得了的；升上来的稳定期有培训期之后", () => {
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
      for (const message of outputErrors(c, r)) bad.push(`${c.key}：${message}`);
      // 读不出节奏的动作要在训练单标"照成品做"（原因相同）；还标着可导出就是模板的错
      const rows = dayRows(src.plans.products[c.product], src.rules, c.input.profile, c.type, c.input.week, c.input.day);
      for (const f of r.follow.filter((x) => x.reason === NO_TEMPO_REASON)) {
        if (rows.some((x) => x.moves.includes(f.name) && x.export.ok)) bad.push(`${c.key}：${f.name} 标了可导出，但读不出节奏`);
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
  }, 60_000);

  it("按训练规则排除互斥输入，补混合条件和累计轮次，键不重复", () => {
    expect(new Set(cases.map((c) => c.key)).size).toBe(cases.length);
    expect(cases.filter((c) => {
      const p = src.plans.products[c.product];
      if (p.phase === "稳定") return false;
      if (p.code.endsWith("·gym") && c.type === "减量") {
        return !["ABC","DAB","CDA","BCD"][c.input.week - 1].includes(c.input.day);
      }
      return c.input.week === 1 && c.input.training?.group === "after"
        && (p.age === "a65" || (p.age === "a13" && c.key.includes("|第1轮|")));
    })).toHaveLength(0);
    for (const venue of ["home", "bw"]) {
      expect(cases.some((c) => src.plans.products[c.product].code === "a40·" + venue && c.key.includes("|稳定|第3轮|") && c.input.week <= 4 && c.variant === "级 split-squat 3")).toBe(true);
    }
    const mixed = cases.filter((c) => c.variant === "单独切换骨质疏松");
    expect(new Set(mixed.map((c) => [c.input.profile.conditions.高血压, c.input.profile.conditions.骨质疏松].join()))).toEqual(new Set(["true,false", "false,true"]));
  });

  it("按当周实际位置核对每个器材版本，不把应有版本的缺失算作不适用", () => {
    const failures: string[] = [];
    for (const c of cases) {
      if (c.variant !== "默认") continue;
      const { profile, week, day } = c.input;
      const p = src.plans.products[c.product];
      const rows = dayRows(p, src.rules, profile, c.type, week, day);
      const variants = src.rules.readiness?.byProduct[c.product]?.variants ?? [];
      const slots = expectedSlotSwaps(c);
      for (const id of slots) if (!variants.some(v => v.id === id && v.kind === "swap")) failures.push(c.key + " 缺 " + id);
      for (const v of variants.filter(v => v.kind === "bar" || v.kind === "swap")) {
        const required = gymSlotSwap(v.id) ? slots.includes(v.id) : v.kind === "swap"
          ? day === v.day && rows.some(r => r.moves.includes(v.from!)) &&
            dayRows(p, src.rules, profile, c.type, week, v.toDay!).some(r => r.moves.includes(v.to!))
          : p.age === "a13" ? rows.some(r => r.moves.includes("a13-bar-row")) : day === "C" && c.type !== "减量";
        const result = exportCourse({ ...c.input, variant: v.id });
        const count = result.course?.blocks.flatMap(b => b.items).filter(i => i.exercise === (v.to ?? v.move)).length;
        if (required ? count !== 1 : result.course !== null) failures.push(c.key + " " + v.id);
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
  });

  it("坐站起加到 12 次的用例确实用到了新上限", () => {
    const c = cases.find((x) => x.variant === "加项 sit12")!;
    const count = (addOns: string[]) => exportCourse({ ...c.input, addOns }).course?.coaching?.manualStand?.reps;
    expect(count(["sit12"])).toBe(12);
    expect(count([])).toBeLessThan(12);
  });

  it("检查缺课、缺文字和拆分缺失，按周轮换不随同周次数改变", () => {
    const yes = cases.find(expectsCourse)!;
    // 先前只有文字的减量日已可播放。保留一个明确只有文字的训练单，继续检验漏项。
    const plan = structuredClone(yes.input.plans.products[yes.product]);
    for (const row of plan.rows) {
      delete row.alternate;
      delete row.manualAlternate;
      row.export = { ok: false, reason: "仅文字测试" };
    }
    const no = { ...yes, input: { ...yes.input, plans: { ...yes.input.plans, products: { [yes.product]: plan } } } };
    const empty = exportCourse(no.input);
    expect(empty.course).toBeNull();
    expect(outputErrors(no, empty)).toEqual([]);
    expect(outputErrors(yes, empty)).not.toEqual([]);
    expect(outputErrors(no, { ...empty, follow: [] })).not.toEqual([]);
    expect(outputErrors(yes, { ...exportCourse(yes.input), parts: [] })).not.toEqual([]);
    const weekly = cases.find((c) => c.variant === "默认" && dayRows(src.plans.products[c.product], src.rules, c.input.profile, c.type, c.input.week, c.input.day)
      .some((r) => r.trim.kind === "rotate" && r.trim.unit === "week"))!;
    expect(exportCourse({ ...weekly.input, sessionsDone: 1 })).toEqual(exportCourse(weekly.input));
  });

  it("逐日检查基础、半量和按次轮换，各选项、级、加项按实际结果覆盖", () => {
    const needed = new Set<string>(), seen = new Set<string>();
    const bad: string[] = [];
    for (const c of cases) {
      const course = expectsCourse(c);
      const daily = ["默认", "半量", "轮换第 2 次"].includes(c.variant);
      // 基础路径每个段型、周、日和条件各取第一个允许的轮次。不同轮次的级由后面的变体另查。
      const id = daily ? c.key.replace(/\|第\d+轮\|/, "|") : `${c.product}|${c.variant}|${course ? "课" : "文字"}`;
      needed.add(id);
      if (seen.has(id)) continue;
      const r = exportCourse(c.input);
      const checked = checkParts(c, r, t!.readProduct);
      const errors = [...outputErrors(c, r), ...checked.errors];
      if (errors.length) bad.push(`${c.key}：${errors.join(" | ")}`);
      else if (course ? checked.count > 0 : r.follow.length > 0) seen.add(id);
    }
    expect(bad.slice(0, 5)).toEqual([]);
    expect([...needed].filter((id) => !seen.has(id))).toEqual([]);
  }, 120_000);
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
      for (const bar of rules.readiness?.byProduct[name]?.bars ?? []) {
        see(name, bar.move, bar.move, null, null, { condition: null });
      }
      for (const v of rules.readiness?.byProduct[name]?.variants ?? []) {
        const slot = gymSlotSwap(v.id);
        if (slot) see(name, slot.to, slot.to, null, null, { condition: null });
      }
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
