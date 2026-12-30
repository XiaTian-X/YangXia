import { describe, expect, it } from "vitest";
import { validateDayEvent } from "../../packages/course-core/src/day.ts";
import { cards, reviewVisit, route, type Side } from "./friday-voice.ts";

// 核对材料另列，避免由同一张卡同时生成输入和期望。
const exits = [
  ["扶墙手保持支撑", "松开脚踝", "放脚", "双脚站稳"],
  ["身体回正", "收回后脚", "双脚站稳"],
  ["回到前后站姿", "扶稳收脚", "双脚站稳"],
  ["搭起腿踝附近", "搭起腿膝附近", "未压膝", "坐直", "解除搭腿", "双脚放平", "坐稳"],
  ["坐直", "收回伸出的脚", "双脚落地", "坐稳"],
];
const changes = [
  ["双手扶墙"],
  ["独立站稳", "离墙", "椅背后站稳", "扶稳椅背"],
  ["通道可用且椅子未移动", "独立站稳", "松开椅背", "绕至椅前", "小步转向", "椅座在腿后", "双脚站稳", "控制落座", "双脚放平", "坐稳"],
  ["椅子未移动", "椅面靠前坐稳"],
];
const final = ["坐直", "已收脚", "双脚放平", "坐稳", "自然呼吸", "已核不适"];
const access = { handsFree: true, still: true, support: "已核" } as const;
const request = { type: "点读", access } as const;
function pair(index: number, leftFirst = true) {
  const sides: Side[] = leftFirst ? ["左", "右"] : ["右", "左"];
  return { type: "两侧核对", sides: sides.map(side => ({ side, marks: exits[index] })) } as const;
}
function visit(index = 0, mode: Parameters<typeof reviewVisit>[1] = "同文对照") {
  const v = reviewVisit(route, mode);
  const act = (event: Parameters<typeof v.send>[1]) => v.send(v.view().key, event);
  act({ type: "准备已核" });
  for (let i = 0; i < index; ++i) {
    act(pair(i));
    act({ type: "转位核对", marks: changes[i] });
  }
  return { ...v, act };
}
const omit = (a: string[], i: number) => a.filter((_, j) => i !== j);

describe("周五三站两坐 · 仅审阅，录音、读屏和计时都不能推动动作", () => {
  it("旧手位、地面、普通整理及未知稿本均不产生点读对照", () => {
    for (const id of ["wall-first-seated-v1", "rest", "full-stretch", "A", "", "其他"]) {
      const v = reviewVisit(id, "同文对照");
      v.send(v.view().key, { type: "准备已核" });
      expect(v.send(v.view().key, request)).toMatchObject({ page: "仅说明", item: null, request: null, comparison: null });
    }
  });

  it("各项同页展示双侧、支撑和退出，顺序与手位不能取自旧文稿", () => {
    const assertions = [
      /右手握右踝，左手扶墙.*左手握左踝，右手扶墙.*扶墙手保持支撑.*松开脚踝.*站稳后才换扶墙手/,
      /双手扶墙.*右脚在后.*左脚在后.*脚跟贴地.*身体回正.*收回后脚.*站稳/,
      /一手扶稳椅背.*一手扶髋.*右脚在后.*左脚在后.*扶稳再收脚.*不松手、不绕椅/,
      /右踝搭左大腿，拉右臀.*左踝搭右大腿，拉左臀.*踝附近.*膝附近.*不压膝.*先坐直.*解开搭腿.*放平.*坐稳/,
      /伸右腿认右.*伸左腿认左.*屈腿侧大腿.*椅面靠前坐稳.*不压伸直膝.*坐直.*收回伸出的脚.*双脚落地、坐稳/,
    ];
    for (const [i, re] of assertions.entries()) {
      const v = visit(i);
      const screen = v.view();
      expect(screen.text).toMatch(re);
      expect(screen.hint).toMatch(/听完或停止点读再做.*不用碰手机/);
      expect(visit(i, "静音").view().hint).not.toContain("点读");
      expect(screen.text).toContain("急症先呼救");
      expect(screen.text).not.toMatch(/仰卧|下跪|起立|倒计时|第.次|全部完成/);
      const token = v.act(request).request!;
      const play = { type: "播前", token, access } as const;
      expect(v.act(play).comparison).toBe(screen.text);
      expect(v.act(play).comparison).toBeNull();
      v.act({ type: "读完", token });
      v.act({ type: "读屏聚焦" });
      expect(v.act({ type: "到点" })).toMatchObject({
        text: screen.text, accessible: screen.text, page: "辨侧", known: screen.known, item: screen.item,
      });
      for (const mode of ["静音", "无中文引擎", "读屏", "无法取消"] as const)
        expect(visit(i, mode).act(request)).toMatchObject({ request: null, comparison: null, text: screen.text, accessible: screen.text });
    }
  });

  it("全部 32 种起始侧组合每项只核一次，最后一侧回位后仍要核实收尾", () => {
    for (let mask = 0; mask < 32; mask++) {
      const v = visit(0, "静音");
      for (let i = 0; i < 5; ++i) {
        const old = v.view();
        expect(old.item).toBe(cards[i].name);
        const both = pair(i, Boolean(mask & (1 << i)));
        const done = v.act(both);
        expect(done.known.slice(-2).map(row => row.side)).toEqual(both.sides.map(row => row.side));
        expect(v.send(old.key, both).known).toEqual(done.known);
        if (i < 4) {
          expect(done.page).toBe("换项");
          expect(v.act(request).request).toBeNull();
          v.act({ type: "转位核对", marks: changes[i] });
        }
      }
      expect(v.view().text).toMatch(/坐直.*已收回.*坐稳.*无需起立/);
      expect(v.view().known).toHaveLength(10);
      const result = v.act({ type: "收尾核对", marks: final });
      expect(result.page).toBe("待本人核对");
      expect(validateDayEvent(result)).not.toEqual([]);
    }
  });

  it("两侧任一处少一个回位事实、不按顺序或重复同侧，均不能推到下一项", () => {
    for (const [i, marks] of exits.entries()) {
      const [left, right] = pair(i).sides;
      for (const side of [left, right]) {
        const other = side === left ? right : left;
        expect(visit(i).act({ type: "两侧核对", sides: [] }).page).toBe("待核");
        expect(visit(i).act({ type: "两侧核对", sides: [side] }).page).toBe("部分");
        const bad = [marks.toReversed(), ...marks.map((_, n) => omit(marks, n))];
        for (const wrong of bad) {
          const r = visit(i).act({ type: "两侧核对", sides: [other, { ...side, marks: wrong }] });
          expect(r.page).toBe("待核");
          expect(r.known.slice(i * 2).map(s => s.side)).toEqual([other.side]);
        }
        expect(visit(i).act({ type: "两侧核对", sides: [side, side] }).page).toBe("待核");
      }
    }
  });

  it("四次衔接分别核，椅背、绕行、椅前定位、落座任一步中止不进入第四项", () => {
    for (const [i, marks] of changes.entries()) {
      for (let n = 0; n < marks.length; n++) {
        const v = visit(i);
        v.act(pair(i));
        const bad = v.act({ type: "转位核对", marks: omit(marks, n) });
        expect(bad).toMatchObject({ page: "待核", item: cards[i].name, comparison: null });
        expect(v.act(request).request).toBeNull();
        const early = visit(i);
        early.act(pair(i));
        const known = marks.slice(0, n);
        const r = early.act({ type: "转位核对", stopped: true, marks: known });
        expect(r).toMatchObject({ page: "部分", transferMarks: known, item: cards[i].name });
        expect(r.known).toHaveLength((i + 1) * 2);
      }
    }
    const v = visit(2);
    expect(v.act(pair(2)).text).toMatch(/不松手.*不绕椅.*椅子不动.*椅前.*椅座.*双脚站稳.*落座.*坐稳/);
    expect(v.act({ type: "转位核对", marks: changes[2].toReversed() }).page).toBe("待核");
    for (let i = 0; i < final.length; i++) {
      const end = visit(4);
      end.act(pair(4));
      expect(end.act({ type: "收尾核对", marks: omit(final, i) }).page).toBe("待核");
    }
  });

  it("点读时和播前都要能确认支撑、静止、手空，过期请求不能串页或在别人的页面起音", () => {
    for (const unavailable of [{ ...access, still: false }, { ...access, handsFree: false },
      { ...access, support: "未知" as const }, { ...access, support: "失效" as const }]) {
      expect(visit().act({ type: "点读", access: unavailable }).request).toBeNull();
      const v = visit();
      const token = v.act(request).request!;
      expect(v.act({ type: "播前", access: unavailable, token })).toMatchObject({ comparison: null, cancelled: token });
      expect(v.act({ type: "播前", access, token }).comparison).toBeNull();
      if (unavailable.support === "失效") expect(v.view().text).not.toMatch(/握踝|换边|进入/);
    }
    const v = visit();
    const old = v.act(request);
    const current = v.act(request);
    const callback = { type: "播前", token: old.request!, access } as const;
    expect(v.send(old.key, callback)).toMatchObject({ request: current.request, comparison: null });
    const other = visit();
    expect(other.send(old.key, request).request).toBeNull();
    expect(other.act(callback).comparison).toBeNull();
    expect(v.act(pair(0)).cancelled).toBe(current.request);
    expect(v.send(old.key, callback).comparison).toBeNull();
  });

  it("点停、切静音、拒播或中断均不补响，退出仍保留当前退路", () => {
    for (const type of ["停止点读", "锁屏", "失焦", "退出", "拒播", "模式"] as const) {
      const v = visit(3);
      const r = v.act(request);
      const old = { type: "播前", access, token: r.request! } as const;
      if (type !== "拒播") expect(v.act(old).comparison).toBe(r.text);
      const state = type === "模式" ? v.act({ type, mode: "静音" }) :
        type === "拒播" ? v.act({ type, token: r.request! }) : v.act({ type });
      expect(state.request).toBeNull();
      expect(state.text).toContain("解开搭腿");
      expect(v.send(r.key, old).comparison).toBeNull();
      if (type === "停止点读" || type === "拒播") expect(v.act(request).request).not.toBeNull();
      else expect(v.act(request).request).toBeNull();
    }
  });

  it("无法回位立即撤句。未知只保留本项退路，二者均不提示换支撑、落座或搭腿", () => {
    for (let i = 0; i < 5; i++) {
      const v = visit(i);
      const r = v.act(request);
      expect(v.act({ type: "播前", token: r.request!, access }).comparison).toBe(r.text);
      expect(v.halt("无法回位")).toBe(r.request);
      expect(v.view()).toMatchObject({ page: "无法回位", request: null, hint: null, transition: null, item: cards[i].name });
      expect(v.view().accessible).not.toMatch(/换扶墙手|去椅背|落座|搭腿|坐下|下一项/);
      v.send(r.key, { type: "读完", token: r.request! });
      expect(v.act(pair(i)).page).toBe("无法回位");
      const missing = visit(i);
      const started = missing.act(request);
      const incomplete = { side: "右" as const, marks: exits[i].slice(0, -1) };
      const pending = missing.act({ type: "两侧核对", sides: [incomplete] });
      expect(pending).toMatchObject({ cancelled: started.request, page: "待核", transition: null });
      expect(pending.text).not.toContain(cards[i].next);
      expect(missing.send(started.key, { type: "播前", access, token: started.request! }).comparison).toBeNull();
    }
    const turn = visit(2);
    turn.act(pair(2));
    turn.halt("无法回位");
    expect(turn.view()).toMatchObject({ page: "无法回位", transition: null, item: cards[2].name });
    expect(turn.act({ type: "转位核对", marks: changes[2] }).page).toBe("无法回位");
  });

  it("点读已显示时失焦，旧播前和结束回调交错，紧急求助始终优先", () => {
    const v = visit(3);
    const r = v.act(request);
    const start = { type: "播前", access, token: r.request! } as const;
    expect(v.act(start).comparison).toBe(r.text);
    expect(v.act({ type: "失焦" })).toMatchObject({ cancelled: r.request, page: "中断", transition: null });
    v.halt("紧急");
    for (const cb of [start, { type: "读完", token: r.request! }, { type: "拒播", token: r.request! }] as const) {
      expect(v.send(r.key, cb)).toMatchObject({ comparison: null, page: "紧急", request: null, transition: null });
      expect(v.act(cb).accessible).toContain("120");
    }
    v.halt("无法回位");
    expect(v.view().page).toBe("紧急");
  });

  it("急症、不适和支撑失效优先，撤销不恢复，不能再发下一项提示", () => {
    const v = visit(2);
    const old = v.act(request);
    expect(v.halt("撤销")).toBe(old.request);
    expect(v.send(old.key, { type: "播前", token: old.request!, access }).comparison).toBeNull();
    expect(v.view().page).toBe("撤销");
    v.halt("支撑失效");
    expect(v.view().text).toContain("不勉强松手");
    v.halt("不适");
    v.halt("紧急");
    v.halt("结束");
    expect(v.view().page).toBe("紧急");
    expect(v.view().accessible).toMatch(/立即停止.*120/);
    expect(v.view().text).not.toMatch(/双脚站稳|下一项|搭腿/);
    expect(v.act(pair(2)).known).toEqual(old.known);
  });
});
