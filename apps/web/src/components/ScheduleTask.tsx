import { useMemo } from "preact/hooks";
import type { ScheduleCheckItem } from "../types.ts";

// 只有真正的表单项挂载时才消耗定位。保存刷新、折叠再打开均不重复移动焦点。
export function useScheduleTask(goal?: ScheduleCheckItem) {
  return useMemo(() => {
    if (!goal) return;
    let reached = false;
    let edited = false;
    return {
      ...goal,
      pending: () => !reached,
      capture: {
        onInputCapture: () => {
          edited = true;
        },
        onClickCapture: (e: Event) => {
          if (e.target instanceof Element && e.target.closest('button[aria-pressed]:not([role="tab"])')) edited = true;
        },
      },
      saved: () => {
        edited = false;
      },
      canLeave: () => !edited || window.confirm("离开可能丢失未保存的修改，确定离开？"),
      focus(element: HTMLElement | null) {
        if (!element || reached) return;
        reached = true;
        element.focus({ preventScroll: true });
        element.scrollIntoView({ block: "center" });
      },
    };
  }, [goal]);
}

export type ScheduleTask = ReturnType<typeof useScheduleTask>;

export function taskFocus(task: ScheduleTask, className: string, control = false) {
  return task ? { class: className + " task-focus", ref: task.focus, tabIndex: control ? 0 : -1 } : { class: className };
}

export function ScheduleReturn({
  task,
  onReturn,
  fromAssessment,
  checkedByParent,
}: {
  task: ScheduleTask;
  onReturn?: () => void;
  fromAssessment?: boolean;
  checkedByParent?: boolean;
}) {
  if (!task || !onReturn) return null;
  return (
    <div class="task-return row-between">
      <span class="muted">按实际情况核对并保存后，再回{fromAssessment ? "评估" : "排课"}查看结果。</span>
      <button
        type="button"
        class="btn"
        onClick={() => {
          if (checkedByParent || task.canLeave()) onReturn();
        }}
      >
        {fromAssessment ? "返回评估重新检查" : "返回排课重新检查"}
      </button>
    </div>
  );
}
