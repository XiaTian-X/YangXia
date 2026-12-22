import { useEffect, useState } from "preact/hooks";
import type { ProfileSummary } from "../types.ts";
import { healthPaused } from "../lib/identity.ts";
import { taskFocus, type ScheduleTask } from "../components/ScheduleTask.tsx";
import { ApiError, apiRequest, formatApiError } from "../lib/api.ts";
import {
  isAdult,
  preparePath,
  readPreparation,
  readRepair,
  type EntryRepair,
  type PreparationSummary,
  type ResumeSource,
} from "../lib/preparation.ts";

export function usePreparations(enabled = true) {
  const [items, setItems] = useState<PreparationSummary[]>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    apiRequest<{ items: PreparationSummary[] }>(preparePath)
      .then((r) => {
        if (live) {
          if (!Array.isArray(r.items) || !r.items.every(p => p?.id && p.code)) throw Error("未能核对待开始记录。");
          setItems(r.items);
          setError("");
        }
      })
      .catch((e) => {
        if (live) setError(formatApiError(e));
      });
    return () => {
      live = false;
    };
  }, [enabled, revision]);
  return {
    items,
    error,
    refresh: () => setRevision((n) => n + 1),
    // 删除或转为正式档案已确认，即使刷新失败也不能继续显示旧的办理按钮。
    remove: (id: string) => setItems((current) => current?.filter((p) => p.id !== id)),
  };
}

export function PreparationList({
  list,
  onContinue,
  onDeleteStart,
  onActivated,
}: {
  list: ReturnType<typeof usePreparations>;
  onContinue: (s: ResumeSource) => void;
  onDeleteStart: () => void;
  onActivated: (p: PreparationSummary, message: string) => void;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  if (!list.items?.length && !list.error && !error) return null;
  const select = async (p: PreparationSummary, remove: boolean) => {
    if (busy) return;
    if (remove && !window.confirm("删除「" + p.code + "」的准备记录？会清除准备资料和未启用的评估，无法恢复。")) return;
    setBusy(true);
    setError("");
    try {
      if (remove) {
        onDeleteStart();
        await apiRequest(preparePath + "/" + p.id, { method: "DELETE", body: { version: p.version } });
        list.remove(p.id);
        list.refresh();
      } else {
        const saved = await readPreparation(p.id);
        if (saved.id !== p.id || saved.code !== p.code) throw new Error("这份记录已变化，请在待开始中重新核对。");
        if (saved.deleteOnly) throw new Error("当前账号仅可删除此记录。");
        onContinue({ saved });
      }
    } catch (e) {
      if (remove && e instanceof ApiError && e.code === "PREPARATION_ACTIVATED") {
        list.remove(p.id);
        onActivated(p, e.message);
      } else setError(formatApiError(e));
      list.refresh();
    } finally {
      setBusy(false);
    }
  };
  return (
    <section class="section stack">
      <h2>待开始</h2>
      {!!list.items?.length && <div class="muted">第 1 周尚未开始，先在网页办理，不用配对手机。</div>}
      {(error || list.error) && (
        <div class="notice danger" role="alert">
          {error || list.error}{" "}
          <button
            class="btn small"
            onClick={() => {
              setError("");
              list.refresh();
            }}
          >
            重新读取
          </button>
        </div>
      )}
      {!list.error && list.items?.map((p) => (
        <article key={p.id} class="row-between">
          <div>
            <strong>
              {p.code}
              {!p.deleteOnly && !p.agedOut && " · " + p.product}
            </strong>
            <span class="tag">{p.deleteOnly ? "仅可删除" : p.hasEntry && !p.reviewRequired ? "准备已完成" : "还需准备"}</span>
            <div class="muted">
              {!p.deleteOnly && !p.agedOut && p.timezone + " · 筛查于 " + p.screeningDate + "，"}准备记录保留至 {p.expiresOn}
            </div>
            {p.agedOut && <p>已满 65 岁。保留原身份和代号，按长者要求重新核对。</p>}
            {p.reviewRequired && !p.agedOut && <p>有变动需要重新核对。</p>}
          </div>
          <div class="row">
            {!p.deleteOnly && (
              <button type="button" class="btn primary" disabled={busy} onClick={() => void select(p, false)}>
                {p.agedOut ? "按长者要求重新办理" : "继续准备"}
              </button>
            )}
            <button type="button" class="btn" disabled={busy} onClick={() => void select(p, true)}>
              删除准备记录
            </button>
          </div>
        </article>
      ))}
    </section>
  );
}

// 页面只根据服务器核实的补办资格给出操作。切换档案或授权后先隐藏旧结果。
export function useEntryRepair(profile: ProfileSummary | null, enabled = true) {
  const [retry, refresh] = useState(0);
  const [state, setState] = useState<{ key: string; repair?: EntryRepair; error?: string; needsConsent?: boolean }>();
  const id =
    enabled &&
    profile?.canManage &&
    profile.identityState === "active" &&
    isAdult(profile.age) &&
    !profile.adultPending &&
    !healthPaused(profile)
      ? profile.id
      : undefined;
  const key = JSON.stringify([id, profile?.grantId, profile?.version, profile?.consentBlocked, retry]);
  useEffect(() => {
    if (!id) return;
    let live = true;
    readRepair(id)
      .then((repair) => {
        if (live) setState({ key, repair });
      })
      .catch((err) => {
        if (live)
          setState({ key, error: formatApiError(err), needsConsent: err instanceof ApiError && err.code === "CONSENT_REQUIRED" });
      });
    return () => {
      live = false;
    };
  }, [key]);
  const current = state?.key === key ? state : undefined;
  return {
    id,
    repair: current?.repair,
    error: current?.error,
    needsConsent: current?.needsConsent,
    loading: !!id && !current,
    reload: () => refresh((n) => n + 1),
  };
}

export const entryAction = (repair: EntryRepair) =>
  repair.annual ? (repair.hasProgress ? "继续补办" : "补办入门和年度复评") : repair.repair ? "重新确定首次开始日" : "继续入门评估";

export const bindingCaution = "请先在网页办好入门，再登录手机 App 或扫码绑定。新绑定可能使系统无法核清旧记录。";

export function FirstEntry({
  status,
  task,
  onContinue,
  onScreen,
  onSchedule,
  onRecords,
  onConsent,
}: {
  status: ReturnType<typeof useEntryRepair>;
  task?: ScheduleTask;
  onContinue: (s: ResumeSource) => void;
  onScreen?: () => void;
  onSchedule: () => void;
  onRecords?: (annual: boolean, target?: EntryRepair["historyTarget"]) => void;
  onConsent?: () => void;
}) {
  const { repair, error, id } = status;
  if (!id) return null;
  if (status.needsConsent)
    return task && onConsent ? (
      <div {...taskFocus(task, "notice warn")}>
        请先核对本档案尚未完成的告知。
        <button type="button" class="btn small" onClick={onConsent}>
          去确认
        </button>
      </div>
    ) : null;
  if (error)
    return (
      <div {...taskFocus(task, "notice warn")} role="alert">
        未能读取入门要求。{error}
        <button class="btn small" type="button" onClick={status.reload}>
          重新读取入门要求
        </button>
      </div>
    );
  if (!repair) return task ? <p role="status">正在核对原档办理条件…</p> : null;
  if (repair.complete)
    return task ? (
      <div {...taskFocus(task, "notice plain stack")}>
        <strong>已有入门评估，不用重复补办</strong>
        <span>排课中心会检查年度复评、安全筛查等事项，并列出下一步。</span>
        <div class="row">
          <button type="button" class="btn primary" onClick={onSchedule}>
            去排课检查其他待办
          </button>
          {onRecords && (
            <button class="btn small" type="button" onClick={() => onRecords(!!repair.receipt?.annual)}>
              查看原记录
            </button>
          )}
        </div>
      </div>
    ) : null;
  const needsScreen = repair.missingScreening || repair.needsScreening || repair.blockedReason === "screening";
  const history = repair.existingEntry || repair.blockedReason === "assessment";
  return (
    <div {...taskFocus(task, "notice warn stack")}>
      <strong>
        {history
          ? "已有记录，请核对原评估"
          : repair.eligible
            ? repair.annual
              ? "入门和年度复评都要补办"
              : "还缺首次入门评估"
            : needsScreen
              ? "先核对安全筛查"
              : "暂时不能补办首次入门"}
      </strong>
      {repair.eligible ? (
        <>
          {repair.hasProgress && (
            <span>已保存核对过的事项和日期。{repair.expiresOn && "保留至 " + repair.expiresOn + "。"}</span>
          )}
          {repair.annual && (
            <span>{repair.isManaged ? "请本人在场核对。" : "请本人核对原档。"}有效筛查可沿用，年度复评无需另做运动测试。</span>
          )}
          {!repair.annual && <span>请本人核对原档案、当天状态和入门前提。</span>}
          {repair.repair && (
            <span>
              原开始日 {repair.input.startDate}，核对后可改为今天 {repair.today}。
            </span>
          )}
          <div>
            <button class="btn primary" type="button" onClick={() => onContinue({ repair, profileId: id })}>
              {entryAction(repair)}
            </button>
          </div>
          <span class="hint">{bindingCaution}</span>
        </>
      ) : (
        <>
          <span>{repair.reason || "无法确认原档是否从未使用。请保留原档，先核对原来的记录。"}</span>
          <div class="row">
            {needsScreen && onScreen && (
              <button class="btn small" type="button" onClick={onScreen}>
                去核对筛查
              </button>
            )}
            {(history || repair.historyTarget) && onRecords && (
              <button class="btn small" type="button" onClick={() => onRecords(false, repair.historyTarget)}>
                查看原记录
              </button>
            )}
            {repair.blockedReason === "consent" && onConsent && (
              <button class="btn small" type="button" onClick={onConsent}>
                去确认
              </button>
            )}
          </div>
          {repair.blockedReason === "devices" && (
            <details open={task?.reason === "查看如何核对设备"}>
              <summary>查看如何核对设备</summary>
              <p>
                在原设备联网打开“今天”。有练习记录时点“立即同步”，有当天记录时点“还有 ×
                条当天记录待传，点此同步”。请保留原设备和记录。
              </p>
              <p>同步用于补齐记录。已经取得过手机授权时，退出、解绑或反复同步都不能解除本次补办限制。</p>
            </details>
          )}
        </>
      )}
    </div>
  );
}
