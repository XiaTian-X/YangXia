import { describe, expect, it } from "vitest";
import type { Access, Side } from "./elective-voice-reading.ts";
import { wallOrder } from "./elective-voice-reading-exit.ts";
import { oldReading, readingSlack, seatedReadingBudget, seatedVisit } from "./elective-voice-reading-seated.ts";

const clear = { route: "wall-first-seated-v2", originalChecked: true, stableStanding: true, stableSeat: true, independentExit: true, clearPassage: true, figureFourApplicable: true };
type Visit = ReturnType<typeof seatedVisit>;
type Frame = ReturnType<Visit>;
type Mark = Extract<Parameters<Visit>[0], { type: "观察" }>["mark"];
const safe = { support: true, handsFree: true };
const modes: Access[] = ["正常", "静音", "读屏", "音量为零", "无引擎"];
const passive = ["读屏聚焦", "到点", "查看"] as const;

// 独立期望表。左右先后仅是测试输入，没有给用户规定先后或增加确认按钮。
const cases = [
  { item: "站姿股四头肌", cue: /单手扶墙.*同侧脚踝.*大腿前面.*松开放脚.*双脚站稳/,
    release: ["松开放脚", "双脚站稳"], link: ["改为双手扶墙"] },
  { item: "站姿小腿", cue: /双手扶墙.*后脚跟.*后腿.*回正.*收回后脚.*双脚站稳/,
    release: ["身体回正", "收回后脚", "双脚站稳"], link: ["离墙后站稳", "到椅背扶稳"] },
  { item: "站姿髋屈肌", cue: /扶稳椅背.*另一手扶髋.*后腿.*回到分腿站姿.*扶稳.*收脚站稳/,
    release: ["回分腿站姿", "扶稳收脚", "双脚站稳"],
    link: ["通道可用且椅子未移动", "独立站稳松开椅背", "绕至椅前", "椅座在腿后", "椅前站稳", "已落座", "双脚落地", "坐稳"] },
  { item: "椅坐四字", cue: /坐稳.*右脚踝搭左大腿拉右臀.*左脚踝搭右大腿拉左臀.*搭起的腿.*一手在踝附近.*另一手在膝附近.*不向下压膝.*坐直.*解除搭腿.*双脚落地坐稳/,
    release: ["坐直", "解除搭腿", "双脚落地", "坐稳"], link: ["椅面靠前已坐稳"] },
  { item: "椅坐腘绳肌", cue: /椅面靠前坐稳.*伸直腿的脚跟.*另一脚踩稳.*轻扶屈腿侧.*背挺直.*伸直腿的大腿后侧.*坐直.*收回脚.*双脚着地坐稳/,
    release: ["坐直", "收回伸出的脚", "双脚落地", "坐稳"], link: [] },
] as const;

const show = (v: Visit) => v({ type: "查看" });
const witness = (v: Visit, mark: Mark, side?: Side) => v({ type: "观察", mark, side, page: show(v).page });
const tap = (v: Visit) => v({ type: "点读", page: show(v).page, ...safe });
const callback = (frame: Frame) => ({ type: "播前", page: frame.page, request: frame.request!, ...safe } as const);
function enterAndReturn(v: Visit, i: number, side: Side) {
  witness(v, "该侧已进入", side);
  for (const mark of cases[i].release) witness(v, mark, side);
}
function at(i: number, mode: Access = "正常") {
  const v = seatedVisit(clear, mode);
  witness(v, "准备已核");
  for (let j = 0; j < i; j++) {
    enterAndReturn(v, j, "左");
    enterAndReturn(v, j, "右");
    for (const mark of cases[j].link) witness(v, mark);
  }
  expect(show(v)).toMatchObject({ status: "辨侧", item: cases[i].item });
  return v;
}

describe("三站两坐 · 预读、按需复习及时间交接", () => {
  it("原表另列，练前先看支撑、转位、退路和独立准备。听完或到点都不等于准备好了", () => {
    expect(wallOrder).toEqual(cases.map(c => c.item));
    const v = seatedVisit(clear, "正常");
    const first = show(v);
    expect(first.text).toContain("午餐后散步不代替这次准备");
    expect(first.text).toMatch(/只复习辨侧与退出.*适用限制.*本版正文.*无扶手.*防滑、没有轮子.*中途不挪椅.*独立退出.*不用试做/);
    expect(first.text).toMatch(/独立站稳才松开椅背.*绕到椅前.*椅座在腿后.*坐稳再搭腿/);
    expect(first.text).toMatch(/解除搭腿.*双脚放平坐稳.*不挪椅.*椅面靠前坐稳/);
    expect(first.text).toContain("搭起的腿，一手在踝附近，另一手在膝附近，不向下压膝。");
    expect(first.text).toContain("右脚踝搭左大腿，左脚踩稳，拉右臀。左脚踝搭右大腿，右脚踩稳，拉左臀。");
    expect(seatedReadingBudget().route).toBe(clear.route);
    for (const route of ["floor", "flexibility", oldReading.route, "wall-first-seated-v3"]) {
      const old = seatedVisit({ ...clear, route }, "正常");
      expect(witness(old, "准备已核").status).toBe("仅核对");
      expect(tap(old).request).toBeNull();
    }
    expect(first.text).not.toMatch(/站起来|坐起来|跪|侧卧|仰卧|抱住|药|秒|分钟|最后三次/);
    for (const type of passive) expect(v({ type })).toEqual(first);
    expect(tap(v)).toEqual(first);
    expect(v({ type: "读完", request: Symbol() })).toEqual(first);
    expect(witness(v, "该侧已进入", "右")).toEqual(first);
  });
  it("任一前提缺证或不成立都不读动作、泄露个体理由或套用原课", () => {
    for (const key of Object.keys(clear)) for (const value of [undefined, false]) {
      const v = seatedVisit({ ...clear, [key]: value }, "正常");
      expect(witness(v, "准备已核").status).toBe("仅核对");
      expect(tap(v)).toMatchObject({ request: null, line: null, item: null });
      expect(show(v).accessible).not.toMatch(/股四头肌|髋|假体|置换|血压|第几侧|脚踝/);
      expect(v({ type: "紧急" }).text).toContain("先呼救");
    }
  });
  it("逐段按旧讲解的字数及余量另算，预读、点读不藏进保持，静态并显和未知观察分列", () => {
    const b = seatedReadingBudget();
    const seconds = (text: string) => Math.ceil([...text.replace(/\s/g, "")].length / 4 * 1.15);
    expect(b.rows).toHaveLength(11);
    expect(b.rows.map(row => row.text).join("\n")).toBe(show(seatedVisit(clear, "静音")).text);
    expect(b.rows.filter(row => row.prompt).map(row => row.name)).toEqual(wallOrder);
    for (const row of b.rows) {
      expect(row).toMatchObject({ previewSeconds: seconds(row.text), requestSeconds: seconds(row.prompt ?? ""),
        displayAddedSeconds: 0, observedSeconds: null });
    }
    expect(b.previewSeconds).toBe(b.rows.reduce((s, r) => s + seconds(r.text), 0));
    expect(b.fiveRequests).toBe(b.rows.reduce((s, r) => s + seconds(r.prompt ?? ""), 0));
    expect(b).toMatchObject({ previewPlusFive: b.previewSeconds + b.fiveRequests, publishable: false,
      actualReadingSeconds: null, actualExitSeconds: null, actualTotalSeconds: null });
  });
  it("同一起点的正常路径与当场退出取较紧的一条，重读再占时，缺实测不填零", () => {
    const item = wallOrder[0], read = seatedReadingBudget().rows[1].requestSeconds;
    // 合成余量，只验差值，不设练习时长或统一退出用时。
    expect(readingSlack(item, read + 2, 1, 3)).toEqual({ exitNow: read - 1, afterOneRequest: -1 });
    expect(readingSlack(item, read + 2, 3, 1)?.afterOneRequest).toBe(-1);
    expect(readingSlack(item, read + 3, 3, 1)?.afterOneRequest).toBe(0);
    expect(readingSlack(item, 3, 3, 1)?.afterOneRequest).toBe(-read);
    for (const n of [0, -1, undefined, Infinity, NaN]) {
      expect(readingSlack(item, read, 1, n)).toBeNull();
      expect(readingSlack(item, read, n, 1)).toBeNull();
    }
    expect(readingSlack(item, undefined, 1, 1)).toBeNull();
  });
});

describe("只接受当前侧的事实，所有提示均可取消", () => {
  it.each(modes)("%s · 保留文字，逐侧回位，静默不补声，整套只坐下一次", mode => {
    const v = at(0, mode);
    const budget = seatedReadingBudget();
    for (const c of cases) {
      for (const side of ["右", "左"] as const) {
        const page = show(v);
        expect(page).toMatchObject({ status: "辨侧", item: c.item, accessible: page.text, line: null });
        expect(page.text).toMatch(c.cue);
        expect(page.text).toMatch(/自然呼吸.*不弹震.*不憋气.*不适或支撑不稳.*急症先呼救/);
        const request = tap(v);
        expect(request.line).toBeNull();
        const line = v(callback(request));
        const text = budget.rows.find(r => r.name === c.item)!.prompt;
        expect(line.line).toBe(mode === "正常" ? text : null);
        expect(page.text).toContain(text);
        expect(page.text).not.toMatch(/倒数|最后三次|第[一二三四五]|秒|一吸|二吸|吸气|呼气|仰卧|跪姿|两三口气/);
        if (mode === "正常") {
          expect(v(callback(request)).line).toBeNull();
          expect(v({ type: "读完", request: request.request! })).toMatchObject({ status: "辨侧", request: null });
        } else expect(request.request).toBeNull();
        const handsBusy = witness(v, "该侧已进入", side);
        expect(handsBusy).toMatchObject({ status: "待回位", item: c.item, side, line: null });
        expect(handsBusy.text).toContain("不用碰手机");
        expect(tap(v)).toEqual(handsBusy);
        expect(v(callback(request))).toEqual(handsBusy);
        for (const type of passive) expect(v({ type })).toEqual(handsBusy);
        for (const mark of c.release) witness(v, mark, side);
      }
      for (const mark of c.link) {
        expect(tap(v)).toMatchObject({ status: "衔接", request: null, line: null });
        witness(v, mark);
      }
    }
    const end = show(v);
    expect(end.status).toBe("坐稳收尾");
    expect(end.text).toMatch(/坐直.*双脚放平.*坐稳.*离椅另行考虑/);
    expect(end.text).not.toMatch(/完成|已记|起立|站起来/);
    expect(v({ type: "紧急" }).status).toBe("紧急");
  });
  it.each(cases)("漏掉 $item 任一回位事实、错侧或只做同侧，均不能进入后一项", c => {
    const i = cases.indexOf(c);
    for (const missing of c.release) {
      const v = at(i);
      enterAndReturn(v, i, "左");
      witness(v, "该侧已进入", "右");
      for (const mark of c.release) witness(v, mark, mark === missing ? "左" : "右");
      expect(show(v)).toMatchObject({ status: "待回位", side: "右", item: c.item });
      expect(v({ type: "到点" }).status).toBe("待回位");
      expect(tap(v).request).toBeNull();
    }
    for (const side of ["左", undefined] as const) {
      const v = at(i);
      enterAndReturn(v, i, "左");
      witness(v, "该侧已进入", side);
      for (const mark of c.release) witness(v, mark, side);
      expect(show(v)).toMatchObject({ status: "待回位", interrupted: true, item: null });
    }
  });
  it("回位和绕椅取当前检查点，已核的动作不反复出现在读屏和退出提示中", () => {
    const v = at(2, "读屏");
    enterAndReturn(v, 2, "左");
    enterAndReturn(v, 2, "右");
    expect(show(v).text).not.toMatch(/退回|收脚/);
    const [path, release, turn, behind, stable, seated, feet, settled] = cases[2].link;
    expect(witness(v, path).text).toContain("独立站稳");
    expect(witness(v, release).text).toContain("绕到椅子前面");
    expect(witness(v, turn).text).toContain("椅座在腿后");
    expect(witness(v, behind).text).toContain("先不坐下");
    const near = witness(v, stable);
    expect(near.accessible).toContain("平稳落座");
    expect(near.accessible).not.toMatch(/绕到|绕椅|分腿/);
    expect(witness(v, seated).text).toContain("双脚落地");
    expect(witness(v, feet).text).not.toMatch(/落座|绕椅|脚踝搭/);
    expect(witness(v, settled).text).toContain("先坐稳");
    witness(v, "该侧已进入", "右");
    expect(witness(v, "坐直", "右").text).toContain("解除搭腿");
    const clearLegs = witness(v, "解除搭腿", "右");
    expect(clearLegs.text).not.toContain("解除");
    const end = v({ type: "提前退出" });
    expect(end.accessible).toContain("双脚落地、坐稳");
    expect(end.accessible).not.toMatch(/解除|换侧|伸直腿|站起来/);
  });
  it("搭腿时不能以调整坐姿跳项，靠后坐稳也不能当作已在椅面靠前坐稳", () => {
    const v = at(3);
    enterAndReturn(v, 3, "左");
    witness(v, "该侧已进入", "右");
    for (const mark of ["椅面靠前已坐稳", "解除搭腿", "双脚落地", "坐稳"] as const)
      expect(witness(v, mark, "右").status).toBe("待回位");
    for (const mark of cases[3].release) witness(v, mark, "右");
    expect(witness(v, "坐稳")).toMatchObject({ status: "衔接", line: null });
    expect(tap(v).text).toContain("椅面靠前未坐稳先不伸腿");
    expect(witness(v, "该侧已进入", "右").status).toBe("衔接");
    expect(witness(v, "椅面靠前已坐稳").item).toBe("椅坐腘绳肌");
  });
  it("中途挪椅即停，不能靠后续坐稳和旧点读继续", () => {
    const v = at(2);
    enterAndReturn(v, 2, "左");
    enterAndReturn(v, 2, "右");
    for (const mark of cases[2].link.slice(0, 3)) witness(v, mark);
    expect(v({ type: "椅子移动" }).status).toBe("支撑失效");
    for (const mark of cases[2].link.slice(3)) expect(witness(v, mark).status).toBe("支撑失效");
    expect(tap(v).text).not.toMatch(/搭腿|伸腿|落座/);
  });
  it("漏通道、绕行、椅前回稳、落座或坐稳任一事实，都不出现搭腿动作", () => {
    for (const missing of cases[2].link) {
      const v = at(2);
      enterAndReturn(v, 2, "左");
      enterAndReturn(v, 2, "右");
      for (const mark of cases[2].link) if (mark !== missing) witness(v, mark);
      expect(show(v)).toMatchObject({ status: "衔接", item: "站姿髋屈肌" });
      expect(tap(v).text).not.toMatch(/脚踝搭|拉右臀/);
      if (missing === "坐稳") expect(show(v).text).toMatch(/暂不搭腿/);
      const leave = v({ type: "提前退出" });
      expect(leave.text).toContain("不必继续换位");
      expect(leave.text).not.toMatch(/站起|再坐下|绕到|搭腿/);
    }
  });
});

describe("点读、忙手和退出互斥。停止不等待语音回调", () => {
  it.each(["失去焦点", "后台", "回位未核", "离手", "停止点读", "提前退出", "失稳", "椅子移动", "支撑失效", "不适", "紧急", "撤销"] as const)(
    "%s 能取消未播和正在读的同一请求，迟到的播前、读完、观察和旧页点读全部无效", type => {
      for (const started of [false, true]) {
        const v = at(3), old = tap(v);
        if (started) expect(v(callback(old)).line).toContain("右臀");
        const result = v({ type });
        expect(result).toMatchObject({ request: null, cancelled: old.request, line: null });
        if (type === "后台") expect(result.text).toBe("引导已暂停。");
        v({ type: "返回" });
        const current = show(v);
        expect(v(callback(old))).toEqual(current);
        expect(v({ type: "读完", request: old.request! })).toEqual(current);
        expect(v({ type: "观察", mark: "该侧已进入", side: "右", page: old.page })).toEqual(current);
        expect(v({ type: "点读", page: old.page, ...safe })).toEqual(current);
        if (type === "停止点读" || type === "离手") {
          expect(tap(v).request).not.toBeNull();
        } else {
          expect(tap(v).request).toBeNull();
          expect(current.accessible).not.toMatch(/脚踝搭|换到另一侧|坐稳收尾/);
        }
      }
    });
  it.each(["静音", "音量为零", "无引擎", "读屏"] as const)("%s 不再外放，恢复后只能重新点读", mode => {
    const v = at(1), old = tap(v);
    expect(v({ type: "改用", mode })).toMatchObject({ cancelled: old.request, request: null, line: null });
    expect(tap(v).request).toBeNull();
    expect(v({ type: "改用", mode: "正常" }).line).toBeNull();
    expect(v(callback(old)).line).toBeNull();
    const fresh = tap(v);
    expect(v(callback(fresh)).line).toContain("双手扶墙");
  });
  it("当前页发现支撑失效立即停止，即使该页本来就不能点读", () => {
    for (const phase of ["回位", "衔接"]) {
      const v = at(2);
      if (phase === "回位") witness(v, "该侧已进入", "左");
      else {
        enterAndReturn(v, 2, "左");
        enterAndReturn(v, 2, "右");
      }
      const result = v({ type: "点读", page: show(v).page, support: false, handsFree: true });
      expect(result).toMatchObject({ status: "支撑失效", line: null, request: null, item: null });
      expect(result.accessible).not.toMatch(/分腿|收脚|绕椅|落座/);
    }
  });
  it("播前须重新核对当下的支撑和空手，重复点读只保留新请求，上一侧读完不抢下一侧", () => {
    for (const field of ["handsFree", "support"]) for (const value of [false, undefined]) {
      const v = at(0);
      const original = tap(v), again = tap(v);
      expect(again.cancelled).toBe(original.request);
      expect(v(callback(original)).line).toBeNull();
      expect(v({ type: "读完", request: original.request! }).request).toBe(again.request);
      const refused = v({ ...callback(again), [field]: value });
      expect(refused).toMatchObject({ line: null, request: null, cancelled: again.request });
      if (field === "support") expect(refused.accessible).not.toContain("脚踝");
      expect(v(callback(again)).line).toBeNull();
      const first = at(0);
      expect(first({ type: "点读", page: show(first).page, ...safe, [field]: value }).request).toBeNull();
    }
    const v = at(3), left = tap(v);
    expect(witness(v, "该侧已进入", "左").cancelled).toBe(left.request);
    for (const mark of cases[3].release) witness(v, mark, "左");
    const right = tap(v);
    expect(v(callback(left)).line).toBeNull();
    expect(v({ type: "读完", request: left.request! }).request).toBe(right.request);
    expect(v(callback(right)).line).toContain("右臀");
  });
  it.each(cases)("$item 在动作中提前结束仍有原姿势的退路，支撑失效即撤下动作，紧急最先", c => {
    const v = at(cases.indexOf(c), "读屏");
    witness(v, "该侧已进入", "左");
    const exit = v({ type: "提前退出" });
    expect(exit).toMatchObject({ status: "提前退出", line: null, item: null });
    expect(exit.accessible).toContain("不用碰手机");
    expect(exit.text).not.toMatch(/换边|再站起来|完成|补做|请点击/);
    if (c.item === "椅坐四字") expect(exit.text).toMatch(/坐直.*解除交叠.*双脚落地.*坐稳/);
    if (c.item === "椅坐腘绳肌") expect(exit.text).toMatch(/坐直.*收回脚.*双脚着地.*坐稳/);
    for (const mark of c.release) expect(witness(v, mark, "左").status).toBe("提前退出");
    expect(v({ type: "支撑失效" }).text).not.toMatch(/松开|收脚|收回|坐直|解除交叠/);
    expect(v({ type: "撤销" }).status).toBe("支撑失效");
    expect(v({ type: "不适" }).text).toContain("停下");
    expect(v({ type: "紧急" }).text).toContain("先呼救");
    expect(v({ type: "回位未核" }).status).toBe("紧急");
  });
});
