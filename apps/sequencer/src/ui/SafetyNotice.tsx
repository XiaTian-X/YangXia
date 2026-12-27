import type { Course } from "@yangxia/course-core";
import { useLayoutEffect, useRef } from "preact/hooks";

// 离线课只知道课程年龄组。练后的三组选择不能推断病因、当前症状或当天问卷的具体题号。
type Props = { age: Course["age"]; compact?: boolean; report?: boolean };

export function SafetyNotice({ age, compact = false, report = false }: Props) {
  const lead = useRef<HTMLElement>(null);
  // 选中首项不适后，原安排和平衡卡会收起。让首句落在顶栏与保存栏之间，不移动焦点。
  useLayoutEffect(() => {
    if (report) lead.current?.scrollIntoView({ block: "center" });
  }, [report]);
  const teen = age === "a13";
  const senior = age === "a65";
  const signs = senior ? "胸痛、胸闷、胸口发紧或喘不上气"
    : teen ? "胸痛、胸闷或喘不上气" : "胸痛、胸闷或呼吸困难";
  return (
    <div class="safety-notice" data-safety role={report ? "alert" : undefined}>
      <strong ref={lead}>{report ? "若现在" : ""}突发{signs}，立即停下呼救。中国大陆打 120，其他地区拨当地急救电话。{teen && "同时喊身边的大人。"}{senior && "站着先扶稳，有稳固座位再坐。"}</strong>
      {!compact && teen && <div>身边没人就自己打，别等家长赶来。看到同伴晕倒，立即呼救。运动时胸痛过或晕倒过，即使缓解也要告诉家长，去医院检查。</div>}
      {!compact && senior && <>
        <div>同时怀疑低血糖也先呼救，别等吃糖后再看。意识不清或不能安全吞咽时，不喂食、不喂水，马上呼救。</div>
        <div>有人晕倒，立即呼救。别为找椅子耽误呼救。跌倒后别急着起来。胸口疼、喘不上气、突然说话不清或一侧没力气，马上呼救，不要自行起身。</div>
      </>}
      {report && <div>有不适先停练，安全后再记录。按计划里「疼了怎么办」处理。胸痛、胸闷、头晕站不稳要尽快就医。先不加量，按本段的复盘和恢复要求核对。</div>}
    </div>
  );
}
