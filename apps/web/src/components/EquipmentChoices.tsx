import { uncoveredChoiceGroups, type ChoiceGroup } from "@yangxia/course-core";
import { taskFocus, type ScheduleTask } from "./ScheduleTask.tsx";

export function equipmentOptions(groups: ChoiceGroup[]) {
  return [...new Map(groups.flatMap(g => g.options).map(o => [o.value, o])).values()];
}

/** 建档、换版和修改同一份成品都按点击顺序选器材。现场条件仍由本人逐次核对。 */
export function EquipmentChoices({ groups, choices, onChange, task }: {
  groups: ChoiceGroup[];
  task?: ScheduleTask;
  choices: string[];
  onChange: (next: string[]) => void;
}) {
  if (!groups.length) return null;
  return <div {...taskFocus(task, "stack")} role="group" aria-label="能用的器材">
    <div class="h2">能用的器材 <span class="muted">先选的优先。要调整顺序，取消后再选。</span></div>
    <div class="row" style={{ gap: "10px" }}>
      {equipmentOptions(groups).map(o => {
        const idx = choices.indexOf(o.value);
        const hint = o.value === "no-row-support" ? "其余项目照常，不补量" :
          o.value === "a13-bar-row" ? "只在新版手机逐次核对后可选。原课按无杠安排" :
          o.exportable ? "能导出成跟练" : "不能导出成跟练，照成品原文做";
        return <button key={o.value} type="button" class="opt" aria-pressed={idx >= 0}
          style={{ minHeight: "64px", flexDirection: "row", alignItems: "center", gap: "12px" }}
          onClick={() => onChange(idx >= 0 ? choices.filter(x => x !== o.value) : [...choices, o.value])}>
          <span class={idx >= 0 ? "badge" : "tag"}>{idx >= 0 ? `第 ${idx + 1} 选` : "未选"}</span>
          <span class="stack" style={{ gap: "0" }}><span class="t">{o.name}</span><span class="s">{hint}</span></span>
        </button>;
      })}
    </div>
    {uncoveredChoiceGroups(groups, choices).map(g =>
      <div class="notice warn" key={g.key}>还没选：{g.options.map(o => o.name).join(" / ")}{g.condition ? `（${g.condition.name}为"${g.condition.value ? "是" : "否"}"时用）` : ""}</div>
    )}
  </div>;
}
