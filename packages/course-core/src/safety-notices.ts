import type { ReadinessQuestion } from "./day.ts";

// 只用于显示旧发布物。绝不改写原记录、判断、题序或原始告知的版本。
const seniorUrgent = "若现在突发胸痛、胸闷、胸口发紧或喘不上气，马上停下并呼救。在中国大陆立即拨打 120，其他地区拨当地急救电话。";
const stand = "站着先扶稳，有稳固座位再坐下，不要直接向后坐。";
const sugar = "意识不清或不能安全吞咽时，马上打 120，不要喂食、喂水。";
const speech = "突然说话不清或一侧没力气，马上打 120。";

function seniorText(q: ReadinessQuestion) {
  switch (q.id) {
    case "sleep":
    case "tired":
      return q.notice.includes("慢慢走走") ? "今天不练，不补练。" : q.notice;
    case "dizzy":
      return q.notice.replace("停下来，坐稳，", "停下来。" + stand);
    case "chest":
      return q.notice.includes("几分钟仍不缓解")
        ? seniorUrgent + stand + "不要自己走去医院或开车去。告诉家人，先问医生再恢复。" : q.notice;
    case "glucoseDizzy":
    case "glucoseSymptoms": {
      if (!q.notice.includes("出现这些症状马上停下、坐下")) return q.notice;
      const follow = q.id === "glucoseDizzy" ? "告诉医生。其他非急症的不适，停下后不缓解或反复出现，尽快去医院。" : "";
      return sugar + "今天不练。马上停下。" + stand +
        "只有意识清醒、能安全吞咽时才可以吃糖，再按医生教的办法处理。" + follow;
    }
    default: return q.notice;
  }
}

/** 同次胸部或言语警示不能在下一条又要求先吃糖、慢走。其他停练和就医项分别保留。 */
export function stoppedNotices(age: string, hits: ReadinessQuestion[]): string[] {
  const ordered = new Set<string>();
  const any = (id: string) => hits.some(q => q.id === id);
  // 同一道题还包括持续头晕，条件提示不能写成本人已经晕倒。
  const dizzy = hits.find(q => q.id === "dizzyMedical");
  if (dizzy) {
    const faint = age === "a13" ? "如有人晕倒，马上打 120，同时喊大人。" : "如有人晕倒，马上打 120。";
    ordered.add(dizzy.notice.includes("晕倒") && dizzy.notice.includes("120") ? dizzy.notice : faint + dizzy.notice);
  }
  if (age === "a65") {
    const chest = any("chest") || any("glucoseChest");
    const speechRisk = any("glucoseSpeech");
    const withSugar = hits.some(q => ["glucoseChest","glucoseDizzy","glucoseSymptoms","glucoseSpeech"].includes(q.id));
    const urgent = speechRisk || chest || !!dizzy || any("otherMedical");
    const combined = withSugar && urgent;
    const other = hits.find(q => q.id === "otherMedical");
    if (other && !chest && !speechRisk) ordered.add(other.notice);
    if (combined) {
      ordered.add((chest ? seniorUrgent : "") + (speechRisk ? speech : "") + "不要等吃糖后再看。" + sugar + stand +
        (chest ? "不要自己走去医院或开车去。" : "") + "今天不练，告诉家人，先问医生再恢复。");
      if (any("glucoseDizzy")) ordered.add("头晕不缓解或反复出现，尽快去医院。");
    }
    const singleChest = hits.find(q => q.id === "chest");
    if (!combined && singleChest) ordered.add(seniorText(singleChest));
    for (const q of hits) {
      if (q === dizzy || q.id === "chest" || combined && ["glucoseChest","glucoseSpeech","glucoseSymptoms","glucoseDizzy"].includes(q.id)) continue;
      if (urgent && ["sleep","tired","glucose"].includes(q.id)) continue;
      ordered.add(seniorText(q));
    }
  } else {
    for (const q of hits) {
      if (q.id !== "chest" && q.id !== "illChest") continue;
      const old = q.notice.includes("胸痛、胸闷休息几分钟不缓解");
      ordered.add(old ? "突发胸痛、胸闷或喘不上气，马上停下。在中国大陆打 120，其他地区拨当地急救电话。" +
        "同时喊身边的大人，不等家长赶到。即使缓解也要告诉家长，去医院检查。" +
        (q.id === "illChest" ? "恢复前还要核对病后条件。" : "") : q.notice);
    }
    for (const q of hits) if (q !== dizzy && q.id !== "chest" && q.id !== "illChest") ordered.add(q.notice);
  }
  return [...ordered].filter(Boolean);
}
