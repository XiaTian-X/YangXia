import { describe, expect, it } from "vitest";
import { conditionValue } from "../../packages/course-core/src/plan.ts";
import { buildPlayerPlan } from "../../packages/course-core/src/player.ts";
import { loadTemplates, templatesDir } from "../../packages/course-core/src/node.ts";
import { fixtureReadProduct, fixtureRules, okCourse } from "../../packages/course-core/test/helpers.ts";
import { cards, comparison, reviewVisit, transfers, wordingMatches, type Access, type View } from "./elective-voice-reading.ts";

const product = "18-39岁-居家版";
const source = fixtureRules().readiness!.byProduct[product].stretches!;
const rest = source.rest;
const directory = await templatesDir();
const book = fixtureReadProduct(product)!;
const ordinary = (source: typeof rest, mode: Access) =>
  reviewVisit(source, mode, { book, routeChecked: true, protectRise: false });

// 独立期望表以实际拉伸侧为列。核对的是文字，不凭动画朝向、音轨位置或按钮顺序判断。
const anchors = [
  ["股四头肌", "站立扶墙", "右手抓右脚踝", "左手抓左脚踝", "大腿前侧", "慢慢松手放下脚", "双脚"],
  ["腘绳肌", "坐地", "右腿伸直，左腿屈膝", "左腿伸直，右腿屈膝", "大腿后侧", "慢慢坐直", "坐稳"],
  ["臀肌 · 仰卧 4 字", "仰卧", "右脚踝搭左膝，双手抱住左大腿后侧", "左脚踝搭右膝，双手抱住右大腿后侧", "臀", "慢慢松开", "松开、稳住"],
  ["髋屈肌 · 跪姿弓步", "膝下垫好", "右膝在后跪地", "左膝在后跪地", "大腿根前侧", "髋慢慢退回来", "原跪姿"],
  ["小腿 · 弓步压墙", "双手扶墙", "右腿后撤伸直", "左腿后撤伸直", "小腿肚", "身体慢慢回正", "站稳"],
] as const;
const cases = anchors.flatMap(([move, support, right, left, target, exit, back]) =>
  (["右", "左"] as const).map(side => ({ move, side, support, exit, back,
    anchor: side === "右" ? right : left, target: side + target })));
const quiet = ["静音", "音量为零", "无引擎", "读屏"] as const;

describe("只读文字对照 · 训练前与原文", () => {
  it.skipIf(!directory)("与已发布的整套原恢复同文，不能从课后表移入用量", async () => {
    const t = await loadTemplates();
    const steps = t.rules!.readiness!.byProduct[product].stretches!;
    expect(wordingMatches(steps.rest)).toBe(true);
    expect(wordingMatches(steps.A)).toBe(false);
    const text = [...comparison()].join("\n");
    expect(text).not.toMatch(/秒|分钟|倒数|全部完成|计入|补齐|自动开始/);
    expect(text).toContain("仅供核对");
  });

  it("练前说明不等于准备完成，午间散步不替代准备，支撑与退出必须能先读", () => {
    const page = { phase: "练前" } as const;
    const inspect = ordinary(rest, "正常");
    const intro = inspect(page, "查看");
    expect(intro.text).toMatch(/退出办法.*扶墙.*单脚支撑.*上下地面.*仰卧.*跪姿.*不开始/);
    expect(intro.text).toMatch(/熟悉换膝和四次转位.*能独立退回.*不用试做/);
    expect(intro.text).not.toMatch(/午间|倒数|已准备/);
    expect(intro.line).toBeNull();
    expect(inspect(page, "点读").line).toBe(intro.text);
    for (const e of ["读完", "计时到点", "读屏聚焦"] as const) expect(inspect(page, e)).toEqual(intro);
  });

  it("独立准备与午间原项分开。听完说明或到点均不进入第一侧", () => {
    const page = { phase: "单独准备" } as const;
    for (const mode of ["正常", ...quiet] as const) {
      const inspect = ordinary(rest, mode);
      const shown = inspect(page, "查看");
      expect(shown.text).toMatch(/午餐后散步照旧.*单独准备.*轻松走动.*支撑不稳.*到这里/);
      expect(inspect(page, "读完")).toEqual(shown);
      expect(inspect(page, "计时到点")).toEqual(shown);
    }
  });

  it("缺原文、保护、退出、分侧或次序错配时拒绝套用，停止与帮助仍可见", () => {
    const wrong = [
      { ...rest, notes: [] }, { ...rest, steps: rest.steps.slice(0, 5) },
      { ...rest, steps: [...rest.steps].reverse() },
      ...[{ perSide: false }, { breathing: rest.steps[0].breathing }, { text: "抱左腿，拉左臀" }].map(change =>
        ({ ...rest, steps: rest.steps.map((step, i) => i === 2 ? { ...step, ...change } : step) })),
    ];
    for (const bad of wrong) {
      const inspect = ordinary(bad, "正常");
      const page = { phase: "进入", move: "臀肌 · 仰卧 4 字", side: "右" } as const;
      expect(inspect(page, "查看", true).text).toContain("原文无法核对");
      expect(inspect(page, "点读").line).toBeNull();
      expect(inspect(page, "停练").text).toContain("先呼救");
    }
  });
});

describe("十侧的进入、保持、退出与换侧", () => {
  it.each(cases)("$move · $side", ({ move, side, support, anchor, target, exit, back }) => {
    const inspect = ordinary(rest, "正常");
    const explain = { phase: "辨认", move, side } as const;
    const opening = inspect(explain, "查看", true);
    expect(opening.text).toContain(support);
    expect(opening.text).toContain(anchor + "，拉的是" + target);
    expect(opening.text).not.toContain("呼气");
    expect(opening.line).toBeNull();
    const page = { ...explain, phase: "进入" } as const;
    const enter = inspect(page, "查看", true);
    expect(enter.text).toContain(opening.text + "呼气，");
    expect(inspect(page, "点读").line).toBe(enter.text);
    const hold = { ...explain, phase: "保持", inPosition: true } as const;
    for (const inPosition of [false, undefined]) {
      const uncertain = { ...hold, inPosition };
      const missing = inspect(uncertain, "查看", true);
      expect(missing.text).toContain("不开始保持");
      expect(inspect(uncertain, "读完")).toEqual(missing);
      expect(inspect(uncertain, "计时到点")).toEqual(missing);
    }
    const held = inspect(hold, "查看", true);
    expect(held.text).toMatch(/自然呼吸.*不弹震.*不憋气.*不适.*停/);
    expect(held.text).not.toMatch(/吸气|呼气|秒|换侧/);
    expect(inspect(hold, "计时到点")).toEqual(held);
    expect(inspect(page, "点读")).toEqual(held);

    const release = { ...explain, phase: "退出" } as const;
    const leaving = inspect(release, "查看", true);
    expect(leaving.text).toContain("吸气，" + exit + "。");
    expect(leaving.text).toContain(back);
    expect(inspect(release, "读完")).toEqual(leaving);
    const change = { ...explain, phase: "换侧" } as const;
    const heldBack = inspect({ ...change, back: "未回位" }, "查看", true);
    expect(heldBack.text).toBe(leaving.text);
    expect(heldBack.accessible).toContain("核对回位");
    expect(heldBack.accessible).not.toContain("换侧");
    expect(inspect({ ...change, back: "待核" }, "查看", true).text).toContain("先不换侧");
    for (const mode of quiet) {
      const silent = ordinary(rest, mode);
      const probe = { ...change, back: "未回位" } as const;
      expect(silent(probe, "查看", true)).toEqual(heldBack);
      expect(silent(probe, "读屏聚焦")).toEqual(heldBack);
      expect(silent(probe, "计时到点")).toEqual(heldBack);
    }
    expect(inspect({ ...change, back: "已回位" }, "查看", true).text).toContain("不必补做");
    expect(inspect({ phase: "进入", move }, "查看", true).text).toBe("先核对实际拉伸的是哪一侧。");
    for (const support of [false, undefined]) expect(inspect(page, "查看", support).text).toContain("不强行起身");

    for (const mode of quiet) {
      const silent = ordinary(rest, mode);
      for (const [p, normal] of [[page, enter], [hold, held], [release, leaving]] as const) {
        const shown = silent(p, "查看", true);
        expect(shown).toEqual(normal);
        expect(shown.accessible).toContain(move + "，" + side + "侧，" + p.phase + "。" + normal.text);
        for (const event of ["读屏聚焦", "点读", "读完", "计时到点"] as const) expect(silent(p, event)).toEqual(shown);
      }
    }
  });
});

describe("四次转位只核对条件，不用保持结束代替转位", () => {
  const conditions = [
    ["扶墙站立", "坐地", /双脚站稳.*下地支撑.*跪姿.*侧坐/], ["坐地", "仰卧", /双腿在身前.*双臂.*侧卧/],
    ["仰卧", "单膝跪地", /手肘承托.*坐稳.*手膝支撑.*双膝跪稳.*半跪/], ["跪姿", "扶墙站立", /半跪回站.*固定支撑.*双脚站稳/],
  ] as const;
  it.each(conditions)("%s → %s", (from, to, check) => {
    const transfer = transfers.find(t => t[0] === from && t[1] === to)!;
    const page = { phase: "转位", transfer, back: "已回位" } as const;
    for (const access of ["正常", ...quiet] as const) {
      const inspect = ordinary(rest, access);
      for (const back of ["待核", "未回位"] as const)
        expect(inspect({ ...page, back }, "查看", true).text).toContain("先不换姿势");
      expect(inspect(page, "查看", false).text).toContain("需要帮助就求助");
      const shown = inspect(page, "查看", true);
      expect(shown.text).toContain(from + "到" + to);
      expect(shown.text).toMatch(check);
      if (from === "坐地") expect(shown.text).not.toContain("到侧坐");
      if (from === "仰卧") {
        expect(shown.text).toContain("手膝支撑");
        expect(shown.text).not.toContain("坐起");
      }
      expect(shown.text).toContain("转位方法未核定，先不继续");
      expect(inspect(page, "点读").line).toBe(access === "正常" ? shown.text : null);
      expect(inspect(page, "读完")).toEqual(shown);
      expect(inspect(page, "计时到点")).toEqual(shown);
    }
  });
});

describe("中断与原课隔离", () => {
  const glute = { move: "臀肌 · 仰卧 4 字", side: "右", phase: "进入" } as const;
  it.each(["正常", ...quiet] as const)("%s 下点读或聚焦时支撑已变，先停下并撤掉原动作", mode => {
    for (const event of ["点读", "读屏聚焦", "读完", "计时到点"] as const) {
      const inspect = ordinary(rest, mode);
      expect(inspect(glute, "查看", true).text).toContain("右臀");
      const lost = inspect(glute, event, false);
      expect(lost.line).toBeNull();
      expect(lost.accessible).toMatch(/^支撑不稳.*先停下.*求助/);
      expect(lost.accessible).not.toMatch(/进入|右臀|吸气|呼气/);
      expect(lost.controls).toContain("报告不适");
      expect(inspect(glute, "点读", true)).toEqual(lost);
      expect(inspect({ ...glute }, "查看", true)).toEqual(lost);
      expect(inspect(glute, "停练", false).accessible).toContain("急症先呼救");
    }
  });

  it("首次支撑不明或不足时不报动作名和进入标签，点读不能升级为可练", () => {
    for (const mode of ["正常", "读屏"] as const) {
      for (const support of [undefined, false]) {
        const inspect = ordinary(rest, mode);
        const blocked = inspect(glute, "查看", support);
        expect(blocked.accessible).toBe(blocked.text);
        expect(blocked.accessible).toMatch(/^支撑不稳.*求助/);
        expect(inspect(glute, "点读", true)).toEqual(blocked);
      }
    }
  });

  it("迟到的旧侧点读不能抢回、打断或改写当前退出，停练信号仍优先", () => {
    const inspect = ordinary(rest, "正常");
    const release = { ...glute, side: "左", phase: "退出" } as const;
    inspect(glute, "查看", true);
    const shown = inspect(release, "查看", true);
    for (const flag of [true, false, undefined]) expect(inspect(glute, "点读", flag)).toEqual(shown);
    expect(inspect(release, "点读", true).line).toContain("吸气，慢慢松开");
    expect(inspect(glute, "停练", false).text).toContain("急症先呼救");
    expect(inspect(release, "点读", true).line).toBeNull();
  });

  it("旧侧回调、重进同侧和音频焦点变化均不能带回旧文或追读", () => {
    const inspect = ordinary(rest, "正常");
    const other = { ...glute, side: "左" } as const;
    inspect(glute, "查看", true);
    const shown = inspect(other, "查看", true);
    expect(inspect(glute, "读完")).toEqual(shown);
    expect(inspect(glute, "点读")).toEqual(shown);
    for (const event of ["失去焦点", "转到后台", "停止朗读"] as const) {
      const reopened = { ...glute };
      const active = inspect(reopened, "查看", true);
      expect(inspect(glute, "点读").line).toBeNull();
      expect(inspect(reopened, "点读").line).toContain("右臀");
      expect(inspect(reopened, event)).toEqual(active);
      expect(inspect(reopened, "读完")).toEqual(active);
      expect(inspect(reopened, "点读")).toEqual(active);
    }
  });

  it.each(["正常", ...quiet] as const)("%s 下停练或撤销立即使旧侧失效，求助与退出不依赖声音", mode => {
    const pages: View[] = [{ phase: "练前" }, { phase: "单独准备" }, ...cases.flatMap(({ move, side }) =>
      (["辨认", "进入", "保持", "退出", "换侧"] as const).map(phase => ({ phase, move, side, inPosition: true }))),
      ...transfers.map(transfer => ({ phase: "转位", transfer, back: "已回位" } as const)), { phase: "结束" }];
    for (const page of pages) {
      for (const [event, message] of [["撤销", "原安排已失效"], ["失去支撑", "不强行起身"], ["停练", "急症先呼救"]] as const) {
        const inspect = ordinary(rest, mode);
        const open = inspect(page, "查看", true);
        expect(open.controls).toContain("报告不适");
        const closed = inspect(page, event);
        expect(closed.accessible).toContain(message);
        expect(closed.accessible).not.toMatch(/左侧|右侧|吸气|呼气|换侧|完成/);
        expect(closed.controls).toEqual(["返回", "报告不适", "查看安全须知"]);
        expect(closed.line).toBeNull();
        for (const e of ["读完", "点读", "计时到点", "读屏聚焦", "查看"] as const)
          expect(inspect(glute, e, true)).toEqual(closed);
        expect(inspect(page, "停练").text).toContain("急症先呼救");
        expect(inspect(page, "撤销").text).toContain("急症先呼救");
      }
    }
  });

  it("退出说明只回到核对，独立对照不改原课偏好、换气保护与时间轴", () => {
    const course = okCourse("ok-a18-home-w1-a.json");
    const prefs = Object.freeze({ breathLead: 0, breathAfter: "quiet", countTiming: "on-rep", voiceVolume: 0 } as const);
    const before = buildPlayerPlan(course, prefs);
    expect(transfers).toHaveLength(4);
    expect(Object.keys(cards)).toHaveLength(5);
    expect(cases).toHaveLength(10);
    for (const mode of quiet) {
      const see = ordinary(rest, mode);
      see(glute, "查看", true);
      const finished = see({ phase: "结束" }, "查看");
      expect(finished.text).toContain("核对实际做了哪些");
      expect(finished.text).not.toMatch(/完成|已保存|已上传|打卡/);
      expect(see(glute, "读完")).toEqual(finished);
    }
    expect(buildPlayerPlan(course, prefs)).toEqual(before);
  });
});

describe("第七章起身保护只在本人当前页单独查看", () => {
  const full = "先侧身坐起来，停两三口气再站起来";
  const rise: View = { phase: "转位", transfer: transfers[2], back: "已回位" };
  const stand: View = { phase: "转位", transfer: transfers[3], back: "已回位" };
  const exit: View = { phase: "中途退出", from: "仰卧" };
  const rules = fixtureRules();

  it.skipIf(!directory)("适用范围和停顿来自已发布成品整行，五张卡本身不能证明保护已齐", async () => {
    const t = await loadTemplates();
    const row = (raw: string) => raw.split(/\r?\n/).filter(s => s.includes(full));
    const expected = row(book);
    expect(expected).toHaveLength(1);
    expect(expected[0]).toContain("包括吃药控制住的");
    expect(row(t.readProduct(product)!)).toEqual(expected);
    const inspect = reviewVisit(rest, "静音", { book: t.readProduct(product), routeChecked: true });
    expect(inspect(rise, "查看", true).privateNote).toContain("停两三口气");
    expect(JSON.stringify(rest)).not.toContain(full);
    expect(t.rules!.conditions["高血压"].products).toContain(t.plans!.products[product].code);
    expect(t.rules!.conditions["高血压"].default).toBe(true);
  });

  it.each(["正常", ...quiet] as const)("%s 仅保留本人可查的保护，不报条件、不折秒、不引导先站再跪", mode => {
    for (const value of [true, false, undefined]) {
      const protectRise = conditionValue(rules, { conditions: value === undefined ? {} : { 高血压: value } }, "高血压");
      expect(protectRise).toBe(value !== false);
      const inspect = reviewVisit(rest, mode, { book, routeChecked: true, protectRise });
      const prep = inspect({ phase: "练前" }, "查看");
      if (protectRise) expect(prep.privateNote).toContain(full);
      else expect(prep.privateNote).toBeNull();
      // 仰卧换边仍在原姿势，不能把松手当成已完成最后一侧或已经要起身。
      for (const phase of ["保持", "退出", "换侧"] as const) {
        const glute = { move: "臀肌 · 仰卧 4 字", side: "右" } as const;
        const page: View = phase === "保持" ? { ...glute, phase, inPosition: true } : { ...glute, phase, back: "已回位" };
        expect(inspect(page, "查看", true).privateNote).toBeNull();
      }
      expect(inspect({ ...rise, back: "未回位" }, "查看", true).privateNote).toBeNull();
      const transitions: View[] = [rise, stand, exit, { phase: "中途退出", from: "跪姿" }];
      for (const page of transitions) {
        const result = inspect(page, "查看", true);
        const read = inspect(page, "点读");
        expect(JSON.stringify(read)).not.toMatch(/高血压|吃药|控制住|病情|秒|倒数/);
        expect([read.text, read.line, read.accessible].join("")).not.toMatch(/两三口气|侧身坐起/);
        if (protectRise) {
          expect(read.line).toBeNull();
          expect(result.privateNote).toContain("不勉强起身");
          if (page === rise) {
            expect(result.privateNote).toContain("先侧身坐起来，停两三口气。");
            expect(result.privateNote).not.toMatch(/站起来|半跪|换膝/);
          } else if (page === exit) expect(result.privateNote).toContain(full);
          else expect(result.privateNote).toContain("核对原起身保护");
        } else expect(result.privateNote).toBeNull();
        for (const event of ["读完", "读屏聚焦", "计时到点"] as const) expect(inspect(page, event)).toEqual(result);
      }
    }
  });

  it("路径缺证、支撑不稳、无法停留时无动作句，停练优先于起身", () => {
    for (const routeChecked of [undefined, false]) {
      const inspect = reviewVisit(rest, "正常", { book, routeChecked });
      expect(inspect({ phase: "练前" }, "查看").text).toContain("整节不开始");
      for (const page of [rise, stand, exit]) {
        const result = inspect(page, "查看", true);
        expect(result.text).toContain("无法核对转位");
        expect(result.privateNote).toContain("整节不开始");
        expect(inspect(page, "点读").line).toBeNull();
      }
      expect(inspect(rise, "停练").text).toContain("先呼救");
    }
    for (const event of ["撤销", "停练", "失去支撑"] as const) {
      const inspect = reviewVisit(rest, "正常", { book, routeChecked: true });
      expect(inspect(rise, "查看", true).privateNote).toContain("停两三口气");
      const result = inspect(rise, event);
      expect(result.privateNote).toBeNull();
      expect(result.line).toBeNull();
      expect(inspect(exit, "点读", true)).toEqual(result);
      expect(inspect(rise, "停练").text).toContain("先呼救");
    }
  });

  it.each(["\n", "\r\n"])("按换行 %j 单独核保护原行，前后段落不同不误拦", newline => {
    const rows = book.split(/\r?\n/);
    const unrelated = ["无关标题", ...rows, "其他段落"].join(newline);
    const inspect = (raw: string) => reviewVisit(rest, "静音", { book: raw, routeChecked: true })(rise, "查看", true);
    const good = inspect(unrelated);
    expect(good.privateNote).toContain("停两三口气");
    expect(good.line).toBeNull();
    const protectedRows = rows.filter(line => line.includes(full));
    expect(protectedRows).toHaveLength(1);
    const missing = rows.filter(line => !line.includes(full)).join(newline);
    const duplicate = [...rows, ...protectedRows].join(newline);
    for (const raw of [missing, duplicate, unrelated.replaceAll("包括吃药控制住的", "")]) {
      expect(inspect(raw)).toMatchObject({ text: "原文无法核对，先不开始。", privateNote: null, line: null });
    }
  });

  it("补取原文失败、适用范围缺失或起身原句变动，不靠本地动作卡重建", () => {
    for (const raw of [null, book.replaceAll("包括吃药控制住的", ""), book.replace(full, "马上起身"), book + "\n" + full]) {
      const inspect = reviewVisit(rest, "正常", { book: raw, routeChecked: true });
      const result = inspect(rise, "查看", true);
      expect(result.text).toContain("原文无法核对");
      expect(result.privateNote).toBeNull();
      expect(inspect(rise, "点读").line).toBeNull();
    }
  });

  it("退到后台或迟到旧页不得带出保护文字，回本人原页后仍可独立查阅", () => {
    const inspect = reviewVisit(rest, "正常", { book, routeChecked: true });
    const shown = inspect(rise, "查看", true);
    expect(shown.privateNote).toContain("两三口气");
    for (const e of ["转到后台", "读完", "计时到点", "点读"] as const)
      expect(inspect(rise, e)).toMatchObject({ privateNote: null, line: null });
    expect(inspect({ ...rise }, "查看", true)).toEqual(shown);
    const ended = inspect({ phase: "结束" }, "查看");
    expect(ended.privateNote).toBeNull();
    expect(inspect(rise, "点读", true)).toEqual(ended);
  });
});
