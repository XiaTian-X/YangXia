// 只供隔离审阅。五项均引用原恢复说明，活动剂量、正式转位、授课及媒体不在此定义。
// 在本文件所在工作树运行 node scripts/test/elective-voice-reading.ts 可查看全部静态对照。
import { isDeepStrictEqual } from "node:util";
import { fixtureReadProduct, fixtureRules } from "../../packages/course-core/test/helpers.ts";
import { references, sameExample } from "./elective-voice-cases.ts";
import type { GuideSequence } from "../../packages/course-core/src/day.ts";

type Name = typeof references[number]["name"];
export type Side = "左" | "右";
interface Card {
  support: string;
  sides: Record<Side, string>;
  enter: string;
  exit: string;
  returned: string;
}

// 逐侧分别校对。不得通过数字序号、动画朝向、替换单个汉字或把抱住的腿当作拉伸侧生成提示。
export const cards: Record<Name, Card> = {
  "股四头肌": {
    support: "站立扶墙。单脚站不稳或够不到脚踝，就不开始。",
    sides: { 右: "右手抓右脚踝，拉的是右大腿前侧。", 左: "左手抓左脚踝，拉的是左大腿前侧。" },
    enter: "呼气，慢慢把脚跟拉向臀部。膝盖靠拢，收腹，骨盆稍向后倾。",
    exit: "吸气，慢慢松手放下脚。",
    returned: "先核对双脚是否都已站稳。",
  },
  "腘绳肌": {
    support: "坐地，背挺直。不能平稳坐下或起身，就不开始。",
    sides: { 右: "右腿伸直，左腿屈膝，拉的是右大腿后侧。", 左: "左腿伸直，右腿屈膝，拉的是左大腿后侧。" },
    enter: "呼气，从髋部慢慢前倾，不弯腰去够脚。",
    exit: "吸气，慢慢坐直。",
    returned: "先核对是否已经坐直、坐稳。",
  },
  "臀肌 · 仰卧 4 字": {
    support: "仰卧。不能舒服地抱住大腿或松开，就不开始。",
    sides: { 右: "右脚踝搭左膝，双手抱住左大腿后侧，拉的是右臀。", 左: "左脚踝搭右膝，双手抱住右大腿后侧，拉的是左臀。" },
    enter: "呼气，慢慢把抱住的大腿拉向胸口，不压膝。",
    exit: "吸气，慢慢松开。",
    returned: "先核对是否已经松开、稳住。",
  },
  "髋屈肌 · 跪姿弓步": {
    support: "单膝跪地，膝下垫好。换膝或起身缺少支撑，就不开始。跪着疼就停。",
    sides: { 右: "右膝在后跪地，拉的是右大腿根前侧。", 左: "左膝在后跪地，拉的是左大腿根前侧。" },
    enter: "呼气，收紧后侧臀部，慢慢把髋往前送。",
    exit: "吸气，髋慢慢退回来。",
    returned: "先核对是否回到稳定的原跪姿，再核对膝下支撑。",
  },
  "小腿 · 弓步压墙": {
    support: "双手扶墙。地面打滑或肩腕撑不住，就不开始。",
    sides: { 右: "右腿后撤伸直，拉的是右小腿肚。", 左: "左腿后撤伸直，拉的是左小腿肚。" },
    enter: "呼气，后脚跟贴地，身体慢慢前倾。",
    exit: "吸气，身体慢慢回正。",
    returned: "先核对身体是否已经回正、站稳。",
  },
};

// 原动作退出不证明已完成下一次转位。仅列核对点，不发出翻身、起立或换膝指令。
export const transfers = [
  ["扶墙站立", "坐地", "先确认双脚站稳。下地支撑、跪姿和侧坐能否稳住，都要单独核对。"],
  ["坐地", "仰卧", "先核对双腿在身前时，双臂能否承托到侧卧和中途退回。"],
  ["仰卧", "单膝跪地", "先退出拉伸，核对侧卧和手肘承托。坐稳后再核对手膝支撑、扶椅双膝跪稳和半跪。"],
  ["跪姿", "扶墙站立", "髋退回不等于已经站稳。先核对半跪回站时的固定支撑和移向墙边前能否双脚站稳。"],
] as const;

const before = "先看完整做法和退出办法。椅子必须稳固，求助工具在地面也要够得着。要熟悉换膝和四次转位，能独立退回。扶墙、单脚支撑、上下地面、仰卧或跪姿有一处拿不准，就不开始。不用试做来确认。";
const preparation = "午餐后散步照旧。这次单独准备，先看轻松走动的说明。还没准备好、身体不舒服或支撑不稳，就到这里。";
export const holding = "自然呼吸，不弹震，不憋气。有拉扯感但不疼。感到不适就停下。";
const stop = "停止这次练习。遇到急症先呼救，不等保存或同步。";
const noSupport = "支撑不稳或不确定，先停下，不强行起身。需要帮助就求助。";
const end = "引导已结束。先扶稳，确认双脚站稳，呼吸自然，看看有没有不舒服。安全后再核对实际做了哪些，不用补做。";

type ReturnState = "已回位" | "未回位" | "待核";
export type View =
  | { phase: "练前" } | { phase: "单独准备" } | { phase: "结束" }
  | { phase: "中途退出"; from: "仰卧" | "跪姿" | "站立" | "坐地" }
  | { phase: "保持"; move: Name; side?: Side; inPosition?: boolean }
  | { phase: "转位"; transfer: typeof transfers[number]; back: ReturnState }
  | { phase: "辨认" | "进入" | "退出" | "换侧"; move: Name; side?: Side; back?: ReturnState };

export type Access = "正常" | "静音" | "读屏" | "无引擎" | "音量为零";
export type Event = "查看" | "点读" | "读屏聚焦" | "读完" | "计时到点" | "转到后台" | "失去焦点" | "停止朗读" | "失去支撑" | "撤销" | "停练";

// 仅比较“这一页现在可以呈现哪句话”。回位和支撑只能来自外部核对，任何声音事件均无权更新。
function pageText(page: View, support: boolean | undefined) {
  if (page.phase === "结束") return end;
  if (page.phase === "练前") return before;
  if (page.phase === "单独准备") return preparation;
  if (support !== true) return noSupport;
  if (page.phase === "中途退出") return "这次可以到这里。先稳住身体，需要帮助就求助，不用补做。";
  if (page.phase === "转位") {
    const [from, to, check] = page.transfer;
    if (page.back !== "已回位") return "上一项尚未确认回位，先不换姿势。";
    return from + "到" + to + "。" + check + "转位方法未核定，先不继续。";
  }
  const card = cards[page.move];
  if (page.phase === "退出" || (page.phase === "换侧" && page.back === "未回位")) {
    return card.exit + card.returned;
  }
  if (page.phase === "换侧") {
    if (page.back !== "已回位") return "回位还未确认，先不换侧。";
    return "先核对刚才实际拉伸的一侧。也可以结束本次，不必补做另一侧。";
  }
  if (!page.side) return "先核对实际拉伸的是哪一侧。";
  if (page.phase === "保持") return page.inPosition === true ? holding : "还没确认到位，不开始保持，不用赶。";
  const sentence = card.support + card.sides[page.side];
  return page.phase === "辨认" ? sentence : sentence + card.enter;
}

// 原文比对仅用于分辨课后与恢复语境，不能从语音令牌数、课后秒数或午间散步推断新课规则。
const original = fixtureRules().readiness!.byProduct["18-39岁-居家版"].stretches!.rest;
export function wordingMatches(rest: GuideSequence) {
  if (!isDeepStrictEqual(rest, original)) return false;
  return references.every(ref => {
    if (!sameExample(rest.steps, ref) || cards[ref.name].exit.replace("慢慢", "").slice(0, -1) !== ref.exit) return false;
    const [enter, hold, exit, ...extra] = rest.steps.find(s => s.name === ref.name)!.breathing!.split("→").map(x => x.trim());
    return enter.startsWith("呼气，") && hold?.startsWith("停住") && hold.includes("呼吸") && exit === ref.exit && !extra.length;
  });
}

// 只用已有规则的保守结论。保护原句来自成品第七章，不从动作的呼吸时间推算。
const rise = "先侧身坐起来，停两三口气再站起来";
const product = "18-39岁-居家版";
const originalBook = fixtureReadProduct(product);
const riseRows = (text: string | null) => text?.split(/\r?\n/).filter(row => row.includes(rise));
export interface ReviewBasis {
  // 原四次转位与椅坐、站姿资料不能互相套用。省略时沿用原五项对照。
  route?: "原表" | "免下地" | "站三项后椅坐" | "扶墙两项相邻";
  book: string | null;
  protectRise?: boolean;
  // 仅表示这次合成例已核对支撑和独立退出条件，不能据此开课。
  routeChecked?: boolean;
}

// 提醒为本机单独可查的文字，读屏可主动聚焦。不得将适用条件、疾病、原始问答送至点读。
function riseReminder(view: View) {
  if (view.phase === "练前") return "起身保护原文　" + rise + "。若不能稳定坐起和停留，整节不开始。";
  if (view.phase === "转位" && view.back === "已回位") {
    if (view.transfer[0] === "仰卧") return "先侧身坐起来，停两三口气。头晕或不稳就停，不勉强起身。";
    if (view.transfer[0] === "跪姿") return "回站前核对原起身保护。头晕或不稳就停，不勉强起身。";
  }
  // 一侧的松开与另一侧的辨认均不要求起身。只有明确要离开该姿势才提示。
  if (view.phase === "中途退出" && view.from === "仰卧") return rise + "。头晕或不稳就停，不勉强起身。";
  if (view.phase === "中途退出" && view.from === "跪姿") return "退出前核对原起身保护。不稳就停，不勉强起身。";
  return null;
}

export function reviewVisit(source: GuideSequence, access: Access, basis: ReviewBasis) {
  const ref = riseRows(originalBook);
  const matches = wordingMatches(source) && ref?.length === 1 && isDeepStrictEqual(riseRows(basis.book), ref);
  const ground = basis.route === undefined || basis.route === "原表";
  const needsRise = ground && basis.protectRise !== false;
  const canReview = ground && matches && basis.routeChecked === true;
  let closed: "停练" | "失去支撑" | "撤销" | undefined;
  let active: { page: View; text: string; label: string; supported: boolean } | undefined;
  let armed = false;
  let background = false;
  // 每次人工选择的页面有独立对象。读完、到点、恢复焦点和读屏聚焦均不换页。
  return (page: View, event: Event, support?: boolean) => {
    if (event === "转到后台") background = true;
    if (event === "查看") background = false;
    if (event === "停练") closed = "停练";
    if ((event === "撤销" || event === "失去支撑") && !closed) closed = event;
    // 显式更新只适用于这一页。稳定后迟到的旧页点读也不能中止当前页或重开旧句。
    if (!closed && active?.page === page && active.supported && support === false) closed = "失去支撑";
    if (event === "查看" && !closed && canReview) {
      // 不让读屏先念出“换侧”再说其实不能换。状态变化时不自动点读。
      const phase = page.phase === "换侧" ? (page.back === "已回位" ? "核对本侧" : "核对回位")
        : page.phase === "转位" ? "转位条件" : page.phase;
      const label = "move" in page ? [page.move, page.side ? page.side + "侧" : "侧别待核", phase].join("，") : phase;
      const needsSupport = "move" in page || page.phase === "转位" || page.phase === "中途退出";
      const supported = needsSupport && support === true;
      armed = !needsSupport || supported;
      active = { page, text: pageText(page, support), label: armed ? label : "", supported };
    }
    if (closed || event === "转到后台" || event === "失去焦点" || (event === "停止朗读" && page === active?.page)) armed = false;
    if (closed) active = undefined;
    const text = closed === "停练" ? stop : closed === "失去支撑" ? noSupport
      : closed === "撤销" ? "原安排已失效，不能继续。"
      : !ground ? "另一套姿势需要单独核对支撑和退出，原稿停用。"
      : !matches ? "原文无法核对，先不开始。"
      : !canReview ? "无法核对转位和独立退出办法，整节不开始。需要帮助就求助。"
      : active?.text ?? "请先查看说明。";
    const privateNote = !closed && matches && needsRise && !background
      ? !canReview ? "不能确认能稳定坐起和停留，整节不开始。"
        : active?.label ? riseReminder(active.page) : null
      : null;
    const line = armed && !privateNote && active?.page === page && access === "正常" && event === "点读" ? text : null;
    const accessible = active?.label ? active.label + "。" + text : text;
    // 事件只读。静音只影响应用的点读候选，始终保留读屏文本及独立操作。
    const controls = [closed || active?.page.phase === "结束" ? "返回" : "结束本次", "报告不适", "查看安全须知"];
    return { text, line, accessible, controls, privateNote };
  };
}

// 输出可复查的文字对照。只用本仓脱敏原件，不读研究目录或用户资料。
export function* comparison() {
  const visit = reviewVisit(original, "正常", { book: originalBook, routeChecked: true, protectRise: false });
  const show = (page: View) => visit(page, "查看", true).text;
  if (!wordingMatches(original)) throw Error("请先核对原文。");
  yield "下肢五项历史对照，仅供核对，不是全身拉伸选修。未经专业审核，不是医学建议，不能替代医生的判断。";
  yield "左右是辨认示例，列序不指定先练哪侧。仰卧四字保留原示范和对调例。";
  yield "练前　" + show({ phase: "练前" });
  yield "单独准备　" + show({ phase: "单独准备" });
  yield "换侧　" + show({ phase: "换侧", move: "股四头肌", back: "已回位" });
  for (const [move, card] of Object.entries(cards) as [Name, Card][]) {
    yield "\n" + move + "　" + card.support;
    for (const side of ["右", "左"] as const) {
      yield side + "侧　" + card.sides[side];
    }
    yield "进入　" + card.enter;
    yield "到位后保持　" + show({ phase: "保持", move, side: "右", inPosition: true });
    yield "正常退出　" + show({ phase: "退出", move });
  }
  yield "\n转位检查，仅列限制";
  for (const transfer of transfers) yield show({ phase: "转位", transfer, back: "已回位" });
  yield "\n独立保护文字，仅供核对，不能连续朗读";
  const guarded = reviewVisit(original, "静音", { book: originalBook, routeChecked: true });
  const pages: View[] = [{ phase: "练前" }, ...transfers.slice(2).map(transfer =>
    ({ phase: "转位", transfer, back: "已回位" } as const)), { phase: "中途退出", from: "仰卧" }];
  for (const page of pages) {
    const label = page.phase === "转位" ? page.transfer[0] + "后" : page.phase;
    yield label + "　" + guarded(page, "查看", true).privateNote;
  }
  yield "\n常规结束　" + show({ phase: "结束" });
  yield "支撑不明　" + noSupport;
  yield "不适中止　" + stop;
}

if (import.meta.main) console.log([...comparison()].join("\n"));
