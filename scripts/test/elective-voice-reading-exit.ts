// 静态演练，输入都是假设场景。“离手”等来自测试脚本，不要求练习中按键，也不模拟人体检测。
// 没有播放器、计时器、排课、完成或保存接口。保留原稿的原件核对与起身保护。
import { explainSeconds, EXPLAIN_MARGIN } from "../../packages/course-core/src/explain.ts";
import type { GuideSequence } from "../../packages/course-core/src/day.ts";
import { FIX, fixtureReadProduct, fixtureRules, readJson } from "../../packages/course-core/test/helpers.ts";
import { cards, holding, reviewVisit, transfers, type Access, type ReviewBasis, type Side, type View } from "./elective-voice-reading.ts";

type Move = keyof typeof cards;
const names = Object.keys(cards) as Move[];
const product = "18-39岁-居家版";
const rest = fixtureRules().readiness!.byProduct[product].stretches!.rest;
const book = fixtureReadProduct(product);

// 各项的主要姿势，不把换侧、换脚、手离开支撑或前倾后回正当作又一次上下地面。
const original = ["站", "地坐", "仰卧", "单膝跪地", "站"] as const;
const comparison = ["站", "椅坐", "椅坐", "站", "站"] as const;
export function postureChanges(route: NonNullable<ReviewBasis["route"]>) {
  const poses = route === "原表" ? original : route === "免下地" ? comparison
    : (route === "扶墙两项相邻" ? wallOrder : seatedOrder).map(key => seatedCards[key].pose);
  const floor = (pose: string) => ["地坐", "仰卧", "单膝跪地"].includes(pose);
  const changes: string[] = [];
  let down = 0, up = 0;
  poses.forEach((to, i) => {
    if (!i || to === poses[i - 1]) return;
    const from = poses[i - 1];
    if (!floor(from) && floor(to)) down++;
    if (floor(from) && !floor(to)) up++;
    changes.push(from + "到" + to);
  });
  return { changes, down, up };
}

const busy = "扶稳或双手正忙时不用碰手机。随时可以结束，稳住后再核对。";
const warning = "不适或支撑不稳就停下，急症先呼救，不等手机。";
const pause = "引导已中断，不用赶进度。";
const returnCheck = "回位还没核清，先不换侧或换姿势。";
const settled = "稳住后再核对实际拉伸侧。只记实际做过的部分。";
const safety = "停下，不勉强换姿势或起身。需要帮助就求助。";
const emergency = "立即停止。急症先呼救，不等手机、回位或保存。";
const release = (move: Move) => "正常退出时，" + cards[move].exit + cards[move].returned;
const sites = { "股四头肌": "站立", "腘绳肌": "坐地", "臀肌 · 仰卧 4 字": "仰卧",
  "髋屈肌 · 跪姿弓步": "跪姿", "小腿 · 弓步压墙": "站立" } as const satisfies Record<Move, string>;

function preview(move: Move, sides: readonly Side[]) {
  const c = cards[move];
  const examples = sides.map(side => (sides.length === 1 ? "" : side + "侧示例，") + c.sides[side]);
  return [move + "。", c.support, ...examples, c.enter, holding, release(move)].join("");
}

// 仅在实际能安全操作时按需回看。本项简读沿用原来的支撑、逐项退出和回稳句。
// 前三种单侧关系不能互套，仰卧四字保留两个独立方向。省去连续带做，不删保护。
const targets: Record<Move, string> = {
  "股四头肌": "手抓同侧脚踝，拉这一侧大腿前面。",
  "腘绳肌": "哪条腿伸直，拉的就是那条腿的大腿后侧。",
  "臀肌 · 仰卧 4 字": "不压膝。" + cards["臀肌 · 仰卧 4 字"].sides.右 + cards["臀肌 · 仰卧 4 字"].sides.左,
  "髋屈肌 · 跪姿弓步": "哪边膝盖在后，拉的就是哪边大腿根前侧。",
  "小腿 · 弓步压墙": "后脚跟贴地，拉的是后腿小腿肚。",
};
export function shortReview(move: Move) {
  return cards[move].support + targets[move] + "自然呼吸，不弹震，不憋气。" + warning + release(move);
}

export type ExitEvent = "查看" | "点读" | "离手" | "读完" | "计时到点" | "读屏聚焦" | "失去焦点" |
  "退到后台" | "回到前台" | "提前结束本次" | "普通结束" | "回位未核" | "回稳且手脚可用" |
  "失稳" | "支撑失效" | "不适" | "紧急" | "撤销" | "点读本项";

export function exitStudy(source: GuideSequence, basis: ReviewBasis, access: Access, move: Move, side: Side, supported?: boolean) {
  const show = reviewVisit(source, access, basis);
  const check = show({ phase: "练前" }, "查看");
  const page: View = { phase: "辨认", move, side };
  const opening = show(page, "查看", supported);
  // 原文不齐或路径、侧别不明，一律不由短句兜底带练。
  const verified = supported === true && opening.text === cards[move].support + cards[move].sides[side];
  const leaving = show({ phase: "中途退出", from: sites[move] }, "查看", supported);
  const exitCard = [warning, release(move), busy].join("");
  const lesson = verified ? warning + preview(move, [side]) + busy : opening.text;
  return studyCard(access, {
    verified, lesson, exitCard, prompt: shortReview(move), previewNote: verified ? check.privateNote : opening.privateNote,
    exitNote: leaving.privateNote, endingText: "这次到这里。先核对有没有不舒服。" + settled,
  });
}

interface Script {
  verified: boolean;
  lesson: string;
  exitCard: string;
  prompt: string;
  previewNote: string | null;
  exitNote: string | null;
  endingText: string;
}

function studyCard(access: Access, script: Script) {
  const { verified, lesson, exitCard } = script;
  let status: "仅核对" | "预读" | "离手" | "待回稳" | "已回稳" | "本次结束" = verified ? "预读" : "仅核对";
  let terminal: "紧急" | "不适" | "支撑失效" | "失稳" | "撤销" | undefined;
  let hidden = false, interrupted = false, ending = false;

  // safeToUse 仅指这一次点读时确实稳定且手脚可用。不能从页面打开、倒计时或读完推定。
  return (event: ExitEvent, safeToUse?: boolean) => {
    if (event === "紧急" || (event === "不适" && terminal !== "紧急")) terminal = event;
    if (!terminal && (event === "失稳" || event === "支撑失效" || event === "撤销")) terminal = event;
    if (event === "退到后台") hidden = true;
    if (event === "回到前台") hidden = false;
    if (terminal) {
      const text = terminal === "紧急" ? emergency : terminal === "撤销" ? "原安排已失效，不能继续。先稳住，需要帮助就求助。" : safety;
      return { status: terminal, text, accessible: text, line: null, privateNote: null };
    }
    if (hidden || event === "失去焦点") interrupted = true;
    if (!hidden && verified && status !== "本次结束") {
      if (event === "离手" && status === "预读" && !interrupted) status = "离手";
      if (event === "提前结束本次" || event === "普通结束") {
        ending = true;
        if (status !== "已回稳") status = "待回稳";
      }
      if (event === "回位未核" || (interrupted && status === "离手")) status = "待回稳";
      if (event === "回稳且手脚可用" && (status === "待回稳" || status === "离手")) status = "已回稳";
      if (ending && status === "已回稳") status = "本次结束";
    }
    if (hidden) return { status, text: "引导已暂停。", accessible: "引导已暂停。", line: null, privateNote: null };

    const quick = event === "点读本项" && safeToUse === true && !interrupted &&
      (status === "预读" || status === "已回稳");
    const text = quick ? script.prompt : status === "本次结束" ? script.endingText
      : status === "已回稳" ? settled
      : status === "待回稳" || status === "离手" ? (interrupted ? pause : "") + exitCard + returnCheck
      : interrupted && verified ? pause + exitCard + returnCheck : lesson;
    // 回稳可能只是松开交叠腿，不代表已经起身。中途退出的保护必须保留。
    const privateNote = status === "仅核对" || status === "预读" ? script.previewNote
      : ending ? script.exitNote : null;
    const requested = quick || (event === "点读" && safeToUse === true && status === "预读" && !interrupted);
    const line = requested && access === "正常" ? text : null;
    return { status, text, accessible: text, line, privateNote };
  };
}

// 独立的站、站、站、坐、坐审阅稿。仅核辨认、退出和停止，不接受旧动作号和旧剂量。
// 各列对应单项资料，不能据此授权原课替换。详见交接中的逐项来源。
export const seatedOrder = ["站姿股四头肌", "站姿髋屈肌", "站姿小腿", "椅坐四字", "椅坐腘绳肌"] as const;
type SeatedItem = typeof seatedOrder[number];
// 只变前三项次序的对照，不作为新动作或可选项。
export const wallOrder = ["站姿股四头肌", "站姿小腿", "站姿髋屈肌", "椅坐四字", "椅坐腘绳肌"] as const;
const contacts: Record<SeatedItem, string> = {
  "站姿股四头肌": "单手扶墙", "站姿髋屈肌": "扶椅背", "站姿小腿": "双手扶墙", "椅坐四字": "椅面", "椅坐腘绳肌": "椅面",
};
export function compareSupports(wallFirst: boolean) {
  const order = wallFirst ? wallOrder : seatedOrder;
  const points = order.map(key => contacts[key]);
  const changes = (entries: string[]) => entries.filter((v, i) => i && entries[i - 1] !== v).length;
  const objectChanges = changes(points.map(p => p.includes("墙") ? "墙" : "椅"));
  const checks = wallFirst ? [
    "先松手放脚，双脚站稳，再核对能否从单手扶墙改为双手扶墙。",
    "小腿拉伸退出后，双脚站稳，再核对走到椅背、扶稳和重新摆脚的空间。",
    "退回原分腿站姿，收脚站稳。核对能否绕到椅子前面，回稳后再坐下。不拉着椅子移动。",
  ] : [
    "先松手放脚，双脚站稳，再核对到椅背前重新摆脚的空间。",
    "退回原分腿站姿，收脚站稳，再核对回墙边双手扶稳的条件。",
    "收回后脚，站稳。到椅子前面回稳后再坐下。",
  ];
  checks.push("坐直，解除搭腿，双脚落地。确认坐稳后再考虑伸腿。");
  return { points, objectChanges, supportChanges: changes(points), checks, publishable: false };
}

export const seatedCards = {
  "站姿股四头肌": {
    pose: "站", support: "单手扶墙，单脚站不稳或够不到脚踝，就不开始。",
    identify: "手抓同侧脚踝，拉的是这一侧大腿前面。",
    release: "慢慢松开放下脚，确认双脚站稳，再考虑换边。",
  },
  "站姿髋屈肌": {
    pose: "站", support: "一手扶稳椅背，另一手扶髋。分腿站不稳就不开始。",
    identify: "哪条腿在后，拉的就是那边髋部前面。",
    release: "慢慢回到起始分腿站姿，扶稳再收脚。没有站稳就不换脚。",
  },
  "站姿小腿": {
    pose: "站", support: "双手扶墙站稳，地面打滑或撑不住就不开始。",
    identify: "后脚跟贴地，拉的是后腿小腿肚。",
    release: "慢慢回正，收回后脚，双脚站稳。",
  },
  "椅坐四字": {
    pose: "椅坐", support: "椅子稳固、防滑、没有轮子。先坐稳，双脚着地。",
    identify: "右脚踝搭左大腿，拉右臀。左脚踝搭右大腿，拉左臀。不压膝。",
    release: "先坐直，慢慢解除交叠，双脚落地，确认坐稳。",
  },
  "椅坐腘绳肌": {
    pose: "椅坐", support: "坐稳，伸直腿的脚跟着地，另一脚踩稳。双手轻扶屈腿侧大腿，背挺直。",
    identify: "哪条腿向前伸直，拉的就是那条腿的大腿后侧。",
    release: "慢慢坐直，收回脚，双脚着地，确认坐稳。",
  },
} as const;

export interface SeatedReview {
  // 合成的整条路径条件，不收个人答案，不由朗读或原课判定推定。
  stableStanding?: boolean;
  stableSeat?: boolean;
  independentExit?: boolean;
  clearPassage?: boolean;
  figureFourApplicable?: boolean;
}

export const seatedEnd = "坐直，双脚放平，坐稳后这次就到这里。自然呼吸，先核对有没有不舒服，离椅另行考虑。";
const seatSafety = "自然呼吸，不弹震，不憋气。" + warning;
const seatPrompt = (item: SeatedItem) => {
  const c = seatedCards[item];
  return c.support + c.identify + seatSafety + "正常退出时，" + c.release;
};

export function seatedReviewReady(basis: SeatedReview) {
  return basis.stableStanding === true && basis.stableSeat === true &&
    basis.independentExit === true && basis.figureFourApplicable === true && basis.clearPassage === true;
}

// 按独立审核项点查。结尾仅表示本次引导结束，不推定其他动作或另一侧已完成。
export function seatedStudy(item: SeatedItem, basis: SeatedReview, mode: Access) {
  const verified = Object.hasOwn(seatedCards, item) && seatedReviewReady(basis);
  const c = seatedCards[item];
  const unavailable = "这套动作的适用条件还不能确认，整套先不开始。";
  return studyCard(mode, {
    verified,
    lesson: verified ? seatPrompt(item) + busy : unavailable,
    prompt: verified ? seatPrompt(item) : unavailable,
    exitCard: verified ? warning + "正常退出时，" + c.release + busy : unavailable,
    previewNote: null, exitNote: null,
    endingText: verified && c.pose === "椅坐" ? seatedEnd : "这次到这里。先稳住，再核对有没有不舒服。",
  });
}

// 与旧培训讲解同算法，仅估算候选文字的占用。不同读者的准备、停顿、退出和重听都另计。
const rate = readJson<{ training: { byProduct: Record<string, { explain: { charsPerSecond: number } }> } }>(
  FIX + "data/rules.json").training.byProduct["a18·home"].explain.charsPerSecond;

export function costs(texts: string[]) {
  const segments = texts.map(how => ({
    characters: [...how.replace(/\s/g, "")].length,
    seconds: explainSeconds({ how, points: "", errors: "", force: "" }, rate),
  }));
  return {
    segments: texts.length,
    characters: segments.reduce((n, s) => n + s.characters, 0),
    estimatedSeconds: segments.reduce((n, s) => n + s.seconds, 0),
  };
}

export function readingBudget() {
  if (!Number.isFinite(rate) || rate <= 0) throw Error("先核对原讲解估算参数");
  const inspect = reviewVisit(rest, "正常", { book, routeChecked: true, protectRise: false });
  const show = (page: View) => inspect(page, "查看", true).text;
  const common = [show({ phase: "练前" }), show({ phase: "单独准备" }),
    ...transfers.map(transfer => show({ phase: "转位", transfer, back: "已回位" })),
    show({ phase: "结束" })];
  const perSide = names.flatMap(move => (["右", "左"] as const).map(side =>
    warning + preview(move, [side]) + busy));
  // 对照列只用来比较阅读量，两侧都用独立语句。不能默认本人按列序练习。
  const perMove = names.map(move => warning + preview(move, ["右", "左"]) + busy);
  return {
    rate, margin: EXPLAIN_MARGIN, common: costs(common), tenSides: costs(perSide), fivePairs: costs(perMove),
    withCommonBySide: costs([...common, ...perSide]), withCommonByMove: costs([...common, ...perMove]),
    byRequest: costs(names.map(shortReview)),
    seatedByRequest: costs(seatedOrder.map(seatPrompt)),
    seatedByRequestDetails: seatedOrder.map(item => ({ item, ...costs([seatPrompt(item)]) })),
    seatedEnd: costs([seatedEnd]),
    alternatingChecks: costs(compareSupports(false).checks), wallChecks: costs(compareSupports(true).checks),
    byRequestDetails: names.map(move => ({ move, ...costs([shortReview(move)]) })),
    noAppReadingSeconds: 0, fullDuration: null, publishable: false,
  };
}

if (import.meta.main) {
  console.log("转位与退出历史对照，仅供静坐核对，不替代原引导。未经专业审核，不是医学建议，不能替代医生的判断。");
  for (const route of ["原表", "免下地", "站三项后椅坐", "扶墙两项相邻"] as const) console.log(route, postureChanges(route));
  console.log("原表预读对照。左右仅为辨认示例，不规定先后。");
  for (const name of names) console.log(warning + preview(name, ["右", "左"]) + busy);
  const sample = exitStudy(rest, { routeChecked: true, book }, "静音", "臀肌 · 仰卧 4 字", "右", true);
  for (const e of ["查看", "离手", "计时到点", "提前结束本次", "回位未核", "回稳且手脚可用"] as const) {
    const result = sample(e);
    console.log(e, result.status, result.text, result.privateNote ?? "");
  }
  console.log("各项只主动点读一次，限安全空手，仅核文字。");
  for (const name of names) console.log(name, shortReview(name));
  console.log("站三项后椅坐的独立审阅句，不替换原课。");
  for (const item of seatedOrder) console.log(item, seatPrompt(item));
  console.log("单独收尾", seatedEnd);
  console.log("原三站先后", compareSupports(false));
  console.log("仅变更三站内部顺序的小对照", compareSupports(true));
  console.log("讲解预留估算，秒数不计入处方。", readingBudget());
}
