// 这份档案的确认（S1c 设计稿"家庭与档案"）：每一条齐不齐、谁在哪确认；能确认的在这里看完、确认，不能的写清楚请谁在哪确认。
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { bindingCaution } from "./PreparationList.tsx";
import { ConsentReader } from "../components/ConsentReader.tsx";
import { teenRiskHint } from "../components/ConsentHint.tsx";
import { taskFocus, type ScheduleTask } from "../components/ScheduleTask.tsx";
import { ApiError, apiRequest, formatApiError } from "../lib/api.ts";
import { legacyEmergencyWarning } from "../lib/emergency.ts";
import type { ConsentItem, ConsentNotice, ConsentStatus, ProfileSummary } from "../types.ts";

const key = (i: Pick<ConsentItem, "kind" | "by" | "scope">) => `${i.kind}-${i.by}-${i.scope}`;
const kindName = (i: ConsentItem) => (i.kind === "健康信息" ? "健康信息" : i.scope === "菜单" ? "菜单的安全须知" : "训练安全须知");

export function ConsentPanel({ profile, onChanged, task, awaitingEntry, sendsTo }: { awaitingEntry?:boolean; profile: ProfileSummary; onChanged: () => void; task?: ScheduleTask; sendsTo?: string | null }) {
  const [status, setStatus] = useState<ConsentStatus | null>(null);
  const [open, setOpen] = useState<ConsentItem | null>(null);
  // 勾的是哪一版（告知在看过以后变了，旧的勾不算）
  const [checkedVersion, setCheckedVersion] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const minor = profile.age === "a06" || profile.age === "a13";
  const byName = (i: ConsentItem) => (i.by === "监护人" ? "监护人" : minor ? "孩子本人" : "本人");

  const reads = useRef(0);
  const checking = useRef<{ item: ConsentItem; version: string } | null>(null);
  const [verified, setVerified] = useState<{ row: string; version: string } | null>(null);
  const load = async () => {
    const ticket = ++reads.current;
    try {
      const res = await apiRequest<{ status: ConsentStatus }>(`/api/profiles/${profile.id}/consents`);
      if (ticket !== reads.current) return;
      if (res.status.profileId !== profile.id) throw Error("档案已变化，请重新核对。");
      setStatus(res.status);
      const pending = checking.current;
      if (pending) {
        const item = res.status.items.find(i => key(i) === key(pending.item));
        checking.current = null;
        // 曾撤回的档案以当前展示版核对，have.version 是原文版本，二者并不相同。
        if (item?.status === "齐" && item.version === pending.version && item.have) {
          setOpen(null);
          setError(null);
          setVerified({ row: key(item), version: pending.version });
          onChanged();
        } else {
          setOpen(null);
          setError(item?.status === "齐" ? "当前记录已变化，请核对下方最新状态。" :
            "尚未核实这次确认。请先点「重新核对确认状态」，仍缺时再由相应的人阅读当前版本。");
        }
      }
      setOpen(prev => {
        if (!prev) return null;
        const next = res.status.items.find(i => key(i) === key(prev));
        return next && next.status === prev.status && next.canConfirm === prev.canConfirm && next.needInPerson === prev.needInPerson ? next : null;
      });
    } catch (e) {
      if (ticket !== reads.current) return;
      setStatus(null);
      setOpen(null);
      setError((checking.current ? "确认结果还没核实。请先重新读取告知，不用重复提交。" : "") + formatApiError(e));
    }
  };
  useEffect(() => {
    void load();
    return () => { reads.current++; };
  }, [profile.id, profile.version, profile.withdrawRequestedAt, profile.consentMissing, profile.consentBlocked, sendsTo]);

  // 弹窗：打开时焦点进去，Esc 关上，关上以后焦点回到点的那个按钮
  const dialog = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!open) {
      opener.current?.focus();
      opener.current = null;
      return;
    }
    opener.current ??= document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(null); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open ? key(open) : ""]);

  const start = (i: ConsentItem) => {
    setError(null);
    setVerified(null);
    setCheckedVersion("");
    setOpen(i);
  };
  const notice: ConsentNotice | undefined = open ? status?.notices.find((n) => n.kind === open.kind && n.audience === open.by && n.scope === open.scope) : undefined;
  useLayoutEffect(() => { setCheckedVersion(""); }, [notice?.version]);

  const checked = !!notice && checkedVersion === notice.version && notice.version === open?.version &&
    !(notice.kind === "风险告知" && legacyEmergencyWarning(notice.text));

  const confirm = async () => {
    if (!open?.canConfirm || !notice || !checked || busy) return;
    reads.current++;
    setBusy(true);
    setError(null);
    try {
      await apiRequest(`/api/profiles/${profile.id}/consents`, {
        method: "POST", grantId: profile.grantId,
        body: { kind: open.kind, by: open.by, scope: open.scope, seenVersion: notice.version, ...(open.needInPerson ? { inPerson: true } : {}) },
      });
      setOpen(null);
      checking.current = { item: open, version: notice.version };
    } catch (e) {
      setCheckedVersion("");
      if (!(e instanceof ApiError) || e.status >= 500) checking.current = { item: open, version: notice.version };
      setError(formatApiError(e));
      if (e instanceof ApiError && e.code === "CONSENT_CHANGED" && (e.details as { reviewWithdrawal?: boolean } | undefined)?.reviewWithdrawal) {
        // 先让本人看到撤回状态和重新确认的后果，不能在原弹窗里直接恢复。
        setOpen(null);
        onChanged();
      } else if (!(e instanceof ApiError) || e.code !== "CONSENT_CHANGED") setOpen(null);
    } finally {
      // 新的状态、告知取回来之前不让再点
      await load();
      setBusy(false);
    }
  };

  if (!status) return error ? <div {...taskFocus(task, "banner danger")} role="alert">{error}
    <button type="button" class="btn small" onClick={() => { setError(null); void load(); }}>重新读取告知</button>
  </div> : null;
  const target = task && status.items.find(i => i.scope === "训练" && (task.kind || i.status!=="齐") &&
    (!task.kind || i.kind === task.kind) && (!task.by || i.by === task.by) &&
    (profile.canManage || i.canConfirm));
  const lead = profile.age === "a13" ? "监护人和孩子本人各看一遍" : minor ? "监护人看" : awaitingEntry ? "请本人在网页阅读并亲自确认。代管时需要本人在场。" : profile.isManaged ? "要本人看：本人在场、亲自确认，或者本人在自己手机上" : "本人自己看、自己确认";
  const line = (i: ConsentItem) =>
    i.status === "齐" ? (i.have ? `${i.have.date} 在${i.have.via === "网页·当面" ? "网页当面" : i.have.via}确认` : "")
      : status.withdrawRequestedAt ? (i.kind === "健康信息" ? `已撤回；${profile.age === "a13" ? "监护人和本人两份都重新确认，就恢复" : "重新看完、确认，就恢复"}` : `已撤回；${i.scope === "菜单" ? "存菜单" : "出课"}之前要重新确认`)
      : i.status === "过期" && i.scope === "菜单" ? "菜单的安全须知变了：存菜单之前重新看"
      : i.status === "过期" && i.needsHealthUpdate ? "记录的内容有变化。请重新阅读并确认，之后才能继续训练和填写新记录"
      : i.status === "过期" ? (i.kind === "健康信息" ? "接收方有变化。重新确认前，关联档案的助手暂停使用。原可用的模型比较也会暂停。仅此变化不影响规则排课或跟练。" : "训练安全须知已更新，重新确认后才能生成计划单或发布课程。")
      : i.scope === "菜单" ? "存菜单之前确认" : "没确认之前不出课、不出计划单";
  const tagOf = (i: ConsentItem) => (i.status === "齐" ? ["ok", "已确认"] : i.status === "过期" ? ["info", "要重新确认"] : ["warn", "缺"]);
  const risk = status.items.filter(i => i.scope === "训练" && i.kind === "风险告知");
  const missing = risk.filter(i => i.status !== "齐");
  const ready = !status.withdrawRequestedAt && !status.items.some(i => i.needsHealthUpdate);
  const checkedItem = status.items.find(i => key(i) === verified?.row && i.version === verified.version && i.status === "齐");
  const child = profile.age === "a06";

  return (
    <section class="section" aria-label="确认">
      <div class="row-between">
        <h2 style={{ margin: 0, fontSize: "19px" }}>{profile.code} 的确认</h2>
        {status.items.some(i => i.scope === "训练" && i.status !== "齐") &&
          !(profile.age === "a13" && ready && missing.length === 1) && <span class="muted">{lead}</span>}
      </div>
      {awaitingEntry && <p class="muted">{bindingCaution}</p>}
      {error && !open && <div class="banner danger" role="alert">{error}</div>}
      {checkedItem && <div role="status" class="notice">已核实{byName(checkedItem)}的{kindName(checkedItem)}确认记录。</div>}
      {ready && missing.length > 0 && !awaitingEntry && <div class="notice">
        {child ? "请登记的监护人在网页上阅读并确认。孩子不用操作。"
          : profile.age === "a13" ? (missing.length === 1
              ? teenRiskHint(profile.code, missing[0])
              : "请监护人在网页上办理，孩子本人在绑定手机「今天 → 去看、确认」办理。两人先后顺序不限。")
          : profile.isManaged ? "请本人用自己的手机打开「今天 → 去看、确认」。若下方有「本人在场，一起看」，也可由本人当面操作。" : "请本人阅读下方的训练安全须知。"}
        {!child && missing.some(i=>i.status==="过期") && " 原手机有待传记录时，先在原手机联网同步，不用重填。"}
      </div>}
      {ready && !missing.length && risk.length > 0 && (child || checkedItem?.kind === "风险告知" && checkedItem.scope === "训练") &&
        <div class="notice">{child ? "到「排课」打开家长版，替换旧交接卡和打印页。孩子不用绑定手机。" :
          profile.canManage ? "回「排课」逐日核对原安排。确认不会自动发布。发布后请在原手机「今天」刷新。" :
          "请管理这份档案的人到「排课中心」核对并发布安排。发布后请在原手机「今天 → 刷新」核对。"}</div>}
      {!open && (missing.length > 0 || error) && <button type="button" class="btn small" disabled={busy}
        onClick={async () => { setError(null); setBusy(true); await load(); setBusy(false); onChanged(); }}>重新核对确认状态</button>}
      <div class="cs-list">
        {status.items.map((i) => (
          <div {...taskFocus(i === target ? task : undefined, "cs-row")} key={key(i)} data-consent={key(i)}>
            <span class={`cs-dot ${i.status === "齐" ? "ok" : i.status === "过期" ? "old" : ""}`} aria-hidden="true" />
            <span class="what"><span class="t">{kindName(i)} · {byName(i)}</span><span class="muted">{line(i)}</span></span>
            <span class={`tag ${tagOf(i)[0]}`}>{tagOf(i)[1]}</span>
            {i.status !== "齐" && i.canConfirm && i.version && (
              <button type="button" class="btn primary" onClick={() => start(i)}>{i.needInPerson ? "本人在场，一起看" : i.status === "过期" ? "看完、重新确认" : "看完、确认"}</button>
            )}
            {i.status !== "齐" && !i.canConfirm && <span class="why">{profile.age === "a13" && !profile.memberUserId && i.by === "本人"
              ? "请孩子本人在绑定这份档案的手机上确认。" : i.why}</span>}
            {i.status !== "齐" && !i.version && <span class="why">成品里找不到《安全须知》一节：先把模板更新好</span>}
            {i.status === "齐" && i.version && <button type="button" class="btn small" onClick={() => start(i)}>查看原文</button>}
          </div>
        ))}
      </div>

      {open && notice && (
        <div class="modal-mask" onClick={() => setOpen(null)}>
          <div class="modal-box" style={{ maxWidth: "660px" }} role="dialog" aria-modal="true" tabIndex={-1} ref={dialog} aria-label={`${kindName(open)}，${byName(open)}`} onClick={(e) => e.stopPropagation()}>
            <div class="row-between">
              <h2 class="h2">{kindName(open)} · {byName(open)}{open.status === "过期" ? " · 重新确认" : ""}</h2>
              <button type="button" class="btn small" onClick={() => setOpen(null)}>关闭</button>
            </div>
            {error && <div class="banner danger" role="alert">{error}</div>}
            {open.status === "齐" ? (
              <ConsentReader notice={notice} checked={false} onChange={() => {}} big={profile.age === "a65"} label="" hint="" readOnly />
            ) : (
              <>
                <ConsentReader notice={notice} checked={checked} onChange={(v) => setCheckedVersion(v ? notice.version : "")} disabled={busy} big={profile.age === "a65"}
                  label={open.by === "监护人" ? "我是监护人，看完了，同意" : open.needInPerson ? "本人在场，已经自己看完，同意" : "我看完了，同意"}
                  hint={open.by === "监护人" ? "记成：监护人 · 网页" : open.needInPerson ? "请本人亲自操作。记成：本人 · 网页当面" : "记成：本人 · 网页"} />
                <button type="button" class="btn primary big" disabled={busy || !checked} onClick={() => void confirm()}>确认</button>
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
