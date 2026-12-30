import { siteRoot } from "../lib/site.ts";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { dateInZone, uncoveredChoiceGroups, type ChoiceGroup } from "@yangxia/course-core";
import { EquipmentChoices, equipmentOptions } from "../components/EquipmentChoices.tsx";
import { BmiCheck } from "../components/BmiCheck.tsx";
import { Pills } from "../components/Pills.tsx";
import { ScheduleReturn, useScheduleTask, taskFocus, type ScheduleTask } from "../components/ScheduleTask.tsx";
import { apiRequest, formatApiError } from "../lib/api.ts";
import { controlsIdentity, healthPaused, minor, relationship, suspendedHint } from "../lib/identity.ts";
import { HistoryPanel } from "./HistoryPanel.tsx";
import { MemberPanel } from "./MemberPanel.tsx";
import { qrSvgPath } from "../lib/qr.ts";
import type { AuthMe, NextSegmentResponse, ProfileSummary, ScheduleCheckItem, TabId } from "../types.ts";
import { ScreeningUpdate } from "./ScreeningUpdate.tsx";
import { HandoverPanel } from "./HandoverPanel.tsx";
import { ManagementPanel } from "./ManagementPanel.tsx";
import { ConsentPanel } from "./ConsentPanel.tsx";
import { FirstEntry, PreparationList, usePreparations, useEntryRepair, bindingCaution } from "./PreparationList.tsx";
import { PreparationWizard } from "./PreparationWizard.tsx";
import { isAdult, readPreparation, type ResumeSource, type PreparationCallbacks } from "../lib/preparation.ts";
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
  "profile.screening_pending": "报告身体情况变化，暂停原资格",
  "profile.playback_update": "改播放偏好",
  "profile.entry_start": "首次入门并开始第 1 周",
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
  goal,
  onReturnSchedule,
  resumeId,
  onResumeConsumed,
  onWizardActive,
  onRecords,
  fromPending,
  sendsTo,
}: {
  me: AuthMe;
  profiles: ProfileSummary[];
  selectedProfile: ProfileSummary | null;
  onSelectProfile: (id: string) => void;
  onRefreshProfiles: (signal?: AbortSignal) => Promise<void>;
  /** 一段练完、能开下一段时，去"评估与复盘"开。 */
  onNavigate?: (tab: TabId) => void;
  goal?: ScheduleTask;
  onReturnSchedule?: () => void;
  resumeId?: string;
  onResumeConsumed?: () => void;
  onWizardActive?: (active: boolean) => void;
  onRecords?: (annual:boolean, target?: ScheduleCheckItem["historyTarget"]) => void;
  fromPending?:boolean;
  /** 健康信息会发给谁（没配置大模型是 null，没读到是 undefined）。 */
  sendsTo: string | null | undefined;
}) {
  // 阶段 9-0b：最后一段练完、做了段末 / 周期末评估，这里提示去开下一段（开在"评估与复盘"那张卡上）
  const active = selectedProfile?.identityState === "active";
  const blockedHealth=healthPaused(selectedProfile);
  const mayRead=!!selectedProfile && !blockedHealth && !selectedProfile.adultPending && (active || selectedProfile.identityState==="history");
  const [consentRefresh,refreshConsent] = useState(0);
  const controls = selectedProfile && controlsIdentity(selectedProfile, me.user.id);
  const [localTarget,setLocalTarget] = useState<ScheduleCheckItem>();
  const localTask = useScheduleTask(localTarget);
  const locate=(target:"entry"|"consent"|"screening")=>setLocalTarget({
    target,code:"REPAIR_STEP",role:"本人",level:"notice",affects:[],message:"核对原档案",
  });
  const [editingScreen, setEditingScreen] = useState<{ version?: number } | null>(null);
  const entry=useEntryRepair(selectedProfile,mayRead);
  const repair=entry.repair;
  const possibleEntry = !!selectedProfile && active && !selectedProfile.withdrawRequestedAt && !selectedProfile.adultPending && isAdult(selectedProfile.age) && !repair?.complete &&
    (!repair || repair.eligible || !!repair.needsScreening || !!repair.missingScreening || repair.blockedReason==="consent");
  const task = localTask ?? (active && (!selectedProfile?.withdrawRequestedAt || goal?.target==="consent") && !selectedProfile?.adultPending &&
    (selectedProfile?.canManage || goal?.target === "consent" || goal?.target === "profile") ? goal : undefined);
  const destination = (target: ScheduleCheckItem["target"]) => task?.target === target ? task : undefined;
  const [nextSeg, setNextSeg] = useState<NextSegmentResponse | null>(null);
  useEffect(() => {
    setNextSeg(null);
    if (!active || !mayRead || !selectedProfile?.canManage) return;
    let live = true;
    apiRequest<NextSegmentResponse>(`/api/profiles/${selectedProfile.id}/next-segment`).then((r) => { if (live) setNextSeg(r); }).catch(() => {});
    return () => { live = false; };
  }, [selectedProfile?.id, active, mayRead, selectedProfile?.currentSegment?.n, selectedProfile?.version]);
  const [devices, setDevices] = useState<any[]>([]);
  const [auditData, setAuditData] = useState<{ issues: any[]; auditLogs: any[] } | null>(null);
  const [profileDetail, setProfileDetail] = useState<any>(null);
  const [users, setUsers] = useState<any[]>([]);

  const list = usePreparations(!me.isTeen);
  const [creating, setShowCreate] = useState<boolean | undefined>(fromPending ? false : undefined);
  const [source, setSource] = useState<ResumeSource>();
  const showCreate = !!source || (creating ?? (!resumeId && !profiles.length && !me.isTeen && !list.error && list.items?.length === 0));
  useLayoutEffect(() => {
    setSource(undefined);
    setLocalTarget(undefined);
    setEditingScreen(null);
  }, [selectedProfile?.id, selectedProfile?.grantId, mayRead]);
  useLayoutEffect(() => {
    if (!source || source.saved?.agedOut) return;
    onWizardActive?.(true);
    return () => onWizardActive?.(false);
  }, [source, onWizardActive]);
  const [withdrawing, setWithdrawing] = useState<ProfileSummary | null>(null);
  useLayoutEffect(() => setWithdrawing(null), [selectedProfile?.id]);
  const [pairModal, setPairModal] = useState<{ caution:boolean; code: string; profileCode: string; expiresAt: string; payload: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const scopedNotice = useRef<string | null>(null);
  const setProfileNotice = (message: string) => {
    scopedNotice.current = message;
    setNotice(message);
  };
  useLayoutEffect(() => {
    setNotice(previous => previous === scopedNotice.current ? null : previous);
    scopedNotice.current = null;
  }, [selectedProfile?.id, selectedProfile?.grantId, mayRead]);
  const [receipt, setReceipt] = useState<{ id: string; message: string; annual?: boolean; savedOnly?: boolean; startedOn?: string }>();
  const [resumeError, setResumeError] = useState("");
  // 新建前没有正式档案编号。等本次刷新读到对应本人的代号，再切换档案、给出第一练入口。
  const pendingStart = useRef<{ id: string; code: string; startedOn: string; message: string }>();
  useLayoutEffect(() => {
    const pending = pendingStart.current;
    if (!pending) return;
    pendingStart.current = undefined;
    const created = profiles.find(p => p.id === pending.id);
    if (!created || created.code !== pending.code || created.isManaged || created.ownerUserId !== me.user.id ||
        created.identityState !== "active" || created.withdrawRequestedAt || created.adultPending) {
      setResumeError(`未能核对「${pending.code}」的开始结果。请先在本页查看正式档案和“待开始”列表，不要重复提交。`);
      return;
    }
    setReceipt(pending);
    setNotice(pending.message);
    onSelectProfile(created.id);
  }, [profiles]);
  const hasReceipt = receipt && notice === receipt.message;
  const completed = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!hasReceipt || receipt.id !== selectedProfile?.id) return;
    completed.current?.focus({ preventScroll: true });
    completed.current?.scrollIntoView({ block: "center" });
  }, [hasReceipt, selectedProfile?.id]);
  // 启用后待开始列表可能变空，删除结果须独立保留。
  const [lateDelete, setLateDelete] = useState<{ id: string; code: string; message: string }>();
  // 排课页只传记录编号。到这里重新核对当前账号可继续的列表，再取最新内容。
  useEffect(() => {
    if (!resumeId || (!me.isTeen && !list.items && !list.error)) return;
    let live = true;
    const resume = async () => {
      try {
        const available = list.items?.filter(p => !p.deleteOnly);
        if (list.error) throw new Error(list.error);
        if (me.isTeen || available?.length !== 1 || available[0].id !== resumeId)
          throw new Error("待开始记录已变化，请在本页重新核对。");
        const saved = await readPreparation(resumeId);
        if (saved.deleteOnly || saved.id !== resumeId) throw new Error("当前账号无法继续这份准备记录。");
        if (live) setSource({ saved });
      } catch (e) {
        if (live) {
          setResumeError("未能打开准备记录。" + formatApiError(e));
          list.refresh();
          void onRefreshProfiles();
        }
      } finally {
        if (live) {
          setShowCreate(false);
          onResumeConsumed?.();
        }
      }
    };
    void resume();
    return () => { live = false; };
  }, [resumeId, list.items, list.error, me.isTeen]);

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
  const cardioItem = task?.code === "CARDIO_CONDITION" && conds.find(c => c.name === "有氧问过医生");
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
  const [conditionChange, setConditionChange] = useState<"changed" | "correction">();
  const [changeUncertain, setChangeUncertain] = useState(false);
  const screeningPending = !!editingScreen || profileDetail?.profile?.screening?.recheckPending === true;
  const stopOnly = screeningPending && isAdult(selectedProfile?.age) &&
    profileDetail?.profile?.body === "记" && editBody !== "记";
  const needsChoice = isAdult(selectedProfile?.age) && ["高血压", "骨质疏松"].some(
    name => editConds[name] === "是" && profileDetail?.profile?.conditions?.[name] !== true,
  );
  const reportChange = needsChoice && conditionChange === "changed";
  const holdClearance = screeningPending || changeUncertain || needsChoice;
  const cannotSave = busy || changeUncertain || (stopOnly ? !!editingScreen && !editingScreen.version :
    screeningPending || (needsChoice && !conditionChange) ||
    (!reportChange && (incomplete || missingChoices || (!holdClearance && editDoctor === "是" && !editDoctorDate))));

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
  // 报告变化只保存训练条件。保留本页未提交的作息、器材等编辑，仅限同档同次保存返回的版本。
  const loadSelected = async (retainDraftAt?: number) => {
    if (currentId.current !== selectedProfile?.id) return;
    const ticket = ++request.current;
    setProfileDetail(null);
    setEditingScreen(null);
    setConditionChange(undefined);
    setChangeUncertain(false);
    setAuditData(null);
    if (retainDraftAt === undefined) {
      setEditWake("");
      setEditBedtime("");
    }
    setError(null);
    if (!selectedProfile || !selectedProfile.canManage || !mayRead) {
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
      setConds(cs.conditions);
      setEditConds(Object.fromEntries(cs.conditions.map((x) => [x.name, typeof det.profile?.conditions?.[x.name] !== "boolean" ? "没确认" : det.profile.conditions[x.name] ? "是" : "否"])));
      setProfileDetail(det);
      setAuditData(aud);
      if (retainDraftAt === undefined || det.version !== retainDraftAt) {
        setEditedChoices(null);
        setCounts(null);
        setVerified(false);
        setEditBody(det.profile?.body ?? "不记");
        setEditWake(det.profile?.wake ?? "");
        setEditBedtime(det.profile?.bedtime ?? "");
      }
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
  }, [selectedProfile?.id, selectedProfile?.grantId, selectedProfile?.canManage, active, mayRead, consentRefresh]);

  // 改了起床时间就按公式重算上床时间
  useEffect(() => {
    setBedtimeHint("");
    if (!mayRead || !selectedProfile?.stage || !/^\d{2}:\d{2}$/.test(editWake)) return;
    let live = true;
    apiRequest<{ bedtime: string; note: string }>("/api/bedtime", { method: "POST", body: { stage: selectedProfile.stage, wake: editWake } })
      .then((r) => { if (live) { setEditBedtime(r.bedtime); setBedtimeHint(r.note); } })
      .catch(() => {});
    return () => { live = false; };
  }, [editWake, selectedProfile?.stage, selectedProfile?.id, mayRead]);

  const handleSaveEdit = async (e: Event) => {
    e.preventDefault();
    if (!mayRead || cannotSave || !selectedProfile?.canManage || profileDetail?.id !== selectedProfile.id || currentId.current !== selectedProfile.id) return;
    const ticket = request.current;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (stopOnly) {
        // 正在核对安全情况仍可停记。仅交本次决定，不能带上其余草稿或解除重筛。
        const saved = await apiRequest<{ version: number }>(`/api/profiles/${selectedProfile.id}`, {
          method: "PATCH", grantId: selectedProfile.grantId,
          body: { expectedVersion: editingScreen?.version ?? profileDetail.version, patch: { body: editBody } },
        });
        if (ticket !== request.current) return;
        setProfileNotice("已停止记录体重和腰围。仍须完整重筛，其他设置未提交。");
        void onRefreshProfiles();
        await loadSelected(saved.version);
        locate("screening");
        return;
      }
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
        if (needsChoice) delete nextConds.有氧问过医生;
        patch.conditions = nextConds;
      }
      const before = profileDetail.profile?.screening ?? {};
      const cleared = editDoctor === "是";
      if (!holdClearance && (cleared !== (before.doctorCleared === true) || (cleared && editDoctorDate !== before.doctorDate))) {
        const next: Record<string, any> = { ...before, doctorCleared: cleared };
        if (cleared) next.doctorDate = editDoctorDate;
        else delete next.doctorDate;
        patch.screening = next;
      }
      const saved = await apiRequest<{ version: number }>(`/api/profiles/${selectedProfile.id}`, {
        method: "PATCH",
        signal: reportChange ? AbortSignal.timeout(20000) : undefined,
        body: {
          expectedVersion: profileDetail.version,
          conditionChange: needsChoice ? conditionChange : undefined,
          patch: reportChange ? { conditions: patch.conditions } : patch,
        },
      });
      if (ticket !== request.current) return;
      if (reportChange) {
        setProfileNotice("已报告变化并保存训练条件。请先重新筛查，其他设置如有修改请在核对后另存。");
        locate("screening");
        void onRefreshProfiles();
        await loadSelected(saved.version);
        return;
      }
      task?.saved();
      setProfileNotice(needsChoice ? "已保存更正。请核对筛查和医生意见，按当前限制处理已发布课程。" :
        editedChoices === null ? "档案设置已保存" : "器材已更新。请到排课页核对作废课程，重新发课并同步手机。");
      onRefreshProfiles();
      await loadSelected();
    } catch (err) {
      if (ticket === request.current) {
        if (reportChange) setChangeUncertain(true);
        setError(formatApiError(err));
      }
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
        serverUrl: siteRoot,
        code: res.code,
        profileCode: res.profileCode,
      });
      const target=profiles.find(p=>p.id===pid);
      const caution=!!target && isAdult(target.age) && (healthPaused(target) || (target.currentSegment?.n===1 && target.currentSegment.week===1)) &&
        (pid!==selectedProfile?.id || possibleEntry);
      if (ticket === pairing.current) setPairModal({ caution,code: res.code, profileCode: res.profileCode, expiresAt: res.expiresAt, payload });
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

  const closeWizard = () => {
    setShowCreate(false); setSource(undefined); list.refresh();
  };
  const callbacks: PreparationCallbacks = {
    onCancel() {
      closeWizard();
      if (source?.repair) {
        entry.reload();
        void onRefreshProfiles();
        void loadSelected();
        locate("entry");
      }
    },
    onRecheck(id) {
      if (currentId.current!==id) return;
      task?.saved();
      goal?.saved();
      closeWizard();
      entry.reload();
      locate("screening");
      void onRefreshProfiles();
      void loadSelected();
    },
    onReconcile(id) {
      closeWizard();
      void onRefreshProfiles();
      if (id) onSelectProfile(id);
      setNotice(id ? "请先暂停训练，到本页的“请补齐安全筛查”点“打开筛查”，核对全部答案并保存。" :
        "刚才的操作没有收到确认，请先核对待开始列表和正式档案。安全情况变化时请暂停训练并重新核对筛查。");
    },
    onSaved(code, newZone, savedPart) {
      closeWizard();
      const retained = savedPart === "assessment" ? "完整入门评估已保留，回来先核对变化。" :
        savedPart === "preparation" ? "只保留前面的资料，未完成的实测不保存。" : "";
      setNotice(newZone
        ? "「" + code + "」的时区已改为 " + newZone.timezone + "，当地今天是 " + newZone.today + "。" +
          (newZone.agedOut ? "已满 65 岁，请在待开始中按长者要求重新办理。" : "已保存的日期不变，请在待开始中重新打开并核对。")
        : "已保存「" + code + "」的准备进度。" + retained + "第 1 周还没开始。下次在“家庭与档案 → 待开始”点“继续准备”。");
    },
    onRepairSaved(id) {
      if (currentId.current !== id) return;
      task?.saved();
      goal?.saved();
      closeWizard();
      entry.reload();
      // 真机浏览器可能沿用长表单的滚动位置。保存成功后定位回执，避免停在无关的告知区。
      const annual = source?.repair?.annual;
      const code = source?.repair?.input.code ?? selectedProfile?.code;
      const place = code ? "家庭与档案 → " + code + " 的设置" : "家庭与档案 → 本档案的设置";
      const message = annual
        ? "已保存核实过的事项，第 1 周还没开始。下次在“" + place + "”点“继续补办”。"
        : "已保存本次入门前提和日期，原开始日不变。下次从“" + place + "”继续办理。";
      setReceipt({ id, message, annual, savedOnly: true });
      setNotice(message);
      void onRefreshProfiles();
      void loadSelected();
    },
    onCreated(id, code, todo, startedOn) {
      task?.saved();
      goal?.saved();
      closeWizard();
      const annual=source?.repair?.annual;
      const message = startedOn ? "已建档「" + code + "」。第 1 周从 " + startedOn + " 开始，尚未发布课程。" :
        (annual ? "已为「"+code+"」补办年度复评和入门评估。" : source?.repair ? "已完成「" + code + "」的首次入门。" : "已建档「" + code + "」。") +
          (todo ?? "") + "尚未发布课程。请到排课中心核对下一步。";
      if (startedOn) {
        setNotice(null);
        setResumeError("");
        pendingStart.current = { id, code, message, startedOn };
        void onRefreshProfiles(AbortSignal.timeout(20000));
        return;
      }
      setReceipt({ id, message, annual });
      setNotice(message);
      void onRefreshProfiles();
      onSelectProfile(id);
      if (source?.repair) { entry.reload(); void loadSelected(); }
    },
  };
  const resume = (s:ResumeSource) => { setSource(s); setNotice(null); setResumeError(""); };

  // 只有明确点击某一份档案的联办按钮才直接继续。返回、重读和授权变化不得自动再次打开。
  const handled = useRef<ScheduleTask>();
  useEffect(()=>{
    if(!goal || handled.current===goal || goal.target!=="entry" ||
        (goal.reason!=="补办入门和年度复评" && goal.reason!=="继续补办")) return;
    if(entry.loading) return;
    handled.current=goal;
    if(entry.id && repair?.annual && repair.eligible && !showCreate && !withdrawing) {
      resume({repair,profileId:entry.id});
    }
  },[goal, entry.id, entry.loading, repair]);

  const afterScreening=(savedVersion: number)=>{
    setEditingScreen(null);
    task?.saved();
    goal?.saved();
    const annual=repair?.annual;
    entry.reload();
    void onRefreshProfiles();
    void loadSelected(screeningPending ? savedVersion : undefined);
    if (screeningPending) setProfileNotice("已保存本次筛查。请先核对仍需办理的事项，其他设置如有修改请另存。");
    if(annual){
      setProfileNotice("已保存本次筛查，请在本档案的设置继续补办。");
      locate("entry");
    }
  };
  if (pendingStart.current) return <p class="muted" role="status">正在核对建档结果…</p>;
  if (resumeId && !source) return <p class="muted" role="status">正在核对待开始记录…</p>;
  if (!profiles.length && !me.isTeen && !list.items && !list.error && !showCreate)
    return <p class="muted" role="status">正在读取待开始记录…</p>;
  // 子步骤只替换定位目标。普通导航及专用返回按钮共用同一份未保存状态。
  const leaveTask = goal ?? task;
  return (
    <div class="stack" style={{ gap: "18px" }} {...(!showCreate && !withdrawing ? leaveTask?.capture : undefined)}>
      {!showCreate && !withdrawing && <ScheduleReturn task={leaveTask?.code==="OPEN_PROFILE" ? undefined : leaveTask} fromAssessment={goal?.code==="ENTRY_FROM_ASSESS"} onReturn={onReturnSchedule} />}
      {resumeError && !showCreate && !withdrawing && <p class="banner danger" role="alert">{resumeError}</p>}
      {withdrawing && withdrawing.id === selectedProfile?.id && (
        <WithdrawView key={withdrawing.id} profile={withdrawing} onCancel={() => { setWithdrawing(null); void onRefreshProfiles(); }} onDone={async (msg) => {
          // 删除最后一份档案也要停留在回执处，不能自动把人带进建档向导。
          setShowCreate(false);
          await onRefreshProfiles();
          if (lateDelete?.id === withdrawing.id) setLateDelete(undefined);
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
            <button class="btn primary" disabled={!list.items || !!list.error} onClick={() => { setNotice(null); setShowCreate(true); }}>新建档案</button>
          )}
        </div>
      )}

      {!showCreate && !withdrawing && lateDelete && (
        <div class="banner danger" role="alert">
          <strong>「{lateDelete.code}」{lateDelete.message}</strong>
          <span>请先暂停训练。如需继续使用，请由管理者重新核对安全筛查。</span>
          <div class="row">
            {selectedProfile?.id !== lateDelete.id && profiles.some(p => p.id === lateDelete.id) && (
              <button type="button" class="btn small" onClick={() => onSelectProfile(lateDelete.id)}>查看这份正式档案</button>
            )}
            <button type="button" class="btn small" onClick={() => setLateDelete(undefined)}>知道了</button>
          </div>
        </div>
      )}
      {hasReceipt && active && selectedProfile?.id === receipt.id && !selectedProfile.withdrawRequestedAt && (mayRead || (!receipt.annual && !receipt.savedOnly)) && !showCreate && !withdrawing && (
        <div class="banner ok" role="status" tabIndex={-1} ref={completed}>
          <strong>{notice}</strong>
          {receipt.savedOnly && <div class="row">
            <button class="btn" type="button" onClick={() => locate("entry")}>查看续办入口</button>
          </div>}
          {!receipt.savedOnly && receipt.annual && repair?.complete && repair.receipt?.annual && <span>第 1 周从 {repair.receipt.date} 开始。</span>}
          {!receipt.savedOnly && receipt.annual && entry.error && <div role="alert">未能读取办理回执。{entry.error}
            <button type="button" class="btn small" onClick={entry.reload}>核对办理结果</button>
          </div>}
          {receipt.startedOn && !selectedProfile.canManage && <span>请有管理权限的人在“排课中心”核对这份档案并安排第一练。</span>}
          {!receipt.savedOnly && mayRead && (!receipt.startedOn || selectedProfile.canManage) && onNavigate && <div class="row"><button class="btn primary" type="button" onClick={() => {
            onSelectProfile(receipt.id);
            onNavigate("schedule");
          }}>{receipt.startedOn ? "安排第一练" : "去排课"}</button>
            {receipt.annual && onRecords && <button class="btn" type="button" onClick={()=>onRecords(true)}>查看两份记录</button>}
          </div>}
        </div>
      )}
      {notice && !hasReceipt && !withdrawing && !showCreate && <div class="banner ok" role="status">{notice}</div>}
      {!showCreate && !withdrawing && !me.isTeen && (
        <PreparationList list={list} onContinue={resume}
          onDeleteStart={() => { setNotice(null); setShowCreate(false); }}
          onActivated={({ id, code }, message) => {
            setLateDelete({ id, code, message });
            void onRefreshProfiles();
            if (currentId.current === id) void loadSelected();
          }} />
      )}
      {fromPending && !selectedProfile && !showCreate && !withdrawing && !list.error && !list.items?.length && <p class="banner info" role="status">
        {!list.items ? "正在读取待开始记录…" : "这个账号没有待开始记录。请核对原来的站点和账号。"}
        {profiles.length>0 && "要查看正式档案，请在页面上方选择对应代号。"}
      </p>}
      {!fromPending && !profiles.length && !list.error && !list.items?.length && !showCreate && !lateDelete && !resumeError && <p class="banner info" role="status">
        当前账号暂无可用档案。若已有档案，请联系持有人核对本人关联和档案状态。仍可在本页查看登录设备并让其他设备下线。
        {me.isTeen && "青少年账号在解除关联或删档后仍受限。成年后优先由双方办理档案交接。原档已删除且无法交接时，请本人和原监护人联系部署者当面核实。"}
      </p>}
      {!showCreate && !withdrawing && <HandoverPanel key={me.user.id+":"+selectedProfile?.id+":"+selectedProfile?.version}
        profile={active && selectedProfile?.ownerUserId===me.user.id ? selectedProfile : null} username={me.user.username}/>}
      {error && (
        <div class="banner danger" role="alert" style={{ whiteSpace: "pre-wrap" }}>
          {error}
        </div>
      )}
      {!showCreate && !withdrawing && mayRead && !holdClearance && nextSeg && nextSeg.segment !== null && ["ready", "doctor", "unsupported", "blocked"].includes(nextSeg.status) && (
        <div class={`banner ${nextSeg.status === "ready" ? "ok" : nextSeg.status === "doctor" ? "danger" : "info"}`} role="status">
          <strong>第 {nextSeg.segment} 段练完了{nextSeg.basis ? `（${nextSeg.basis.kind}评估：${nextSeg.basis.result}）` : ""}</strong>
          <span>{nextSeg.status === "ready" ? `可以开第 ${nextSeg.segment + 1} 段了：到"评估与复盘"选开法。` : nextSeg.message}</span>
          {onNavigate && <div><button type="button" class="btn small primary" onClick={() => onNavigate("assess")}>去"评估与复盘"</button></div>}
        </div>
      )}

      {showCreate && !me.isTeen && (source && !source.saved?.agedOut
        ? <PreparationWizard source={source} {...callbacks} />
        : <OnboardWizard
          seniorSource={source?.saved}
          onWizardActive={onWizardActive}
          username={me.user.username}
          isAdmin={me.user.role === "admin"}
          members={users.filter(u => u.id !== me.user.id && !u.disabled_at)}
          sendsTo={sendsTo}
          {...callbacks}
        />
      )}

      {!showCreate && !withdrawing && (
        <>
          {!fromPending && <div class="grid-3">
            {profiles.map((p) => (
              <div
                {...taskFocus(p.id === selectedProfile?.id ? destination("profile") : undefined, "card")}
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
                    {!healthPaused(p) && p.identityState==="active" && p.hasConflict && <span class="tag danger">有冲突</span>}
                  </div>
                </div>
                {p.canManage && <>
                  <div>持有人 {p.ownerUsername}{minor(p) ? "（登记监护人）" : ""}{p.isManaged ? " · 家庭管理员共同管理" : ""}</div>
                  <div>本人账号 {minor(p) || p.isManaged ? p.memberUsername ?? "未关联" : p.ownerUsername}</div>
                  <div class="muted">{minor(p) ? p.age === "a06" ? "登记监护人确认" : "登记监护人和孩子各自确认" : "使用者本人确认"}</div>
                </>}
                {!healthPaused(p) && (p.identityState==="active" || p.identityState==="history") && <>
                <div class="muted">{p.product ?? "还没选成品"}</div>
                <div class="muted">{p.currentSegment ? `第 ${p.currentSegment.n} 段 · 第 ${p.currentSegment.week} 周` : "还没开始"}</div>
                </>}
                {p.withdrawRequestedAt ? <span class="tag danger">本人撤回了，等删除</span>
                  : p.consentBlocked ? <span class="tag warn">缺确认，不出课</span>
                  : p.consentMissing > 0 ? <span class="tag info">有 {p.consentMissing} 条确认要重新看</span> : null}
                {p.id===selectedProfile?.id && p.identityState==="active" && !p.canManage && isAdult(p.age) &&
                   <p class="notice plain">这个账号不能修改原档。请管理这份档案的家人打开“家庭与档案”，与你当面办理。</p>}
                {!healthPaused(p) && p.identityState==="active" && isAdult(p.age) && p.canManage && p.currentSegment?.n===1 && p.currentSegment.week===1 &&
                 (p.id!==selectedProfile?.id || possibleEntry) &&
                  <p class="muted">{p.id!==selectedProfile?.id ? "若尚未完成入门，请先切到这份档案办理，暂不要绑定手机。" : bindingCaution}</p>}
                {p.id === selectedProfile?.id && task?.code === "PAIR_DEVICE" && <p class="muted">
                  核对代号后，点“手机扫码绑定”。若手机已连接，回到“今天”刷新即可。
                </p>}
                <div class="row">
                  <button class="btn small primary" onClick={() => onSelectProfile(p.id)} disabled={selectedProfile?.id === p.id}>
                    {selectedProfile?.id === p.id ? "正在看这份" : "切到这份"}
                  </button>
                  {p.identityState === "active" && !p.withdrawRequestedAt && controlsIdentity(p, me.user.id) && !p.adultPending && (p.age !== "a06" || p.canPairForChange) && (
                    <button class="btn small" onClick={() => void openPairModal(p.id, p.grantId)} disabled={busy}>
                      {p.canPairForChange ? "换版告知 · 本人手机扫码绑定" : "手机扫码绑定"}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>}

          {selectedProfile && !active && <section class="card">
            <p role="status">{suspendedHint(selectedProfile)}</p>
            {mayRead && <>
              <button class="btn" onClick={() => onNavigate?.("docs")}>查阅已保存资料</button>
              <HistoryPanel key={selectedProfile.id} id={selectedProfile.id} />
            </>}
            {mayRead && profileDetail?.id === selectedProfile.id && <details><summary>查看原档案数据</summary>
              <pre style={{whiteSpace:"pre-wrap", overflowWrap:"anywhere"}}>{JSON.stringify(profileDetail.profile, null, 2)}</pre>
            </details>}
            {mayRead && error && <button class="btn" onClick={() => void loadSelected()}>重新加载档案</button>}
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
          {active && selectedProfile && blockedHealth && !selectedProfile.adultPending &&
            <p class="notice plain">健康信息尚未确认或已撤回，暂不读取本档案的健康资料。请先核对下方告知。</p>}
          {active && selectedProfile && !selectedProfile.adultPending && <ConsentPanel key={selectedProfile.id + ":" + selectedProfile.grantId}
            task={destination("consent")} profile={selectedProfile} sendsTo={sendsTo} awaitingEntry={possibleEntry} onChanged={async () => {
              task?.saved(); goal?.saved(); setNotice(null);
              // 确认和撤回都可能来自另一台设备。先取最新摘要，不能按旧权限并行读取设置。
              const id=selectedProfile.id;
              await onRefreshProfiles();
              if(currentId.current!==id) return;
              refreshConsent(n=>n+1);
              if (possibleEntry && (repair?.annual || entry.needsConsent || blockedHealth)) locate("entry");
            }} />}

          {mayRead && active && selectedProfile?.canManage && !selectedProfile.adultPending && !selectedProfile.withdrawRequestedAt && profileDetail?.id === selectedProfile.id &&
            <ScreeningUpdate missing={profileDetail.missingScreening>0} key={selectedProfile.id + ":" + profileDetail.version} id={selectedProfile.id}
              recheckTicket={profileDetail.recheckTicket} senior={selectedProfile.age === "a65"}
              version={profileDetail.version} screening={profileDetail.profile.screening} task={destination("screening")}
              repair={repair} repairLoading={entry.loading} repairError={!!entry.error && !entry.needsConsent} onSaved={afterScreening}
              onPaused={version => setEditingScreen({ version })}
              onReload={()=>{
                entry.reload();
                setEditingScreen(null); locate("screening");
                void onRefreshProfiles();void loadSelected();
              }} />}
          {mayRead && active && !holdClearance && selectedProfile?.canManage && profileDetail?.id === selectedProfile.id && !selectedProfile.withdrawRequestedAt &&
            ["a18", "a40", "a65"].includes(selectedProfile.age ?? "") &&
            <ManagementPanel key={selectedProfile.id + ":" + profileDetail.version} id={selectedProfile.id}
              senior={selectedProfile.age === "a65"} task={destination("clearance")} onSaved={() => {
                task?.saved();
                setNotice("已保存。请核对作废的课程，重新发布并同步手机。");
                void onRefreshProfiles(); void loadSelected();
              }} />}
          {mayRead && active && selectedProfile?.canManage && profileDetail?.id !== selectedProfile.id && (
            error ? <button class="btn" onClick={() => void loadSelected()}>重新加载档案</button> : <p>正在加载档案设置…</p>
          )}
          {mayRead && active && selectedProfile && !selectedProfile.adultPending && selectedProfile.canManage && profileDetail?.id === selectedProfile.id && (
            <div class="two-col">
              <form class="section main" onSubmit={handleSaveEdit}>
                <h2>{selectedProfile.code} 的设置</h2>
                {isAdult(selectedProfile.age) && !selectedProfile.withdrawRequestedAt && !holdClearance &&
                  <FirstEntry key={selectedProfile.id + ":" + selectedProfile.version} task={destination("entry")} status={entry}
                    onContinue={resume} onScreen={()=>locate("screening")} onSchedule={()=>onNavigate?.("schedule")} onRecords={onRecords} onConsent={()=>locate("consent")} />}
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

                {holdClearance ? <div {...taskFocus(destination("doctor"), "notice warn")}>
                  {screeningPending ? "请先重新核对安全筛查，原医生同意不能沿用。" : "请先确认训练条件有无变化。医生同意和有氧加量意见需另行核对。"}
                </div> : <div {...taskFocus(destination("doctor"), "field2")}>
                  医生同意按这份计划练了吗
                  <Pills label="医生同意了吗" value={editDoctor} options={[{ value: "是", label: "同意了" }, { value: "否", label: "还没有" }]} onChange={(v) => setEditDoctor(v as "是" | "否")} />
                </div>}
                {!holdClearance && editDoctor === "是" && (
                  <label class="field2" for="ed-dd" style={{ maxWidth: "240px" }}>
                    医生同意的日期
                    <input id="ed-dd" type="date" value={editDoctorDate} max={dateInZone(new Date(), selectedProfile.timezone)} onInput={(e) => setEditDoctorDate((e.target as HTMLInputElement).value)} />
                  </label>
                )}

                <EquipmentChoices groups={groups} choices={choices} onChange={setEditedChoices} task={destination("choices")} />
                {conds.length > 0 && (
                  <div {...taskFocus(cardioItem ? undefined : destination("conditions"), "stack")} style={{ gap: "12px" }}>
                    <div class="field2">
                      训练条件<span class="hint">只记是 / 否。没确认的按保守的版本排课。改动后先核对筛查和限制，再到「排课」核对课程。</span>
                    </div>
                    {conds.map((x) => holdClearance && x.name === "有氧问过医生" ? null : (
                      <div key={x.name} {...taskFocus(x === cardioItem ? destination("conditions") : undefined, "field2")}>
                        {x.ask}{x.perSession ? "（每次练之前手机上还会再问）" : ""}
                        <Pills label={x.ask} value={editConds[x.name] ?? "没确认"}
                          options={["是", "否", "没确认"].map(value => ({ value, label: value, disabled: busy || screeningPending || changeUncertain }))}
                          onChange={(v) => {
                            if (v !== editConds[x.name] && (x.name === "高血压" || x.name === "骨质疏松")) {
                              setConditionChange(undefined);
                            }
                            setEditConds((cur) => ({ ...cur, [x.name]: v as "是" | "否" | "没确认" }));
                          }} />
                        {typeof x.bmiAtLeast === "number" && (
                          <BmiCheck line={x.bmiAtLeast} idPrefix={`ed-bmi-${x.name}`} onResult={(yes) => setEditConds((cur) => ({ ...cur, [x.name]: yes ? "是" : "否" }))} />
                        )}
                      </div>
                    ))}
                    {changeUncertain ? (
                      <div class="notice danger stack" role="alert">
                        <span>尚未确认变化是否已保存，请先暂停训练和测试。重新读取后核对训练条件和筛查状态。</span>
                        <button type="button" class="btn small" onClick={() => {
                          entry.reload();
                          void onRefreshProfiles();
                          void loadSelected();
                        }}>重新读取档案并核对</button>
                      </div>
                    ) : needsChoice && !screeningPending && (
                      <div class="notice warn stack">
                        <strong>上次筛查后，身体情况有变化吗？</strong>
                        <span>有多项时，只要一项有变化或拿不准，就先重新筛查。不必填写病名或药名。</span>
                        <Pills label="上次筛查后身体情况有变化吗" value={conditionChange ?? ""}
                          options={[
                            { value: "changed", label: "上次筛查后有变化或拿不准", disabled: busy },
                            { value: "correction", label: "仅补录或纠正，情况未变", disabled: busy },
                          ]}
                          onChange={v => setConditionChange(v as "changed" | "correction")} />
                        {reportChange && <span role="status">请先暂停训练和测试。保存后旧课失效，原医生同意不能沿用，请重新回答全部筛查题。本次只保存训练条件，其他修改请在核对后另存。</span>}
                        {conditionChange === "correction" && <span role="status">仅限上次筛查时已知且情况未变。若筛查答案也需更正，请先重新筛查。原有限制仍然有效。</span>}
                      </div>
                    )}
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

                {stopOnly && <p class="notice warn">只保存停记决定。安全筛查仍需从头核对，本页其他修改不会一起提交。</p>}
                <button class="btn primary big" type="submit" formNoValidate={reportChange || stopOnly} disabled={cannotSave} style={{ alignSelf: "flex-start" }}>
                  {stopOnly ? "仅保存停记决定" : reportChange ? "保存并重新筛查" : "保存设置"}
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

      {!withdrawing && !showCreate && (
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
            {pairModal.caution && <p role="alert" class="notice warn">
              若尚未完成入门，请先关闭这里，在“家庭与档案”选择原档办理。现在扫码绑定可能使原档无法自行补办。
            </p>}
            <p class="muted" style={{ margin: 0 }}>
              绑定码只能用一次，5 分钟内有效。请交给「{pairModal.profileCode}」本人当面扫码。绑定后只能访问这份档案，可按权限确认、跟练和提交记录，不授予网页管理权。
              同一台手机可复制下方绑定码，在养夏“扫码 / 绑定码”中输入。过期后关闭此窗口，重新生成。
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
