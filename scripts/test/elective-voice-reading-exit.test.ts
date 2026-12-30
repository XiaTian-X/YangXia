import { describe, expect, it } from "vitest";
import { fixtureReadProduct, fixtureRules } from "../../packages/course-core/test/helpers.ts";
import { EXPLAIN_MARGIN } from "../../packages/course-core/src/explain.ts";
import { cards, reviewVisit, transfers, type Access, type View } from "./elective-voice-reading.ts";
import { exitStudy, postureChanges, readingBudget, shortReview, compareSupports, wallOrder, seatedStudy, seatedOrder, seatedCards } from "./elective-voice-reading-exit.ts";

const product = "18-39岁-居家版";
const book = fixtureReadProduct(product);
const rest = fixtureRules().readiness!.byProduct[product].stretches!.rest;
const basis = { book, routeChecked: true };
const moves = Object.keys(cards) as (keyof typeof cards)[];
const sides = moves.flatMap(move => (["左", "右"] as const).map(side => ({ move, side })));
const modes: Access[] = ["正常", "静音", "音量为零", "读屏", "无引擎"];
const passive = ["读屏聚焦", "计时到点", "读完", "查看"] as const;

describe("原动作退出先于换姿，静态提示不接管实际练习", () => {
  it.each(sides)("$move $side · 触屏前已能看到退路，双手占用时不等待确认也不换侧", ({ move, side }) => {
    const c = cards[move];
    for (const mode of modes) {
      const see = exitStudy(rest, basis, mode, move, side, true);
      const ready = see("查看");
      expect(ready.status).toBe("预读");
      for (const sentence of [c.support, c.sides[side], c.enter, c.exit, c.returned, "不用碰手机", "不等手机"])
        expect(ready.accessible).toContain(sentence);
      expect(ready.line).toBeNull();
      expect(see("点读", true).line).toBe(mode === "正常" ? ready.text : null);
      // 即使完全没有“离手”事件，原页也不根据时间、聚焦或朗读自行前进。
      for (const event of passive) expect(see(event)).toEqual(ready);
      const occupied = see("离手");
      expect(occupied.text).toContain(c.exit + c.returned);
      expect(occupied.text).not.toContain(c.enter);
      expect(occupied.line).toBeNull();
      for (const event of [...passive, "点读"] as const) expect(see(event)).toEqual(occupied);
      const pending = see("提前结束本次");
      expect(pending.status).toBe("待回稳");
      expect(pending.text).toContain("先不换侧");
      for (const event of [...passive, "回位未核", "普通结束"] as const) expect(see(event)).toEqual(pending);
      const ended = see("回稳且手脚可用");
      expect(ended.status).toBe("本次结束");
      expect(ended.text).toContain("只记实际做过的部分");
      expect(ended.text).not.toMatch(/完成|打卡|已保存|下一项|补做/);
      expect(see("离手")).toEqual(ended);
    }
  });

  it("最后一侧单独核回稳，另一侧和前面动作的完成量均不能由此推断", () => {
    const see = exitStudy(rest, basis, "正常", "小腿 · 弓步压墙", "左", true);
    see("离手");
    expect(see("回稳且手脚可用").status).toBe("已回稳");
    expect(see("读完").status).toBe("已回稳");
    expect(see("普通结束")).toMatchObject({ status: "本次结束", line: null, privateNote: null });
    expect(see("紧急").text).toContain("先呼救");
  });

  it.each(modes)("%s · 不适和突发失稳优先，急症不等回位或操作手机", mode => {
    for (const { move, side } of sides) {
      for (const cause of ["失稳", "支撑失效", "不适", "撤销", "紧急"] as const) {
        const see = exitStudy(rest, basis, mode, move, side, true);
        see("离手");
        see("提前结束本次");
        const stop = see(cause);
        expect(stop).toMatchObject({ status: cause, line: null, privateNote: null });
        expect(stop.text).toMatch(/帮助|呼救/);
        expect(stop.accessible).not.toMatch(/吸气|换侧|侧身|回到|高血压|勾选/);
        for (const event of ["回稳且手脚可用", "普通结束", "读完", "点读"] as const) expect(see(event)).toEqual(stop);
        expect(see("紧急").text).toContain("先呼救");
        expect(see("撤销").status).toBe("紧急");
      }
    }
  });

  it.each(modes)("%s · 音频中断不证明人已退出，切回不能重启说明", mode => {
    const see = exitStudy(rest, basis, mode, "臀肌 · 仰卧 4 字", "右", true);
    see("离手");
    const paused = see("失去焦点");
    expect(paused.status).toBe("待回稳");
    expect(paused.text).toContain("慢慢松开");
    expect(see("退到后台")).toMatchObject({ privateNote: null, line: null });
    expect(see("点读").privateNote).toBeNull();
    expect(see("回到前台")).toEqual(paused);
    expect(see("点读")).toEqual(paused);
    expect(see("回稳且手脚可用").status).toBe("已回稳");
    expect(see("普通结束").privateNote).toContain("停两三口气");
  });

  it("侧别和保护分开。原件需要或未确认时在受力前展示，仰卧换边不催起，回稳也不等于已经站起", () => {
    for (const protectRise of [true, undefined, false]) {
      const see = exitStudy(rest, { ...basis, protectRise }, "正常", "臀肌 · 仰卧 4 字", "左", true);
      const intro = see("点读", true);
      expect(intro.line).not.toMatch(/高血压|吃药|侧身坐|两三口气/);
      expect(see("离手").privateNote).toBeNull();
      for (const result of [intro, see("提前结束本次"), see("回稳且手脚可用")]) {
        if (protectRise === false) expect(result.privateNote).toBeNull();
        else expect(result.privateNote).toContain("先侧身坐起来，停两三口气再站起来");
        expect(result.accessible).not.toMatch(/高血压|吃药|两三口气/);
      }
    }
  });

  it("原件错误、转位退路没核实或支撑不明时不发动作提示，只保留退出和求助", () => {
    for (const initial of [{ book: null, routeChecked: true }, { book }, basis]) {
      const see = exitStudy(rest, initial, "正常", "髋屈肌 · 跪姿弓步", "左", initial === basis ? undefined : true);
      for (const event of ["点读", "离手", "回稳且手脚可用", "普通结束"] as const) {
        const result = see(event);
        expect(result).toMatchObject({ status: "仅核对", line: null });
        expect(result.text).not.toContain("左膝");
      }
      expect(see("不适").text).toContain("求助");
    }
  });
});

describe("体位改变、接地次数与文字时间分别比较", () => {
  it("五项原顺序只下一次地，免下地比较仍有一次坐下和一次回站", () => {
    expect(postureChanges("原表")).toEqual({ down: 1, up: 1, changes: ["站到地坐", "地坐到仰卧", "仰卧到单膝跪地", "单膝跪地到站"] });
    expect(postureChanges("免下地")).toEqual({ down: 0, up: 0, changes: ["站到椅坐", "椅坐到站"] });
  });

  it("即便原站姿动作同名，免下地研究也不沿用旧引导、仰卧起身提醒或剂量", () => {
    const chair = { ...basis, route: "免下地", protectRise: true } as const;
    const pages: View[] = [{ phase: "练前" }, { phase: "中途退出", from: "仰卧" }, { phase: "结束" },
      ...transfers.map(transfer => ({ phase: "转位", transfer, back: "已回位" } as const))];
    for (const mode of modes) {
      const visit = reviewVisit(rest, mode, chair);
      for (const page of pages) {
        const shown = visit(page, "查看", true);
        expect(shown).toMatchObject({ privateNote: null, line: null });
        expect(visit(page, "点读")).toEqual(shown);
        expect(shown.accessible).not.toMatch(/坐起|仰卧|跪|抱|停两三口气|秒|分钟/);
      }
      for (const { move, side } of sides) {
        const see = exitStudy(rest, chair, mode, move, side, true);
        expect(see("点读")).toMatchObject({ status: "仅核对", privateNote: null, line: null });
        expect(see("离手").text).toContain("原稿停用");
        expect(see("紧急").text).toContain("先呼救");
      }
    }
  });

  it("逐段保留估时不占用动作保持。无应用朗读也不能把阅读、转位和退出填成零", () => {
    const b = readingBudget();
    expect(b).toMatchObject({ rate: 4, margin: EXPLAIN_MARGIN, fullDuration: null, publishable: false,
      noAppReadingSeconds: 0, fivePairs: { segments: 5 }, tenSides: { segments: 10 }, common: { segments: 7 } });
    for (const option of [b.tenSides, b.fivePairs]) {
      const combined = option === b.tenSides ? b.withCommonBySide : b.withCommonByMove;
      expect(combined.estimatedSeconds).toBe(b.common.estimatedSeconds + option.estimatedSeconds);
      expect(combined.characters).toBe(b.common.characters + option.characters);
    }
    expect(b.tenSides.estimatedSeconds).toBeGreaterThan(b.fivePairs.estimatedSeconds);
    expect(b.fivePairs.estimatedSeconds).toBeGreaterThan(0);
  });
});

describe("完整说明可预读，关键句在本人可安全操作时才出现", () => {
  it.each(moves)("%s 按需提示保留支撑、辨侧、回稳及停止，不串入个人条件", move => {
    const c = cards[move];
    const short = shortReview(move);
    for (const part of [c.support, c.exit, c.returned, "不憋气", "急症先呼救"]) expect(short).toContain(part);
    expect(short).not.toMatch(/高血压|吃药|两三口气|秒|分钟/);
    if (move === "臀肌 · 仰卧 4 字") expect(short).toContain(c.sides.右 + c.sides.左);
    for (const access of modes) {
      const see = exitStudy(rest, basis, access, move, "右", true);
      for (const usable of [false, undefined]) expect(see("点读本项", usable).line).toBeNull();
      const prompt = see("点读本项", true);
      expect(prompt.accessible).toBe(short);
      expect(prompt.line).toBe(access === "正常" ? short : null);
      expect(see("读完").line).toBeNull();
      see("离手");
      expect(see("点读本项", true).line).toBeNull();
      see("回位未核");
      expect(see("点读本项", true).line).toBeNull();
      see("回稳且手脚可用");
      expect(see("点读本项", false).line).toBeNull();
      expect(see("点读本项", true)).toMatchObject({ status: "已回稳", text: short });
      see("支撑失效");
      expect(see("点读本项", true)).toMatchObject({ status: "支撑失效", line: null });
    }
  });
  it("没有离手事件也能退出，焦点丢失后只保留停止和退出说明", () => {
    const see = exitStudy(rest, basis, "正常", "股四头肌", "左", true);
    expect(see("查看").text).toContain("松手放下脚");
    expect(see("失去焦点").text).toContain("松手放下脚");
    expect(see("点读本项", true).line).toBeNull();
    expect(see("提前结束本次").status).toBe("待回稳");
  });
  it("用实际五条文字逐段复算，不将未测时的手动操作分摊为固定秒数", () => {
    const b = readingBudget();
    expect(b.byRequestDetails.map(part => part.move)).toEqual(moves);
    expect(b.byRequestDetails.map(part => part.estimatedSeconds)).toEqual(moves.map(move =>
      Math.ceil([...shortReview(move).replace(/\s/g, "")].length / b.rate * EXPLAIN_MARGIN)));
    expect(b.byRequest.estimatedSeconds).toBe(b.byRequestDetails.reduce((sum, d) => sum + d.estimatedSeconds, 0));
    expect(b.byRequest.estimatedSeconds).toBeLessThan(b.fivePairs.estimatedSeconds);
    expect(b.fullDuration).toBeNull();
  });
});

describe("站三项后椅坐 · 仅核声明、姿势与退出", () => {
  const checks = { stableStanding: true, stableSeat: true, independentExit: true, figureFourApplicable: true, clearPassage: true };
  it("椅子要提前核对，坐下仅一次；换边及椅坐四字解除交叠仍单独核", () => {
    expect(seatedOrder).toEqual(["站姿股四头肌", "站姿髋屈肌", "站姿小腿", "椅坐四字", "椅坐腘绳肌"]);
    expect(seatedOrder.map(item => seatedCards[item].pose)).toEqual(["站", "站", "站", "椅坐", "椅坐"]);
    expect(postureChanges("站三项后椅坐")).toEqual({ down: 0, up: 0, changes: ["站到椅坐"] });
    expect(seatedCards["站姿髋屈肌"].release).toContain("起始分腿站姿");
    expect(seatedCards["站姿小腿"].release).toContain("双脚站稳");
    expect(seatedCards["椅坐四字"].identify).toMatch(/右脚踝搭左大腿，拉右臀.*左脚踝搭右大腿，拉左臀.*不压膝/);
    expect(seatedCards["椅坐四字"].release).toMatch(/坐直.*解除交叠.*双脚落地/);
    expect(readingBudget().seatedByRequestDetails.map(x => x.item)).toEqual(seatedOrder);
  });
  it("仅改变三站的顺序。少两次换器物仍需三次换支撑，解腿后才考虑伸腿", () => {
    expect(wallOrder).toEqual([seatedOrder[0], seatedOrder[2], seatedOrder[1], ...seatedOrder.slice(3)]);
    expect(postureChanges("扶墙两项相邻")).toEqual(postureChanges("站三项后椅坐"));
    expect(compareSupports(false)).toMatchObject({ objectChanges: 3, supportChanges: 3 });
    const alternate = compareSupports(true);
    expect(alternate).toMatchObject({ points: ["单手扶墙", "双手扶墙", "扶椅背", "椅面", "椅面"],
      objectChanges: 1, supportChanges: 3, publishable: false });
    expect(alternate.checks[0]).toMatch(/双脚站稳.*单手扶墙.*双手扶墙/);
    expect(alternate.checks[2]).toMatch(/收脚站稳.*绕到椅子前面.*回稳后再坐下/);
    expect(alternate.checks[3]).toMatch(/解除搭腿.*双脚落地.*坐稳.*伸腿/);
    expect(seatedCards["站姿小腿"].release).not.toContain("坐下");
    const old = reviewVisit(rest, "正常", { ...basis, route: "扶墙两项相邻" });
    expect(old({ phase: "中途退出", from: "仰卧" }, "查看", true)).toMatchObject({ privateNote: null, line: null });
  });
  it.each(seatedOrder)("%s · 关键条件不明或不符合就不开始，不能把理由发声或改成旧课", item => {
    for (const field of Object.keys(checks)) for (const v of [false, undefined]) {
      const see = seatedStudy(item, { ...checks, [field]: v }, "正常");
      for (const event of ["查看", "点读", "点读本项", "离手", "普通结束"] as const) {
        const frame = see(event, true);
        expect(frame).toMatchObject({ status: "仅核对", privateNote: null, line: null });
        expect(frame.text).toContain("整套先不开始");
        expect(frame.accessible).not.toMatch(/置换|假体|髋关节|病情/);
      }
      expect(see("紧急").status).toBe("紧急");
    }
  });
  it.each(modes)("%s · 坐稳结束，离椅不属于收尾，不提示站起或旧地面保护", access => {
    for (const item of seatedOrder) {
      const see = seatedStudy(item, checks, access);
      const text = see("点读本项", true);
      expect(text.line).toBe(access === "正常" ? text.text : null);
      expect(text.text).toContain(seatedCards[item].release);
      expect(text.text).toContain("急症先呼救");
      expect(text.text).not.toMatch(/侧身坐|抱住|跪|仰卧|秒|两三口气|压住膝|髋退回/);
      expect(see("离手").line).toBeNull();
      expect(see("点读本项", true).line).toBeNull();
      expect(see("普通结束").status).toBe("待回稳");
      expect(see("计时到点").status).toBe("待回稳");
      const atRest = see("回稳且手脚可用");
      expect(atRest).toMatchObject({ status: "本次结束", privateNote: null, line: null });
      if (seatedCards[item].pose === "椅坐") {
        expect(atRest.text).toMatch(/坐稳.*离椅另行考虑/);
        expect(atRest.text).not.toMatch(/站|起身|完成/);
      }
      expect(see("读完")).toEqual(atRest);
      expect(see("紧急").text).toContain("先呼救");
    }
    const wrong = reviewVisit(rest, access, { ...basis, route: "站三项后椅坐" });
    const page = { phase: "转位", transfer: transfers[2], back: "已回位" } as const;
    expect(wrong(page, "查看", true).text).toContain("原稿停用");
    expect(wrong(page, "点读", true)).toMatchObject({ line: null, privateNote: null });
  });
});
