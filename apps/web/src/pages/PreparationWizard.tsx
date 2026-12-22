// 成人建档从第六步开始可暂停。日界、前提和日期依据均由服务端核对。
// 本页只处理尚未提交的输入；旧记录改动安全条件前先在服务器关闭原资格。
import { useEffect, useRef, useState } from "preact/hooks";
import {
  buildAssessmentRecord,
  isValidTimeZone,
  missingFields,
  uncoveredChoiceGroups,
  type IntakeForm,
  type IntakeProfileInput,
} from "@yangxia/course-core";
import { apiRequest, ApiError, formatApiError } from "../lib/api.ts";
import {
  preparePath,
  isAdult,
  readRepair,
  type EntryCheck,
  type EntryFields,
  type EntryRepair,
  type NewPreparation,
  type PreparationCallbacks,
  type ResumeSource,
} from "../lib/preparation.ts";
import { EquipmentChoices } from "../components/EquipmentChoices.tsx";
import { EntryPrerequisites, DoctorOpinions, matters } from "../components/EntryPrerequisites.tsx";
import { AdultScreening } from "../components/AdultScreening.tsx";
import { ConsentReader } from "../components/ConsentReader.tsx";
import { PreparationProgress } from "../components/PreparationProgress.tsx";
import { BmiCheck } from "../components/BmiCheck.tsx";
import { FormRenderer, type FormValues } from "../components/FormRenderer.tsx";
import { Pills } from "../components/Pills.tsx";
import { EntryDayNotice } from "../components/EntryDayNotice.tsx";
import type { ConsentNotice, EntryReviewResponse } from "../types.ts";
import { ConfirmPreparation } from "./ConfirmPreparation.tsx";
import { AnnualStart, AnnualSummary, type AnnualAnswer } from "../components/AnnualRepair.tsx";

// 中间服务超时也可能发生在提交以后。不能把 408 当成明确拒绝，再发一遍保存或启用。
const responseUncertain = (err: unknown) => !(err instanceof ApiError) || err.status === 408 || err.status >= 500;

const steps = ["安全筛查", "条件和器材", "基本信息", "入门评估", "核对一遍"];
const yesNo = [
  { value: "是", label: "是" },
  { value: "否", label: "否" },
  { value: "没确认", label: "没确认" },
];
const frequency = ["0 天", "1 天", "2 天及以上"];
type Page = "starter" | "verify" | "resume" | "repair" | "notices" | 6 | 7 | 8 | 9 | 10;
type AnnualIssue = { action: "report" | "verify" | "read" | "blocked" | "screening" | "other" | "incomplete"; message: string };
type AnnualResult = { status: "matched" | "other" | "incomplete" | "pending"; date?: string };
type Props = PreparationCallbacks &
  (
    | { fresh: NewPreparation; source?: never; onBack: () => void; onRestart: () => void; notices?: ConsentNotice[] }
    | { source: ResumeSource; fresh?: never; onBack?: never; onRestart?: never; notices?: never }
  );

function answersOf(input: IntakeProfileInput, field: string, choice: string) {
  const conditions = { ...input.answers.conditions };
  if (choice === "没确认") delete conditions[field];
  else conditions[field] = choice === "是";
  if (field === "高血压" || field === "重度肥胖") delete conditions.有氧问过医生;
  return { ...input.answers, conditions };
}

// 只比较服务器确实保留的事实。等结果、还没量和首次作答不属于撤销已核实的前提。
function lostPrerequisite(before: EntryFields, after: EntryFields) {
  if (before.prereqs?.checkup && before.checkupReady && !(after.prereqs?.checkup && after.checkupReady)) return true;
  if (before.prereqs?.bpOk && after.prereqs?.bpOk === false) return true;
  return before.prereqs?.bpOk === false && before.bpMeasured && !!before.opinions?.bp && after.bpMeasured === false;
}

function differentResult(date?: string): AnnualIssue {
  return {
    action: "other",
    message: `另一页已办理这份档案${date ? "（" + date + "）" : ""}，不能确认本页的选择已保存。请到“评估与复盘 → 评估 → 做过的评估”核对原记录，不要重复提交。`,
  };
}

export function PreparationWizard({
  source,
  fresh,
  onCancel,
  onSaved,
  onRepairSaved,
  onRecheck,
  onCreated,
  onBack,
  notices,
  onRestart,
  onReconcile,
}: Props) {
  const saved = source?.saved;
  const [repair, setRepair] = useState(source?.repair);
  const annual = !!repair?.annual;
  const [annualIssue, setAnnualIssue] = useState<AnnualIssue>();
  const submittedTicket = useRef<string>();
  const [personConfirmed, setPersonConfirmed] = useState<string>();
  const existing = fresh ?? saved ?? repair!;
  const repairId = source?.repair ? source.profileId : undefined;
  const member = saved?.memberUserId ?? fresh?.memberUserId;
  const isManaged = !!existing.isManaged;
  const [input, setInput] = useState(existing.input);
  const [newZone, setNewZone] = useState(existing.input.timezone);
  const [consents, setConsents] = useState((fresh ?? saved)?.consents ?? []);
  const [receipts, setReceipts] = useState((fresh ?? saved)?.receipts ?? {});
  const [step, setStep] = useState<Page>(
    saved ? (saved.staleHealth || saved.staleRisk || !receipts.risk ? "verify" : "resume") : repair ? "repair" : 6,
  );
  const [version, setVersion] = useState(saved?.version);
  const [unchanged, setUnchanged] = useState<boolean>();
  const [noticeAccepted, setNoticeAccepted] = useState(false);
  const [repairConfirmed, setRepairConfirmed] = useState(false);
  const [needsRecheck, setNeedsRecheck] = useState(!!saved);
  const [gate, setGate] = useState<EntryFields>(saved?.gate ?? repair?.gate ?? {});
  const [uncertain, setUncertain] = useState(new Set<string>());
  const [keepGoal, setKeepGoal] = useState(saved?.keepGoal);
  const [candidate, setCandidate] = useState(saved?.initialAssessment);
  const [values, setValues] = useState<FormValues>({});
  const [weightDate, setWeightDate] = useState(saved?.weightDate ?? "");
  const [formResponse, setForm] = useState<{ key: string; form: IntakeForm }>();
  const [result, setResult] = useState<{ key: string; check: EntryCheck }>();
  const [opened, setOpened] = useState<EntryCheck>();
  const [retry, setRetry] = useState(0);
  const [failed, setFailed] = useState("");
  const [clockChanged, setClockChanged] = useState(false);
  const [destination, setDestination] = useState("");
  const [asOf, setAsOf] = useState(existing.today);
  const [rejected, setRejected] = useState<{ key: string; message: string }>();
  const [activatedElsewhere, setActivatedElsewhere] = useState(false);
  const [lostResponse, setLostResponse] = useState(false);
  const [preview, setPreview] = useState<{
    key: string;
    lines?: string[];
    reviewTicket?: string;
    error?: string;
    retryable?: boolean;
  }>();
  const [reviewAttempt, setReviewAttempt] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const acting = useRef(false);
  const [restart, setRestart] = useState(false);
  const [pause, setPause] = useState(false);
  const [bed, setBed] = useState("");
  const mounted = useRef(true);
  const edited = useRef(false);
  const top = useRef<HTMLDivElement>(null);
  const editSavedGear = useRef<HTMLButtonElement>(null);
  const { code, answers, birth, timezone } = input;
  // 使用实际选定计划的场地。试点不改变代管、稳定期、历史补办和成人以外的流程。
  const grouped = !repair && !isManaged && !answers.direct && isAdult(saved?.newAge ?? saved?.age ?? fresh?.age) &&
    (answers.venue === "home" || answers.venue === "bw");
  const showBasics = step === 8 || (grouped && step === 7);
  const targetZone = newZone.trim();
  const deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const product = answers.direct ? (saved?.product ?? answers.product) : answers.product;
  const form = formResponse?.form;
  const today = asOf;
  const completeRisk = repair || Boolean(receipts.risk);
  const inWizard = typeof step === "number" && !annualIssue;
  const previewBody = JSON.stringify({
    ...answers,
    timezone,
    birth,
    code,
    isManaged,
    memberUserId: member,
    healthReceipt: receipts.health,
    repairId,
  });
  const freshForm = formResponse?.key === previewBody && !failed && !clockChanged;
  const screenOK = freshForm && !!form?.screeningOutcome && !form.blocked;
  const frozen = !!saved && needsRecheck;
  const repairSave =
    !!repair &&
    inWizard &&
    step !== 10 &&
    (annual
      ? (form?.age === "a40" || !!gate.opinions?.screening) && JSON.stringify(gate) !== JSON.stringify(repair.gate)
      : form?.age === "a40");
  const priorTraining =
    !!saved?.input.choices?.length || Object.keys(saved?.input.answers.conditions ?? {}).some((k) => k !== "骨质疏松");
  const lockTraining = frozen && priorTraining;
  const missingOriginal = form?.screening?.items.filter((q) => !answers.screening?.[q]).length ?? 0;
  const screenLocked = !!repair || (saved && unchanged === true);
  const gearComplete = form && !uncoveredChoiceGroups(form.choiceGroups, input.choices ?? []).length;
  const nextInput = { ...input, startDate: today };
  const payload = {
    input: nextInput,
    consents,
    receipts,
    isManaged,
    memberUserId: member || undefined,
    memberVerified: !!member,
    id: saved?.id,
    version,
    unchanged,
    asOf: today,
    gate: { ...gate, ...(repair ? { noticeAccepted } : {}) },
    repairId,
    repairVersion: repair?.version,
    repairConfirmed,
    keepGoal,
    // 只有本人在原档确认“从未开始”、年度事项和说明后才进入向导。
    ...(annual && noticeAccepted ? { annual: true, neverStarted: true, annualReviewed: true } : {}),
  };
  const key = JSON.stringify(payload);
  const problem = rejected?.key === key ? rejected.message : "";
  const check = result?.key === key && screenOK && !problem ? result.check : null;
  const goalBlocked = !!check?.goalChange && !keepGoal;
  const canEvaluate = !!(check?.gate.canTest && completeRisk) && !goalBlocked;
  const wrongDate = !!check?.gate.matters.some((item) => item.date && (item.date < item.since || item.date > today));
  const evalForm = opened?.form;
  const entryValues = { ...values, "prereqs.checkup": gate.prereqs?.checkup, "prereqs.bpOk": gate.prereqs?.bpOk };
  const missing = evalForm ? missingFields({ ...evalForm, lines: [] }, entryValues) : [];
  const base = candidate?.base ?? values.base;
  const lastFrequency =
    candidate && saved?.frequencyDate && saved.gate.activationBase !== undefined
      ? "最近一次在 " + saved.frequencyDate + " 核对，每周力量练习 " + frequency[saved.gate.activationBase] + "。"
      : "";
  const choice =
    form?.training?.mode === "chooseIfBase2" && base === 2 && (gate.activationBase === undefined || gate.activationBase === 2);
  const goal = candidate?.goal ?? (values.eatingCheck === "只能保持" ? "保持" : values.goal);
  const chooseGoal = input.body === "记" && goal === "减脂" && values.eatingCheck !== "只能保持";

  const handleError = (err: unknown) => {
    if (!(err instanceof ApiError)) return;
    if (
      annual &&
      ["VERSION_CONFLICT", "ENTRY_REPAIR_BLOCKED", "ENTRY_STALE", "CONSENT_CHANGED", "CONSENT_REQUIRED"].includes(err.code)
    ) {
      setAnnualIssue((prior) => prior ?? { action: "read", message: formatApiError(err) });
      return;
    }
    if (err.code === "CONSENT_CHANGED") setRestart(true);
    if (err.code === "PREPARATION_ACTIVATED") setActivatedElsewhere(true);
    if (err.code === "DAY_CHANGED") setClockChanged(true);
  };
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  useEffect(() => {
    const refresh = () => {
      if (!document.hidden) setRetry((n) => n + 1);
    };
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, []);
  useEffect(() => {
    top.current?.scrollIntoView({ block: "start" });
  }, [step, annualIssue, clockChanged]);
  const firstAnnualCheck = useRef(false);
  const returning = useRef(false);
  useEffect(() => {
    // 仅用户明确选择“没有变化”后，在本次服务端核对通过时跳过纯回看页。
    // 有待办、需要改答或主动返回查看时，不代替用户前进。
    if (step !== 6 || !returning.current || !check) return;
    returning.current = false;
    if (canEvaluate && !wrongDate && !missingOriginal) setStep(input.body && gearComplete ? 9 : 7);
  }, [step, check, canEvaluate, wrongDate, missingOriginal, input.body, gearComplete]);
  useEffect(() => {
    if (!firstAnnualCheck.current || step !== 6 || !annual || !check || !form) return;
    firstAnnualCheck.current = false;
    // 服务端确认无额外待办才跳过只读页面。主动返回查看时留在当前页。
    if (form.age === "a18" && !check.gate.matters.length && canEvaluate && gearComplete) {
      setStep(9);
      return;
    }
    if (!repair?.hasProgress) return;
    const missingOpinion = check.gate.matters.find((m) => !m.date);
    if (form.age === "a40" && (!gate.prereqs?.checkup || !gate.checkupReady)) setDestination("entry-checkup");
    else if (form.age === "a40" && !gate.prereqs?.bpOk && !(gate.prereqs?.bpOk === false && gate.bpMeasured))
      setDestination("entry-pressure");
    else if (missingOpinion) setDestination("entry-opinion-" + missingOpinion.id);
  }, [step, annual, check, form, canEvaluate, gearComplete]);
  useEffect(() => {
    if (clockChanged || activatedElsewhere || lostResponse || annualIssue) return;
    let valid = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const start = performance.now();
    setFailed("");
    apiRequest<{ form: IntakeForm; today?: string; millisecondsUntilDayChange?: number }>("/api/intake/form", {
      method: "POST",
      body: inWizard ? JSON.parse(previewBody) : { timezone },
    })
      .then((r) => {
        if (!valid) return;
        if (!r.today) {
          setFailed("没有读取到服务器日期，请重新读取。");
          return;
        }
        if (r.today !== asOf) setClockChanged(true);
        else if (r.millisecondsUntilDayChange && r.millisecondsUntilDayChange > 0) {
          // 不依赖手机时钟。到档案所在地午夜重新向服务器查询，响应慢时也不推迟检查。
          timer = setTimeout(
            () => {
              if (valid) setRetry((n) => n + 1);
            },
            Math.max(250, r.millisecondsUntilDayChange - (performance.now() - start) + 150),
          );
        }
        if (inWizard) setForm({ key: previewBody, form: r.form });
      })
      .catch((err) => {
        if (valid) {
          handleError(err);
          setFailed(formatApiError(err));
        }
      });
    return () => {
      valid = false;
      clearTimeout(timer);
    };
  }, [previewBody, inWizard, retry, clockChanged, activatedElsewhere, lostResponse, !!annualIssue]);
  useEffect(() => {
    // 先等意见和提示一起排好。只等到题目出现会被浏览器的滚动锚定带离目标。
    if (step !== 6 || !destination || !form || !check) return;
    const node = document.getElementById(destination);
    if (!node) return;
    node.classList.add("task-focus");
    node.focus({ preventScroll: true });
    node.scrollIntoView({ block: "center" });
    setDestination("");
  }, [step, destination, form, check]);
  useEffect(() => {
    if (!inWizard || !screenOK) return;
    setRejected(undefined);
    let valid = true;
    const timer = setTimeout(() => {
      apiRequest<EntryCheck>(preparePath, { method: "POST", body: { ...JSON.parse(key), action: "check" } })
        .then((r) => {
          if (!valid) return;
          if (r.today !== today) {
            setClockChanged(true);
            return;
          }
          setResult({ key, check: r });
        })
        .catch((err) => {
          if (valid) {
            handleError(err);
            setRejected({ key, message: formatApiError(err) });
          }
        });
    }, 80);
    return () => {
      valid = false;
      clearTimeout(timer);
    };
  }, [key, step, screenOK, retry]);

  useEffect(() => {
    setBed("");
    if (!input.wake) return;
    let live = true;
    apiRequest<{ bedtime: string }>("/api/bedtime", { method: "POST", body: { stage: answers.stage, wake: input.wake } })
      .then((r) => {
        if (live) setBed(r.bedtime);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [input.wake, answers.stage]);

  const act = async (fn: () => Promise<void>) => {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (err) {
      if (!mounted.current) return;
      handleError(err);
      setError(annual && err instanceof ApiError && err.code === "DAY_CHANGED" ? "" : formatApiError(err));
      top.current?.scrollIntoView({ block: "start" });
    } finally {
      acting.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  // 换区只改准备记录。返回列表后重新读取版本、当地日期和年龄段，不沿用刚才的凭据。
  const changeZone = () =>
    act(async () => {
      if (!saved || !isValidTimeZone(targetZone) || targetZone === timezone) return;
      try {
        const result = await apiRequest<{ today: string; agedOut: boolean }>(preparePath + "/" + saved.id + "/timezone", {
          method: "POST",
          body: { version, timezone: targetZone },
        });
        if (mounted.current) onSaved(code, { timezone: targetZone, today: result.today, agedOut: result.agedOut });
      } catch (err) {
        // 换区被拒时原时区未变，保留本页让本人修改；这里不走实际跨午夜的重核。
        if (err instanceof ApiError && err.code === "DAY_CHANGED") throw new Error(err.message);
        if (responseUncertain(err)) setLostResponse(true);
        throw err;
      }
    });

  const invalidateAssessment = () => {
    setOpened(undefined);
    setValues({});
    setCandidate(undefined);
    setKeepGoal(undefined);
    setWeightDate("");
    setPause(false);
    setRepairConfirmed(false);
    setInput((i) => ({ ...i, training: undefined }));
    setGate((g) => ({ ...g, activationBase: undefined }));
    setError("");
  };

  // 读取新版本后不把原页未提交的资料、实测或本人选择带到下一天。
  const loadAnnual = (next: EntryRepair) => {
    submittedTicket.current = undefined;
    invalidateAssessment();
    setRepair(next);
    setInput(next.input);
    setGate(next.gate);
    setAsOf(next.today);
    setForm(undefined);
    setResult(undefined);
    setPreview(undefined);
    setRejected(undefined);
    setPersonConfirmed(undefined);
    setFailed("");
    setNoticeAccepted(false);
    setAnnualIssue(undefined);
    setClockChanged(false);
    setStep("repair");
    edited.current = false;
  };
  const reloadAnnual = () =>
    act(async () => {
      if (!repairId || !annual) return;
      const verifying = annualIssue?.action === "verify";
      // 查的是刚才提交的那份预览。页面上其他请求的刷新不能替换这张票据。
      if (verifying && submittedTicket.current) {
        const result = await apiRequest<AnnualResult>(`/api/profiles/${repairId}/entry-preparation/result`, {
          method: "POST",
          body: { reviewTicket: submittedTicket.current },
        });
        if (!mounted.current) return;
        if (result?.status === "matched") {
          onCreated(repairId, code, null);
          return;
        }
        if (result?.status === "other") {
          setAnnualIssue(differentResult(result.date));
          return;
        }
        if (result?.status === "incomplete") {
          setAnnualIssue({
            action: "incomplete",
            message: "未能核实两份完整记录。请暂停训练，保留原档，在“评估与复盘 → 评估 → 做过的评估”核对原记录。不要再次提交。",
          });
          return;
        }
        if (result?.status !== "pending") throw Error("没有读到办理结果，请重新核对。");
      }
      const next = await readRepair(repairId);
      if (!mounted.current) return;
      if (next.complete) {
        setAnnualIssue(differentResult(next.receipt?.date));
        return;
      }
      if (!next.eligible || !next.annual || !next.input || !next.gate) {
        setAnnualIssue({
          action: next.needsScreening || next.missingScreening ? "screening" : "blocked",
          message: next.reason || "本档案的办理条件已变化。请从本档案的设置核对最新进度。",
        });
        return;
      }
      loadAnnual(next);
      if (verifying) setError("尚未查到本次两项评估的完成记录。请先核对当前进度，再决定是否继续。");
    });
  const beginAnnual = (answer?: AnnualAnswer) =>
    act(async () => {
      if (!repairId || !repair?.annual || !repair.recheckTicket || failed) return;
      if (repair.annualCondition) {
        if (!answer) return;
        const next = await apiRequest<EntryRepair>(`/api/profiles/${repairId}/entry-preparation/condition`, {
          method: "POST",
          body: {
            expectedVersion: repair.version,
            asOf: today,
            answer,
            annualReviewed: true,
            neverStarted: true,
            noticeAccepted: true,
          },
        }).catch((e) => {
          if (responseUncertain(e))
            setAnnualIssue({ action: "read", message: "还没收到条件保存结果。请先重新读取，核对原档的条件。" });
          throw e;
        });
        if (!mounted.current) return;
        if (
          !next.eligible ||
          !next.annual ||
          !next.input ||
          !next.gate ||
          !next.recheckTicket ||
          next.annualCondition ||
          next.today !== today ||
          next.screeningDate !== repair.screeningDate ||
          next.preparationNotice !== repair.preparationNotice
        ) {
          setAnnualIssue({ action: "read", message: next.reason || "原档要求已变化，请重新读取并核对。" });
          return;
        }
        loadAnnual(next);
      }
      setNoticeAccepted(true);
      firstAnnualCheck.current = true;
      setStep(6);
    });
  const reportAnnualChange = () =>
    act(async () => {
      if (!repairId || !repair?.annual || !repair.recheckTicket) return;
      // 先停用本页。若失联，仍用同一报告凭据重传，不能误判为已完成。
      setAnnualIssue({ action: "report", message: "已暂停本页，请稍候。正在报告情况变化。" });
      invalidateAssessment();
      setResult(undefined);
      setPreview(undefined);
      await apiRequest(`/api/profiles/${repairId}/entry-preparation/recheck`, {
        method: "POST",
        body: { expectedVersion: repair.version, recheckTicket: repair.recheckTicket },
      }).catch((e) => {
        if (e instanceof ApiError && !responseUncertain(e)) {
          setAnnualIssue({
            action: e.code === "VERSION_CONFLICT" ? "screening" : "blocked",
            message: "未能报告变化。请先暂停测试和训练，回到本档案核对安全筛查。",
          });
          throw e;
        }
        setAnnualIssue({
          action: "report",
          message: "未确认服务器已收到变化。请暂停测试和训练，联网后重试。请勿在另一页继续补办。",
        });
        throw e;
      });
      if (!mounted.current) return;
      if (onRecheck) onRecheck(repairId);
      else onReconcile(repairId);
    });

  // 先使服务器上的旧结论失效，再开放安全项的编辑。失败、断网或其他标签页已启用都不能假定完成。
  const recheck = (partial: boolean, next: Page = 6, original = answers) =>
    act(async () => {
      if (saved) {
        const r = await apiRequest<{ version: number }>(preparePath + "/" + saved.id + "/recheck", {
          method: "POST",
          body: { version, partial },
        }).catch((err) => {
          if (responseUncertain(err)) setLostResponse(true);
          throw err;
        });
        if (!mounted.current) return;
        setVersion(r.version);
        setUnchanged(partial);
        setNeedsRecheck(false);
        edited.current = false;
      }
      invalidateAssessment();
      if (!partial) {
        setInput((i) => ({
          ...i,
          answers: { stage: original.stage, product: original.product, direct: original.direct, venue: original.venue },
          choices: [],
        }));
        setGate({});
      }
      setResult(undefined);
      setUncertain(new Set());
      if (next === "starter") {
        setReceipts({ health: receipts.health });
        setConsents(consents.filter((c) => c.kind === "健康信息"));
        setInput((i) => ({ ...i, focus: undefined, answers: { ...i.answers, direct: false } }));
        setForm(undefined);
      }
      setStep(next);
    });
  const changeAnswer = (item: string, answer?: "是" | "否") => {
    if (answer && answer === answers.screening?.[item]) return;
    invalidateAssessment();
    const screening = { ...answers.screening };
    const next = new Set(uncertain);
    if (!answer) {
      delete screening[item];
      next.add(item);
    } else {
      screening[item] = answer;
      next.delete(item);
    }
    setUncertain(next);
    const conditions = { ...answers.conditions };
    if (form?.screening?.bmi?.item === item) {
      delete conditions.重度肥胖;
      delete conditions.有氧问过医生;
    }
    setInput((i) => ({ ...i, answers: { ...answers, screening, conditions } }));
    setGate((g) => ({ ...g, opinions: { ...g.opinions, screening: undefined } }));
  };
  const updateCondition = (name: string, value: string) => {
    if ((answers.conditions?.[name] === undefined ? "没确认" : answers.conditions[name] ? "是" : "否") === value) return;
    invalidateAssessment();
    setInput((i) => ({ ...i, answers: answersOf(i, name, value) }));
    if (name === "骨质疏松") setGate((g) => ({ ...g, opinions: { ...g.opinions, bone: undefined } }));
  };

  const open = (ack: boolean) =>
    act(async () => {
      if (!check || !canEvaluate) return;
      const r = await apiRequest<EntryCheck>(preparePath, {
        method: "POST",
        body: {
          ...payload,
          action: "open",
          ticket: check.ticket,
          gate: { ...payload.gate, dayChecked: ack },
        },
      });
      if (!mounted.current) return;
      if (!r.form || !r.gate.ready || r.today !== today) throw new Error(r.gate.blockers.join("。") || "请重新核对入门前提或日期");
      setOpened(r);
    });

  // 无运动测试时无需额外确认当天状态。
  useEffect(() => {
    if (step === 9 && canEvaluate && !check?.gate.needsTest && !candidate && !opened && !busy && !error) void open(false);
  }, [step, check, canEvaluate, opened, busy, error, candidate]);

  // 预判和正式操作使用同一份输入。任何选项、日期或凭据变化都须等新结果，迟到的旧结果不显示。
  const initialAssessment =
    step === 10 && !candidate && evalForm && opened
      ? buildAssessmentRecord({ ...evalForm, lines: [] }, entryValues, opened.today)
      : undefined;
  const submission = {
    ...payload,
    ticket: opened?.ticket ?? check?.ticket,
    initialAssessment,
    weightDate: chooseGoal && weightDate ? weightDate : undefined,
    gate: { ...payload.gate, dayChecked: !!opened && !!check?.gate.needsTest },
  };
  const reviewBody =
    inWizard && step === 10 && check && canEvaluate && (initialAssessment || candidate)
      ? JSON.stringify({ ...submission, repairConfirmed: false, action: "review" })
      : "";
  const reviewKey = JSON.stringify([reviewBody, reviewAttempt]);
  const review = reviewBody && preview?.key === reviewKey ? preview : undefined;
  useEffect(() => {
    setPreview(undefined);
    setPersonConfirmed(undefined);
    if (!reviewBody) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      apiRequest<EntryReviewResponse & { reviewTicket?: string }>(preparePath, {
        method: "POST",
        body: JSON.parse(reviewBody),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]),
      })
        .then((r) => {
          if (controller.signal.aborted) return;
          if (!r?.ok || !r.conclusionText?.length || (annual && !r.reviewTicket)) throw Error("没有读到完整评估结果，请重新核对。");
          setPreview({ key: reviewKey, lines: r.conclusionText, reviewTicket: r.reviewTicket });
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          handleError(err);
          setPreview({ key: reviewKey, error: formatApiError(err), retryable: responseUncertain(err) });
        });
    }, 100);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [reviewKey]);

  const annualConfirmed = !!review?.reviewTicket && (!isManaged || personConfirmed === review.reviewTicket);
  const progressOnly = !candidate && inWizard && step !== 10 && (!repair || repairSave);
  const discardTest = progressOnly && !!opened && (Object.keys(values).length > 0 || !!weightDate);
  const finish = (action: "save" | "start") =>
    act(async () => {
      if (!check || (action === "start" && !canEvaluate) || (step === 10 && !review?.lines)) return;
      if (annual && (action === "save" ? !repairSave : !annualConfirmed || step !== 10)) return;
      // 未完成的实测、目标、当天核对及开表票据均不随暂存请求发送。成功后才离开本页。
      const progress = action === "save" && progressOnly;
      if (
        progress &&
        discardTest &&
        !window.confirm("只保存前面核对的资料，放弃本次未完成的评估。下次需重新核对当天要求并填写评估。确定保存？")
      )
        return;
      if (annual && action === "start") submittedTicket.current = review?.reviewTicket;
      const res = await apiRequest<{ id: string; code?: string; hasEntry?: boolean }>(preparePath, {
        method: "POST",
        body: progress
          ? { ...payload, input: { ...payload.input, training: undefined }, ticket: check.ticket, action }
          : {
              ...submission,
              action,
              ...(annual
                ? {
                    annualConfirmed,
                    repairConfirmed: true,
                    reviewTicket: review?.reviewTicket,
                  }
                : {}),
            },
      }).catch((e) => {
        if (responseUncertain(e)) {
          if (annual)
            setAnnualIssue(
              action === "start"
                ? { action: "verify", message: "没有收到补办结果。请先核对办理结果，不要重复提交。" }
                : { action: "read", message: "没有收到保存结果。请重新读取，核对哪些资料已保留。" },
            );
          else setLostResponse(true);
        }
        throw e;
      });
      if (!mounted.current) return;
      if (grouped && (typeof res?.id !== "string" || !res.id || (saved && saved.id !== res.id)
          || (action === "save" && (res.code !== code || res.hasEntry !== !progress)))) {
        setLostResponse(true);
        return;
      }
      if (action === "save" && repairId) {
        if (onRepairSaved) onRepairSaved(repairId);
        else onCancel();
      } else if (action === "save") onSaved(code, undefined, grouped ? (progress ? "preparation" : "assessment") : undefined);
      else if (annual && res?.id !== repairId)
        setAnnualIssue({ action: "verify", message: "没有收到本档案的完成记录。请先核对办理结果。" });
      else onCreated(res.id, code, null, grouped ? check.today : undefined);
    });
  const screenNext = (canEvaluate || (candidate && goalBlocked && check?.gate.canTest)) && !form?.blocked;
  const canNext =
    step === 6
      ? screenNext && (!annual || gearComplete)
      : step === 7
        ? freshForm && gearComplete && (!grouped || (!!input.body && canEvaluate))
        : step === 8
          ? freshForm && !!input.body && (!answers.direct || input.focus?.includes("训练"))
          : step === 9
            ? canEvaluate && (candidate || (evalForm && !missing.length))
            : step === 10
              ? canEvaluate && !!review?.lines && (annual ? annualConfirmed : !repair?.repair || repairConfirmed)
              : false;
  const exitPreparation = () => {
    const changed =
      !!fresh || edited.current || noticeAccepted || repairConfirmed || (saved && !!receipts.risk && !saved.receipts.risk);
    if (!changed || window.confirm("返回档案会清空本次未保存的内容。已报告的变化仍然有效。确定返回？")) onCancel();
  };
  const previous = () => {
    setError("");
    if (annual && step === 9) {
      setStep(6);
      return;
    }
    if (step === 6) {
      if (grouped && notices) {
        setStep("notices");
        return;
      }
      if (onBack) {
        if (!Object.keys(answers.screening ?? {}).length || window.confirm("返回安全须知会清空本次未保存的筛查和评估，确定返回？"))
          onBack();
      } else exitPreparation();
      return;
    }
    if (step === 10 && candidate) {
      setStep(6);
      return;
    }
    if (grouped && step === 9) {
      setStep(7);
      return;
    }
    // 仅返回查看时保留同日结果，只有已绑定的条件改变时才清空。
    if (typeof step === "number") setStep((step - 1) as Page);
  };

  const needCheckup = saved?.age === "a40" && (!gate.prereqs?.checkup || !gate.checkupReady);
  const needPressure = (form?.age ?? saved?.age) === "a40" && !(gate.prereqs?.bpOk || (gate.prereqs?.bpOk === false && gate.bpMeasured));
  const pendingOpinions = saved?.pendingOpinions ?? [];
  const resumePending = needCheckup || needPressure || pendingOpinions.length > 0;
  const resumeSame = (target = "") => {
    returning.current = grouped && !target && !candidate;
    setUnchanged(true);
    setDestination(target);
    setStep(candidate ? 10 : 6);
  };
  const editImpact = "修改后原评估立即失效，筛查答案和日期保留。请核对前提、意见和训练条件并保存。中途退出需重新核对这些内容。";
  const editPending = (id: string) => {
    // 上次未完成的意见可以直接补录；若修改已确认的内容，先暂停已有结论。
    if (id.startsWith("entry-opinion-") && !Object.values(saved?.gate.opinions ?? {}).some(Boolean)) return resumeSame(id);
    setDestination(id);
    void recheck(true);
  };
  const switchStarter = answers.direct && !repair && completeRisk && (
    <details>
      <summary>改选起始期</summary>
      <p>改选会立即停用上次的筛查、意见和评估。请重新阅读起始期安全须知并核对原题。保存或开始后才会记住新选择。</p>
      <button type="button" disabled={busy} class="btn" onClick={() => void recheck(false, "starter")}>
        改为起始期，重新核对
      </button>
    </details>
  );

  if (annual && repair && (annualIssue || clockChanged)) {
    const reporting = annualIssue?.action === "report";
    const verifying = annualIssue?.action === "verify";
    const screening = annualIssue?.action === "screening";
    const needsRecords = annualIssue?.action === "other" || annualIssue?.action === "incomplete";
    const blocked = annualIssue?.action === "blocked" || screening || needsRecords;
    return (
      <div ref={top} class="section stack annual-repair">
        <h2>
          {code} ·{" "}
          {reporting
            ? "暂停补办，重新核对"
            : verifying
              ? "还未确认补办结果"
              : needsRecords
                ? "请核对原记录"
                : blocked
                  ? "暂时不能继续补办"
                  : clockChanged
                    ? "档案所在地已换日"
                    : "重新核对办理进度"}
        </h2>
        <p role="alert">
          {annualIssue?.message ??
            "原核对日 " +
              today +
              "，时区 " +
              timezone +
              "。已保存的筛查和意见日期不变。昨天未提交的测试不能改成今天，请按今天的要求重新核对。"}
        </p>
        {error && error !== annualIssue?.message && !busy && <p class="notice warn">{error}</p>}
        {screening && repairId && onRecheck && (
          <button class="btn primary" type="button" onClick={() => onRecheck(repairId)}>
            去核对筛查
          </button>
        )}
        {!blocked && (
          <button
            type="button"
            class="btn primary"
            disabled={busy}
            onClick={() => void (reporting ? reportAnnualChange() : reloadAnnual())}
          >
            {reporting ? "重新报告变化" : verifying ? "核对办理结果" : clockChanged ? "按今天继续核对" : "重新读取办理进度"}
          </button>
        )}
        {!reporting && (!blocked || needsRecords) && repair.recheckTicket && (
          <button class="btn" disabled={busy} onClick={() => void reportAnnualChange()}>
            情况有变化或拿不准，重新核对
          </button>
        )}
        <button type="button" class="btn" disabled={busy} onClick={onCancel}>
          返回档案
        </button>
      </div>
    );
  }
  if (activatedElsewhere || lostResponse)
    return (
      <section class="section stack" role="alert">
        <h2>
          {code} · {activatedElsewhere ? "已在另一页开始" : "没有收到确认结果"}
        </h2>
        <p>
          {activatedElsewhere
            ? "请先暂停训练，到家庭与档案 → 请补齐安全筛查 → 打开筛查，逐项核对后保存本次筛查。"
            : "请先回家庭与档案，核对待开始和正式档案，再决定是否重新办理。不要重复提交。如果有安全情况变化，请暂停训练并重新核对筛查。"}
        </p>
        <button class="btn primary" onClick={() => onReconcile(activatedElsewhere ? saved?.id : undefined)}>
          {activatedElsewhere ? "去本档案重新核对安全筛查" : "重新读取档案和准备记录"}
        </button>
      </section>
    );
  if (clockChanged)
    return (
      <section class="section stack" role="alert">
        <h2>档案所在地已换日</h2>
        <p>
          原核对日 {today}，时区 {timezone}
          。不会自动更改已完成的筛查或评估日期，也不会把未提交的测试转到今天。请重新核对今天的要求。
        </p>
        {error && <p>{error}</p>}
        <button
          class="btn primary"
          disabled={busy}
          onClick={() =>
            void act(async () => {
              if (!fresh) {
                onCancel();
                return;
              }
              const r = await apiRequest<{ today: string }>("/api/intake/form", { method: "POST", body: { timezone } });
              invalidateAssessment();
              setGate({});
              setResult(undefined);
              setForm(undefined);
              setUncertain(new Set());
              setAsOf(r.today);
              setInput((i) => ({
                ...i,
                choices: undefined,
                answers: { stage: answers.stage, product: answers.product, venue: answers.venue, direct: answers.direct },
              }));
              setStep(6);
              setClockChanged(false);
              setRetry((n) => n + 1);
            })
          }
        >
          {fresh ? "按今天重新核对未保存的内容" : "返回档案，重新打开"}
        </button>
      </section>
    );
  return (
    <div ref={top} class={"stack prepare-shell" + (annual ? " annual-repair" : "")}>
      <div class="page-head">
        <div>
          <div class="crumb">
            {annual ? "原档案 · 入门和年度复评" : repair ? "原档案 · 首次入门" : saved ? "待开始 · 继续准备" : "新建档案"}
          </div>
          <h1>
            {code} · {form?.direct && answers.direct ? form.direct.product : product}
          </h1>
          <span class="muted">
            {birth || "请先核对出生年月"}　{timezone}　今天 {today}
          </span>
        </div>
        <button class="btn small" disabled={busy} onClick={exitPreparation}>
          {saved || repair ? "返回档案" : "退出并清空"}
        </button>
      </div>
      {isManaged && <div class="notice plain">代管档案需要本人在场，告知、当天情况和本人选择由本人核对。</div>}
      {error && (
        <div class="banner danger" role="alert">
          {error}
        </div>
      )}
      {restart && (
        <button class="btn" onClick={onRestart ?? onCancel}>
          {onRestart ? "重新阅读告知" : "返回档案，重新打开"}
        </button>
      )}
      {(failed || problem) && (
        <div class="banner danger" role="alert">
          {failed || problem}
          <div>
            <button
              class="btn"
              onClick={() => {
                setFailed("");
                setRejected(undefined);
                setResult(undefined);
                setRetry((n) => n + 1);
              }}
            >
              重新读取
            </button>
          </div>
        </div>
      )}
      {step === "notices" && notices && onBack && (
        <section class="section stack">
          <PreparationProgress step={5} />
          <h2>回看已确认的告知</h2>
          <p>已选 {answers.stage}，{product}。回看不会清空本次填写，也不用重复确认。</p>
          {notices.map((notice) => (
            <details key={notice.kind}>
              <summary>{notice.kind === "健康信息" ? "健康信息及准备说明" : "安全须知"}</summary>
              <ConsentReader notice={notice} checked readOnly label="" hint="" onChange={() => {}} />
            </details>
          ))}
          <div class="row">
            <button class="btn primary" disabled={busy} onClick={() => setStep(6)}>返回安全筛查</button>
            <button class="btn" disabled={busy} onClick={() => {
              if (window.confirm("回去修改会清空本次未保存的筛查、条件和评估。确定返回修改？")) onBack();
            }}>返回修改</button>
          </div>
        </section>
      )}
      {step === "starter" && (
        <ConfirmPreparation
          saved={{
            input,
            code,
            age: (saved?.newAge ?? saved?.age ?? fresh?.age)!,
            product: answers.product!,
            receipts,
            consents,
            isManaged,
            memberUserId: member,
          }}
          onConfirmed={(next, tokens) => {
            setConsents(next);
            setReceipts(tokens);
            setStep(6);
          }}
        />
      )}
      {step === "verify" && saved && (
        <ConfirmPreparation
          saved={saved}
          onConfirmed={(next, tokens, selected) => {
            setConsents(next);
            setReceipts(tokens);
            if (saved.staleHealth) void recheck(false, 6, selected);
            else setStep("resume");
          }}
        />
      )}
      {step === "repair" &&
        repair &&
        (annual ? (
          repair.recheckTicket ? (
            <AnnualStart
              repair={repair}
              busy={busy}
              failed={!!failed}
              onContinue={(answer) => void beginAnnual(answer)}
              onReport={() => void reportAnnualChange()}
              onCancel={onCancel}
            />
          ) : (
            <div role="alert" class="notice danger">
              未能核实原档案的办理条件。请返回档案重新打开。
            </div>
          )
        ) : (
          <section class="section stack">
            <h2>{repair.repair ? "重新确定首次开始日" : "继续入门评估"}</h2>
            {repair.repair && (
              <div class="notice warn">
                原开始日 {existing.input.startDate}，拟改为今天 {today}
                。核实所有设备没有待传记录和训练历史后再继续。原筛查与意见日期不变。
              </div>
            )}
            {repair.needsProgressReview && (
              <p class="notice warn">上次的核对结果和意见日期已不能沿用。请本人重新核对前提，仍需处理的事项会在下一步列出。</p>
            )}
            {repair.hasProgress && (
              <p class="notice plain">已保留上次核对的前提和相应日期。请本人按今天的实际情况核对，如有变化请在下一步更新。</p>
            )}
            <p style={{ whiteSpace: "pre-line" }}>{repair.preparationNotice}</p>
            <label class="check">
              <input type="checkbox" checked={noticeAccepted} onChange={(e) => setNoticeAccepted(e.currentTarget.checked)} />
              本人已阅读并同意本次准备说明
            </label>
            <button class="btn primary" disabled={!noticeAccepted} onClick={() => setStep(6)}>
              继续核对前提
            </button>
          </section>
        ))}
      {step === "resume" && saved && (
        <section class="section stack">
          <h2>核对上次的准备</h2>
          <p>
            筛查于 {saved.screeningDate}。准备记录保留至 {saved.expiresOn}。第 1 周还没开始。
          </p>
          {grouped && !candidate && !saved.reviewRequired && !saved.pendingPrereqs && needsRecheck && (
            <p class="notice plain">上次只保留了评估前的资料。{resumePending
              ? "请先看下方待办，按实际情况更新。"
              : "核对变化后，从仍需办理的项目继续。实测前还要核对今天的要求。"}</p>
          )}
          <details>
            <summary>调整档案时区</summary>
            <p>现在按 {timezone} 计算今天。换区后系统按新时区重新核对今天和适用阶段，已保存的筛查、意见和评估日期不变。</p>
            <label class="field2">
              新时区
              <input
                type="text"
                value={newZone}
                disabled={busy}
                maxLength={64}
                placeholder="例如 Asia/Shanghai"
                onInput={(e) => setNewZone(e.currentTarget.value)}
              />
            </label>
            {!isValidTimeZone(targetZone) && <p class="notice warn">请输入有效时区，例如 Asia/Shanghai。</p>}
            <div class="row">
              {deviceZone && deviceZone !== timezone && (
                <button class="btn" disabled={busy} onClick={() => setNewZone(deviceZone)}>
                  使用本机时区 {deviceZone}
                </button>
              )}
              <button
                class="btn"
                disabled={busy || !isValidTimeZone(targetZone) || targetZone === timezone}
                onClick={() => void changeZone()}
              >
                保存时区，返回待开始
              </button>
            </div>
          </details>
          {candidate && (
            <p>
              已在 {String(candidate.date)} 完成入门评估，当时最近三个月平均每周力量练习 {frequency[Number(base)]}。{lastFrequency}
              若频率有变，可在开始前单独核对。
            </p>
          )}
          {!saved.reviewRequired && !saved.pendingPrereqs && needsRecheck && (
            <>
              <p>
                请本人先核对上次的答案。
                {resumePending
                  ? "筛查没有变化时，可直接办理下面的待办。有变化或拿不准，请用下方的重新核对入口。"
                  : "若有变化或拿不准，请先重新核对。"}
              </p>
              {saved.age === "a40" && (
                <p class="notice plain">
                  近一年体检　
                  {gate.prereqs?.checkup === undefined
                    ? "待核实"
                    : gate.prereqs.checkup
                      ? gate.checkupReady
                        ? "已拿到结果"
                        : "等结果"
                      : "未完成"}
                  <br />
                  血压前提　
                  {gate.prereqs?.bpOk === undefined
                    ? "待核实"
                    : gate.prereqs.bpOk
                      ? "已核对"
                      : gate.bpMeasured
                        ? gate.opinions?.bp
                          ? "已量，已核对本项意见（" + gate.opinions.bp + "）"
                          : "已量，需核对医生意见"
                        : "待测量或核实"}
                </p>
              )}
              <details>
                <summary>查看上次的筛查答案和意见日期</summary>
                {Object.entries(answers.screening ?? {}).map(([q, v]) => (
                  <p key={q}>
                    {q}　<strong>{v}</strong>
                  </p>
                ))}
                {Object.entries(gate.opinions ?? {}).map(([id, d]) => (
                  <p key={id}>
                    {matters[id as keyof typeof matters]} · 意见日期　{d}
                  </p>
                ))}
                {Object.entries(answers.conditions ?? {}).map(([name, value]) => (
                  <p key={name}>
                    {name}　{value ? "是" : "否"}
                  </p>
                ))}
                {input.choices?.length ? <p>已选择 {input.choices.length} 项器材与动作</p> : null}
                {input.body && <p>体重和腰围　{input.body}</p>}
                {input.wake && <p>平时起床　{input.wake}</p>}
              </details>
            </>
          )}
          {saved.pendingPrereqs && needsRecheck ? (
            <>
              <p class="notice warn">上次修改了前提或训练条件，还没有核对完。原筛查日保留，未完成的修改不会自动通过。</p>
              <button
                class="btn primary"
                disabled={busy}
                onClick={() => {
                  setUnchanged(true);
                  setNeedsRecheck(false);
                  setStep(6);
                }}
              >
                继续核对前提
              </button>
            </>
          ) : saved.reviewRequired || !needsRecheck ? (
            <p class="notice warn">上次有未核清的变化。需要重新核对后才可继续。</p>
          ) : resumePending ? (
            <div class="stack resume-tasks">
              <strong>接下来要办的事</strong>
              {(needCheckup || needPressure || Object.values(saved.gate.opinions ?? {}).some(Boolean)) && (
                <span class="hint">更新时保留筛查日。前提、意见和训练条件需一起保存，中途退出要重新核对。</span>
              )}
              {needCheckup && (
                <div class="row-between">
                  <span>{gate.prereqs?.checkup ? "还在等体检结果" : "近一年体检待核对"}</span>
                  <button class="btn primary" disabled={busy} onClick={() => editPending("entry-checkup")}>
                    更新体检结果
                  </button>
                </div>
              )}
              {needPressure && (
                <div class="row-between">
                  <span>血压情况待核实</span>
                  <button class="btn" disabled={busy} onClick={() => editPending("entry-pressure")}>
                    核对血压前提
                  </button>
                </div>
              )}
              {pendingOpinions.map((id) => (
                <div class="row-between" key={id}>
                  <span>{matters[id]} · 医生意见待核对</span>
                  <button class="btn" disabled={busy} onClick={() => editPending("entry-opinion-" + id)}>
                    核对这项意见
                  </button>
                </div>
              ))}
              <span class="muted">暂时没有新结果，直接返回档案即可。</span>
            </div>
          ) : (
            <button class="btn primary" disabled={busy} onClick={() => resumeSame()}>
              没有变化，继续
            </button>
          )}
          {!saved.reviewRequired && !saved.pendingPrereqs && needsRecheck && (
            <details>
              <summary>修改前提、意见或训练条件</summary>
              <p>{editImpact}</p>
              <button class="btn" disabled={busy} onClick={() => void recheck(true)}>
                只更新前提或训练条件
              </button>
            </details>
          )}
          <div class="stack">
            <p class="hint">
              {saved.reviewRequired || !needsRecheck
                ? "请重新回答全部筛查原题。"
                : "筛查有变化或拿不准时，点选后立即暂停，之前的筛查、意见和评估不能再直接使用。拿不准可以稍后再办。"}
            </p>
            <div class="row">
              <button class="btn" disabled={busy} onClick={() => void recheck(false)}>
                有变化，重新核对
              </button>
              {!saved.reviewRequired && needsRecheck && (
                <button class="btn" disabled={busy} onClick={() => void recheck(false, "resume")}>
                  暂时拿不准
                </button>
              )}
            </div>
          </div>
          {switchStarter}
        </section>
      )}
      {inWizard && (
        <div class="wizard">
          {grouped ? <PreparationProgress step={step} /> : !annual && (
            <aside class="stepper" aria-label="准备进度">
              {steps.map((name, i) => (
                <div
                  key={name}
                  aria-current={step === i + 6 ? "step" : undefined}
                  class={"step-btn" + (step > i + 6 ? " done" : "")}
                >
                  <span class="dot">{step > i + 6 ? "✓" : i + 6}</span>
                  <span class="lbl">{name}</span>
                </div>
              ))}
            </aside>
          )}
          <div class="wizard-body">
            {annual && (
              <div class="row-between">
                <span class="hint">报告变化后，原结果暂停使用。请按实际情况重新筛查。</span>
                <button type="button" class="btn small" disabled={busy} onClick={() => void reportAnnualChange()}>
                  情况有变化或拿不准，重新核对
                </button>
              </div>
            )}
            <fieldset
              class="wizard-card"
              disabled={busy || restart}
              onInputCapture={() => {
                edited.current = true;
              }}
              onClickCapture={(e) => {
                if (e.target instanceof Element && e.target.closest('button[aria-pressed="false"]')) edited.current = true;
              }}
            >
              {annual && opened && step === 6 && <p class="notice plain">仅查看会保留本次填写。修改前提或意见后需要重新评估。</p>}
              {!annual && opened && step < 9 && (
                <p class="notice plain">
                  仅返回查看会保留本次填写的结果。修改筛查、前提、意见、训练条件、器材、记录方式或方向后需要重新评估。未完成的结果不会保存。
                </p>
              )}
              {!form && !failed && <div class="muted">正在核对成品和筛查要求…</div>}
              {step === 6 && form?.screening && (
                <>
                  <div>
                    {!annual && !grouped && <div class="eyebrow2">第 6 步，共 10 步</div>}
                    <h2>{annual ? "核对入门前提" : "安全筛查"}</h2>
                    {!annual && !(freshForm && form.blocked) && <p class="muted">{form.screening.rule}</p>}
                  </div>
                  {switchStarter}
                  {screenLocked ? (
                    <div class="notice plain">
                      {missingOriginal ? (
                        <p role="alert">
                          还有 {missingOriginal} 道原题未答。
                          {repair ? "返回档案，在“请补齐安全筛查”中点“打开筛查”，保存后再继续。" : "请点“重新回答原题”核对。"}
                        </p>
                      ) : (
                        <strong>已答完 {form.screening.items.length} 题</strong>
                      )}
                      <span> · {saved?.screeningDate ?? repair?.screeningDate}</span>
                      <details>
                        <summary>查看已核对的答案</summary>
                        {form.screening.items.map((item) => (
                          <p key={item}>
                            {item}　<strong>{answers.screening?.[item] ?? "待核实"}</strong>
                          </p>
                        ))}
                      </details>
                      {annual ? (
                        <p>沿用原档记录的训练条件、器材和身体数据选择。若有变化，请先在“家庭与档案 → {code} 的设置”修改并保存。</p>
                      ) : repair ? (
                        <p>有变化请先返回“家庭与档案”重新核对安全筛查。</p>
                      ) : (
                        <div>
                          <p>重新回答会立即停用之前的筛查、意见和评估。</p>
                          <button class="btn small" onClick={() => void recheck(false)}>
                            重新回答原题
                          </button>
                        </div>
                      )}
                    </div>
                  ) : (
                    <AdultScreening
                      guided={grouped}
                      questions={form.screening}
                      values={answers.screening}
                      uncertain={uncertain}
                      blocked={freshForm ? form.blocked : null}
                      onExit={onCancel}
                      onChange={changeAnswer}
                    />
                  )}
                  {annual && !gearComplete && (
                    <p role="alert" class="notice warn">
                      原档案的器材尚未选齐。请返回“家庭与档案 → {code} 的设置 → 能用的器材”，按实际情况选择并保存设置。
                    </p>
                  )}
                  {screenLocked && freshForm && form.blocked && (
                    <div class="notice danger" role="alert">
                      <strong>这份计划不适用。</strong>
                      {form.blocked}
                    </div>
                  )}
                  {freshForm && !form.blocked && !screenOK && Object.values(answers.screening ?? {}).includes("是") && (
                    <div class="notice warn">已有“是”，请先按成品问医生。还有题目需要核对。</div>
                  )}
                  {repair?.annual &&
                    (repair.gate.checkupReady ||
                      repair.gate.prereqs?.bpOk ||
                      Object.values(repair.gate.opinions ?? {}).some(Boolean)) && (
                      <p class="notice warn">
                        已保存的前提若不再满足，或将已核实的意见改为“尚未取得”，原资格会立即暂停。请重新核对筛查，之前的结果不能直接使用。
                      </p>
                    )}
                  {!form.blocked && form.age === "a40" && (!grouped || !missingOriginal) && (
                    <fieldset class="entry-dependents stack" disabled={frozen}>
                      <fieldset class="qrow entry-dependents" disabled={!!repair}>
                        <span class="q">医生有没有说过你骨量低或者骨质疏松</span>
                        <Pills
                          label="骨量低或骨质疏松"
                          value={
                            answers.conditions?.骨质疏松 === true ? "是" : answers.conditions?.骨质疏松 === false ? "否" : "没确认"
                          }
                          options={yesNo}
                          onChange={(v) => updateCondition("骨质疏松", v)}
                        />
                      </fieldset>
                      <EntryPrerequisites
                        form={form}
                        value={gate}
                        onChange={(v) => {
                          if (repair?.annual && lostPrerequisite(repair.gate, v)) {
                            void reportAnnualChange();
                            return;
                          }
                          invalidateAssessment();
                          setGate(v);
                        }}
                      />
                    </fieldset>
                  )}
                  {frozen && (
                    <div class="stack">
                      <span class="hint">{editImpact}</span>
                      <button class="btn" onClick={() => void recheck(true)}>
                        补充或修改前提、意见和训练条件
                      </button>
                    </div>
                  )}
                  {repair?.previousDoctorDate && screenOK && !!result?.check.gate.matters.length && (
                    <p class="notice plain">
                      原档案有一条 {repair.previousDoctorDate}{" "}
                      的医生意见，仅供核对。请本人逐项确认是否明确覆盖相应事项，按实际日期填写。
                    </p>
                  )}
                  {screenOK && result && !problem && (
                    <fieldset
                      class="entry-dependents"
                      disabled={frozen && !!Object.values(saved?.gate.opinions ?? {}).find(Boolean)}
                    >
                      <DoctorOpinions
                        gate={result.check.gate}
                        today={today}
                        value={gate}
                        onChange={(v, declined) => {
                          if (repair?.annual && declined && repair.gate.opinions?.[declined]) {
                            void reportAnnualChange();
                            return;
                          }
                          invalidateAssessment();
                          setGate(v);
                        }}
                      />
                    </fieldset>
                  )}
                  {screenOK && !check && !failed && !problem && <p class="muted">正在核对这份计划的前提…</p>}
                  {check && (
                    <div class={canEvaluate ? "notice ok" : "notice warn"} role="status">
                      {canEvaluate &&
                        (annual
                          ? gearComplete && "入门前提已核对。下一步进行入门评估。"
                          : candidate
                            ? "这一步已完成。接下来核对实际开始日期。"
                            : grouped ? "初筛和适用前提已核对。下一步核对训练条件、器材和基本信息。" : "这一步已完成。接下来核对训练条件和器材。")}
                      {!completeRisk && <p>请先保存进度，稍后由本人在“待开始 → 继续准备”阅读安全须知并确认。</p>}
                      {wrongDate && <p>请核对意见的适用事项和实际日期。尚未取得时可先留空。</p>}
                      {!check.gate.canTest && check.gate.blockers.map((m) => <div key={m}>{m}</div>)}
                      {grouped && !check.gate.canTest && !wrongDate && (
                        <p>可以先保存，回来点“继续准备”。
                          {form.age === "a40" && (!gate.prereqs?.checkup || !gate.checkupReady) && "拿到结果后点“更新体检结果”。"}
                          {form.age === "a40" && needPressure && "血压情况核实后点“核对血压前提”。"}
                          {check.gate.matters.some((m) => !m.date) && "有对应意见后点“核对这项意见”。"}
                        </p>
                      )}
                    </div>
                  )}
                </>
              )}
              {step === 7 && form && (
                <>
                  <div>
                    {!grouped && <div class="eyebrow2">第 7 步，共 10 步</div>}
                    <h2>训练条件和器材</h2>
                    <p class="muted">训练条件没确认时按保守版本安排。变更后需重新核对。</p>
                  </div>
                  {repair && (
                    <p class="notice plain">现在使用原档案的条件和器材。若有变化，先回“家庭与档案 → {code} 的设置”修改并保存。</p>
                  )}
                  {lockTraining && (
                    <button ref={editSavedGear} type="button" class="btn" onClick={() => void recheck(true, 7)}>
                      修改已保存的训练条件和器材
                    </button>
                  )}
                  <fieldset class="entry-dependents stack" disabled={!!repair || lockTraining}>
                    {form.conditions
                      .filter((c) => c.name !== "骨质疏松")
                      .map((c) => {
                        const value = answers.conditions?.[c.name];
                        return (
                          <div class="qbox" key={c.name} style={{ padding: "14px 16px" }}>
                            <div class="qrow">
                              <span class="q">{c.ask}</span>
                              <Pills
                                label={c.ask}
                                value={value === undefined ? "没确认" : value ? "是" : "否"}
                                options={yesNo}
                                onChange={(v) => updateCondition(c.name, v)}
                              />
                            </div>
                            {c.name === "有氧问过医生" && <div class="muted">只影响后续有氧调整，可以保留“没确认”。</div>}
                            {c.bmiAtLeast !== undefined && (
                              <BmiCheck
                                line={c.bmiAtLeast}
                                idPrefix="adult-bmi"
                                onResult={(v) => updateCondition(c.name, v ? "是" : "否")}
                                onReset={() => updateCondition(c.name, "没确认")}
                              />
                            )}
                            {c.note.startsWith("没确认") && <p class="muted">{c.note}</p>}
                          </div>
                        );
                      })}
                    <EquipmentChoices
                      groups={form.choiceGroups}
                      choices={input.choices ?? []}
                      onChange={(choices) => {
                        invalidateAssessment();
                        setInput((i) => ({ ...i, choices }));
                      }}
                    />
                  </fieldset>
                </>
              )}
              {showBasics && form && (
                <>
                  <div>
                    {!grouped && <div class="eyebrow2">第 8 步，共 10 步</div>}
                    <h2>基本信息</h2>
                  </div>
                  {!grouped && <div class="notice plain">
                    出生年月 {birth}　所在时区 {timezone}。正式开始时再确定第 1 周的日期。
                  </div>}
                  <label class="field2">
                    平时几点起床（选填）
                    <input
                      type="time"
                      disabled={!!repair}
                      value={input.wake ?? ""}
                      onInput={(e) => setInput({ ...input, wake: e.currentTarget.value || undefined })}
                    />
                  </label>
                  {bed && <div class="notice plain">按成品计算的上床时间　{bed}</div>}
                  {frozen && saved?.input.body && (
                    <button type="button" class="btn" onClick={() => void recheck(true, grouped ? 7 : 8)}>
                      重新选择身体数据记录方式
                    </button>
                  )}
                  <fieldset class="field2 entry-dependents" disabled={!!repair || (frozen && !!saved?.input.body)}>
                    体重、腰围记不记<span class="hint">选择“记”后才填写。出现节食或焦虑时停记。</span>
                    <Pills
                      label="体重、腰围记不记"
                      value={input.body ?? ""}
                      options={[
                        { value: "记", label: "记" },
                        { value: "不记", label: "不记" },
                      ]}
                      onChange={(v) => {
                        if (v === input.body) return;
                        invalidateAssessment();
                        setInput((i) => ({ ...i, body: v === "记" ? "记" : "不记" }));
                      }}
                    />
                  </fieldset>
                  {answers.direct && (
                    <div class="field2">
                      想先从哪方面入手<span class="hint">直接进入稳定期的方向要含训练</span>
                      <div class="pills" role="group" aria-label="想先从哪方面入手">
                        {["作息", "饮食", "训练"].map((f) => {
                          const focus = input.focus ?? [];
                          return (
                            <button
                              type="button"
                              class="pill"
                              key={f}
                              aria-pressed={focus.includes(f)}
                              onClick={() => {
                                invalidateAssessment();
                                setInput((i) => ({
                                  ...i,
                                  focus: focus.includes(f) ? focus.filter((x) => x !== f) : [...focus, f],
                                }));
                              }}
                            >
                              {f}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </>
              )}
              {step === 9 && (
                <>
                  <div>
                    {!annual && !grouped && <div class="eyebrow2">第 9 步，共 10 步</div>}
                    <h2>入门评估</h2>
                  </div>
                  {form?.age === "a40" && (
                    <div class="notice plain">
                      已核对近一年体检和结果、血压前提{gate.prereqs?.bpOk === false && "及对应意见"}。
                      <button
                        class="btn small"
                        onClick={() => {
                          setStep(6);
                        }}
                      >
                        查看或修改前提
                      </button>
                    </div>
                  )}
                  {!check && !failed && !problem && <p>正在核对今天的前提…</p>}
                  {check && !canEvaluate && (
                    <div class="notice warn">
                      {check.gate.blockers.join("。")} {annual ? "请返回上一步核对入门前提。" : "请回安全筛查核对。"}
                    </div>
                  )}
                  {check && canEvaluate && check.gate.needsTest && !opened && (
                    <>
                      <h3>由本人核对今天的要求</h3>
                      <p class="hint">请逐项对照今天的情况，按原文处理。有不适或拿不准，选“暂不测试”，不用填原因。</p>
                      {check.dayNotice && <EntryDayNotice text={check.dayNotice} />}
                      {!check.dayNotice && (
                        <div class="notice warn">
                          没有取得当天要求，暂不测试。
                          <button type="button" class="btn" onClick={() => setRetry((n) => n + 1)}>
                            重新读取当天要求
                          </button>
                        </div>
                      )}
                      {pause && <p class="notice warn">今天先不测试。没有开始第 1 周，也不会记录暂停原因。
                        {grouped && "请点下方“保存进度，稍后继续”。下次从入门评估继续，重新核对当天要求。"}
                      </p>}
                      <div class="row">
                        {pause ? (
                          <button class="btn" onClick={() => setPause(false)}>
                            返回核对当天要求
                          </button>
                        ) : (
                          <>
                            <button class="btn primary" disabled={!check.dayNotice} onClick={() => void open(true)}>
                              已核对今天的要求，继续
                            </button>
                            <button class="btn" onClick={() => setPause(true)}>
                              暂不测试
                            </button>
                          </>
                        )}
                      </div>
                    </>
                  )}
                  {check &&
                    canEvaluate &&
                    !check.gate.needsTest &&
                    !opened &&
                    (error ? (
                      <div class="notice warn">
                        本次无需运动测试，入门资料还未打开。可以保留前面填写的内容重试。
                        <button type="button" class="btn" onClick={() => void open(false)}>
                          重新打开入门评估
                        </button>
                      </div>
                    ) : (
                      <p role="status">这份计划无需运动测试，正在打开入门资料…</p>
                    ))}
                  {opened && check && canEvaluate && evalForm && (
                    <>
                      <div class="notice plain">
                        本次评估日 {opened.today}。{!check?.gate.needsTest && "这份成品没有入门运动测试，核对以下资料即可。"}
                      </div>
                      <FormRenderer
                        sections={evalForm.sections.filter((s) => s.id !== "prereqs")}
                        values={entryValues}
                        onChange={(k, v) => {
                          if (k === "base" && values.base !== v) setInput((i) => ({ ...i, training: undefined }));
                          if ((k === "goal" || k === "eatingCheck") && values[k] !== v) setWeightDate("");
                          setValues((cur) => ({ ...cur, [k]: v }));
                        }}
                      />
                      {chooseGoal && (
                        <label class="field2">
                          医生同意按这份计划减重的日期（如适用）
                          <span class="hint">一般运动或有氧加量的意见不能代替减重同意。</span>
                          <input type="date" max={today} value={weightDate} onInput={(e) => setWeightDate(e.currentTarget.value)} />
                        </label>
                      )}
                    </>
                  )}
                </>
              )}
              {step === 10 && (
                <>
                  <div>
                    <div class="eyebrow2">最后一步</div>
                    <h2>{annual ? "最后核对" : "核对一遍"}</h2>
                  </div>
                  {review?.lines ? (
                    <div class="notice ok" role="status">
                      <strong>入门核对结果</strong>
                      {review.lines.map((line, i) => (
                        <p key={i}>{line}</p>
                      ))}
                      <span>尚未开始。请核对下方日期和选择，再决定是否开始第 1 周。</span>
                    </div>
                  ) : review?.error ? (
                    <div class="notice warn stack" role="alert">
                      <strong>暂时不能开始第 1 周</strong>
                      <span style={{ whiteSpace: "pre-line" }}>{review.error}</span>
                      {review.retryable ? (
                        <button class="btn" onClick={() => setReviewAttempt((n) => n + 1)}>
                          重新核对入门结果
                        </button>
                      ) : (
                        <div class="row">
                          {!candidate && (
                            <button type="button" class="btn" onClick={() => setStep(9)}>
                              返回修改入门评估
                            </button>
                          )}
                          {candidate && <span>请先核对下方的实际频率和目标。安全情况有变时，返回上一步重新核对。</span>}
                          {answers.direct && <span>也可以在下方选择“改选起始期”。</span>}
                        </div>
                      )}
                    </div>
                  ) : (
                    !problem &&
                    !failed &&
                    !goalBlocked &&
                    (!check || canEvaluate) && <p role="status">正在核对入门评估和第 1 周安排…</p>
                  )}
                  {annual && repair ? (
                    <AnnualSummary repair={repair} />
                  ) : (
                    <div class="grid-2">
                      <div class="notice plain">实际筛查日　{check?.screeningDate ?? "核对中"}</div>
                      <div class="notice plain">入门评估日　{String(candidate?.date ?? opened?.today ?? "—")}</div>
                      <div class="notice plain">第 1 周开始日　{today}</div>
                      <div class="notice plain">
                        本人选择　{input.body ?? "不记"}体重和腰围{input.wake && "　" + input.wake + " 起床"}
                      </div>
                    </div>
                  )}
                  {!candidate && (
                    <p>
                      已填本次入门评估，最近 3 个月平均每周力量练习 {frequency[Number(base)]}。
                      {goal && "本人选择目标为" + goal + "。"}
                    </p>
                  )}
                  {candidate && answers.direct && (
                    <div class="stack">
                      <p>
                        入门时选择的目标为{String(candidate.goal ?? "保持")}。{keepGoal ? "本周期已选择保持。" : ""}
                      </p>
                      {goalBlocked && (
                        <div class="notice warn" role="alert">
                          <p>今天不能沿用原目标。{check?.goalChange?.join("。")}。可保留原评估日期和结果。</p>
                          <button
                            class="btn"
                            onClick={() => {
                              edited.current = true;
                              setKeepGoal(true);
                            }}
                          >
                            本周期改选保持
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                  {candidate && (
                    <div class="field2">
                      入门时最近 3 个月平均每周力量练习 {frequency[Number(base)]}
                      {lastFrequency && <span>{lastFrequency}</span>}
                      <span class="hint">今天如有变化，重新选择实际频率。本次选择不会覆盖原入门结果。</span>
                      <Pills
                        label="启用时最近 3 个月平均每周力量练习"
                        value={String(gate.activationBase ?? base)}
                        options={frequency.map((label, index) => ({ label, value: String(index) }))}
                        onChange={(v) => {
                          if (v === String(gate.activationBase ?? base)) return;
                          setGate({ ...gate, activationBase: Number(v) as 0 | 1 | 2 });
                          setInput({ ...input, training: undefined });
                        }}
                      />
                    </div>
                  )}
                  {form?.training &&
                    (choice ? (
                      <div class="ask-box">
                        <h3>第 1 周要不要培训期？</h3>
                        <p>{form.training.text}</p>
                        <Pills
                          label="这一段第 1 周要不要做培训期"
                          value={input.training === undefined ? "" : input.training ? "要" : "不要"}
                          options={[
                            { value: "要", label: "要培训期" },
                            { value: "不要", label: "不要" },
                          ]}
                          onChange={(v) => setInput({ ...input, training: v === "要" })}
                        />
                        <span class="hint">由本人选择，未选择按不要处理。</span>
                      </div>
                    ) : (
                      <div class="notice ok">{form.training.text}</div>
                    ))}
                  {check && !canEvaluate && !goalBlocked && <p class="notice warn">{check.gate.blockers.join("。")}</p>}
                  {switchStarter}
                  {annual && review?.reviewTicket && (
                    <>
                      <p>请核对两份评估结果和开始日期是否属实。如果设备情况有变，请先返回档案，暂不提交。</p>
                      {isManaged && (
                        <>
                          <label class="check">
                            <input
                              type="checkbox"
                              checked={annualConfirmed}
                              onChange={(e) => setPersonConfirmed(e.currentTarget.checked ? review.reviewTicket : undefined)}
                            />
                            本人已确认年度复评和入门结果属实
                          </label>
                          <p class="hint">由使用者本人当面确认后，管理这份档案的家人核对开始日期并提交。</p>
                        </>
                      )}
                    </>
                  )}
                  {!annual && repair?.repair && (
                    <label class="check">
                      <input
                        type="checkbox"
                        checked={repairConfirmed}
                        onChange={(e) => setRepairConfirmed(e.currentTarget.checked)}
                      />
                      本人已核实所有设备没有练习、待传及其他历史，同意将首次开始日从 {existing.input.startDate} 调整到 {today}
                      ，按真实入门结果核对培训。
                    </label>
                  )}
                  <p>第 1 周按档案时区计算。{grouped ? "开始后点“安排第一练”，核对时段并发布到手机。" : "开始后，到“排课中心”选训练日并手动发布。手机同步后可查看。"}</p>
                </>
              )}
            </fieldset>

            {repairSave && check && (
              <aside class="notice plain">
                可以先保存已核实的前提和相应日期，原开始日不变。未完成的测试不保存。 下次从“家庭与档案 → {code} 的设置”继续办理。
                {check.expiresOn && "保留至 " + check.expiresOn + "。"}
              </aside>
            )}
            {annual && !repairSave && check && step !== 10 && (
              <aside class="notice plain">
                筛查已保存。{repair?.hasProgress && "上次保留的资料和日期仍可核对。"}未完成的评估不保存。 下次从“家庭与档案 → {code}{" "}
                的设置”继续补办。
              </aside>
            )}
            {!repair && check && (progressOnly || (step === 10 && review?.lines)) && (
              <aside class="notice plain">
                {step === 10 ? "以后再开始会保存本次完整评估。" : "可先保存已核对的资料，未完成的评估不保存。"}
                从“家庭与档案 → 待开始”继续或删除，第 1 周暂不开始。
                {check.expiresOn && <span>保留至 {check.expiresOn}，之后会清理。</span>}
                {member && <span>仅办理账号可继续，已关联的本人也可删除。</span>}
              </aside>
            )}
            {step === 10 && review?.error && <p class="notice warn">请先处理上方的入门核对提示，尚未保存或开始。</p>}
            <div class="wizard-nav">
              <button class="btn big" disabled={busy} onClick={previous}>
                {step === 6 && !onBack ? "返回档案" : "上一步"}
              </button>
              <div class="row">
                {step === 9 && missing.length > 0 && (
                  <span class="muted">
                    还有 {missing.length} 项没填，请先核对“{missing[0].label}”
                  </span>
                )}
                {grouped && step === 7 && freshForm && !gearComplete ? (
                  <button type="button" class="btn small" disabled={busy} onClick={() => {
                    const gear = editSavedGear.current ?? top.current?.querySelector<HTMLButtonElement>('[aria-label="能用的器材"] button:not(:disabled)');
                    gear?.focus({ preventScroll: true });
                    gear?.scrollIntoView({ block: "center" });
                  }}>{lockTraining ? "去修改已保存的器材" : "去选还缺的器材"}</button>
                ) : showBasics && !input.body && <span class="muted">请选择体重和腰围记不记</span>}
                {step === 8 && answers.direct && !input.focus?.includes("训练") && (
                  <span class="muted">直接进入需选择训练方向</span>
                )}
                {repairSave && (
                  <button class="btn big" disabled={busy || !check || wrongDate || restart} onClick={() => void finish("save")}>
                    {annual ? "保存已核对的资料，稍后继续" : "保存前提，稍后继续"}
                  </button>
                )}
                {!repair && (progressOnly || step === 10) && (
                  <button
                    class="btn big"
                    disabled={busy || !check || wrongDate || restart || goalBlocked || (step === 10 && !review?.lines)}
                    onClick={() => void finish("save")}
                  >
                    {step === 10 ? "以后再开始" : discardTest ? "只保存前面的资料" : "保存进度，稍后继续"}
                  </button>
                )}
                {step === 10 ? (
                  <button class="btn primary big" disabled={busy || !canNext || restart} onClick={() => void finish("start")}>
                    {busy ? "核对中…" : annual ? (repair?.repair ? "确认补办两项并从今天开始" : "确认补办两项") : "今天开始第 1 周"}
                  </button>
                ) : step === 9 && !opened ? null : (
                  <button
                    class="btn primary big"
                    disabled={busy || !canNext || restart}
                    onClick={() => {
                      setError("");
                      if (step === 6 && annual) setStep(9);
                      else if (step === 6 && candidate) setStep(10);
                      else if (grouped && step === 7) setStep(9);
                      else setStep((step + 1) as Page);
                    }}
                  >
                    下一步
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
