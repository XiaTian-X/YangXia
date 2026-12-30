// 有记录的确认（安全与适配 S1）：版本、谁要确认、拦在哪、告知文字、确认文件、确认命令的参数、命令行各个关。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { afterAll, describe, expect, it } from "vitest";
import { ASSESS_FORMAT } from "../src/assess.ts";
import {
  blockingGaps,
  CONSENT_AGES,
  CONSENTS_FORMAT,
  consentGaps,
  consentIssues,
  healthNoticeText,
  healthVersion,
  isConsentPhrase,
  MENU_PRODUCT,
  PREPARATION_NOTICE,
  PREPARATION_NOTICE_VERSION,
  recordedItems,
  requiredConsents,
  riskNoticeText,
  riskVersion,
  safetySection,
  validateConsentsFile,
  type ConsentContext,
  type ConsentRecord,
} from "../src/consent.ts";
import { appendConsent, CONSENTS_FILE, planConsent, readConsents, riskVersionFor } from "../src/consent-file.ts";
import { loadTemplates, templatesDir } from "../src/node.ts";
import { PROFILE_FORMAT } from "../src/profile.ts";
import { REVIEW_FORMAT } from "../src/progress.ts";
import { confirmAll, CONTRACTS, readJson } from "./helpers.ts";

const t = (await templatesDir()) ? await loadTemplates() : null;
const root = mkdtempSync(join(tmpdir(), "yangxia-consent-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const CLI = new URL("../src/cli.ts", import.meta.url).pathname;
// 本地日期（命令行按本地的今天算，测试不能用 UTC 的今天）
const back = (days: number) => { const x = new Date(Date.now() - days * 86_400_000); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`; };
const today = back(0);

const rec = (kind: ConsentRecord["kind"], by: ConsentRecord["by"], version: string, extra: Partial<ConsentRecord> = {}): ConsentRecord => ({ kind, by, version, via: "命令行", date: "2026-12-01", ...extra });

describe("《安全须知》一节和风险告知的版本", () => {
  const md = "# 标题\n\n## 安全须知（开始前先读这一页）\n\n### 先问医生的情况  \n\n\n- 一条\n\n## 使用说明\n后面的不算\n";
  it("读到下一个同级或更高级标题；行尾空白去掉、连续空行并成一行", () => {
    expect(safetySection(md)).toBe("## 安全须知（开始前先读这一页）\n\n### 先问医生的情况\n\n- 一条");
    expect(safetySection("## 安全须知\n内容\n# 附录\n不算")).toBe("## 安全须知\n内容");
    expect(safetySection(md.replace(/\n/g, "\r\n"))).toBe(safetySection(md));
  });
  it("6–12 岁是\"给家长的安全须知\"；找不到是 null", () => {
    expect(safetySection("## 给家长的安全须知（开始前先读这一页）\n内容\n## 别的")).toBe("## 给家长的安全须知（开始前先读这一页）\n内容");
    expect(safetySection("## 别的\n没有")).toBeNull();
    expect(safetySection("### 安全须知\n三级标题不算")).toBeNull();
  });
  it("内容一样版本一样（规整以后），内容变了版本就变", () => {
    expect(riskVersion(safetySection(md)!)).toBe(riskVersion(safetySection(md.replace("一条", "一条  "))!));
    expect(riskVersion(safetySection(md)!)).not.toBe(riskVersion(safetySection(md.replace("一条", "两条"))!));
    expect(riskVersion("x")).toMatch(/^R1-/);
  });
  it.skipIf(!t)("真模板：每份训练成品、6–12 岁、全家餐饮模板都找得到；起始期和稳定期内容一样的版本一样", () => {
    for (const p of t!.manifest.products.filter((x) => (x as { phase?: string }).phase !== "附册")) {
      expect(riskVersionFor(t!, p.name).version, p.name).not.toBeNull();
    }
    const v = (n: string) => riskVersionFor(t!, n).version;
    const stable = Object.entries(t!.plans!.products).filter(([, p]) => p.phase === "稳定");
    expect(stable.length).toBeGreaterThan(0);
    for (const [n, p] of stable) expect(v(n), n).toBe(v(p.base!));
    expect(v("18-39岁-居家版")).not.toBe(v("65岁以上-椅子辅助版"));
    expect(v(MENU_PRODUCT)).not.toBe(v("18-39岁-居家版"));
  });
});

describe("健康信息的版本", () => {
  it("命令行固定；服务端看服务商和地区（参数里没有 API Key，去掉 Key 版本不变）", () => {
    expect(healthVersion({ channel: "命令行" })).toBe("H3-命令行");
    expect(healthVersion({ channel: "服务端", provider: null, region: null })).toBe("H3-无");
    expect(healthVersion({ channel: "服务端", provider: "deepseek", region: "境内" })).toBe("H3-deepseek-境内");
    expect(healthVersion({ channel: "服务端", provider: "deepseek", region: "境外" })).not.toBe("H3-deepseek-境内");
    expect(healthVersion({ channel: "服务端", provider: "openai-compatible", region: null })).toBe("H3-openai-compatible-未声明");
  });
});

describe("谁要确认", () => {
  it("成年人本人；6–12 岁监护人；13–17 岁监护人加本人；不认识的年龄段报错", () => {
    const of = (age: string) => requiredConsents(age, { managed: true }).map((n) => `${n.by}${n.kind}`);
    for (const a of ["a18", "a40", "a65"]) expect(of(a)).toEqual(["本人健康信息", "本人风险告知"]);
    expect(of("a06")).toEqual(["监护人健康信息", "监护人风险告知"]);
    expect(of("a13")).toEqual(["监护人健康信息", "监护人风险告知", "本人健康信息", "本人风险告知"]);
    expect(() => requiredConsents("fam", { managed: false })).toThrow(/不认识的年龄段/);
    expect(() => requiredConsents("", { managed: false })).toThrow();
  });
});

describe("缺哪几条、拦在哪", () => {
  const ctx: ConsentContext = { age: "a18", managed: false, scope: "训练", riskVersion: "R1-aaa", healthVersion: "H1-deepseek-境内" };
  const codes = (rs: ConsentRecord[], c: ConsentContext, g: "出课" | "助手" | "收筛查") => consentIssues(rs, c, g).map((i) => i.code);
  it("健康告知改版保留旧记录，助手等本人重看。未换服务商或取消服务商也不能抵掉改版", () => {
    const old = [rec("健康信息", "本人", "H1-deepseek-境内"), rec("风险告知", "本人", "R1-aaa")];
    for (const provider of [null, "deepseek"] as const) {
      const current = { ...ctx, healthVersion: healthVersion({ channel: "服务端", provider, region: provider ? "境内" : null }) };
      expect(codes(old, current, "助手")).toEqual(["CONSENT_OUTDATED"]);
      expect(codes(old, current, "出课")).toEqual(["CONSENT_OUTDATED"]);
      expect(codes(old, current, "收筛查")).toEqual(["CONSENT_OUTDATED"]);
    }
    expect(recordedItems("a65").join()).toContain("保留加项时家里有人的记录");
    expect(recordedItems("a18").join()).not.toContain("骨量低");
  });
  it("什么都没有：两条都缺，出课拦两条，助手、收筛查只拦健康信息", () => {
    expect(consentGaps([], ctx).map((g) => `${g.kind}${g.status}`)).toEqual(["健康信息缺", "风险告知缺"]);
    expect(codes([], ctx, "出课")).toEqual(["CONSENT_MISSING", "CONSENT_MISSING"]);
    expect(codes([], ctx, "助手")).toEqual(["CONSENT_MISSING"]);
    expect(consentIssues([], ctx, "收筛查").map((i) => i.message)).toEqual(["缺本人对「健康信息」的确认"]);
  });
  it("齐了：都不拦", () => {
    const rs = [rec("健康信息", "本人", "H1-deepseek-境内"), rec("风险告知", "本人", "R1-aaa")];
    for (const g of ["出课", "助手", "收筛查"] as const) expect(codes(rs, ctx, g)).toEqual([]);
  });
  it("新增记录逐角色核对 H3 范围，允许仅换渠道，保留青少年分步建档", () => {
    const teen = { ...ctx, age: "a13", healthVersion: "H3-deepseek-境内" };
    const rs = [rec("健康信息", "监护人", "H3-无"), rec("健康信息", "本人", "H2-deepseek-境内")];
    expect(blockingGaps(rs, teen, "收筛查")).toEqual([]);
    expect(blockingGaps(rs, teen, "收记录").map(g => g.by)).toEqual(["本人"]);
    expect(blockingGaps([...rs, rec("健康信息", "本人", "H3-命令行")], teen, "收记录")).toHaveLength(1);
    rs.push(rec("健康信息", "本人", "H3-无"));
    expect(blockingGaps(rs, teen, "收记录")).toEqual([]);
    expect(blockingGaps(rs, teen, "助手")).toHaveLength(2);
    expect(recordedItems("a13").join()).toContain("其他运动");
    expect(recordedItems("a06").join()).not.toContain("当天状态");
  });
  it("换了服务商（健康信息过期）：不停课，只停助手（S1 决定 7）", () => {
    const rs = [rec("健康信息", "本人", "H1-无"), rec("风险告知", "本人", "R1-aaa")];
    expect(codes(rs, ctx, "出课")).toEqual([]);
    expect(codes(rs, ctx, "助手")).toEqual(["CONSENT_OUTDATED"]);
    expect(codes(rs, ctx, "收筛查")).toEqual([]);
  });
  it("取消服务商（现在是\"无\"）：确认过发给哪一家的都算数；反过来，从\"无\"换成有服务商要重新确认", () => {
    const none = { ...ctx, healthVersion: "H1-无" };
    const rs = [rec("健康信息", "本人", "H1-deepseek-境内"), rec("风险告知", "本人", "R1-aaa")];
    expect(consentGaps(rs, none)).toEqual([]);
    expect(consentGaps([rec("健康信息", "本人", "H1-命令行"), rs[1]], none).map((g) => g.status)).toEqual(["过期"]);
    expect(consentGaps([rec("健康信息", "本人", "H3-deepseek-境内"), rs[1]], none).map((g) => g.status)).toEqual(["过期"]);
  });
  it("建档收筛查：13–17 岁这时只要监护人的健康信息确认；别的年龄段要自己那一份", () => {
    const teen = { ...ctx, age: "a13" };
    expect(codes([rec("健康信息", "监护人", "H1-deepseek-境内")], teen, "收筛查")).toEqual([]);
    expect(codes([rec("健康信息", "本人", "H1-deepseek-境内")], teen, "收筛查")).toEqual(["CONSENT_MISSING"]);
    expect(codes([rec("健康信息", "监护人", "H1-deepseek-境内")], teen, "出课")).toHaveLength(3);
  });
  it("《安全须知》变了（风险告知过期）：停课，不停助手；说清旧版本和新版本（按日期取最近一条）", () => {
    const rs = [rec("健康信息", "本人", "H1-deepseek-境内"), rec("风险告知", "本人", "R1-old2", { date: "2026-11-30" }), rec("风险告知", "本人", "R1-old1", { date: "2026-10-01" })];
    expect(codes(rs, ctx, "出课")).toEqual(["CONSENT_OUTDATED"]);
    expect(consentIssues(rs, ctx, "出课")[0].message).toMatch(/R1-old2.*R1-aaa/);
    expect(codes(rs, ctx, "助手")).toEqual([]);
  });
  it("训练、菜单的风险告知分开算：只确认过菜单，训练是\"缺\"不是\"旧版本\"；反过来也一样", () => {
    const menuOnly = [rec("健康信息", "本人", "H1-deepseek-境内"), rec("风险告知", "本人", "R1-menu", { product: MENU_PRODUCT })];
    expect(consentGaps(menuOnly, ctx).map((g) => `${g.scope}${g.status}`)).toEqual(["训练缺"]);
    const menu = { ...ctx, scope: "菜单" as const, riskVersion: "R1-menu" };
    expect(consentGaps(menuOnly, menu)).toEqual([]);
    const trainOnly = [rec("健康信息", "本人", "H1-deepseek-境内"), rec("风险告知", "本人", "R1-aaa", { product: "18-39岁-居家版" })];
    expect(consentIssues(trainOnly, menu, "出课").map((i) => i.message)).toEqual(["缺本人对菜单的「风险告知」的确认"]);
    // 就算两份正文碰巧一样，也不互相顶
    expect(consentGaps(trainOnly, { ...menu, riskVersion: "R1-aaa" }).map((g) => g.status)).toEqual(["缺"]);
  });
  it("监护人确认的不能顶本人那一份（13–17 岁）", () => {
    const rs = [rec("健康信息", "监护人", "H1-deepseek-境内"), rec("风险告知", "监护人", "R1-aaa")];
    expect(consentGaps(rs, { ...ctx, age: "a13" }).map((g) => `${g.by}${g.kind}`)).toEqual(["本人健康信息", "本人风险告知"]);
  });
  it("成品里找不到《安全须知》：出课报错、不放行，也不叫人去做一件做不了的确认", () => {
    const rs = [rec("健康信息", "本人", "H1-deepseek-境内")];
    expect(codes(rs, { ...ctx, riskVersion: null }, "出课")).toEqual(["CONSENT_NO_SECTION"]);
    expect(blockingGaps(rs, { ...ctx, riskVersion: null }, "出课")).toEqual([]);
  });
});

describe("告知文字", () => {
  const risk = (age: string, audience: "本人" | "监护人" = "本人", scope: "训练" | "菜单" = "训练") => riskNoticeText({ audience, age, section: "## 安全须知\n原文一句", productName: "某成品", scope });
  it("风险告知：应用层几句 + 原样的《安全须知》；监护人看的说\"孩子\"", () => {
    expect(risk("a18")).toMatch(/不是医学建议/);
    expect(risk("a18")).toMatch(/未经专业审核/);
    expect(risk("a18")).toMatch(/你练的时候疼痛、头晕、胸闷，马上停下/);
    expect(risk("a18").endsWith("## 安全须知\n原文一句")).toBe(true);
    expect(risk("a06", "监护人")).toMatch(/孩子练的时候/);
  });
  it("不比原文松：不写\"医生同意了就能开始\"\"必要时就医\"；65 岁以上引原文\"开始前都要先问医生\"", () => {
    for (const a of CONSENT_AGES) expect(risk(a)).not.toMatch(/医生同意|必要时就医/);
    expect(risk("a65")).toContain("65 岁以上的朋友，开始前都要先问医生。");
    expect(risk("a65")).not.toMatch(/有一项是"是"/);
    expect(risk("a18")).toMatch(/有一项是"是"，先问医生/);
  });
  it.skipIf(!t)("65 岁以上引的那句，成品原文里真有", () => {
    expect(riskVersionFor(t!, "65岁以上-椅子辅助版").section).toContain("65 岁以上的朋友，开始前都要先问医生。");
  });
  it("菜单用菜单的说法：没有训练的话，先问医生或营养师", () => {
    const s = risk("a18", "本人", "菜单");
    expect(s).toMatch(/先问医生或营养师/);
    expect(s).not.toMatch(/练的时候|安全筛查/);
  });
  it("健康信息：写明发给谁、谁能读到、删不到什么；没配置大模型不发给任何人", () => {
    const srv = (provider: string | null) => healthNoticeText({ audience: "本人", age: "a18", channel: { channel: "服务端", provider, region: provider ? "境内" : null } });
    expect(srv("deepseek")).toMatch(/DeepSeek.*境内/);
    expect(srv("deepseek")).toMatch(/每一个管理员/);
    expect(srv(null)).toMatch(/不发给任何人/);
    expect(srv(null)).toMatch(/删不到的/);
    const cli = healthNoticeText({ audience: "监护人", age: "a13", channel: { channel: "命令行" }, code: "小宝" });
    expect(cli).toMatch(/profiles\/小宝\//);
    expect(cli).toMatch(/删不到的：已经发给模型服务的内容/);
    expect(cli).toMatch(/监护人/);
  });
  it("未成年人、65 岁以上写明不记身高、体重、腰围；成年人写明选了\"记\"才记", () => {
    for (const a of ["a06", "a13", "a65"]) expect(recordedItems(a)).toContain("不记身高、体重、腰围");
    expect(recordedItems("a18").join()).toMatch(/身高、体重、腰围：只在你选了"记"以后才记/);
    expect(recordedItems("a13").join()).not.toMatch(/BMI|减脂|减重/);
    expect(() => recordedItems("x")).toThrow();
  });

  // 守门：数据格式里每一项要么列进告知（写明哪个年龄段、哪几个字），要么登记成和健康无关；加了新字段没归类就报错
  // 每一项：哪些年龄段会记（每个都要写）、告知里的字；不在里面的年龄段不要求写
  const ALL = "a06 a13 a18 a40 a65";
  const TRAIN = "a13 a18 a40 a65";
  const ADULT = "a18 a40";
  const HEALTH: Record<string, Record<string, [string, string]>> = {
    profile: {
      boneKnownSince: ["a40", "骨量低或骨质疏松时，记下这次变更的日期"],
      addClear: ["a65", "加项的医生同意日期"], addOnLog: ["a65", "加了、减了哪一项"], bedtime: [ALL, "上床时间"], wake: [ALL, "起床"], birth: ["a13 a18 a40 a65", "出生年月"],
      body: [ADULT, "身高、体重、腰围：只在你选了"], bodyLog: [ADULT, "体重、腰围"], bodyStopDate: [ADULT, "选了\"记\"以后才记"], cardioClear: [ADULT, "医生同意按计划减重、有氧加量的日期"],
      conditions: [TRAIN, "条件"], dietByPro: [ADULT, "减重方案"], focus: [ADULT, "想先从哪方面入手"], habitBase: ["a65", "散步时长"], school: ["a06 a13", "学段"],
      screening: [ALL, "安全筛查"], weightClear: [ADULT, "医生同意按计划减重"],
    },
    session: { feeling: [TRAIN, "感受"], items: [TRAIN, "练了什么"], note: [TRAIN, "备注"], symptoms: [TRAIN, "疼痛、头晕、胸闷"] },
    review: {
      cardioMinutes: [ADULT, "有氧分钟数"], checkinDays: [ALL, "打卡天数"], dizzy: ["a65", "头晕几次"], falls: ["a65", "每周摔倒"], habits: [ALL, "每项习惯做到几天"],
      nearFalls: ["a65", "差点摔倒"], note: [ALL, "备注"], sickDays: ["a06", "生病几天"], sickOrMeds: ["a65", "生病、换药"], steadyCheck: [ADULT, "稳态自查"],
      symptoms: [ALL, "疼痛、头晕、胸闷"], tired: [ADULT, "没力气"], trainings: [TRAIN, "训练次数"], minimumTrainings: [TRAIN, "最低可行次数"], weight: [ADULT, "每周体重"], weightDrop: ["a65", "体重有没有明显下降"],
    },
    assessment: {
      entryEvidence: [ADULT, "本次医生意见覆盖的事项及日期"],
      // 首日触发自查与入门的先后只用于核对现有跌倒自查，不增加问题或记录病名。
      beforeEntryChange: ["a65", "跌倒风险自查"],
      bodyBeforeStop: [ADULT, "体重、腰围"],
      wallSitWithoutHypertension: [ADULT, "保留原来明确没有高血压的记录"],
      base: ["a13 a18 a40", "每周几天力量练习"], body: [ADULT, "身高"], companion: ["a65", "家人在不在场"], doctorCleared: [ALL, "医生同意"], doctorDate: [ALL, "医生同意的日期"],
      dayEventIds: ["a65", "报告编号"], doctorRestart: [ALL, "医生意见"], eatingCheck: [ADULT, "进食困扰"], eventDate: [ALL, "触发评估的原因"], eventDates: [ALL, "和日期"], fallAssessDone: ["a65", "正式跌倒风险评估"],
      fallRisk: ["a65", "跌倒风险自查"], fallRiskSeen: ["a65", "跌倒风险自查"], goal: [ADULT, "选的目标"], goalConsent: [ADULT, "医生或营养师同意的日期"], note: [ALL, "备注"],
      official: ["a65", "医生说的等级"], prereqs: ["a40", "体检"], reasons: [ALL, "触发评估的原因"], tests: ["a18 a40 a65", "评估里成品要的测量"], weightDrop: ["a65", "体重有没有明显下降"],
    },
  };
  const OTHER: Record<string, string[]> = {
    profile: ["age", "choices", "code", "household", "householdNeedsReview", "playback", "product", "progress", "progressLog", "schema", "segments", "stage", "startDate", "timezone", "trainingSince", "venue"],
    session: ["course", "edited", "endedAt", "schema", "startedAt"],
    review: ["half", "moves", "schema", "start", "week"],
    assessment: ["conclusion", "date", "kind", "prereqsOnly", "product", "schema", "segment", "start"],
  };
  it.skipIf(!t)("测量、条件、习惯照规则层真有的写：没有测试项的年龄段不写测量，有条件、有习惯的都写", () => {
    const r = t!.rules as unknown as { assess: { tests: { products: string[] }[] }; habits: { products: string[] }[]; conditions: Record<string, { products: string[] }> };
    const has = (xs: { products: string[] }[], age: string) => xs.some((x) => x.products.some((p) => p.startsWith(`${age}·`)));
    for (const age of CONSENT_AGES) {
      const text = recordedItems(age).join("\n");
      expect(/评估里成品要的测量/.test(text), `${age} 测量`).toBe(has(r.assess.tests, age));
      expect(/每项习惯做到几天/.test(text), `${age} 习惯`).toBe(has(r.habits, age));
      expect(/训练用到的条件/.test(text), `${age} 条件`).toBe(has(Object.values(r.conditions), age));
    }
    for (const age of ["a06", "a13"]) expect(recordedItems(age).join()).not.toMatch(/俯卧撑|静蹲|坐站/);
    // 减重、有氧加量只认医生；营养师只用于 BMI 不到 18.5 选增肌
    expect(recordedItems("a18").join()).not.toMatch(/营养师同意(按计划)?减重|营养师同意.*有氧/);
  });
  for (const name of Object.keys(HEALTH)) {
    it(`${name} 格式里的每一项都归了类，和健康有关的都写进了告知`, () => {
      const props = Object.keys((readJson(`${CONTRACTS}${name}.schema.json`) as { properties: Record<string, unknown> }).properties).sort();
      expect([...Object.keys(HEALTH[name]), ...OTHER[name]].sort()).toEqual(props);
      for (const [field, [ages, words]] of Object.entries(HEALTH[name])) for (const age of ages.split(" ")) {
        const text = name === "assessment" && field === "entryEvidence" ? PREPARATION_NOTICE : recordedItems(age).join("\n");
        expect(text, `${name}.${field}（${age}）`).toContain(words);
      }
    });
  }
  it("成人建档的新增留存范围使用独立的准备告知和版本", () => {
    expect(PREPARATION_NOTICE_VERSION).toMatch(/^P1-/);
    for (const item of ["从未体检", "是否已拿到结果", "是否量过血压", "不存血压数值", "已核对当天要求", "选择保存进度", "不发给模型", "删除准备记录", "筛查过期"])
      expect(PREPARATION_NOTICE).toContain(item);
  });
});

describe("确认文件", () => {
  const ok = { schema: CONSENTS_FORMAT, records: [rec("风险告知", "本人", "R1-a", { product: "x", templateVersion: "v1" })] };
  const bad: [string, unknown][] = [
    ["不是对象", []], ["没有 records", { schema: CONSENTS_FORMAT }], ["schema 不对", { ...ok, schema: "x" }], ["多了项", { ...ok, extra: 1 }], ["记录是 null", { ...ok, records: [null] }],
    ["种类不对", { ...ok, records: [{ ...ok.records[0], kind: "别的" }] }], ["by 不对", { ...ok, records: [{ ...ok.records[0], by: "我" }] }],
    ["via 不对", { ...ok, records: [{ ...ok.records[0], via: "微信" }] }], ["没有日期", { ...ok, records: [{ kind: "风险告知", by: "本人", via: "命令行", version: "R1-a" }] }],
    ["版本不对", { ...ok, records: [{ ...ok.records[0], version: "1" }] }], ["记录里多了项", { ...ok, records: [{ ...ok.records[0], note: "x" }] }],
  ];
  const schema = new Ajv2020({ allErrors: true, strict: false }).compile(readJson(`${CONTRACTS}consent.schema.json`) as object);
  it("JSON Schema 和 TS 校验对同一批样例判断一样", () => {
    expect(schema(ok)).toBe(true);
    expect(validateConsentsFile(ok)).toEqual([]);
    for (const [name, x] of bad) {
      expect(schema(x), `schema：${name}`).toBe(false);
      expect(validateConsentsFile(x).length, `TS：${name}`).toBeGreaterThan(0);
    }
  });
  it("档案还没建也能先记；同一版不重复记；菜单和训练分开记；via 是命令行，日期按给的时区", () => {
    const d = join(root, "先确认");
    const at = new Date("2026-12-02T03:00:00Z");
    const a = appendConsent(d, { kind: "健康信息", by: "本人", version: "H1-命令行", timeZone: "America/Los_Angeles" }, at);
    expect(a).toMatchObject({ added: true, record: { via: "命令行", date: "2026-12-01" } });
    expect(appendConsent(d, { kind: "健康信息", by: "本人", version: "H1-命令行", timeZone: "Asia/Shanghai" }, at)).toMatchObject({ added: false, record: { date: "2026-12-02" } });
    appendConsent(d, { kind: "风险告知", by: "本人", version: "R1-a", product: "18-39岁-居家版" }, at);
    expect(appendConsent(d, { kind: "风险告知", by: "本人", version: "R1-a", product: MENU_PRODUCT }, at).added).toBe(true);
    expect(readConsents(d).records).toHaveLength(3);
    expect(readdirSync(d)).toEqual([CONSENTS_FILE]); // 没有留下临时文件、没有建档案
  });
  it("文件坏了：一条都不算，不接着写、不覆盖", () => {
    for (const [name, text] of [["半截", "{"], ["记录是空", JSON.stringify({ schema: CONSENTS_FORMAT, records: [null] })]] as const) {
      const d = join(root, name);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, CONSENTS_FILE), text);
      expect(readConsents(d)).toMatchObject({ records: [], exists: true });
      expect(readConsents(d).problem).not.toBeNull();
      expect(() => appendConsent(d, { kind: "健康信息", by: "本人", version: "H1-命令行" })).toThrow(/agent 不要动它/);
      expect(readFileSync(join(d, CONSENTS_FILE), "utf8")).toBe(text);
    }
  });
});

describe.skipIf(!t)("确认命令的参数（不碰终端）", () => {
  const dir = join(root, "profiles", "新人");
  const plan = (args: string, profile: Record<string, unknown> | null = null, d = dir) => planConsent(d, args.split(" "), t!, profile);
  const error = (args: string, profile: Record<string, unknown> | null = null, d = dir) => (plan(args, profile, d) as { error?: string }).error ?? "";
  const adult = { age: "a18", code: "小夏", product: "18-39岁-居家版", segments: [{ n: 1, type: "标准", week: 1, start: today, product: "18-39岁-居家版" }] };
  it("健康信息：选完阶段、档案没建时用 --age；给了成品按成品的年龄段；有档案按档案", () => {
    expect(plan("健康信息 --by 本人 --age a18")).toMatchObject({ kind: "健康信息", age: "a18", version: "H3-命令行", product: null });
    expect(plan("健康信息 --by 监护人 --product 6-12岁-户外与游戏版（家长版）")).toMatchObject({ age: "a06" });
    expect(plan("健康信息 --by 本人", adult)).toMatchObject({ age: "a18" });
    expect(error("健康信息 --by 本人")).toMatch(/不知道是哪个年龄段/);
  });
  it("风险告知：档案没建要 --product；有档案按当前成品；菜单用全家餐饮模板", () => {
    expect(plan("风险告知 --by 本人 --product 18-39岁-居家版")).toMatchObject({ scope: "训练", version: riskVersionFor(t!, "18-39岁-居家版").version });
    expect(plan("风险告知 --by 本人", adult)).toMatchObject({ product: "18-39岁-居家版" });
    expect(error("风险告知 --by 本人 --age a18")).toMatch(/要写 --product/);
    expect(plan("风险告知 --by 本人 --menu", adult)).toMatchObject({ scope: "菜单", product: MENU_PRODUCT, version: riskVersionFor(t!, MENU_PRODUCT).version });
    expect(plan("风险告知 --by 本人 --menu --age a40")).toMatchObject({ age: "a40", scope: "菜单" });
    expect(error("风险告知 --by 本人 --menu")).toMatch(/写 --age/);
  });
  it("谁能确认：成年人本人；6–12 岁监护人；13–17 岁两个都行", () => {
    expect(error("健康信息 --by 监护人 --age a18")).toMatch(/由本人确认/);
    expect(error("健康信息 --by 本人 --age a06")).toMatch(/由监护人确认/);
    for (const by of ["本人", "监护人"]) expect(plan(`健康信息 --by ${by} --age a13`)).toMatchObject({ by });
  });
  it("写错的、对不上的都说清楚：缺值、不认识的选项、年龄段、成品、种类", () => {
    expect(error("健康信息 --by 本人 --age")).toMatch(/--age 后面要写值/);
    expect(error("风险告知 --by 本人 --product --menu")).toMatch(/--product 后面要写值/);
    expect(error("健康信息 --by 本人 --agee a18")).toMatch(/不认识的选项/);
    expect(error("健康信息 --by 我 --age a18")).toMatch(/写成/);
    expect(error("别的 --by 本人 --age a18")).toMatch(/写成/);
    expect(error("健康信息 风险告知 --by 本人 --age a18")).toMatch(/写成/);
    expect(error("健康信息 --by 本人 --age a99")).toMatch(/--age 写/);
    expect(error("健康信息 --by 本人 --age a40", adult)).toMatch(/年龄段是 a18/);
    expect(error("风险告知 --by 本人 --product 没有这份")).toMatch(/没有成品/);
    expect(error("风险告知 --by 本人 --product 18-39岁-纯徒手版", adult)).toMatch(/现在的成品是/);
    expect(error("风险告知 --by 本人 --product 18-39岁-居家版 --age a40")).toMatch(/是 a18 的/);
    expect(error("健康信息 --by 本人 --menu --age a18")).toMatch(/--menu 只用于/);
    expect(error("风险告知 --by 本人 --menu --product 18-39岁-居家版")).toMatch(/不用再写 --product/);
  });
  it("没有档案、又不在 profiles/ 下的目录不记；文件坏了先说，不让人白打字", () => {
    expect(error("健康信息 --by 本人 --age a18", null, join(root, "别处", "x"))).toMatch(/不在 profiles\//);
    const d = join(root, "profiles", "坏的");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, CONSENTS_FILE), "{");
    expect(error("健康信息 --by 本人 --age a18", null, d)).toMatch(/请本人把它删掉/);
  });
  it("打的字：半角逗号、空白、句号都认；别的不认", () => {
    for (const s of ["我看过了，同意", " 我看过了,同意 ", "我看过了， 同意。"]) expect(isConsentPhrase(s), s).toBe(true);
    for (const s of ["", "y", "同意", "我看过了，不同意", "我看过了"]) expect(isConsentPhrase(s), s).toBe(false);
  });
});

describe.skipIf(!t)("命令行的关", () => {
  const run = (...args: string[]) => spawnSync("node", [CLI, ...args], { encoding: "utf8" });
  const PRODUCT = "18-39岁-纯徒手版";
  const DECL = "> 本计划由养夏计划模板生成，未经专业审核，不是医学建议，不能替代医生的判断。";
  /** 没有确认的旧档案；twoWeeks：第 1 周 8 天前开始、复盘过，现在是第 2 周。 */
  const make = (name: string, o: { twoWeeks?: boolean; phase?: string } = {}) => {
    const prod = t!.manifest.products.find((p) => p.name === PRODUCT)!;
    const items = t!.manifest.intake.screening.find((s) => s.age === prod.age)!.items;
    const start = o.twoWeeks ? back(8) : today;
    const seg = (week: number, s: string) => ({ n: 1, type: "标准", week, start: s, product: PRODUCT, ...(o.phase ? { phase: o.phase } : {}) });
    const p = {
      schema: PROFILE_FORMAT, code: name, stage: "18–39 岁", age: prod.age, venue: prod.venue, product: PRODUCT, startDate: start, birth: "1996-05", body: "不记",
      screening: { answers: items.map((item) => ({ item, answer: "否" })), doctorCleared: false, date: start },
      segments: o.twoWeeks ? [seg(1, start), seg(2, back(1))] : [seg(1, start)],
      conditions: { 高血压: false }, progress: {}, progressLog: [],
    };
    const d = join(root, "profiles", name);
    mkdirSync(join(d, "评估"), { recursive: true });
    writeFileSync(join(d, "档案.json"), JSON.stringify(p));
    writeFileSync(join(d, "评估", `${start}-入门.json`), JSON.stringify({ schema: ASSESS_FORMAT, date: start, kind: "入门",
      tests: [{ id: "pushup-test", level: 2, value: 12 }, { id: "wallsit-test", value: 30 }], conclusion: {} }));
    if (o.twoWeeks) {
      mkdirSync(join(d, "复盘"), { recursive: true });
      writeFileSync(join(d, "复盘", `${start}-第1周.json`), JSON.stringify({ schema: REVIEW_FORMAT, start, week: 1, trainings: 0, checkinDays: 6, symptoms: false, moves: [], habits: { 散步: 5, 冥想: 5 } }));
      writeFileSync(join(d, "复盘", `${start}-第1周.md`), `# 第 1 周复盘\n\n${DECL}\n\n训练 0 次，没有不适。\n`);
    }
    return d;
  };
  it("确认命令：参数不对先说参数；不在交互终端里就拒绝，不写文件", { timeout: 30_000 }, () => {
    const d = make("非终端");
    expect(run("profile", "consent", d, "健康信息").stdout).toMatch(/写成/);
    const r = run("profile", "consent", d, "健康信息", "--by", "本人");
    expect(r.status).toBe(2);
    expect(r.stdout).toMatch(/自己开的终端/);
    expect(existsSync(join(d, CONSENTS_FILE))).toBe(false);
  });
  it("没有确认：导出课程、计划单、段末和周期末评估核对被拦，说清请谁运行什么", { timeout: 30_000 }, () => {
    const d = make("没确认");
    const ex = run("export", d, "1", "A");
    expect(ex.status).toBe(1);
    expect(ex.stdout).toMatch(/还没有确认，不导出课程/);
    expect(ex.stdout).toMatch(/请本人在自己开的终端里运行：npm run profile -- consent .* 健康信息 --by 本人/);
    expect(ex.stdout).toMatch(/风险告知 --by 本人/);
    expect(existsSync(join(d, "课程"))).toBe(false);
    expect(run("plan", d).stdout).toMatch(/还没有确认，不生成计划单/);
    expect(run("assess", d, "段末", "x.json").stdout).toMatch(/还没有确认，不核对段末评估/);
    expect(run("assess", make("没确认稳定", { phase: "稳定" }), "周期末", "x.json").stdout).toMatch(/还没有确认，不核对周期末评估/);
  });
  it("带档案的课程检查：确认没了就报错", { timeout: 30_000 }, () => {
    const d = make("课程检查");
    confirmAll(d, t!);
    expect(run("export", d, "1", "A", "--no-package").stdout).toMatch(/已导出/);
    const file = join(d, "课程", readdirSync(join(d, "课程")).find((f) => f.endsWith(".json"))!);
    const args = ["check", file, "--profile", join(d, "档案.json")];
    expect(run(...args).stdout).not.toMatch(/的确认/);
    rmSync(join(d, CONSENTS_FILE));
    const r = run(...args);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/缺本人对「健康信息」的确认/);
  });
  it("旧档案缺确认：周复盘、触发和入门评估、列评估项、导入记录都不拦；profile check 单列、退出 0（Stop 钩子不会逼 agent 去写）", { timeout: 60_000 }, () => {
    const d = make("旧档案", { twoWeeks: true });
    const chk = run("profile", "check", d);
    expect(chk.stdout).toMatch(/要本人或监护人自己去做（不算错误/);
    expect(chk.stdout).toMatch(/0 个错误/);
    expect(chk.status).toBe(0);
    const rec = join(d, "评估", `${today}-触发.json`);
    writeFileSync(rec, JSON.stringify({ schema: ASSESS_FORMAT, date: today, kind: "触发", reasons: ["自己要求"], conclusion: {} }));
    for (const out of [run("assess", d, "触发", rec), run("assess", d, "入门", join(d, "评估", `${back(8)}-入门.json`)), run("assess", d, "段末"), run("profile", "import", d, join(root, "没有这份.json"), "--dry-run")]) {
      expect(out.stdout + out.stderr).not.toMatch(/还没有确认/);
    }
  });
  it("确认文件坏了：出课被拦、叫本人删掉重新确认；profile check 不崩、不算错误（agent 动不了它）", { timeout: 30_000 }, () => {
    const d = make("坏文件");
    writeFileSync(join(d, CONSENTS_FILE), JSON.stringify({ schema: CONSENTS_FORMAT, records: [null, { kind: "风险告知", by: "本人" }, { kind: "风险告知", by: "本人" }] }));
    const chk = run("profile", "check", d);
    expect(chk.stderr).toBe("");
    expect(chk.stdout).toMatch(/格式不对.*agent 不要动它，请本人把它删掉/);
    expect(chk.status).toBe(0);
    expect(run("export", d, "1", "A").stdout).toMatch(/格式不对/);
  });
  it("有菜单的，profile check 另列菜单的风险告知；确认了菜单就不列", { timeout: 30_000 }, () => {
    const d = make("有菜单");
    confirmAll(d, t!);
    mkdirSync(join(d, "菜单"));
    writeFileSync(join(d, "菜单", "第1周.md"), `# 菜单\n\n${DECL}\n`);
    expect(run("profile", "check", d).stdout).toMatch(/缺本人对菜单的「风险告知」的确认——.*--menu/);
    appendConsent(d, { kind: "风险告知", by: "本人", version: riskVersionFor(t!, MENU_PRODUCT).version!, product: MENU_PRODUCT });
    expect(run("profile", "check", d).stdout).not.toMatch(/要本人或监护人自己去做/);
  });
});
