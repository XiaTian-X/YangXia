import { taskFocus, type ScheduleTask } from "../components/ScheduleTask.tsx";
import type { AssessmentListItem, ProfileSummary, ScheduleCheckItem } from "../types.ts";
import { entryAction, useEntryRepair } from "./PreparationList.tsx";
import type { EntryRepair } from "../lib/preparation.ts";

function Records({
  rows,
  receipt,
  task,
  onRetry,
}: {
  rows: AssessmentListItem[];
  receipt?: EntryRepair["receipt"];
  task?: ScheduleTask;
  onRetry: () => void;
}) {
  // 核对两条回执指定的记录，不把其他同日触发或列表前八项当成本次结果。
  const records = receipt?.annual
    ? rows.filter(
        (a) =>
          (receipt.entryId && a.id === receipt.entryId && a.kind === "入门") ||
          (receipt.annualId && a.id === receipt.annualId && a.kind === "触发" && a.record.reasons?.includes("满一年")),
      )
    : rows;
  return (
    <section {...taskFocus(task, "section stack")}>
      <h2>做过的评估</h2>
      {receipt?.annual && (records.length !== 2 || records.some((a) => a.date !== receipt.date)) ? (
        <div role="alert" class="notice warn">
          暂时没有核实到本次补办的两份完整记录。请保留原档，不要重复提交。
          <button type="button" class="btn small" onClick={onRetry}>
            重新核对两份记录
          </button>
        </div>
      ) : (
        records.map((row) => (
          <div class="notice plain" key={String(row.id)}>
            <strong>
              {String(row.date)} · {String(row.kind)}
              {row.kind === "触发" && Array.isArray(row.record.reasons) && " · " + row.record.reasons.join("、")}
            </strong>
            {row.kind === "入门" && row.record.entryEvidence?.screeningDate && (
              <p>依据 {row.record.entryEvidence.screeningDate} 的安全筛查</p>
            )}
            <p>{row.conclusionText.join("。")}</p>
          </div>
        ))
      )}
      {!records.length && !receipt?.annual && <span>没有读到评估记录，请先核对原档。</span>}
    </section>
  );
}

export function EntryAssessment({
  profile,
  state,
  list,
  listReady,
  task,
  onOpen,
  onRetry,
}: {
  profile: ProfileSummary;
  state: ReturnType<typeof useEntryRepair>;
  list: AssessmentListItem[];
  listReady: boolean;
  task?: ScheduleTask;
  onOpen?: (item: ScheduleCheckItem) => void;
  onRetry: () => void;
}) {
  const info = state.repair;
  const open = (target: "entry" | "screening" | "consent", reason?: string) => {
    if (!task || task.canLeave())
      onOpen?.({
        code: "ENTRY_ASSESSMENT_MISSING",
        target,
        reason,
        historyTarget: reason === "查看原记录" ? info?.historyTarget : undefined,
        role: "本人",
        level: "block",
        affects: ["plan", "publish"],
        message: "核对原档案",
      });
  };
  if (profile.consentBlocked || state.needsConsent)
    return (
      <section {...taskFocus(task, "notice warn")}>
        请本人先在网页核对本档案的告知，暂时不要登录手机 App 或扫码绑定。
        {onOpen && (
          <button type="button" class="btn small" onClick={() => open("consent")}>
            去确认
          </button>
        )}
      </section>
    );
  if (state.error)
    return (
      <section {...taskFocus(task, "notice danger")} role="alert">
        未能核实入门记录。{state.error}
        <button type="button" class="btn small" onClick={onRetry}>
          重新核对入门要求
        </button>
      </section>
    );
  if (!info) return <p role="status">正在检查原档案的入门和年度要求…</p>;
  if (info.complete || task?.code === "ENTRY_HISTORY" || task?.code === "ENTRY_RECEIPT") {
    if (!listReady) return null;
    if (task?.code === "ENTRY_RECEIPT" && !info.receipt?.annual)
      return (
        <section {...taskFocus(task, "notice warn")} role="alert">
          没有核实到本次办理回执。请先核对原档，切勿重复提交。
          <button type="button" class="btn small" onClick={onRetry}>
            重新核对两份记录
          </button>
        </section>
      );
    if (task?.code === "ENTRY_HISTORY" || task?.code === "ENTRY_RECEIPT" || info.receipt?.annual)
      return (
        <>
          {!info.complete && <p class="notice warn">{info.reason}</p>}
          <Records rows={list} task={task} receipt={info.receipt} onRetry={onRetry} />
        </>
      );
    return (
      <section {...taskFocus(task, "section")}>
        {list
          .filter((a) => a.kind === "入门")
          .map((a) => (
            <p key={String(a.id)}>
              已于 {String(a.date)} 完成入门评估。{a.conclusionText.join("。")}
            </p>
          ))}
      </section>
    );
  }
  const screening = info.needsScreening || info.missingScreening;
  const reason = screening ? (info.missingScreening ? "补题" : "重筛") : entryAction(info);
  return (
    <>
      <section {...taskFocus(task, "section stack")}>
        <h2>{info.annual ? "入门和年度复评" : "首次入门"}</h2>
        {info.eligible ? (
          <>
            <p>
              {info.annual ? "两项可以一起办。已保存的有效资料会保留，年度复评无需另做运动测试。" : "核实前请勿实测。"}
              请到“家庭与档案 → {profile.code} 的设置 → {reason}”。
            </p>
            {info.annual && (
              <p class="muted">安全情况有变化或暂时拿不准，请先暂停测试，在补办页选择“情况有变化或拿不准，重新核对”。</p>
            )}
            {onOpen && (
              <div>
                <button type="button" class="btn primary" onClick={() => open("entry", reason)}>
                  {info.annual ? reason : "去家庭与档案核对"}
                </button>
              </div>
            )}
          </>
        ) : (
          <>
            <p class="notice warn">{info.reason || "原档的历史还未核实，不能补办。请保留原记录。"}</p>
            {screening && onOpen && (
              <div>
                <button type="button" class="btn primary" onClick={() => open("screening", reason)}>
                  去核对筛查
                </button>
              </div>
            )}
            {info.historyTarget && onOpen && (
              <div>
                <button type="button" class="btn" onClick={() => open("entry", "查看原记录")}>
                  查看原记录
                </button>
              </div>
            )}
            {info.blockedReason === "devices" && onOpen && (
              <div>
                <button type="button" class="btn" onClick={() => open("entry", "查看如何核对设备")}>
                  查看如何核对设备
                </button>
              </div>
            )}
          </>
        )}
      </section>
      {listReady && list.length > 0 && <Records rows={list} onRetry={onRetry} />}
    </>
  );
}
