import type { ScheduleCheckItem, ScheduleCheckResponse } from "../types.ts";
import { teenRiskHint } from "./ConsentHint.tsx";

type Action = (item: ScheduleCheckItem) => void;
const labels = {
  consent: "去核对告知",
  screening: "去补齐筛查",
  doctor: "去核对本次意见",
  entry: "去家庭与档案核对",
  conditions: "核对训练条件",
  choices: "核对器材",
  clearance: "核对专项意见",
  profile: "查看档案",
  review: "去核对周复盘",
  assess: "去评估",
  changePlan: "去换版",
  nextSegment: "查看下一段",
  day: "核对当天记录",
  half: "查看半量课选项",
  noFall: "查看本次确认",
};

function location(item: ScheduleCheckItem, code: string, weekly?: boolean) {
  const settings = "家庭与档案 → " + code + " 的设置 → ";
  switch (item.target) {
    case "screening":
      return (
        "家庭与档案 → " + (item.reason === "重筛" ? "重新核对安全筛查 → 重新筛查" : "请补齐安全筛查 → 打开筛查") + " → 保存本次筛查"
      );
    case "entry":
      // 服务端的历史记录说明已包含日期和实际位置，不再追加“设置”路径。
      if (item.historyTarget) return;
      return settings + (item.reason ?? "继续入门评估");
    case "consent":
      return (
        "家庭与档案 → " +
        code +
        " 的确认 → " +
        (item.kind === "风险告知" ? "训练安全须知" : "健康信息") +
        (item.by ? "（" + item.by + "）" : "")
      );
    case "doctor":
      return settings + "医生同意按这份计划练了吗 → 同意了 → 医生同意的日期 → 保存设置";
    case "conditions":
      return settings + "训练条件 → 保存设置";
    case "choices":
      return settings + "器材 → 保存设置";
    case "clearance":
      return item.code === "ADD_CLEAR"
        ? "家庭与档案 → 稳定期加减项和医生同意 → 实际日期和获准项目 → 记录这次医生同意"
        : "家庭与档案 → 减重同意和专业饮食方案 → " + (item.code === "CARDIO_CLEAR" ? "医生同意有氧加量" : "医生同意按本计划减重");
    case "review":
      return "评估与复盘 → 周复盘" + (item.start ? " → " + item.start + " 开始的一周" : "");
    case "assess":
      return "评估与复盘 → 评估" + (item.kind ? " → " + item.kind : "") + (item.reason ? " → " + item.reason : "");
    case "changePlan":
      return "评估与复盘 → 换场地或年龄段";
    case "nextSegment":
      return "评估与复盘 → 开下一段";
    case "day":
      return "排课中心 → 每周状态与其他运动" + (item.start ? " → " + item.start : "");
    case "phone":
      return "手机 → 今天 → 补完之前的安全核对 → 同步";
    case "half":
      if (weekly) return "整周预览 → 点要调整的日期 → 正式课 → 半量安排 → 核对预览后发布";
      return "发布跟练课程到手机 → 训练日 → 半量课 → 核对预览后发布";
    case "noFall":
      if (weekly) return "周课表 → 发布本周安排、发布下周安排或按日发布 → 含正式课时，由本人或家人核对";
      return "发布跟练课程到手机 → 65 岁以上发课前必确认";
  }
}
export function Task({ item, open, inline, code, weekly, teen }: { item: ScheduleCheckItem; open: Action; inline?: boolean; code: string; weekly?: boolean; teen?: boolean }) {
  const { target, message, role } = item;
  const teenRisk = !inline && teen && item.code === "CONSENT_REQUIRED" && item.kind === "风险告知" && item.by;
  const path = !inline && !teenRisk && location(item, code, weekly);
  return (
    <div class="schedule-task">
      <div>
        {item.code !== "CONSENT_REQUIRED" && <span class="task-who">{role}</span>}
        <span>{teenRisk ? teenRiskHint(code, { by: teenRisk, canConfirm: target === "consent",
          needInPerson: teenRisk === "本人" && target === "consent" }) : message}</span>
        {path && <div class="task-location">{path}</div>}
      </div>
      {target && target !== "phone" && (
        <button class="btn small" type="button" onClick={() => open(item)}>
          {inline ? "去处理 · " : ""}
          {item.target === "entry" &&
          (item.reason === "补办入门和年度复评" ||
            item.reason === "继续补办" ||
            item.reason === "查看如何核对设备" ||
            item.reason === "查看原记录")
            ? item.reason
            : item.target === "screening" && item.reason === "重筛"
              ? "去重新筛查"
              : labels[target]}
        </button>
      )}
    </div>
  );
}

/** 所有权限和是否可以发布均以后端为准，预览内容不能作为放行依据。 */
export function ScheduleStatus({
  check,
  open,
  action,
  code,
  weekly,
  teen,
  hasOverview,
  workout,
}: {
  check: ScheduleCheckResponse;
  open: Action;
  code: string;
  action?: "plan" | "publish";
  weekly?: boolean;
  teen?: boolean;
  hasOverview?: boolean;
  workout?: boolean;
}) {
  const items = check.items.filter((i) => !action || i.affects.includes(action));
  if (!items.length) return null;
  const blocked = items.some((i) => i.level !== "notice" && i.affects.length > 0);
  const firstBlock = items.find((i) => i.level !== "notice" && i.affects.length) ?? items[0];
  const visible = action ? [firstBlock] : items.filter((i) => i.level === "stop" || i === firstBlock);
  const others = action ? [] : items.filter((i) => !visible.includes(i));
  // 只缩短页首已有完整指引的同一项。逐日发布的复核结果可能不同，须独立说明。
  if (action && hasOverview && firstBlock === check.items.find(i => i.level !== "notice" && i.affects.length) &&
      firstBlock.code === "CONSENT_REQUIRED" && firstBlock.kind === "风险告知" && (firstBlock.target === "consent" || teen) &&
      check.items.filter(i => i.code === "CONSENT_REQUIRED").length === 1) {
    return <div class="row notice warn">
      <span>{action === "plan" ? "生成" : "发布"}前需{teen && firstBlock.by === "本人" ? "孩子本人" : firstBlock.by}确认训练安全须知。</span>
      {firstBlock.target === "consent" && <button class="btn small" type="button" onClick={() => open(firstBlock)}>核对训练须知</button>}
    </div>;
  }
  const tasks = items.filter(i => i.target && !i.historyTarget && i.reason !== "查看如何核对设备" && i.affects.length);
  const canReturn = tasks.includes(firstBlock) && !["phone", "day", "half", "noFall"].includes(firstBlock.target!);
  const heading =
    !action && firstBlock.code === "CONSENT_REQUIRED"
      ? "还有告知没确认：不出课、不出计划单"
      : action
        ? action === "plan"
          ? "生成前请先核对"
          : "发布前请先核对"
        : !blocked ? "排课与开练提醒"
        : check.plan === "blocked" && check.publish === "blocked"
          ? "暂不能生成计划单或发布课程"
          : check.publish === "blocked"
            ? "暂不能发布课程"
            : check.plan === "blocked"
              ? "暂不能生成计划单"
              : "排课与开练提醒";
  return (
    <section
      class={"schedule-status " + (items.some((i) => i.level === "stop") ? "stopped" : blocked ? "blocked" : "")}
      role="status"
      aria-label={heading}
    >
      <strong>{heading}</strong>
      {visible.map((item, i) => (
        <Task key={i} code={code} item={item} open={open} inline={!!action} weekly={weekly} teen={teen} />
      ))}
      {others.length > 0 && (
        <details>
          <summary>其他待办与提醒（{others.length}）</summary>
          {others.map((item, i) => (
            <Task key={i} code={code} item={item} open={open} weekly={weekly} teen={teen} />
          ))}
        </details>
      )}
      {!action && blocked && tasks.length > 0 && (
        <small>{canReturn ? "办完后点“返回排课重新检查”。" : firstBlock.target === "phone" ? "手机同步后回排课中心刷新核对。" : ""}
          {workout && "确认可以排课后，仍需手动发布。"}</small>
      )}
    </section>
  );
}
