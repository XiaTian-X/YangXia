// 仅复演 2026-11-06 三站两坐历史样例。与已支持的全身拉伸选修分开，不运行计时器、语音或保存，也没有开练接口。
// 未经专业审核，不是医学建议，不能替代医生的判断。
// 依据周五复审稿 P0-B，三站两坐 v2。旧版双手放大腿、原地面五项和随课收尾均不复用。
export const route = "wall-first-seated-v2";
const caution = "自然呼吸，不弹震，不憋气。不适或支撑不稳就停下，急症先呼救，不等手机。";
const help = "立即停止，急症先呼救。在中国大陆拨打 120，其他地区拨当地急救电话。不等回位、保存或登录。";

// 每项只保留一份两侧、支撑、做法和回位文字。marks 是合成事实核对顺序，不是按钮或人体检测。
export const cards = [
  {
    name: "扶墙拉大腿前侧",
    sides: "右手握右踝，左手扶墙，认右大腿前侧。左手握左踝，右手扶墙，认左大腿前侧。",
    method: "脚跟轻靠近臀部，膝靠拢，骨盆微向后倾。",
    retreat: "扶墙手保持支撑，握踝手慢慢松开脚踝，放脚站稳。",
    marks: ["扶墙手保持支撑", "松开脚踝", "放脚", "双脚站稳"],
    next: "两侧都回稳，才改双手扶墙。",
    transfer: ["双手扶墙"],
  },
  {
    name: "扶墙拉小腿",
    sides: "双手扶墙。右脚在后认右小腿后侧，左脚在后认左小腿后侧。",
    method: "脚尖向前，后腿伸直、脚跟贴地，前膝微屈不过脚尖，身体轻向前。",
    retreat: "身体回正，收回后脚，双脚站稳。",
    marks: ["身体回正", "收回后脚", "双脚站稳"],
    next: "能独立站稳才离墙。走到椅背后，站稳再扶好。",
    transfer: ["独立站稳", "离墙", "椅背后站稳", "扶稳椅背"],
  },
  {
    name: "扶椅背拉髋前侧",
    sides: "一手扶稳椅背，一手扶髋。右脚在后认右髋前侧，左脚在后认左髋前侧。",
    method: "后脚脚尖略向内，挺胸，缓慢弯前膝，髋向前移。",
    retreat: "退回原前后站姿，扶稳再收脚，双脚站稳。仍需倚靠就不松手、不绕椅。",
    marks: ["回到前后站姿", "扶稳收脚", "双脚站稳"],
    next: "仍需倚靠就不松手、不绕椅。椅背后双脚能独立承重才松手。椅子不动，沿净空侧绕到椅前，小步转向，确认腿后为椅座，双脚站稳再控制落座。坐稳、双脚放平后才考虑搭腿。",
    transfer: ["通道可用且椅子未移动", "独立站稳", "松开椅背", "绕至椅前", "小步转向", "椅座在腿后", "双脚站稳", "控制落座", "双脚放平", "坐稳"],
  },
  {
    name: "椅坐四字",
    sides: "右踝搭左大腿，拉右臀。左踝搭右大腿，拉左臀。支撑脚踩稳。",
    method: "坐直，搭起的腿一手在踝附近，另一手在膝附近，不压膝。放松肩、抬胸，舒适时从髋轻缓前倾。",
    retreat: "先坐直，慢慢解开搭腿，双脚放平、坐稳。不能搭着腿挪座。",
    marks: ["搭起腿踝附近", "搭起腿膝附近", "未压膝", "坐直", "解除搭腿", "双脚放平", "坐稳"],
    next: "两侧都坐稳后才调整到椅面靠前。椅子不动，再次坐稳才伸腿。",
    transfer: ["椅子未移动", "椅面靠前坐稳"],
  },
  {
    name: "椅坐拉大腿后侧",
    sides: "伸右腿认右大腿后侧，伸左腿认左大腿后侧。另一脚踩稳，双手轻扶屈腿侧大腿。",
    method: "在椅面靠前坐稳。伸出腿脚跟着地、脚尖向上。背直，从髋轻缓前倾，不压伸直膝。",
    retreat: "慢慢坐直，收回伸出的脚，双脚落地、坐稳。只放下脚跟还没收脚。",
    marks: ["坐直", "收回伸出的脚", "双脚落地", "坐稳"],
    next: "两侧都已回稳就坐着收尾，无需起立。离椅条件另核。",
    transfer: [],
  },
] as const;

type Card = typeof cards[number];
export type Side = "左" | "右";
export type SideReview = { side: Side; marks: readonly string[] };
type Mode = "同文对照" | "静音" | "无中文引擎" | "读屏" | "无法取消";
type Access = { handsFree: boolean; still: boolean; support: "已核" | "失效" | "未知" };
type Stop = "结束" | "中断" | "撤销" | "无法回位" | "支撑失效" | "不适" | "紧急";
type Page = "仅说明" | "准备" | "辨侧" | "换项" | "收尾" | "待本人核对" | "部分" | "待核" | Stop;
type Action =
  | { type: "准备已核" | "停止点读" | "读屏聚焦" | "到点" | "失焦" | "锁屏" | "退出" }
  | { type: "模式"; mode: Mode }
  | { type: "点读"; access: Access }
  | { type: "播前"; access: Access; token: symbol }
  | { type: "读完" | "拒播"; token: symbol }
  | { type: "两侧核对"; sides: readonly SideReview[] }
  | { type: "转位核对"; marks: readonly string[]; stopped?: boolean }
  | { type: "收尾核对"; marks: readonly string[] };

const stopText: Record<Stop, string> = {
  紧急: help, 不适: "立即停止整次活动，先按原安全须知求助，不勉强回位。急症先呼救。",
  无法回位: "立即停下，先求助。不勉强回位、松手或起身。",
  支撑失效: "停下，先求助。不勉强松手、转身、绕椅、落座或起身。",
  撤销: "原安排已失效，不继续。先稳住，需要帮助就求助。",
  中断: "不自动续播，不换侧或换位。停稳后只核原位置。", 结束: "到这里结束。停稳后核对实际经过。",
};
const priority: readonly Stop[] = ["结束", "中断", "撤销", "无法回位", "支撑失效", "不适", "紧急"];
const same = (trace: readonly string[], expected: readonly string[]) =>
  trace.length === expected.length && expected.every((s, i) => trace[i] === s);

// 每个合成原日、原档、原安排、稿本各用新的实例。旧页、旧实例或上次点读的回调不能再用。
// 危险和撤回为本次独立输入，不等本人答完。侧别和转位记录仅事后批量回放，绝不从时间或朗读推断。
export function reviewVisit(version: string, initial: Mode) {
  let page: Page = version === route ? "准备" : "仅说明";
  let item = 0, mode = initial, key = Symbol();
  let request: symbol | null = null, issued = false;
  let stopped: Stop | undefined;
  let fallback = "";
  let transferMarks: string[] = [];
  const known: { name: string; side: Side }[] = [];
  const card = (): Card => cards[item];
  const pendingExit = () => page === "辨侧" ? card().retreat :
    page === "换项" ? "先稳住，不必继续换位。仍需倚靠就不松手。" : "";
  function reset() {
    key = Symbol();
    request = null;
    issued = false;
  }
  function go(next: Page) {
    const exit = pendingExit();
    if (next === "待核" || next === "部分") fallback = exit;
    page = next;
    reset();
  }
  // 真实停止信号属于整个访问，不依赖仍在显示该页，回传待取消的原请求。
  function halt(reason: Stop) {
    if (stopped && priority.indexOf(reason) <= priority.indexOf(stopped)) return null;
    const cancelled = request;
    if (!stopped) fallback = pendingExit() || fallback;
    stopped = reason;
    go(reason);
    return cancelled;
  }
  function text() {
    if (stopped) return stopText[stopped] + (stopped === "结束" || stopped === "中断" ? fallback : "");
    switch (page) {
      case "仅说明": return "对应稿本未核清，只看原安排。";
      case "准备": return "先看完整做法、支撑和退出。原散步不抵本次准备。支撑、通道或独立退出不清楚就不开始。";
      case "辨侧": return card().sides + card().method + card().retreat + (item === 0 ? "站稳后才换扶墙手。" : "") + caution;
      case "换项": return card().next + caution;
      case "收尾": return "坐直，伸出的脚已收回，双脚放平，确认坐稳。自然呼吸，先核对有没有不适。无需起立，离椅另核。";
      case "待本人核对": return "只核实际经过，未记整节。";
      default: return fallback + "只保留已核实的部分，未知不补齐。";
    }
  }
  const view = () => ({
    key, page, request, text: text(), accessible: text(),
    // 屏幕操作说明不进入点读正文。手机没有感知进入姿势或双手占用的能力。
    hint: page !== "辨侧" ? null : mode === "同文对照"
      ? "先看两侧和回位。听完或停止点读再做。两侧之间不用碰手机。"
      : "先看两侧和回位。两侧之间不用碰手机。",
    transition: page === "辨侧" ? card().next : null,
    item: page === "仅说明" || page === "准备" ? null : card().name,
    transferMarks: transferMarks.slice(), known: known.map(row => ({ ...row })),
  });

  function checkSides(sides: readonly SideReview[]) {
    const seen = new Set<Side>();
    let conflict = false;
    for (const { side, marks } of sides) {
      if ((side !== "左" && side !== "右") || seen.has(side) || !same(marks, card().marks)) {
        conflict = true;
        continue;
      }
      seen.add(side);
      known.push({ name: card().name, side });
    }
    if (conflict || sides.length > 2 || !sides.length) go("待核");
    else if (seen.size < 2) go("部分");
    else go(card().transfer.length ? "换项" : "收尾");
  }

  function apply(from: symbol, event: Action): string | null {
    if (stopped || from !== key || page === "仅说明") return null;
    if (event.type === "失焦" || event.type === "锁屏") halt("中断");
    else if (event.type === "退出") halt("结束");
    else if (event.type === "模式") {
      mode = event.mode;
      reset();
    } else if (event.type === "停止点读") reset();
    else if (event.type === "读完" || event.type === "拒播") {
      if (request === event.token) reset();
    } else if (event.type === "点读" || event.type === "播前") {
      if (page !== "辨侧" || (event.type === "播前" && (!request || event.token !== request || issued))) return null;
      if (event.access.support === "失效") halt("支撑失效");
      else if (event.access.support !== "已核") go("待核");
      else if (mode !== "同文对照" || event.access.handsFree !== true || event.access.still !== true) reset();
      else if (event.type === "点读") { request = Symbol(); issued = false; }
      else {
        issued = true;
        return text(); // 仅比较文字，不调用播放器。
      }
    } else if (page === "准备" && event.type === "准备已核") go("辨侧");
    else if (page === "辨侧" && event.type === "两侧核对") checkSides(event.sides);
    else if (page === "换项" && event.type === "转位核对") {
      transferMarks = [...event.marks];
      if (event.stopped && same(event.marks, card().transfer.slice(0, event.marks.length))) go("部分");
      else if (!event.stopped && same(event.marks, card().transfer)) {
        transferMarks = [];
        item++;
        go("辨侧");
      } else go("待核");
    } else if (page === "收尾" && event.type === "收尾核对") {
      go(same(event.marks, ["坐直", "已收脚", "双脚放平", "坐稳", "自然呼吸", "已核不适"]) ? "待本人核对" : "待核");
    }
    return null;
  }

  function send(from: symbol, event: Action) {
    const before = request;
    const comparison = apply(from, event);
    const ended = (event.type === "读完" || event.type === "拒播") && before === event.token;
    return { ...view(), comparison, cancelled: before && before !== request && !ended ? before : null };
  }

  return { view, send, halt };
}
