// 仅用合成观察核对文字及其占时。不是课表、计时器、语音引擎或训练授权。
// 运行 node scripts/test/elective-voice-reading-seated.ts 可查看逐段对照。
import type { Access, Side } from "./elective-voice-reading.ts";
import {
  compareSupports, costs, seatedCards, seatedEnd, seatedReviewReady, wallOrder, type SeatedReview,
} from "./elective-voice-reading-exit.ts";

export const route = "wall-first-seated-v2";
// 旧手位 v1 只留核对摘要和字数估时。v1 与 v2 均不作为现行选修文稿。
export const oldReading = {
  route: "wall-first-seated-v1", textSha256: "12ccecb9f5e13e1981d2fb595c21200b2e395272fce4c46a1b435fc92301c2b7",
  previewSeconds: 226, fiveRequests: 116, figurePreview: 28, figureRequest: 26, publishable: false,
} as const;
// 昆士兰官网图只核相对位置，文字核对侧大腿、支撑脚、避免下压、先坐直再解腿。
// https://hw.qld.gov.au/physical-activity/seated-figure-4-stretch/
// https://hw.qld.gov.au/wp-content/uploads/2026/09/HWQld-Exercise-SeatedFigure4Pose-1240x750px-1.jpg
// 图像 SHA-256 eba75dd6af0c732e7f44b44f512f42fcda8de8f70f0d6582801ff5b2d5411427
const figureHands = "搭起的腿，一手在踝附近，另一手在膝附近，不向下压膝。";
type Item = typeof wallOrder[number];
// 版本与已核正文是合成前提，不能由预读、主课培训或音频回调反推。
type Basis = SeatedReview & { route?: string; originalChecked?: boolean };
const stop = "不适或支撑不稳就停下，急症先呼救，不等手机。";
const hands = "不用碰手机，稳住后再核对。";
const start = "三站两坐。只复习辨侧与退出，适用限制和完整做法请先核对本版正文。午餐后散步不代替这次准备。" +
  "先核对墙边和绕椅的通道，用无扶手的稳固靠背椅，防滑、没有轮子，中途不挪椅。支撑、适用性或独立退出有一项拿不准就不开始，不用试做。" +
  "自然呼吸，不弹震，不憋气。可以随时结束。" + hands + stop;
const changes = [
  ...compareSupports(true).checks.slice(0, 2),
  "收脚独立站稳才松开椅背。椅子不动，沿通道绕到椅前，小步转身。核实椅座在腿后，站稳才缓慢坐下。双脚放平，坐稳再搭腿。",
  "先坐直，解除搭腿，双脚放平坐稳。需要调整时不挪椅，确认在椅面靠前坐稳后才伸腿。",
];

// 同一动作先看两侧的对应关系。点读只复习这一项，不按次领呼、报数、倒数或提示换边。
// 支撑失效、退出和紧急提示不依赖按键、语音或对前一页的记忆。
const brief: Record<Item, string> = {
  "站姿股四头肌": "单手扶墙，手抓同侧脚踝，拉同侧大腿前面。慢慢松开放脚，双脚站稳。",
  "站姿小腿": "双手扶墙，后脚跟贴地，拉后腿小腿肚。慢慢回正，收回后脚，双脚站稳。",
  "站姿髋屈肌": "一手扶稳椅背，另一手扶髋，拉后腿髋部前面。慢慢回到分腿站姿，扶稳再收脚站稳。",
  "椅坐四字": "先坐稳，支撑脚踩稳。右脚踝搭左大腿拉右臀，左脚踝搭右大腿拉左臀。" +
    figureHands + "先坐直，慢慢解除搭腿，双脚落地坐稳。",
  "椅坐腘绳肌": "椅面靠前坐稳，伸直腿的脚跟着地，另一脚踩稳，双手轻扶屈腿侧大腿，背挺直。拉的是伸直腿的大腿后侧。慢慢坐直，收回脚，双脚着地坐稳。",
};

function short(item: Item) {
  return brief[item] + "自然呼吸，不弹震，不憋气。" + stop;
}
function detail(item: Item) {
  const c = seatedCards[item];
  const identify = item === "椅坐四字" ?
    "右脚踝搭左大腿，左脚踩稳，拉右臀。左脚踝搭右大腿，右脚踩稳，拉左臀。" + figureHands :
    c.identify + (item === "椅坐腘绳肌" ? "椅面靠前坐稳。" : "");
  return item + "。" + c.support + identify + "正常退出时，" + c.release;
}

const sections = [
  { name: "练前", text: start, prompt: null },
  ...wallOrder.flatMap((item, i) => {
    const here = { name: item, text: detail(item), prompt: short(item) };
    return i === wallOrder.length - 1 ? [here] :
      [here, { name: item + "之后", text: changes[i], prompt: null }];
  }),
  { name: "坐稳收尾", text: seatedEnd, prompt: null },
];

// 每段单独向上取整。练前读过的段落不自动重念。点读重听逐笔另计，不能抵掉保持、换边、转位和退出。
// 并行仅限静态显示，其持续时间和实际阅读理解时间未知。不存在可借用的“空闲秒数”。
export function seatedReadingBudget() {
  const rows = sections.map(({ name, text, prompt }) => ({
    name, text, prompt,
    previewSeconds: costs([text]).estimatedSeconds,
    requestSeconds: prompt === null ? 0 : costs([prompt]).estimatedSeconds,
    displayAddedSeconds: 0, observedSeconds: null,
  }));
  const previewSeconds = rows.reduce((s, row) => s + row.previewSeconds, 0);
  const fiveRequests = rows.reduce((s, row) => s + row.requestSeconds, 0);
  return {
    route, rows, previewSeconds, fiveRequests, previewPlusFive: previewSeconds + fiveRequests,
    actualReadingSeconds: null, actualExitSeconds: null, actualTotalSeconds: null, publishable: false,
  };
}

// 从同一时刻起核两条互斥退路。继续所需时间已含该段以后的回位、收尾及途中的退出余量。
// 此刻若改为提前退出就不再点读。对照只返回时间差，不以文字估算替代现场观察或决定开练。
export function readingSlack(item: Item, remaining?: number, restOfRoute?: number, exitNow?: number) {
  if (remaining === undefined || remaining < 0 || restOfRoute === undefined || restOfRoute <= 0 ||
      exitNow === undefined || exitNow <= 0 || ![remaining, restOfRoute, exitNow].every(Number.isFinite)) return null;
  const afterPrompt = remaining - costs([short(item)]).estimatedSeconds;
  return {
    exitNow: remaining - exitNow,
    afterOneRequest: afterPrompt - Math.max(restOfRoute, exitNow),
  };
}

// “观察”是测试时回放已经发生的事实，不要求在动作中触屏。每项各侧要独立回位。
// 转位中看见椅背不等于已到椅前。在椅前没有坐稳也没有资格进入下一张说明卡。
const returns = {
  "站姿股四头肌": ["松开放脚", "双脚站稳"],
  "站姿小腿": ["身体回正", "收回后脚", "双脚站稳"],
  "站姿髋屈肌": ["回分腿站姿", "扶稳收脚", "双脚站稳"],
  "椅坐四字": ["坐直", "解除搭腿", "双脚落地", "坐稳"],
  "椅坐腘绳肌": ["坐直", "收回伸出的脚", "双脚落地", "坐稳"],
} as const;
// 前一侧已经回位。此处只问眼前这一个检查点，不再重放上一项的退出或整个转位。
const links = [
  [["改为双手扶墙", "双手扶墙的支撑还要单独核对。"]],
  [["离墙后站稳", "先核对能否离墙并站稳。"], ["到椅背扶稳", "先核对椅背支撑和重新摆脚的空间。"]],
  [["通道可用且椅子未移动", "先核对绕椅通道和椅子是否稳固，不拉着椅子移动。"],
    ["独立站稳松开椅背", "独立站稳后才能松开椅背，仍需倚靠就停下。"],
    ["绕至椅前", "还要核对能否从椅背绕到椅子前面。"],
    ["椅座在腿后", "小步转身后，先核对椅座在腿后。"],
    ["椅前站稳", "还没确认椅前站稳，先不坐下。"],
    ["已落座", "椅前站稳后，再核对能否平稳落座。"],
    ["双脚落地", "先核对双脚落地，暂不搭腿。"],
    ["坐稳", "先核对是否坐稳，暂不搭腿。"]],
  [["椅面靠前已坐稳", "解腿放脚并坐稳后才可调整坐姿。不挪椅，椅面靠前未坐稳先不伸腿。"]],
] as const;

type Mark = typeof returns[Item][number] | typeof links[number][number][0] | "准备已核" | "该侧已进入";
type Alert = "失稳" | "支撑失效" | "不适" | "紧急" | "撤销";
type Observation = { type: "观察"; page: symbol; mark: Mark; side?: Side };
type Read = { type: "点读" | "播前"; page: symbol; request?: symbol; support?: boolean; handsFree?: boolean };
type Event = Observation | Read | { type: Alert | "椅子移动" | "离手" | "停止点读" | "失去焦点" | "后台" | "返回" |
  "查看" | "读屏聚焦" | "到点" | "提前退出" | "回位未核" } |
  { type: "读完"; request: symbol } | { type: "改用"; mode: Access };
type Status = "仅核对" | "练前" | "辨侧" | "待回位" | "衔接" | "坐稳收尾" | "提前退出" | Alert;

export function seatedVisit(checks: Basis, initial: Access) {
  let status: Status = checks.route === route && checks.originalChecked === true && seatedReviewReady(checks) ? "练前" : "仅核对";
  let mode = initial, page = Symbol(), pending: symbol | null = null;
  let index = 0, checkpoint = 0, side: Side | undefined, first: Side | undefined;
  let hidden = false, interrupted = false, spoken = false;
  let exitText = "";
  const item = () => wallOrder[index];
  const cancel = () => { pending = null; spoken = false; page = Symbol(); };
  const change = (next: Status) => { cancel(); status = next; checkpoint = 0; };

  function retreat() {
    if (status === "待回位") {
      if (checkpoint > 0) return "还需核对" + returns[item()].slice(checkpoint).join("、") + "。";
      if (item() === "站姿股四头肌") return "慢慢松开放下脚，确认双脚站稳。";
      return seatedCards[item()].release;
    }
    if (status === "衔接") return "先稳住，不必继续换位。";
    return "";
  }

  function shown() {
    switch (status) {
      case "紧急": return "立即停止。急症先呼救，不等手机、回位或保存。";
      case "失稳": case "支撑失效": case "不适": return "停下，不勉强换姿势或起身。需要帮助就求助，急症先呼救。";
      case "撤销": return "原安排已失效，不能继续。先稳住，需要帮助就求助。";
      case "仅核对": return "对应正文或适用条件还没核清，整套先不开始。" + stop;
      case "提前退出": return "本次到这里。" + stop + exitText + hands;
      case "坐稳收尾": return seatedEnd;
      case "练前": return sections.map(row => row.text).join("\n");
      case "待回位": return stop + retreat() + hands;
      case "衔接": return stop + links[index][checkpoint][1] + hands;
      case "辨侧": return short(item()) + hands;
    }
  }

  // 观察和播前检查必须属于仍在查看的原页。读完、计时到点、晚到的确认都不能代替下一条事实。
  function observe(event: Observation) {
    const { mark } = event;
    if (status === "练前" && mark === "准备已核" && !event.side) change("辨侧");
    else if (status === "辨侧" && mark === "该侧已进入") {
      side = event.side;
      change("待回位");
      if ((side !== "左" && side !== "右") || side === first) interrupted = true;
    } else if (status === "待回位" && event.side === side && mark === returns[item()][checkpoint]) {
      if (++checkpoint < returns[item()].length) return;
      if (!first) {
        first = side;
        change("辨侧");
      } else {
        first = undefined;
        change(index === wallOrder.length - 1 ? "坐稳收尾" : "衔接");
      }
      side = undefined;
    } else if (status === "衔接" && !event.side && mark === links[index][checkpoint][0]) {
      if (++checkpoint < links[index].length) return;
      index++;
      change("辨侧");
    }
  }

  function dispatch(event: Event) {
    // 明确的停练事实优先于界面、提示、过期通知和已经离开的页面。
    if (event.type === "紧急") return change("紧急");
    if (status === "紧急") return;
    if (event.type === "不适") return change("不适");
    if (status === "不适" || status === "失稳" || status === "支撑失效") return;
    if (event.type === "椅子移动") return change("支撑失效");
    if (event.type === "失稳" || event.type === "支撑失效" || event.type === "撤销") return change(event.type);
    if (status === "撤销" || status === "提前退出" || status === "坐稳收尾") return;
    if (event.type === "提前退出") {
      exitText = retreat();
      return change("提前退出");
    }
    if (event.type === "后台") hidden = true;
    if (event.type === "返回") hidden = false;
    if (event.type === "后台" || event.type === "失去焦点" || event.type === "回位未核") {
      interrupted = true;
      return cancel();
    }
    if (hidden || interrupted) return;
    if (event.type === "改用") { mode = event.mode; return cancel(); }
    if (event.type === "停止点读" || event.type === "离手") return cancel();
    if (event.type === "读完" && event.request === pending) pending = null;
    if (!("page" in event) || event.page !== page) return;
    if (event.type === "观察") return observe(event);
    if (event.type === "播前" && (!pending || event.request !== pending)) return;
    if (event.support === false) return change("支撑失效");
    if (status !== "辨侧") return;
    if (event.support !== true) { interrupted = true; return cancel(); }
    if (event.handsFree !== true || mode !== "正常") return cancel();
    if (event.type === "点读") { pending = Symbol(); spoken = false; return; }
    if (spoken) return;
    spoken = true;
    return short(item());
  }

  return (event: Event) => {
    const previous = pending;
    const line = dispatch(event) ?? null;
    const stopped = ["紧急", "不适", "失稳", "支撑失效", "撤销", "提前退出"].includes(status);
    const text = stopped ? shown() : hidden ? "引导已暂停。"
      : interrupted ? "引导已中断，不换侧或换位。" + stop + retreat() + hands : shown();
    return {
      status, page, request: pending, line, text, accessible: text,
      cancelled: previous && previous !== pending && !(event.type === "读完" && event.request === previous) ? previous : null,
      item: stopped || interrupted || hidden || status === "练前" || status === "仅核对" ? null : item(),
      side: stopped || interrupted || hidden ? undefined : side, interrupted, hidden,
    };
  };
}

if (import.meta.main) {
  console.log("三站两坐历史文稿，仅核文字。未经专业审核，不是医学建议，不能替代医生的判断。");
  const b = seatedReadingBudget();
  for (const row of b.rows) console.log(row.name, row.previewSeconds, row.requestSeconds, row.text, row.prompt ?? "");
  console.log("练前估算", b.previewSeconds, "五项各点读一次另计", b.fiveRequests, "合计", b.previewPlusFive,
    "实际用时", b.actualTotalSeconds);
}
