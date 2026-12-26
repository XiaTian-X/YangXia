import { EquipmentChoices, equipmentOptions } from "../components/EquipmentChoices.tsx";
// 分步建档（设计稿"网页 · 分步建档"）：每走一步把已答的发给服务端，由核心库 intakeForm 照入口问卷、
// 规则层、训练单算下一步要问什么；不预选、不预填；档案由服务端组装（/api/profiles/from-intake）。
import { dateInZone, isProfileCode, isValidTimeZone, buildAssessmentRecord, missingFields, uncoveredChoiceGroups, type AssessmentForm, type IntakeAnswers, type IntakeForm } from "@yangxia/course-core";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { FormRenderer, type FormValues } from "../components/FormRenderer.tsx";
import { BmiCheck } from "../components/BmiCheck.tsx";
import { ConsentReader } from "../components/ConsentReader.tsx";
import { Pills } from "../components/Pills.tsx";
import { ApiError, apiRequest, formatApiError } from "../lib/api.ts";
import { isAdult, readTrainingNotice, requestPreparationReceipt, type ConsentSeen, type PreparationCallbacks, type Receipts, type SavedPreparation } from "../lib/preparation.ts";
import { PreparationWizard } from "./PreparationWizard.tsx";
import { PreparationProgress } from "../components/PreparationProgress.tsx";
import type { AssessmentFormResponse, ConsentNotice, IntakeFormResponse } from "../types.ts";

const STEPS: [string, string][] = [
  ["建档之前", "给谁、谁来确认"],
  ["学段和场地", "按当前情况选择"],
  ["健康信息", "看完、自己确认"],
  ["计划成品", "按场地标推荐"],
  ["安全须知", "看完、自己确认"],
  ["安全筛查", "原话逐项问"],
  ["条件和器材", "只问用得到的"],
  ["基本信息", "出生、上床时间"],
  ["入门评估", "测一次起点"],
  ["核对", "创建档案"],
];

/** 这份档案给谁：自己、家里代管的成年人、未成年人（确认的人跟着定）。 */
type Who = "self" | "managed" | "minor";
const isMinorAge = (age: string | null | undefined) => age === "a06" || age === "a13";

const WHO_OPTS: { id: Who; t: string; s: string }[] = [
  { id: "self", t: "我自己", s: "用自己的账号建，自己看、自己确认" },
  { id: "managed", t: "家里的老人、成年人", s: "我来代管。确认要本人看：建档时请本人在旁边，安全须知也可稍后确认" },
  { id: "minor", t: "未成年人", s: "我是监护人，由我确认；13–17 岁本人也要自己确认一份" },
];

const VENUE_NAME: Record<string, string> = { gym: "健身房", home: "居家", bw: "纯徒手", chair: "椅子辅助", play: "户外与游戏" };

export function OnboardWizard({ seniorSource, username, isAdmin, members, sendsTo, onCreated, onSaved, onCancel, onReconcile, onWizardActive }: {
  seniorSource?: SavedPreparation;
  username: string;
  isAdmin: boolean;
  members: { id: string; username: string; role: string }[];
  /** 健康信息会发给谁（没配置大模型是 null，没读到是 undefined）。 */
  sendsTo: string | null | undefined;
  /** todo：建好以后还要谁确认什么（没有是 null）。 */
  onCreated: PreparationCallbacks["onCreated"];
  onSaved: PreparationCallbacks["onSaved"];
  onReconcile: (id?:string) => void;
  onCancel: () => void;
  onWizardActive?: (active: boolean) => void;
}) {
  const [step, setStep] = useState(0);
  const [code, setCode] = useState(seniorSource?.code ?? "");
  const [who, setWho] = useState<Who | "">(seniorSource ? seniorSource.isManaged ? "managed" : "self" : "");
  // 健康信息、安全须知：看的是哪一版、勾了没有（版本变了要重新看、重新勾）
  const [healthState, setHealth] = useState<{ key: string; notice: ConsentNotice } | null>(null);
  const [healthOk, setHealthOk] = useState("");
  const [receipts, setReceipts] = useState<Receipts>({});
  const [serverDay, setServerDay] = useState("");
  const [riskState, setRisk] = useState<{ key: string; notice: ConsentNotice } | null>(null);
  const [riskOk, setRiskOk] = useState("");
  const [healthError, setHealthError] = useState("");
  const [riskError, setRiskError] = useState("");
  const [healthRetry, setHealthRetry] = useState(0);
  const [riskRetry, setRiskRetry] = useState(0);
  const [riskLater, setRiskLater] = useState<"" | "now" | "later">("");
  const [noticeTick, setNoticeTick] = useState(0);
  const [answers, setAnswers] = useState<IntakeAnswers>({});
  // 照回答算出来的要问什么，和它是按哪份回答算的：回答改了、新的还没回来时不能往下走
  const [formState, setFormState] = useState<{ key: string; form: IntakeForm } | null>(null);
  const form = formState?.form ?? null;
  const [formError, setFormError] = useState<string | null>(null);
  const [formTick, setFormTick] = useState(0);
  const [choices, setChoices] = useState<string[]>([]);
  const [doctorCleared, setDoctorCleared] = useState<"" | "是" | "否">("");
  const [doctorDate, setDoctorDate] = useState("");
  const [birth, setBirth] = useState("");
  const [schoolStage, setSchoolStage] = useState("");
  const [schoolEntry, setSchoolEntry] = useState("");
  const [schoolSystem, setSchoolSystem] = useState<"" | "63" | "54">("");
  const [body, setBody] = useState<"" | "记" | "不记">("");
  const [walkBase, setWalkBase] = useState("");
  const [focus, setFocus] = useState<string[]>([]);
  const [wake, setWake] = useState("");
  const [bedtimeHint, setBedtimeHint] = useState("");
  const [bedtime, setBedtime] = useState<string | null>(null);
  const [timezone, setTimezone] = useState(seniorSource?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai");
  const [memberVerified, setMemberVerified] = useState(false);
  const [memberUserId, setMemberUserId] = useState(seniorSource?.memberUserId ?? "");
  const [entryForm, setEntryForm] = useState<Omit<AssessmentForm, "lines"> | null>(null);
  const [entryValues, setEntryValues] = useState<FormValues>({});
  const [manualStart, setStartDate] = useState<string | null>(null);
  const [manualEntry, setEntryDate] = useState<string | null>(null);
  const today = isValidTimeZone(timezone) ? dateInZone(new Date(), timezone) : "";
  const startDate = manualStart ?? seniorSource?.today ?? today;
  const entryDate = manualEntry ?? (startDate < today ? startDate : today);
  const [weightDate, setWeightDate] = useState("");
  const [entryLater, setEntryLater] = useState(false);
  // 阶段 9：入门评估 base 是 2 的，本人选第 1 周要不要做培训期（没答按不要）
  const [trainingChoice, setTrainingChoice] = useState<"" | "要" | "不要">("");
  const [busy, setBusy] = useState(false);
  const [identity, setIdentity] = useState<{ key: string; error?: string }>();
  const [identityRetry, setIdentityRetry] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const started = !!(who || code);
  useLayoutEffect(() => {
    onWizardActive?.(started);
    return () => onWizardActive?.(false);
  }, [started, onWizardActive]);
  const exit = () => {
    if (!started || window.confirm("退出建档会清空本次未保存的填写和确认。确定退出？")) onCancel();
  };

  // 只预查当前身份和代号，筛查、成品、出生年月不进请求。前进和最终提交时还会复核。
  const validCode = isProfileCode(code);
  const identityKey = who && validCode && (!memberUserId || memberVerified) ? JSON.stringify({
    who, code, memberUserId: memberUserId || undefined, supersedeId: seniorSource?.id, supersedeVersion: seniorSource?.version,
  }) : "";
  const checked = identity?.key === identityKey ? identity : undefined;
  const checkIdentity = async (key: string, signal?: AbortSignal) => {
    const result = await apiRequest<{ ok: boolean }>("/api/intake/identity", {
      method: "POST", body: JSON.parse(key), signal,
    });
    if (!result.ok) throw new Error("未能核对账号和代号，请重试。");
  };
  useEffect(() => {
    if (step !== 0 || !identityKey || checked) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        await checkIdentity(identityKey, AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]));
        if (!controller.signal.aborted) setIdentity({ key: identityKey });
      } catch (err) {
        if (!controller.signal.aborted) setIdentity({ key: identityKey, error: formatApiError(err) });
      }
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [step, identityKey, identityRetry]);

  // 每次回答变了，照规则重算要问什么（上一次的报错跟着清掉）
  useEffect(() => {
    let alive = true;
    setFormError(null);
    apiRequest<IntakeFormResponse>("/api/intake/form", { method: "POST", body: answers })
      .then((r) => { if (alive) { setFormState({ key: JSON.stringify(answers), form: r.form }); setError(null); } })
      .catch((e) => alive && setFormError(formatApiError(e)));
    return () => { alive = false; };
  }, [JSON.stringify(answers), formTick]);

  // 换了阶段：跟着阶段走的选择都重来（器材、方向、医生同意、学段、身体数据记不记、散步分钟）；
  // 学段就是第 2 步选的那个，不再问一次
  useEffect(() => {
    setChoices([]);
    setFocus([]);
    setDoctorCleared("");
    setDoctorDate("");
    setBody("");
    setWalkBase("");
    setSchoolEntry("");
    setSchoolSystem("");
    setSchoolStage(answers.stage === "小学" || answers.stage === "初中" || answers.stage === "高中" ? answers.stage : "");
    setEntryValues({});
    setWeightDate("");
  }, [answers.stage]);

  useEffect(() => {
    setBedtime(null); setBedtimeHint("");
    if (!answers.stage || !/^\d{2}:\d{2}$/.test(wake)) return;
    let live = true;
    apiRequest<{ bedtime: string; note: string }>("/api/bedtime", { method: "POST", body: { stage: answers.stage, wake: wake } })
      .then(r => { if (live) { setBedtime(r.bedtime); setBedtimeHint(r.note); } }).catch(() => { if (live) setBedtime(null); });
    return () => { live = false; };
  }, [answers.stage, wake]);

  const progress = useRef<HTMLDivElement>(null);
  // 长表单换页后回到当前任务。展开同页的阶段和场地时不打断代号输入。
  useEffect(() => {
    const stepper = progress.current?.querySelector('.stepper [aria-current="step"]');
    if (stepper) stepper.scrollIntoView({ block: "nearest", inline: "center" });
    else progress.current?.scrollIntoView({ block: "start" });
  }, [step]);

  const isManaged = isAdmin && (who === "managed" || who === "minor");
  const candidates = members.filter(u => who !== "minor" || u.role === "member");
  const minor = isMinorAge(form?.age);
  const audience = minor ? "监护人" : "本人";
  const age = form?.age ?? null;
  const adult = isAdult(age);
  const formStale = formState?.key !== JSON.stringify(answers);
  // 换了给谁：上一个人的回答全清（筛查、条件、器材、出生……），从学段重新来
  const resetAnswers = () => {
    setIdentity(undefined);
    setMemberVerified(false);
    setEntryForm(null);
    setEntryValues({});
    setError(null);
    setAnswers({});
    setBirth("");
    setWake("");
    setStartDate(null);
    setEntryLater(false);
    setEntryDate(null);
    setTrainingChoice("");
    setHealthOk("");
    setRiskOk("");
    setRiskLater("");
    setReceipts({});
    setServerDay("");
  };
  const pickWho = (w: Who) => {
    if (w === who) return;
    setWho(w);
    setMemberUserId("");
    resetAnswers();
  };
  // 阶段以后先看健康信息（还没问任何身体情况）；选好成品再看安全须知（直接进稳定期的看稳定期那一份）
  const riskProduct = answers.product ? (answers.direct && form?.direct ? form.direct.product : answers.product) : null;
  // 告知是给谁、哪个年龄段、哪份成品取的：对不上的（正在取新的）不算
  const healthKey = `${who}|${age}|${noticeTick}`;
  const riskKey = `${who}|${age}|${riskProduct}|${noticeTick}`;
  const health = healthState?.key === healthKey ? healthState.notice : null;
  const risk = riskState?.key === riskKey ? riskState.notice : null;
  useEffect(() => {
    setHealthOk(""); setRiskOk(""); setRiskLater("");
    setReceipts({}); setServerDay(""); setBirth("");
  }, [age, who]);
  useEffect(() => {
    if (adult) { setHealthOk(""); setRiskOk(""); setReceipts({}); }
  }, [noticeTick]);
  useEffect(() => {
    setRiskOk("");
    setReceipts(r => ({ health: r.health }));
  }, [riskProduct]);
  useEffect(() => {
    if (!age || !who) return;
    let alive = true;
    setHealth(null);
    setHealthError("");
    readTrainingNotice("健康信息", audience, age)
      .then((notice) => { if (alive) setHealth({ key: healthKey, notice }); })
      .catch((e) => { if (alive) setHealthError(formatApiError(e)); });
    return () => { alive = false; };
  }, [healthKey, healthRetry]);
  useEffect(() => {
    if (!age || !who || !riskProduct) return;
    let alive = true;
    setRisk(null);
    setRiskError("");
    readTrainingNotice("风险告知", audience, age, riskProduct)
      .then((notice) => { if (alive) setRisk({ key: riskKey, notice }); })
      .catch((e) => { if (alive) setRiskError(formatApiError(e)); });
    return () => { alive = false; };
  }, [riskKey, riskRetry]);
  const healthDone = !!health && healthOk === health.version && (!adult || !!receipts.health);
  const riskDone = !!risk && riskOk === risk.version && (!adult || !!receipts.risk);
  const canLater = who === "managed"; // 代管的成年人：安全须知可以以后本人在手机上看

  const set = (patch: Partial<IntakeAnswers>) => setAnswers((a) => ({ ...a, ...patch }));
  // 培训期：65 岁以上一定有；其余入门评估当场做了、base 是 2 的才问本人，没做或不是 2 的一定有
  const entryBase = !entryLater && typeof entryValues.base === "number" ? (entryValues.base as number) : undefined;
  const trainingAsk = form?.training?.mode === "chooseIfBase2" && entryBase === 2;
  const direct = !!(answers.direct && form?.direct);
  const uncovered = form ? uncoveredChoiceGroups(form.choiceGroups, choices) : [];
  const options = useMemo(() => equipmentOptions(form?.choiceGroups ?? []), [form]);

  const input = () => ({
    answers,
    code: code.trim(),
    startDate,
    timezone,
    ...(wake ? { wake } : {}),
    ...(form?.basics.birth && birth ? { birth } : {}),
    ...(form?.basics.school && schoolStage && schoolEntry ? { school: { stage: schoolStage, entry: Number(schoolEntry), ...(schoolSystem ? { system: schoolSystem } : {}) } } : {}),
    ...(form?.basics.body && body ? { body } : {}),
    ...(form?.basics.walkBase && walkBase ? { walkBase: Number(walkBase) } : {}),
    ...(choices.length ? { choices } : {}),
    ...(direct && focus.length ? { focus } : {}),
    ...(doctorCleared === "是" ? { doctorCleared: true, ...(doctorDate ? { doctorDate } : {}) } : doctorCleared === "否" ? { doctorCleared: false } : {}),
    ...(trainingAsk && trainingChoice ? { training: trainingChoice === "要" } : {}),
  });

  // 第 9 步：按草稿档案取入门评估表单
  useEffect(() => {
    if (step !== 8 || adult) return;
    let current = true;
    setEntryForm(null);
    apiRequest<AssessmentFormResponse>("/api/intake/entry-form", { method: "POST", body: { input: input() } })
      .then((r) => { if (current) setEntryForm(r.form); })
      .catch((e) => { if (current) setError(formatApiError(e)); });
    return () => { current = false; };
  }, [step]);

  const goal = direct && body === "记" && entryValues.eatingCheck !== "只能保持" &&
    (entryValues.goal === "减脂" || entryValues.goal === "增肌") ? entryValues.goal : "保持";
  const entryMissing = entryForm ? missingFields({ ...entryForm, lines: [] }, entryValues) : [];
  const needDoctor = !!form?.screeningOutcome?.needDoctor;
  const canNext: boolean[] = [
    !!checked && !checked.error,
    !(memberUserId && age === "a06") && !!form?.age && !form.blocked && (!form.venueAsk || !!answers.venue) && (who === "minor") === minor,
    healthDone,
    !!answers.product && form?.products.some((p) => p.name === answers.product) === true && (!adult || (!!birth && isValidTimeZone(timezone))),
    riskDone || (canLater && riskLater === "later"),
    !!form?.screeningOutcome && !form.blocked && (!needDoctor || doctorCleared === "否" || (doctorCleared === "是" && !!doctorDate)),
    uncovered.length === 0,
    !!startDate && (!form?.basics.birth || /^\d{4}-\d{2}$/.test(birth)) && (!form?.basics.school || (!!schoolStage && !!schoolEntry))
      && (!form?.basics.body || !!body) && (!form?.basics.walkBase || Number(walkBase) > 0) && (!direct || focus.includes("训练")),
    entryLater ? !direct : !!entryForm && entryMissing.length === 0 && !!entryDate,
    true,
  ];
  const reason = [
    !who ? "请先选这份档案给谁" : !code ? "请填档案代号" : !validCode || checked?.error ? "" :
      memberUserId && !memberVerified ? "请当面核对关联账号" : "正在核对账号和代号…",
    memberUserId && age === "a06" ? "6–12 岁不能关联本人账号，请回第一步改为不关联" : form?.blocked ?? (form?.age && (who === "minor") !== minor ? "和第 1 步选的对不上：重新选阶段，或者回第 1 步改" : form?.venueAsk && !answers.venue ? "选能用的场地" : "选阶段"),
    health ? "请核对健康信息告知" : healthError ? "告知没取到" : "正在取告知…",
    adult && !birth ? "请填写出生年月" : adult && !isValidTimeZone(timezone) ? "请核对时区" : "选一份计划成品",
    !risk ? (riskError ? "告知没取到" : "正在取告知…") : canLater ? "请选择什么时候看安全须知" : "请核对安全须知",
    form?.blocked ?? (!form?.screeningOutcome ? "逐项答完筛查" : "记下医生同意没有"),
    uncovered.length ? `器材每组至少选一个：${uncovered.map((g) => g.options.map((o) => o.name).join(" / ")).join("；")}` : "",
    direct && !focus.includes("训练") ? "直接进稳定期的方向要含\"训练\"" : "把这一页的必填项填上",
    direct && entryLater ? "直接进稳定期要当场做入门评估" : `入门评估还有 ${entryMissing.length} 项没填`,
    "",
  ];

  // 走到这一步，前面的每一步（含这一步）都要完成；回头改了哪一步、那一步没完成的，写清楚是哪一步
  // 预查通过后才显示本人年龄和场地。离开首屏前仍复核身份，未预查或失败时不提前问。
  const self = who === "self" && !seniorSource;
  const inlineStage = step === 0 && self && canNext[0];
  const lastStep = inlineStage ? 1 : step;
  const firstOpen = canNext.slice(0, lastStep + 1).findIndex((ok) => !ok);
  const canGo = !formStale && firstOpen < 0;
  // 阅读框已经提示如何确认。取不到原文、尚未选择办理时间和返回补办时仍需指路。
  const reading = (step === 2 && health) || (step === 4 && risk && (!canLater || riskLater === "now"));
  const blockedWhy = formStale ? (formError ? "没算出要问什么：检查网络，点上面的再试一次" : "正在照回答算要问什么…")
    : firstOpen < 0 || (firstOpen === step && reading) ? ""
    : firstOpen === lastStep ? reason[lastStep] : `「${STEPS[firstOpen][0]}」还没完成，${reason[firstOpen]}`;
  // 代管成年人由本人当面阅读确认
  const inPerson = who === "managed" && isManaged;
  const consent = (kind: ConsentSeen["kind"], seenVersion: string): ConsentSeen =>
    ({ kind, by: "本人", seenVersion, ...(inPerson ? { inPerson: true } : {}) });
  const confirmNotice = async (notice: ConsentNotice, checked: boolean) => {
    const isHealth = notice.kind === "健康信息";
    const setVersion = isHealth ? setHealthOk : setRiskOk;
    setError(null);
    if (!adult) { setVersion(checked ? notice.version : ""); return; }
    if (!checked) {
      setVersion("");
      if (isHealth) {
        setReceipts({}); setRiskOk(""); setRiskLater(""); setBirth("");
      } else setReceipts(r => ({ health: r.health }));
      return;
    }
    if (!age) return;
    setBusy(true); setVersion(notice.version);
    try {
      const res = await requestPreparationReceipt({
        code: code.trim(), age, isManaged, memberUserId: memberUserId || undefined,
        timezone, consent: consent(notice.kind, notice.version),
        ...(!isHealth ? { product: riskProduct, health: receipts.health } : {}),
      });
      setServerDay(res.today);
      setReceipts(isHealth ? { health: res.receipt } : { ...receipts, risk: res.receipt });
      setVersion(notice.version);
    } catch (err) {
      setVersion("");
      if (err instanceof ApiError && err.code === "CONSENT_CHANGED") {
        setNoticeTick(n => n + 1); setStep(2);
      }
      setError(formatApiError(err));
    } finally { setBusy(false); }
  };
  const todo = age === "a13" && !isManaged ? "孩子本人还要看完健康信息、安全须知：点「手机扫码绑定」，用孩子自己的手机扫，在孩子的手机上看完、确认；没确认之前不出课。"
    : age === "a13" ? "孩子本人还要看完健康信息、安全须知：在孩子的手机上，或者在你旁边、这里的「确认」里一起看；没确认之前不出课。"
    : !riskDone ? "本人还要看完安全须知：在本人的手机上，或者本人在场、这里的「确认」里一起看；没确认之前不出课。" : null;

  // 步骤条和下一步走同一入口。先核对账号再问健康情况，最终建档时服务端仍会复核。
  const goTo = async (target: number) => {
    if (busy || (target > step && (formStale || !canNext.slice(0, target).every(Boolean)))) return;
    if (step === 0 && target > 0) {
      if (!canGo) return;
      setBusy(true);
      try {
        await checkIdentity(identityKey, AbortSignal.timeout(15000));
      } catch (err) {
        setIdentity({ key: identityKey, error: formatApiError(err) });
        return;
      } finally { setBusy(false); }
    }
    setError(null);
    setStep(target);
  };

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const initialAssessment = !entryLater && entryForm ? buildAssessmentRecord({ ...entryForm, lines: [] }, entryValues, entryDate) : undefined;
      const res = await apiRequest<{ id: string }>("/api/profiles/from-intake", {
        method: "POST",
        body: {
          ...(seniorSource ? {supersedeId:seniorSource.id, supersedeVersion:seniorSource.version} : {}),
          input: input(), ...(goal === "减脂" && weightDate ? { weightDate } : {}), ...(initialAssessment ? { initialAssessment } : {}), isManaged, ...(isManaged && memberUserId ? { memberUserId, memberVerified } : {}),
          consents: [
            ...(health && healthDone ? [{ kind: "健康信息", by: audience, seenVersion: health.version, ...(inPerson ? { inPerson: true } : {}) }] : []),
            ...(risk && riskDone ? [{ kind: "风险告知", by: audience, seenVersion: risk.version, ...(inPerson ? { inPerson: true } : {}) }] : []),
          ],
        },
      });
      onCreated(res.id, code.trim(), todo);
    } catch (e) {
      // 看过以后告知变了（换了服务商、模板更新）：重新取，回到那一步重新看
      if (e instanceof ApiError && e.code === "CONSENT_CHANGED") {
        setNoticeTick((n) => n + 1);
        setStep((e.details as { kind?: string } | undefined)?.kind === "健康信息" ? 2 : 4);
      }
      setError(formatApiError(e));
    } finally {
      setBusy(false);
    }
  };

  const alert = error && <div class="banner danger" role="alert" style={{ whiteSpace: "pre-wrap" }}>{error}</div>;
  const product = form?.products.find((p) => p.name === answers.product);
  const venue = product?.venue ?? answers.venue;
  const grouped = (!who || self) && (step === 0 || (adult && !direct && (venue === "home" || venue === "bw")));
  if (adult && step >= 5) {
    if (!healthDone || (!riskDone && !(canLater && riskLater === "later"))) return <section class="section">
      <p>请先由本人核对当前告知，再填写筛查。</p>
      <button class="btn primary" onClick={()=>setStep(healthDone ? 4 : 2)}>返回阅读告知</button>
    </section>;
    return <PreparationWizard
      notices={grouped && health && risk ? [health, risk] : undefined}
      fresh={{
        input: { answers: { ...answers, venue }, code: code.trim(), birth, timezone, startDate: serverDay },
        today: serverDay, age: age!, isManaged, memberUserId: memberUserId || undefined,
        receipts, consents: [
          consent("健康信息", healthOk),
          ...(riskDone ? [consent("风险告知", riskOk)] : []),
        ],
      }}
      onBack={() => setStep(4)}
      onRestart={() => { setNoticeTick(n => n + 1); setStep(2); }}
      onCancel={onCancel} onSaved={onSaved} onCreated={onCreated} onReconcile={onReconcile}
    />;
  }
  const summary: [string, string][] = [
    ["代号", code || "—"],
    ["谁管理", username + (who === "minor" ? "（登记监护人）" : "") + (isManaged ? "，家庭管理员共同管理" : "")],
    ["本人账号", who === "self" ? username : members.find(m => m.id === memberUserId)?.username ?? "未关联"],
    ["谁确认", minor ? age === "a06" ? "登记监护人" : "登记监护人和孩子各自确认" : "本人"],
    ["阶段", answers.stage ?? "还没选"],
    ["成品", product ? `${product.name}${direct ? `（直接进 ${form?.direct?.product}）` : ""}` : "还没选"],
    ["安全筛查", !form?.screeningOutcome ? "还没答完" : needDoctor ? (doctorCleared === "是" ? `医生 ${doctorDate} 同意` : "先问医生：同意之前不出计划和课程") : "都是\"否\""],
    ["训练条件", (form?.conditions ?? []).map((c) => `${c.name}：${answers.conditions?.[c.name] === true ? "是" : answers.conditions?.[c.name] === false ? "否" : "没确认（按保守版）"}`).join("；") || "这份成品不用问"],
    ["器材", choices.length ? choices.map((v) => options.find((o) => o.value === v)?.name ?? v).join(" → ") : "这份成品不用选"],
    [bedtimeHint ? "打卡上床时间" : "上床时间", bedtime ? [bedtime, bedtimeHint].filter(Boolean).join(" · ") : "没填起床时间"],
    ["确认", `健康信息：${audience}${inPerson ? "（当面）" : ""}；安全须知：${riskDone ? `${audience}${inPerson ? "（当面）" : ""}` : "以后本人在手机上看"}`],
    ...(direct ? [["首周期目标", goal === "保持" ? goal : `首轮保持，第二轮起${goal}${goal === "减脂" && weightDate ? "（减重同意 " + weightDate + "）" : ""}`]] as [string, string][] : []),
    ["入门评估", entryLater ? "以后在「评估与复盘」做" : entryForm ? "一起交，结论由服务端重算" : "—"],
  ];

  return (
    <div ref={progress} class={grouped ? "stack prepare-shell" : "stack"} style={{ gap: "16px" }}>
      <div class="page-head">
        <div>
          <div class="crumb">家庭与档案</div>
          <h1>{seniorSource ? seniorSource.code+" · 按长者要求重新办理" : "新建档案"}</h1>
        </div>
        <div class="row">
          {!grouped && <span class="muted">第 {step + 1} 步，共 {STEPS.length} 步</span>}
          <button type="button" class="btn small" disabled={busy} onClick={exit}>退出建档</button>
        </div>
      </div>
      {step !== 2 && step !== 4 && alert}
      {formError && formStale && <div class="banner danger" role="alert"><span>没算出要问什么（{formError}）</span><div><button type="button" class="btn small" onClick={() => setFormTick((n) => n + 1)}>再试一次</button></div></div>}

      <div class="wizard">
        {grouped ? <PreparationProgress step={lastStep + 1} /> : <nav class="stepper" aria-label="建档步骤">
          {STEPS.map(([label, hint], i) => (
            <button key={label} type="button" class={`step-btn ${i < step && canNext[i] ? "done" : ""}`} aria-current={i === step ? "step" : undefined}
              disabled={busy || (i > step && (formStale || !canNext.slice(0, i).every(Boolean)))} onClick={() => void goTo(i)}>
              <span class="dot">{i < step && canNext[i] ? "✓" : i + 1}</span>
              <span class="lbl">{label}<small>{hint}</small></span>
            </button>
          ))}
        </nav>}

        <div class="wizard-body">
          <div class="wizard-card">
            {step === 0 && (
              <>
                <div>
                  <h2>建档之前</h2>
                  <div class="muted">持有人是当前账号 {username}。已有档案请退出建档，核对关联或继续准备。</div>
                </div>
                <div class="notice warn">
                  <strong>只给家里人自用</strong>，不对外提供健身指导。给家以外的人用，先请律师看过。练习时疼痛、头晕或胸闷，马上停下。
                </div>
                <div class="stack">
                  <div>
                    <div class="h2">这份档案给谁</div>
                    <div class="muted">请由对应的人亲自阅读并确认健康信息和安全须知。更改对象、关联账号或代号会清空后面的回答。</div>
                  </div>
                  <div class="who-opts" role="group" aria-label="这份档案给谁">
                    {WHO_OPTS.filter((w) => w.id !== "managed" || isAdmin).map((w) => (
                      <button key={w.id} type="button" disabled={busy || !!seniorSource} class="ns-opt" aria-pressed={who === w.id} onClick={() => pickWho(w.id)}>
                        <span class="head"><span class="radio" aria-hidden="true" /><span class="t">{w.t}</span></span>
                        <span class="s">{w.s}</span>
                      </button>
                    ))}
                  </div>
                  {!isAdmin && <div class="muted">"我自己"只给你自己用。替家里的老人、别的成年人建档，请管理员来。</div>}
                </div>
                {isAdmin && (who === "managed" || who === "minor") && (
                  <div class="notice plain stack">
                    <span style={{ color: "var(--ink)" }}>
                      {who === "minor"
                        ? "您是孩子的监护人：健康信息、安全须知都由您看完确认。13–17 岁建好以后，孩子还要在自己的手机上（或者在您旁边、网页上）看完确认，没确认之前不出课。"
                        : "请本人坐在旁边：健康信息要本人看完，请本人亲自勾选。安全须知可以现在一起看，也可以稍后本人当面看。65 岁以上可建档后在本人手机上看，没看完之前不出课。"}
                    </span>
                    <label class="field2" for="wz-member" style={{ maxWidth: "380px" }}>关联的成员账号<span class="hint">只关联本人独用的账号。关联后该账号须重新登录。青少年须用专属普通账号，6–12 岁不关联。无需关联也能按年龄规定扫码跟练。</span>
                      <select id="wz-member" disabled={busy || !!seniorSource} value={memberUserId} onChange={(e) => { setMemberUserId(e.currentTarget.value); resetAnswers(); }}>
                        <option value="">不关联</option>
                        {candidates.map((u) => <option key={u.id} value={u.id}>{u.username}</option>)}
                      </select>
                    </label>
                    {memberUserId && <label class="row"><input type="checkbox" disabled={busy} checked={memberVerified}
                      onChange={e => setMemberVerified(e.currentTarget.checked)} />已当面核对，关联账号由这位使用者本人独用</label>}
                  </div>
                )}
                <div class="field2">
                  <label for="wz-code">档案代号</label>
                  <span id="wz-code-hint" class="hint">课程和练习记录会带代号，请用认不出人的称呼。限 1–20 个字，不能有空格、斜杠或反斜杠。</span>
                  <input id="wz-code" disabled={busy || !!seniorSource} type="text" autoComplete="off" style={{ maxWidth: "360px" }}
                    aria-describedby="wz-code-hint wz-code-result" aria-invalid={!!code && !validCode} placeholder="如 竹叶甲"
                    value={code} onInput={(e) => { setCode(e.currentTarget.value); resetAnswers(); }} />
                  <div id="wz-code-result" aria-live="polite">
                    {code && !validCode && <span class="notice danger" role="alert">代号格式不符，请检查长度、空格和斜杠。</span>}
                    {checked?.error ? <div class="notice danger" role="alert">
                      {checked.error} <button type="button" class="btn small" onClick={() => {
                        setIdentity(undefined); setIdentityRetry(n => n + 1);
                      }}>重新核对</button>
                    </div> : checked && <span class="hint">{seniorSource ? "已核对原代号。" : "代号当前可用，保存时会再次核对。"}</span>}
                  </div>
                </div>
                <details>
                  <summary>会记下哪些信息，谁能看到</summary>
                  <p>筛查只记是或否，不记诊断和用药。出生只记到月。18–64 岁本人选择记录后才保存身体数据。</p>
                  <p>档案保存在这台服务器上，自动备份、手机缓存也可能保留。只交给可信的人部署和备份。独立档案仅由持有人管理，代管档案由家庭管理员共同管理。</p>
                  {sendsTo !== undefined && <p>{sendsTo ? `助手接收方为${sendsTo}。关联档案时可能发送档案摘要。` : "尚未设置助手服务。"}</p>}
                </details>
              </>
            )}

            {(step === 1 || inlineStage) && form && (
              <>
                <div><h2>使用者处于哪个阶段</h2><div class="muted">{who === "minor" ? "按当前学段选择。" : "按当前年龄段选择。"}
                  {grouped && healthDone && "换年龄段要重新确认健康信息。换场地后重新选计划，核对对应须知。"}
                </div></div>
                <div class="opts" role="group" aria-label="使用者处于哪个阶段">
                  {form.stages.filter(s => s.age && (seniorSource ? s.age === "a65" : isMinorAge(s.age) === (who === "minor"))).map((s) => (
                    <button key={s.stage} type="button" class="opt" aria-pressed={answers.stage === s.stage}
                      disabled={busy} onClick={() => { if (answers.stage !== s.stage) setAnswers({ stage: s.stage }); }}>
                      <span class="t">{s.stage}</span>
                      {s.age === "a65" && <span class="s">开始前都要先问医生</span>}
                      {s.age === "a06" && <span class="s">家长版</span>}
                    </button>
                  ))}
                </div>
                {form.venueAsk && (
                  <div class="stack">
                    <div class="h2">{form.venueAsk.question}</div>
                    <div class="opts" role="group" aria-label={form.venueAsk.question}>
                      {form.venueAsk.options.map((o) => (
                        <button key={o.value} type="button" class="opt" aria-pressed={answers.venue === o.value} disabled={busy}
                          onClick={() => { if (answers.venue !== o.value) set({ venue: o.value, product: undefined, direct: false }); }}>
                          <span class="t">{o.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                {form.blocked && <div class="notice danger">{form.blocked}</div>}
                {who === "minor" && <div class="muted">学龄前儿童不在计划范围内。</div>}
                <details><summary>查看计划适用范围和注意事项</summary>
                  {form.notCovered.map(n => <p key={n.group}>{n.group}（{n.advice}）</p>)}
                </details>
              </>
            )}

            {step === 2 && form && (
              <>
                <div><h2>{minor ? "要记下孩子的这些健康信息" : who === "managed" ? "要记下本人的这些健康信息" : "要记下你的这些健康信息"}</h2><div class="muted">{audience}确认后，才能填写身体情况。</div></div>
                {health && (
                  <ConsentReader notice={health} checked={healthOk === health.version} disabled={busy} onChange={(v) => void confirmNotice(health, v)} big={age === "a65"}
                    label={minor ? "我是监护人，看完了，同意记这些" : inPerson ? "本人在场，已经自己看完，同意记这些" : "我看完了，同意记这些"}
                    hint={minor ? "记成：监护人 · 网页" : inPerson ? "请本人亲自操作。记成：本人 · 网页当面" : "记成：本人 · 网页"} />
                )}
                {alert}
                {!health && healthError && <div class="banner danger" role="alert"><span>{healthError}</span><div><button type="button" class="btn small" onClick={() => setHealthRetry((n) => n + 1)}>再取一次</button></div></div>}
                <div class="muted">不同意可退出建档。更改对象或年龄段后需要重新确认。</div>
              </>
            )}

            {step === 3 && form && (
              <>
                <div><h2>{grouped ? "选择适合的计划" : "选计划成品"}</h2><div class="muted">
                  {grouped ? "已按场地标出推荐计划，请本人选择。改选计划需要重新核对对应的安全须知。" : "已按问卷标出推荐的成品，请自行选择。"}
                </div></div>
                {adult && <div class="grid-2">
                  <label class="field2">出生年月<span class="hint">只记到月，用于核对适用的年龄段</span>
                    <input id="wz-birth" type="month" value={birth} onInput={e => setBirth(e.currentTarget.value)} />
                  </label>
                  <label class="field2">所在时区<span class="hint">筛查和训练日期都按这个时区计算</span>
                    <input id="wz-tz" disabled={!!seniorSource} type="text" value={timezone} onInput={e => setTimezone(e.currentTarget.value)} />
                  </label>
                </div>}
                <div class="opts" role="group" aria-label="计划成品">
                  {form.products.map((p) => (
                    <button key={p.name} type="button" class="opt" style={{ minHeight: "112px" }} aria-pressed={answers.product === p.name}
                      onClick={() => { if (answers.product !== p.name) { set({ product: p.name, direct: false }); setChoices([]); } }}>
                      <span class="row" style={{ justifyContent: "space-between", width: "100%" }}>
                        <span class="t">{p.name}</span>{p.recommended && <span class="badge">推荐</span>}
                      </span>
                      <span class="s">{VENUE_NAME[p.venue] ?? p.venue} · {p.for}</span>
                    </button>
                  ))}
                </div>
                {form.direct && (
                  <div class="notice ok">
                    <label class="check" style={{ fontWeight: 700, fontSize: "16px" }}>
                      <input type="checkbox" checked={!!answers.direct} onChange={(e) => { set({ direct: (e.target as HTMLInputElement).checked }); setChoices([]); }} />
                      有训练基础，直接从稳定期开始
                    </label>
                    <div style={{ marginTop: "6px", color: "var(--ink)" }}>
                      门槛：最近 3 个月平均每周 {form.direct.days} 天以上力量练习，俯卧撑测试做到第 {form.direct.level} 级或更高、做满 {form.direct.reps} 次，方向含"训练"。
                      入门评估当场核对，不够的走起始期。
                    </div>
                  </div>
                )}
              </>
            )}

            {step === 4 && form && (
              <>
                <div><h2>安全须知</h2><div class="muted">请{audience}阅读「{riskProduct}」原文。确认前不出课、不出计划单。</div></div>
                {canLater && (
                  <div class="choice2" role="group" aria-label="什么时候看">
                    <button type="button" class="opt" aria-pressed={riskLater === "now"} onClick={() => setRiskLater("now")}><span class="t">现在一起看</span><span class="s">本人在场，看完亲自确认</span></button>
                    <button type="button" class="opt" aria-pressed={riskLater === "later"} disabled={busy} onClick={() => { setRiskLater("later"); setError(null); setRiskOk(""); setReceipts(r => ({health:r.health})); }}><span class="t">{adult ? "稍后由本人当面看" : "以后本人在手机上看"}</span><span class="s">{adult ? "可以先保存准备进度。本人确认后再评估。" : "手机扫码绑定以后，取课之前会先让本人看完"}</span></button>
                  </div>
                )}
                {risk && (!canLater || riskLater === "now") && (
                  <ConsentReader notice={risk} checked={riskOk === risk.version} disabled={busy} onChange={(v) => void confirmNotice(risk, v)} big={age === "a65"}
                    label={minor ? "我是监护人，看完了，知道了这些" : inPerson ? "本人在场，已经自己看完，知道了这些" : "我自己看完了，知道了这些"}
                    hint={minor ? "记成：监护人 · 网页" : inPerson ? "请本人亲自操作。记成：本人 · 网页当面" : "记成：本人 · 网页"} />
                )}
                {alert}
                {!risk && riskError && <div class="banner danger" role="alert"><span>{riskError}</span><div><button type="button" class="btn small" onClick={() => setRiskRetry((n) => n + 1)}>再取一次</button></div></div>}
                {canLater && riskLater === "later" && !adult && <div class="notice plain">现在不确认，档案照样建。建好以后「家庭与档案」里会写着<strong>缺本人确认：安全须知</strong>，本人看完之前不出课、不出计划单。</div>}
                <div class="muted">如果改选成品或阶段，按当时显示的要求重新核对。</div>
              </>
            )}

            {step === 5 && form?.screening && (
              <>
                <div><div class="eyebrow2">第 6 步 · 安全筛查</div><h2>{form.screening.heading}</h2><div class="muted">{form.screening.rule}。原话逐项问，只记是 / 否</div></div>
                <div class="qbox">
                  {form.screening.items.map((item) => (
                    <div class="qrow" key={item}>
                      <span class="q">{item}</span>
                      <Pills label={item} value={answers.screening?.[item] ?? ""} tone={{ 是: "warn" }}
                        options={[{ value: "否", label: "否" }, { value: "是", label: "是" }]}
                        onChange={(v) => set({ screening: { ...(answers.screening ?? {}), [item]: v as "是" | "否" } })} />
                    </div>
                  ))}
                </div>
                {form.age === "a40" && (
                  <div class="qrow">
                    <span class="q">医生有没有说过你骨量低或者骨质疏松</span>
                    <Pills label="骨量低或骨质疏松" value={answers.conditions?.骨质疏松 === true ? "是" : answers.conditions?.骨质疏松 === false ? "否" : "没确认"}
                      options={[{ value: "是", label: "是" }, { value: "否", label: "否" }, { value: "没确认", label: "没确认" }]}
                      onChange={(x) => {
                        const next = { ...(answers.conditions ?? {}) };
                        if (x === "没确认") delete next.骨质疏松; else next.骨质疏松 = x === "是";
                        set({ conditions: next });
                      }} />
                    <div class="muted">没确认时，动作按保守版本安排。</div>
                  </div>
                )}
                {form.blocked ? <div class="notice danger">{form.blocked}：不建档。</div>
                  : !form.screeningOutcome ? <div class="notice plain">还有 {form.screening.items.filter((x) => !answers.screening?.[x]).length} 项没答：逐项答完才有结论。</div>
                  : <div class={`notice ${needDoctor ? "warn" : "ok"}`}>{form.screeningOutcome.message}</div>}
                {needDoctor && form.screeningOutcome && (
                  <div class="stack">
                    <div class="qrow">
                      <span class="q">医生同意按这份计划练了吗</span>
                      <Pills label="医生同意了吗" value={doctorCleared} options={[{ value: "是", label: "同意了" }, { value: "否", label: "还没问" }]} onChange={(v) => setDoctorCleared(v as "是" | "否")} />
                    </div>
                    {doctorCleared === "是" && (
                      <label class="field2" for="wz-dd" style={{ maxWidth: "280px" }}>医生同意的日期<span class="hint">不早于筛查那天（开始日期）</span><input id="wz-dd" type="date" value={doctorDate} onInput={(e) => setDoctorDate((e.target as HTMLInputElement).value)} /></label>
                    )}
                    {doctorCleared === "否" && <div class="muted">可以先建档；医生同意之前不出计划和课程，同意以后在档案设置里记下日期。</div>}
                  </div>
                )}
              </>
            )}

            {step === 6 && form && (
              <>
                <div><div class="eyebrow2">第 7 步</div><h2>训练条件和器材</h2><div class="muted">只问这份成品用得到的；没确认的照规则按保守版导出</div></div>
                {form.conditions.length === 0 && <div class="notice plain">这份成品不用问训练条件。</div>}
                {form.conditions.filter(c => form.age !== "a40" || c.name !== "骨质疏松").map((c) => {
                  const v = answers.conditions?.[c.name];
                  return (
                    <div class="qbox" key={c.name} style={{ padding: "14px 16px" }}>
                      <div class="h2" style={{ fontSize: "16px" }}>{c.ask}</div>
                      <Pills label={c.ask} value={v === true ? "是" : v === false ? "否" : "没确认"}
                        options={[{ value: "是", label: "是" }, { value: "否", label: "否" }, { value: "没确认", label: "没确认" }]}
                        onChange={(x) => {
                          const next = { ...(answers.conditions ?? {}) };
                          if (x === "没确认") delete next[c.name]; else next[c.name] = x === "是";
                          set({ conditions: next });
                        }} />
                      {typeof c.bmiAtLeast === "number" && (
                        <BmiCheck line={c.bmiAtLeast} idPrefix={`wz-bmi-${c.name}`} onResult={(yes) => set({ conditions: { ...(answers.conditions ?? {}), [c.name]: yes } })} />
                      )}
                      {/* 规则层的说明只给"没确认的按……导出"那一种（其余是写给维护者的推法） */}
                      <div class="muted" style={{ marginTop: "8px" }}>{c.note.startsWith("没确认") ? c.note : ""}{c.perSession ? "（每次练之前手机上还会再问一次）" : ""}</div>
                    </div>
                  );
                })}
                <EquipmentChoices groups={form.choiceGroups} choices={choices} onChange={setChoices} />
              </>
            )}

            {step === 7 && form && (
              <>
                <div><div class="eyebrow2">第 8 步</div><h2>基本信息</h2></div>
                <div class="grid-2">
                  {form.basics.birth && (
                    <label class="field2" for="wz-birth">出生年月<span class="hint">只记到月：满 40 岁、满 65 岁换版靠它推算</span>
                      <input id="wz-birth" type="month" value={birth} onInput={(e) => setBirth((e.target as HTMLInputElement).value)} />
                    </label>
                  )}
                  {form.basics.school && (
                    <>
                      <div class="field2" id="wz-ss">学段<span class="hint">第 2 步选的；不对就回第 2 步改</span>
                        <strong>{schoolStage || "—"}</strong>
                      </div>
                      <label class="field2" for="wz-se">这个学段的入学年份
                        <input id="wz-se" type="number" min={2000} max={2100} value={schoolEntry} onInput={(e) => setSchoolEntry((e.target as HTMLInputElement).value)} />
                      </label>
                      <div class="field2">学制<span class="hint">升学换版按它推算；不知道的按六三制</span>
                        <Pills label="学制" value={schoolSystem} options={form.basics.school.systems.map((s) => ({ value: s.value, label: s.label }))} onChange={(v) => setSchoolSystem(v as "63" | "54")} />
                      </div>
                    </>
                  )}
                  <label class="field2" for="wz-start">开始日期<input id="wz-start" type="date" value={startDate} onInput={(e) => setStartDate((e.target as HTMLInputElement).value)} /></label>
                  <label class="field2" for="wz-tz">所在时区<span class="hint">练习记录按这个时区算哪一天</span>
                    <input id="wz-tz" disabled={!!seniorSource} type="text" value={timezone} onInput={(e) => setTimezone((e.target as HTMLInputElement).value)} />
                  </label>
                </div>
                {form.basics.body && (
                  <div class="field2">体重、腰围记不记<span class="hint">选"记"的，入门、段末评估时量；出现节食、焦虑就停记</span>
                    <Pills label="体重、腰围记不记" value={body} options={[{ value: "记", label: "记" }, { value: "不记", label: "不记" }]} onChange={(v) => setBody(v as "记" | "不记")} />
                  </div>
                )}
                {form.basics.walkBase && (
                  <label class="field2" for="wz-walk" style={{ maxWidth: "300px" }}>现在每天散步大约几分钟<span class="hint">"散步减 5 分钟"按它算</span>
                    <input id="wz-walk" type="number" min={1} max={300} value={walkBase} onInput={(e) => setWalkBase((e.target as HTMLInputElement).value)} />
                  </label>
                )}
                {form.basics.focus && (
                  <div class="field2">想先从哪方面入手<span class="hint">直接进稳定期的人要含"训练"</span>
                    <div class="pills" role="group" aria-label="想先从哪方面入手">
                      {["作息", "饮食", "训练"].map((a) => (
                        <button key={a} type="button" class="pill" aria-pressed={focus.includes(a)} onClick={() => setFocus((f) => (f.includes(a) ? f.filter((x) => x !== a) : [...f, a]))}>{a}</button>
                      ))}
                    </div>
                  </div>
                )}
                <div class="notice plain row" style={{ gap: "16px", alignItems: "flex-end" }}>
                  <label class="field2" for="wz-wake" style={{ width: "200px" }}>平时几点起床<input id="wz-wake" type="time" value={wake} onInput={(e) => setWake((e.target as HTMLInputElement).value)} /></label>
                  <div class="stack" style={{ gap: "2px" }}>
                    <span class="muted">上床时间 = 起床 − 目标睡眠 − 入睡缓冲（照入口问卷的公式）</span>
                    <span class="num" style={{ fontSize: "28px", fontWeight: 700, color: "var(--accent-strong)" }}>{bedtime ?? "—"}</span>
                    {bedtimeHint && <p class="hint">以上用于打卡。{bedtimeHint}</p>}
                  </div>
                </div>
              </>
            )}

            {step === 8 && (
              <>
                <div><div class="eyebrow2">第 9 步 · 入门评估</div><h2>测一次起点</h2><div class="muted">只测成品里已有的项；结论由服务端照规则重算</div></div>
                {!direct && (
                  <label class="check"><input type="checkbox" checked={entryLater} onChange={(e) => setEntryLater((e.target as HTMLInputElement).checked)} />以后再做（比如要等医生同意、家人在场）：先建档，到「评估与复盘」做</label>
                )}
                {!entryLater && !entryForm && <div class="muted">正在按这份成品算要测的项…</div>}
                {!entryLater && entryForm && (
                  <>
                    <label class="field2" for="wz-ad" style={{ maxWidth: "240px" }}>评估日期<span class="hint">不晚于开始日期</span>
                      <input id="wz-ad" type="date" value={entryDate} max={startDate < today ? startDate : today} onInput={(e) => setEntryDate((e.target as HTMLInputElement).value)} />
                    </label>
                    {entryForm.sections.every((s) => !s.fields.length) && <div class="notice plain">这份成品的入门评估不用测，只记一下。</div>}
                    <FormRenderer sections={entryForm.sections} values={entryValues} onChange={(k, v) => {
                      if (k === "goal" || k === "eatingCheck") setWeightDate("");
                      setEntryValues((cur) => ({ ...cur, [k]: v }));
                    }} />
                    {goal === "减脂" && <label class="field2">医生同意按这份计划减重的日期（如适用）
                      <span class="hint">只填实际同意的日期。一般运动或单独加有氧的同意不能代替。</span>
                      <input type="date" max={startDate < today ? startDate : today} value={weightDate} onInput={e => setWeightDate(e.currentTarget.value)} />
                    </label>}
                  </>
                )}
              </>
            )}

            {step === 9 && (
              <>
                <div><div class="eyebrow2">最后一步</div><h2>核对一遍</h2></div>
                <div class="grid-2">
                  {summary.map(([k, v]) => (
                    <div class="notice plain" key={k}><div class="muted">{k}</div><strong style={{ color: "var(--ink)" }}>{v}</strong></div>
                  ))}
                </div>
                {form?.training && (trainingAsk ? (
                  // 设计稿"建档向导里的同一问"：有基础的人问本人，不替本人答；不答按不要
                  <div class="ask-box">
                    <div class="stack" style={{ gap: "4px" }}>
                      <h3>第 1 段的第 1 周要不要培训期？</h3>
                      <div class="why">入门评估里最近 3 个月平均每周练力量 2 天以上，所以问本人；问过本人再选，没选按不要，一段开始以后不补、不撤。</div>
                    </div>
                    <div class="what">{form.training.text}</div>
                    <div class="choice2" role="group" aria-label="这一段第 1 周要不要做培训期">
                      <button type="button" class="choice" aria-pressed={trainingChoice === "要"} onClick={() => setTrainingChoice("要")}>
                        <span class="t">要培训期</span><span class="s">开头呼吸练习、全程领呼、动作前讲解，第 1 个训练周结束时做掌握评估</span>
                      </button>
                      <button type="button" class="choice" aria-pressed={trainingChoice === "不要"} onClick={() => setTrainingChoice("不要")}>
                        <span class="t">不要</span><span class="s">照第 1 周的处方直接练</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div class="notice ok">
                    <strong>这一段第 1 周是培训期。</strong> {form.training.text}
                  </div>
                ))}
                {todo && <div class="notice warn">{todo}</div>}
                <div class="muted">创建以后：到"排课中心"生成这一周的计划单、发布课程，用手机扫码绑定跟练。</div>
              </>
            )}
          </div>

          <div class="wizard-nav">
            {grouped && step === 0 ? null : <button type="button" class="btn big" disabled={busy || step === 0}
              onClick={() => void goTo(grouped && step === 2 ? 0 : step - 1)}>上一步</button>}
            <div class="row">
              {!canGo && blockedWhy && <span class="muted">{blockedWhy}</span>}
              {step < 9 ? (
                <button type="button" class="btn primary big" disabled={busy || !canGo} onClick={() => void goTo(lastStep + 1)}>{busy ? (step === 0 ? "正在核对账号…" : "正在提交确认…") : "下一步"}</button>
              ) : (
                <button type="button" class="btn primary big" disabled={busy || !canGo} onClick={() => void create()}>{busy ? "正在创建…" : "创建档案"}</button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
