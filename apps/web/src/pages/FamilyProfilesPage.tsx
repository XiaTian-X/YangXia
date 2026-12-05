import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { dateInZone, uncoveredChoiceGroups, type ChoiceGroup } from "@yangxia/course-core";
import { EquipmentChoices, equipmentOptions } from "../components/EquipmentChoices.tsx";
import { BmiCheck } from "../components/BmiCheck.tsx";
import { Pills } from "../components/Pills.tsx";
import { apiRequest, formatApiError } from "../lib/api.ts";
import { controlsIdentity, minor, relationship, suspendedHint } from "../lib/identity.ts";
import { HistoryPanel } from "./HistoryPanel.tsx";
import { MemberPanel } from "./MemberPanel.tsx";
import { qrSvgPath } from "../lib/qr.ts";
import type { AuthMe, NextSegmentResponse, ProfileSummary, TabId } from "../types.ts";
import { ScreeningUpdate } from "./ScreeningUpdate.tsx";
import { HandoverPanel } from "./HandoverPanel.tsx";
import { ManagementPanel } from "./ManagementPanel.tsx";
import { ConsentPanel } from "./ConsentPanel.tsx";
import { OnboardWizard } from "./OnboardWizard.tsx";
import { WithdrawView } from "./WithdrawView.tsx";

import { ages, countsOf, householdFrom } from "../lib/household.ts";

/** 操作留痕的代号换成说法（不认识的照原样）。 */
const ACTIONS: Record<string, string> = {
  "setup.init": "初始化管理员",
  "profile.member": "核对本人账号关联",
  "profile.create": "建档",
  create_profile: "建档（助手）",
  "profile.update": "改档案设置",
  "profile.playback_update": "改播放偏好",
  "assessment.submit": "交评估",
  submit_assessment: "交评估（助手）",
  "review.submit": "交周复盘",
  "review.submit_and_advance": "交周复盘并推到下一周",
  submit_weekly_review: "交周复盘（助手）",
  "plan_sheet.generate": "生成计划单",
  "course.publish": "发布课程",
  "course.invalidate": "作废课程",
  "courses.invalidated_by_template_reload": "模板更新后作废旧课",
  "session.submit": "手机回传练习记录",
  "session.replace": "手机改了练习记录",
  "segment.archive": "归档一段",
  archive_segment: "归档一段（助手）",
  "pairing_code.create": "生成扫码绑定码",
  "auth.pair_redeem": "手机扫码绑定",
  "auth.device_revoke": "下线设备",
  "consent.confirm": "确认告知",
  "consent.withdraw_request": "本人撤回同意",
  "profile.withdraw": "撤回并删除",
  update_conditions_and_choices: "改训练条件和器材（助手）",
  update_schedule_and_segment: "改排期（助手）",
  update_screening_and_doctor: "改筛查和医生同意（助手）",
  publish_course_senior_no_fall: "发布课程（确认没有摔倒）",
};

const KIND_NAME: Record<string, string> = { web: "网页", mobile_bound: "绑定的手机", mobile: "手机" };

export function FamilyProfilesPage({
  me,
  profiles,
  selectedProfile,
  onSelectProfile,
  onRefreshProfiles,
  onNavigate,
  sendsTo,
}: {
  me: AuthMe;
  profiles: ProfileSummary[];
  selectedProfile: ProfileSummary | null;
  onSelectProfile: (id: string) => void;
  onRefreshProfiles: () => Promise<void>;
  /** 一段练完、能开下一段时，去"评估与复盘"开。 */
  onNavigate?: (tab: TabId) => void;
  /** 健康信息会发给谁（没配置大模型是 null，没读到是 undefined）。 */
  sendsTo: string | null | undefined;
}) {
  // 阶段 9-0b：最后一段练完、做了段末 / 周期末评估，这里提示去开下一段（开在"评估与复盘"那张卡上）
  const active = selectedProfile?.identityState === "active";
  const controls = selectedProfile && controlsIdentity(selectedProfile, me.user.id);
  const [nextSeg, setNextSeg] = useState<NextSegmentResponse | null>(null);
  useEffect(() => {
    setNextSeg(null);
    if (!active || !selectedProfile?.canManage) return;
    let live = true;
    apiRequest<NextSegmentResponse>(`/api/profiles/${selectedProfile.id}/next-segment`).then((r) => { if (live) setNextSeg(r); }).catch(() => {});
    return () => { live = false; };
  }, [selectedProfile?.id, active, selectedProfile?.currentSegment?.n]);
  const [devices, setDevices] = useState<any[]>([]);
  const [auditData, setAuditData] = useState<{ issues: any[]; auditLogs: any[] } | null>(null);
  const [profileDetail, setProfileDetail] = useState<any>(null);
  const [users, setUsers] = useState<any[]>([]);

  const [showCreate, setShowCreate] = useState(profiles.length === 0 && !me.isTeen);
  const [withdrawing, setWithdrawing] = useState<ProfileSummary | null>(null);
  useLayoutEffect(() => setWithdrawing(null), [selectedProfile?.id]);
  const [pairModal, setPairModal] = useState<{ code: string; profileCode: string; expiresAt: string; payload: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 当前档案能改的设置
  const [counts, setCounts] = useState<Record<string, string> | null>(null);
  const [verified, setVerified] = useState(false);
  const savedMembers: string[] = profileDetail?.profile?.household ?? [];
  const shown = counts ?? countsOf(savedMembers);
  const household = householdFrom(shown, selectedProfile?.age ?? "");
  const changingMembers = counts !== null || verified;
  const incomplete = changingMembers && (!verified || !household.members);
  const [editBody, setEditBody] = useState<"记" | "不记" | "停记">("不记");
  // 训练条件：这份成品要问的（规则层原话）；"没确认"不写进档案，按保守版本导出
  const [conds, setConds] = useState<{ name: string; ask: string; note: string; perSession: boolean; recorded: boolean | null; bmiAtLeast?: number }[]>([]);
  const [groups, setGroups] = useState<ChoiceGroup[]>([]);
  // null 表示未编辑，保留旧档中其他成品的器材记录。
  const [editedChoices, setEditedChoices] = useState<string[] | null>(null);
  const allowed = new Set(equipmentOptions(groups).map(o => o.value));
  const choices = editedChoices ?? (profileDetail?.profile?.choices ?? []).filter((v: string) => allowed.has(v));
  const missingChoices = editedChoices !== null && uncoveredChoiceGroups(groups, choices).length > 0;
  const [editConds, setEditConds] = useState<Record<string, "是" | "否" | "没确认">>({});
  const [editWake, setEditWake] = useState("");
  const [bedtimeHint, setBedtimeHint] = useState("");
  const [editBedtime, setEditBedtime] = useState("");
  const [editDoctor, setEditDoctor] = useState<"" | "是" | "否">("");
  const [editDoctorDate, setEditDoctorDate] = useState("");

  const loadCommon = async () => {
    try {
      const devRes = await apiRequest<{ devices: any[] }>("/api/auth/devices");
      setDevices(devRes.devices ?? []);
      if (me.user.role === "admin") {
        const uRes = await apiRequest<{ users: any[] }>("/api/admin/users");
        setUsers(uRes.users ?? []);
      }
    } catch (err) {
      setError(formatApiError(err));
    }
  };

  // 以本次选择为界。甲 → 乙 → 甲时，第一轮请求即使最后才到也不能覆盖新表单。
  const pairing = useRef(0);
  const request = useRef(0);
  const currentId = useRef<string | undefined>(undefined);
  const loadSelected = async () => {
    if (currentId.current !== selectedProfile?.id) return;
    const ticket = ++request.current;
    setProfileDetail(null);
    setAuditData(null);
    setEditWake("");
    setEditBedtime("");
    setError(null);
    if (!selectedProfile || !selectedProfile.canManage) {
      return;
    }
    try {
      if (!active) {
        const detail = await apiRequest("/api/profiles/" + selectedProfile.id);
        if (ticket === request.current && detail.id === selectedProfile.id) setProfileDetail(detail);
        return;
      }
      const [det, aud, cs] = await Promise.all([
        apiRequest<any>(`/api/profiles/${selectedProfile.id}`),
        apiRequest<any>(`/api/profiles/${selectedProfile.id}/audit`),
        apiRequest<{ groups?: ChoiceGroup[]; conditions: { name: string; ask: string; note: string; perSession: boolean; recorded: boolean | null; bmiAtLeast?: number }[] }>(`/api/profiles/${selectedProfile.id}/conditions`),
      ]);
      if (ticket !== request.current) return;
      if (det.id !== selectedProfile.id || !det.canManage) throw new Error("档案已变化，请重新加载");
      setGroups(cs.groups ?? []);
      setEditedChoices(null);
      setConds(cs.conditions);
      setEditConds(Object.fromEntries(cs.conditions.map((x) => [x.name, typeof det.profile?.conditions?.[x.name] !== "boolean" ? "没确认" : det.profile.conditions[x.name] ? "是" : "否"])));
      setProfileDetail(det);
      setAuditData(aud);
      setCounts(null);
      setVerified(false);
      setEditBody(det.profile?.body ?? "不记");
      setEditWake(det.profile?.wake ?? "");
      setEditBedtime(det.profile?.bedtime ?? "");
      const sc = det.profile?.screening;
      setEditDoctor(sc?.doctorCleared === true ? "是" : sc ? "否" : "");
      setEditDoctorDate(sc?.doctorCleared === true ? sc.doctorDate ?? "" : "");
    } catch (err) {
      if (ticket === request.current) setError(formatApiError(err));
    }
  };

  useEffect(() => {
    void loadCommon();
  }, []);

  useLayoutEffect(() => {
    currentId.current = selectedProfile?.id;
    setPairModal(null);
    void loadSelected();
    return () => { pairing.current++; request.current++; currentId.current = undefined; };
  }, [selectedProfile?.id, selectedProfile?.grantId, selectedProfile?.canManage, active]);

  // 改了起床时间就按公式重算上床时间
  useEffect(() => {
    setBedtimeHint("");
    if (!selectedProfile?.stage || !/^\d{2}:\d{2}$/.test(editWake)) return;
    let live = true;
    apiRequest<{ bedtime: string; note: string }>("/api/bedtime", { method: "POST", body: { stage: selectedProfile.stage, wake: editWake } })
      .then((r) => { if (live) { setEditBedtime(r.bedtime); setBedtimeHint(r.note); } })
      .catch(() => {});
    return () => { live = false; };
  }, [editWake, selectedProfile?.stage, selectedProfile?.id]);

  const handleSaveEdit = async (e: Event) => {
    e.preventDefault();
    if (incomplete || missingChoices || !selectedProfile?.canManage || profileDetail?.id !== selectedProfile.id || currentId.current !== selectedProfile.id) return;
    const ticket = request.current;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const patch: Record<string, any> = {};
      if (editWake) patch.wake = editWake;
      if (editBedtime) patch.bedtime = editBedtime;
      if (verified && household.members) patch.household = household.members;
      if (editedChoices !== null) patch.choices = editedChoices;
      if (selectedProfile.age === "a18" || selectedProfile.age === "a40") {
        patch.body = editBody;
      }
      // 训练条件：只改这份成品问的那几项，别的照留；"没确认"的不写
      if (conds.length) {
        const nextConds: Record<string, boolean> = { ...(profileDetail.profile?.conditions ?? {}) };
        for (const x of conds) {
          const v = editConds[x.name];
          if (v === "是") nextConds[x.name] = true;
          else if (v === "否") nextConds[x.name] = false;
          else delete nextConds[x.name];
        }
        patch.conditions = nextConds;
      }
      const before = profileDetail.profile?.screening ?? {};
      const cleared = editDoctor === "是";
      if (cleared !== (before.doctorCleared === true) || (cleared && editDoctorDate !== before.doctorDate)) {
        const next: Record<string, any> = { ...before, doctorCleared: cleared };
        if (cleared) next.doctorDate = editDoctorDate;
        else delete next.doctorDate;
        patch.screening = next;
      }
      await apiRequest(`/api/profiles/${selectedProfile.id}`, {
        method: "PATCH",
        body: { expectedVersion: profileDetail.version, patch },
      });
      if (ticket !== request.current) return;
      setNotice(editedChoices === null ? "档案设置已保存" : "器材已更新。请到排课页核对作废课程，重新发课并同步手机。");
      onRefreshProfiles();
      await loadSelected();
    } catch (err) {
      if (ticket === request.current) setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const openPairModal = async (pid: string, grantId: string) => {
    const ticket = ++pairing.current;
    setBusy(true);
    setError(null);
    try {
      const res = await apiRequest<{ code: string; profileCode: string; expiresAt: string }>(
        `/api/profiles/${pid}/pairing-code`,
        { method: "POST", grantId, body: {} },
      );
      // 安卓扫码端认这个格式（apps/android 的配对解析），不要改字段名
      const payload = JSON.stringify({
        type: "yangxia_pair",
        serverUrl: window.location.origin,
        code: res.code,
        profileCode: res.profileCode,
      });
      if (ticket === pairing.current) setPairModal({ code: res.code, profileCode: res.profileCode, expiresAt: res.expiresAt, payload });
    } catch (err) {
      if (ticket === pairing.current) setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const revokeDevice = async (devId: string) => {
    if (!window.confirm("让这台设备下线？下线后它要重新登录或扫码绑定。")) return;
    setBusy(true);
    try {
      await apiRequest(`/api/auth/devices/${devId}`, { method: "DELETE" });
      setNotice("已让这台设备下线");
      await loadCommon();
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="stack" style={{ gap: "18px" }}>
      {withdrawing && withdrawing.id === selectedProfile?.id && (
        <WithdrawView key={withdrawing.id} profile={withdrawing} onCancel={() => { setWithdrawing(null); void onRefreshProfiles(); }} onDone={async (msg) => {
          // 列表刷新完再收起：不让删掉的那份还露着
          await onRefreshProfiles();
          setWithdrawing(null);
          setNotice(msg);
          void loadCommon();
        }} />
      )}
      {!showCreate && !withdrawing && (
        <div class="page-head">
          <div>
            <div class="crumb">家里每个人一份档案</div>
            <h1>家庭与档案</h1>
          </div>
          {!me.isTeen && (
            <button class="btn primary" onClick={() => setShowCreate(true)}>新建档案</button>
          )}
        </div>
      )}

      {!profiles.length && <p class="banner info" role="status">
        当前账号暂无可用档案。若已有档案，请联系持有人核对本人关联和档案状态。仍可在本页查看登录设备并让其他设备下线。
        {me.isTeen && "青少年账号在解除关联或删档后仍受限。成年后优先由双方办理档案交接。原档已删除且无法交接时，请本人和原监护人联系部署者当面核实。"}
      </p>}
      {(!showCreate || !profiles.length) && !withdrawing && <HandoverPanel key={me.user.id+":"+selectedProfile?.id+":"+selectedProfile?.version}
        profile={active && selectedProfile?.ownerUserId===me.user.id ? selectedProfile : null} username={me.user.username}/>}
      {error && (
        <div class="banner danger" role="alert" style={{ whiteSpace: "pre-wrap" }}>
          {error}
        </div>
      )}
      {notice && !withdrawing && <div class="banner ok">{notice}</div>}
      {!showCreate && !withdrawing && nextSeg && nextSeg.segment !== null && ["ready", "doctor", "unsupported", "blocked"].includes(nextSeg.status) && (
        <div class={`banner ${nextSeg.status === "ready" ? "ok" : nextSeg.status === "doctor" ? "danger" : "info"}`} role="status">
          <strong>第 {nextSeg.segment} 段练完了{nextSeg.basis ? `（${nextSeg.basis.kind}评估：${nextSeg.basis.result}）` : ""}</strong>
          <span>{nextSeg.status === "ready" ? `可以开第 ${nextSeg.segment + 1} 段了：到"评估与复盘"选开法。` : nextSeg.message}</span>
          {onNavigate && <div><button type="button" class="btn small primary" onClick={() => onNavigate("assess")}>去"评估与复盘"</button></div>}
        </div>
      )}

      {showCreate && !me.isTeen && (
        <OnboardWizard
          username={me.user.username}
          isAdmin={me.user.role === "admin"}
          members={users.filter(u => u.id !== me.user.id && !u.disabled_at)}
          onCancel={() => setShowCreate(false)}
          sendsTo={sendsTo}
          onCreated={(id, code, todo) => {
            setShowCreate(false);
            setNotice(`已建档「${code}」。${todo ?? "下一步：到\"排课中心\"生成这一周的计划单、发布课程。"}`);
            onRefreshProfiles();
            onSelectProfile(id);
          }}
        />
      )}

      {!showCreate && !withdrawing && (
        <>
          <div class="grid-3">
            {profiles.map((p) => (
              <div
                class="card"
                key={p.id}
                style={{
                  borderColor: selectedProfile?.id === p.id ? "var(--accent)" : undefined,
                  boxShadow: selectedProfile?.id === p.id ? "0 0 0 2px var(--accent-soft)" : undefined,
                }}
              >
                <div class="row-between">
                  <strong style={{ fontSize: "17px" }}>{p.code}</strong>
                  <div class="row">
                    <span class="tag info">{relationship(p, me.user.id)}</span>
                    {p.hasConflict && <span class="tag danger">有冲突</span>}
                  </div>
                </div>
                {p.canManage && <>
                  <div>持有人 {p.ownerUsername}{minor(p) ? "（登记监护人）" : ""}{p.isManaged ? " · 家庭管理员共同管理" : ""}</div>
                  <div>本人账号 {minor(p) || p.isManaged ? p.memberUsername ?? "未关联" : p.ownerUsername}</div>
                  <div class="muted">{minor(p) ? p.age === "a06" ? "登记监护人确认" : "登记监护人和孩子各自确认" : "使用者本人确认"}</div>
                </>}
                <div class="muted">{p.product ?? "还没选成品"}</div>
                <div class="muted">{p.currentSegment ? `第 ${p.currentSegment.n} 段 · 第 ${p.currentSegment.week} 周` : "还没开始"}</div>
                {p.withdrawRequestedAt ? <span class="tag danger">本人撤回了，等删除</span>
                  : p.consentBlocked ? <span class="tag warn">缺确认，不出课</span>
                  : p.consentMissing > 0 ? <span class="tag info">有 {p.consentMissing} 条确认要重新看</span> : null}
                <div class="row">
                  <button class="btn small primary" onClick={() => onSelectProfile(p.id)} disabled={selectedProfile?.id === p.id}>
                    {selectedProfile?.id === p.id ? "正在看这份" : "切到这份"}
                  </button>
                  {p.identityState === "active" && controlsIdentity(p, me.user.id) && !p.adultPending && (p.age !== "a06" || p.canPairForChange) && (
                    <button class="btn small" onClick={() => void openPairModal(p.id, p.grantId)} disabled={busy}>
                      {p.canPairForChange ? "换版告知 · 本人手机扫码绑定" : "手机扫码绑定"}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>

          {selectedProfile && !active && <section class="card">
            <p role="status">{suspendedHint(selectedProfile)}</p>
            <button class="btn" onClick={() => onNavigate?.("docs")}>查阅已保存资料</button>
            <HistoryPanel key={selectedProfile.id} id={selectedProfile.id} />
            {profileDetail?.id === selectedProfile.id && <details><summary>查看原档案数据</summary>
              <pre style={{whiteSpace:"pre-wrap", overflowWrap:"anywhere"}}>{JSON.stringify(profileDetail.profile, null, 2)}</pre>
            </details>}
            {error && <button class="btn" onClick={() => void loadSelected()}>重新加载档案</button>}
          </section>}
          {selectedProfile?.canChangeMember && <MemberPanel key={selectedProfile.id + ":" + selectedProfile.version}
            profile={selectedProfile} onSaved={async () => {
              setPairModal(null);
              await onRefreshProfiles();
              await loadCommon();
              setNotice("本人账号关系已更新。请通知受影响的账号重新登录，核对告知、配对和课程，并请部署者重新备份。");
            }} />}

          {selectedProfile?.withdrawRequestedAt && controls && (
            <div class="banner danger" role="status">
              <strong>{selectedProfile.code} {String(selectedProfile.withdrawRequestedAt).slice(0, 10)} 撤回了同意</strong>
              <span>已经停课、停助手，也不再收练习记录。问过本人：确实不用了就删掉；点错了，请{selectedProfile.age === "a13" ? "监护人和本人都重新看完健康信息、各确认一次" : "本人重新看完健康信息、再确认一次"}就恢复（出课之前安全须知也要重新确认）。</span>
              <div><button type="button" class="btn small danger-solid" onClick={() => { setNotice(null); setWithdrawing(selectedProfile); }}>删除这份档案</button></div>
            </div>
          )}

          {active && selectedProfile?.adultPending && <div class="banner info">本人已接收。请在评估与复盘完成成人换版后再绑定手机。若不再使用，可在本页下方撤回并删除。
            <button class="btn" onClick={()=>onNavigate?.("assess")}>去换版</button></div>}
          {active && selectedProfile && !selectedProfile.adultPending && <ConsentPanel key={selectedProfile.id + ":" + selectedProfile.grantId} profile={selectedProfile} onChanged={() => { setNotice(null); void onRefreshProfiles(); void loadSelected(); }} />}

          {active && selectedProfile?.canManage && !selectedProfile.adultPending && !selectedProfile.withdrawRequestedAt && profileDetail?.id === selectedProfile.id &&
            <ScreeningUpdate missing={profileDetail.missingScreening>0} key={selectedProfile.id + ":" + profileDetail.version} id={selectedProfile.id}
              version={profileDetail.version} screening={profileDetail.profile.screening}
              onSaved={() => { void onRefreshProfiles(); void loadSelected(); }} />}
          {active && selectedProfile?.canManage && profileDetail?.id === selectedProfile.id && !selectedProfile.withdrawRequestedAt &&
            ["a18", "a40", "a65"].includes(selectedProfile.age ?? "") &&
            <ManagementPanel key={selectedProfile.id + ":" + profileDetail.version} id={selectedProfile.id}
              senior={selectedProfile.age === "a65"} onSaved={() => {
                setNotice("已保存。请核对作废的课程，重新发布并同步手机。");
                void onRefreshProfiles(); void loadSelected();
              }} />}
          {active && selectedProfile?.canManage && profileDetail?.id !== selectedProfile.id && (
            error ? <button class="btn" onClick={() => void loadSelected()}>重新加载档案</button> : <p>正在加载档案设置…</p>
          )}
          {active && selectedProfile && !selectedProfile.adultPending && selectedProfile.canManage && profileDetail?.id === selectedProfile.id && (
            <div class="two-col">
              <form class="section main" onSubmit={handleSaveEdit}>
                <h2>{selectedProfile.code} 的设置</h2>
                <div class="grid-2">
                  <label class="field2" for="ed-wake">
                    平时几点起床
                    <input id="ed-wake" type="time" value={editWake} onInput={(e) => setEditWake((e.target as HTMLInputElement).value)} />
                  </label>
                  <div class="field2">
                    上床时间<span class="hint">按公式算，改起床时间会跟着变</span>
                    <span class="num" style={{ fontSize: "24px", color: "var(--accent-strong)" }}>{editBedtime || "—"}</span>
                    {bedtimeHint && <p class="hint">以上用于打卡。{bedtimeHint}</p>}
                  </div>
                </div>

                {(selectedProfile.age === "a18" || selectedProfile.age === "a40") && (
                  <div class="field2">
                    体重、腰围记不记<span class="hint">出现节食、焦虑就停记：以前记的保留，之后不再记。改为不记或停记时，涉及的本周目标退回保持。保存后请重新核对计划和课程</span>
                    <Pills label="体重、腰围记不记" value={editBody} options={[{ value: "记", label: "记" }, { value: "不记", label: "不记" }, { value: "停记", label: "停记" }]}
                      onChange={(v) => setEditBody(v as "记" | "不记" | "停记")} />
                  </div>
                )}

                <div class="field2">
                  医生同意按这份计划练了吗
                  <Pills label="医生同意了吗" value={editDoctor} options={[{ value: "是", label: "同意了" }, { value: "否", label: "还没有" }]} onChange={(v) => setEditDoctor(v as "是" | "否")} />
                </div>
                {editDoctor === "是" && (
                  <label class="field2" for="ed-dd" style={{ maxWidth: "240px" }}>
                    医生同意的日期
                    <input id="ed-dd" type="date" value={editDoctorDate} max={dateInZone(new Date(), selectedProfile.timezone)} onInput={(e) => setEditDoctorDate((e.target as HTMLInputElement).value)} />
                  </label>
                )}

                <EquipmentChoices groups={groups} choices={choices} onChange={setEditedChoices} />
                {conds.length > 0 && (
                  <div class="stack" style={{ gap: "12px" }}>
                    <div class="field2">
                      训练条件<span class="hint">只记是 / 否；没确认的按保守的版本排课。改了以后到「排课」重新发课</span>
                    </div>
                    {conds.map((x) => (
                      <div key={x.name} class="field2">
                        {x.ask}{x.perSession ? "（每次练之前手机上还会再问）" : ""}
                        <Pills label={x.ask} value={editConds[x.name] ?? "没确认"}
                          options={[{ value: "是", label: "是" }, { value: "否", label: "否" }, { value: "没确认", label: "没确认" }]}
                          onChange={(v) => setEditConds((cur) => ({ ...cur, [x.name]: v as "是" | "否" | "没确认" }))} />
                        {typeof x.bmiAtLeast === "number" && (
                          <BmiCheck line={x.bmiAtLeast} idPrefix={`ed-bmi-${x.name}`} onResult={(yes) => setEditConds((cur) => ({ ...cur, [x.name]: yes ? "是" : "否" }))} />
                        )}
                      </div>
                    ))}
                  </div>
                )}

                <div class="field2">
                  一起吃饭的人数（含本人）
                  <p class="hint">只记各年龄段人数。同一年龄段有几人就填几人。改动后旧菜单留作历史，使用前要按新人数核对。</p>
                  {profileDetail.profile?.householdNeedsReview && <p class="banner warn">旧记录不能确定同龄人数和是否含本人。请逐项核对，即使人数相同也要勾选后保存。</p>}
                  {!savedMembers.includes(selectedProfile.age ?? "") && <p>保存菜单前请补齐人数，包含本人。其他设置可以单独保存。</p>}
                  <div role="group" aria-label="一起吃饭的人数（含本人）" style={{ display:"flex", flexWrap:"wrap", gap:"12px" }}>
                    {ages.map(([age, label]) => (
                      <label key={age} class="field">
                        <span>{label}{age === selectedProfile.age ? "（含本人）" : ""}</span>
                        <input type="number" min="0" max="20" step="1" inputMode="numeric" value={shown[age]} disabled={busy}
                          onInput={e => { setCounts({...shown, [age]: e.currentTarget.value}); setVerified(false); }} />
                      </label>
                    ))}
                  </div>
                  <p aria-live="polite">{household.error ?? `共 ${household.members?.length} 人，含本人。`}</p>
                  <label>
                    <input type="checkbox" checked={verified} disabled={busy || !!household.error}
                      onChange={e => setVerified(e.currentTarget.checked)} /> 已核对各年龄段人数，含本人，随设置一起保存
                  </label>
                  {changingMembers && <button type="button" class="btn small" disabled={busy}
                    onClick={() => { setCounts(null); setVerified(false); }}>放弃人数修改</button>}
                </div>

                <button class="btn primary big" type="submit" disabled={busy || incomplete || missingChoices || (editDoctor === "是" && !editDoctorDate)} style={{ alignSelf: "flex-start" }}>
                  保存设置
                </button>
              </form>

              <div class="section side">
                <h2>规则核对</h2>
                {auditData?.issues?.length ? (
                  <div class="stack">
                    {auditData.issues.slice(0, 8).map((iss, idx) => (
                      <div class={`notice ${iss.level === "error" ? "danger" : "warn"}`} key={idx}>{iss.message}</div>
                    ))}
                  </div>
                ) : (
                  <div class="notice ok">这份档案和记录照规则核对没有问题。</div>
                )}
                <details>
                  <summary class="h3" style={{ cursor: "pointer" }}>操作留痕（最近 15 条）</summary>
                  <div style={{ maxHeight: "240px", overflowY: "auto", marginTop: "8px" }}>
                    <table class="tbl">
                      <thead>
                        <tr><th>时间</th><th>做了什么</th></tr>
                      </thead>
                      <tbody>
                        {(auditData?.auditLogs ?? []).slice(0, 15).map((l) => (
                          <tr key={l.id}>
                            <td class="num">{String(l.createdAt).replace("T", " ").slice(0, 16)}</td>
                            <td>{ACTIONS[l.action] ?? l.action}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              </div>
            </div>
          )}

          {selectedProfile && controls && (
            <div class="section danger-zone">
              <div class="row-between">
                <div class="stack" style={{ gap: "4px", flex: "1 1 420px" }}>
                  <h2 style={{ margin: 0, fontSize: "19px" }}>不想用了</h2>
                  <span class="muted">撤回同意，删掉这份档案、练习记录、复盘、评估、助手对话，绑定的手机也会失效。{selectedProfile.isManaged ? "代管的档案，照本人或监护人的意思来；本人也可以自己在手机的设置里撤回。" : ""}</span>
                </div>
                <button type="button" class="btn danger" onClick={() => { setNotice(null); setWithdrawing(selectedProfile); }}>撤回并删除…</button>
              </div>
            </div>
          )}

        </>
      )}

      {!withdrawing && (!showCreate || !profiles.length) && (
        <div class="section">
          <div class="row-between">
            <h2>登录和绑定的设备（{devices.length}）</h2>
            <button class="btn small" onClick={() => void loadCommon()}>刷新</button>
          </div>
          <div style={{ overflowX: "auto" }}>
            <table class="tbl">
              <thead>
                <tr><th>设备</th><th>类型</th><th>能看的档案</th><th>最近用过</th><th><span class="sr-only">操作</span></th></tr>
              </thead>
              <tbody>
                {devices.map((d) => (
                  <tr key={d.id}>
                    <td>{d.deviceName || "没起名的设备"} {d.isCurrent && <span class="tag ok">这台</span>}</td>
                    <td>{KIND_NAME[d.kind] ?? d.kind}</td>
                    <td>{d.boundProfileCode ?? "这个账号能看的全部"}</td>
                    <td class="num">{String(d.lastUsedAt).replace("T", " ").slice(0, 16)}</td>
                    <td>
                      {!d.isCurrent && (
                        <button class="btn small danger" onClick={() => void revokeDevice(d.id)} disabled={busy}>下线</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {pairModal && (
        <div class="modal-mask" onClick={() => setPairModal(null)}>
          <div class="modal-box" role="dialog" aria-label={`扫码绑定手机 · ${pairModal.profileCode}`} onClick={(e) => e.stopPropagation()}>
            <div class="row-between">
              <h2 class="h2">扫码绑定手机 · {pairModal.profileCode}</h2>
              <button class="btn small" onClick={() => setPairModal(null)}>关闭</button>
            </div>
            <p class="muted" style={{ margin: 0 }}>
              绑定码只能用一次，5 分钟内有效。请交给「{pairModal.profileCode}」本人当面扫码。绑定后只能访问这份档案，可按权限确认、跟练和提交记录。
            </p>
            <div class="qr-wrap">
              {(() => {
                try {
                  const qr = qrSvgPath(pairModal.payload);
                  return (
                    <svg width="220" height="220" viewBox={`0 0 ${qr.size} ${qr.size}`} role="img" aria-label="手机扫码配对二维码">
                      <rect width={qr.size} height={qr.size} fill="#FFFFFF" />
                      <path d={qr.path} fill="#1D2B24" />
                    </svg>
                  );
                } catch {
                  return <div class="muted">服务地址太长，画不出二维码：在手机上手动输入下面的绑定码。</div>;
                }
              })()}
            </div>
            <label class="field2" for="pair-code">
              或者手动输入绑定码
              <input id="pair-code" type="text" readOnly value={pairModal.code} />
            </label>
          </div>
        </div>
      )}
    </div>
  );
}
