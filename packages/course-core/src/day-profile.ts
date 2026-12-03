// 归入周复盘和评估的只是实际训练及不适证据。当天状态和其他运动始终分开保存。
import { ageAt, assessRules } from "./assess.ts";
import type { ProfileBundle, TemplateBundle } from "./engine.ts";
import { addDays, dateInZone, resolveTimeZone } from "./date.ts";
import { trainingCount } from "./plan.ts";
import { ACTIVITY_FORMAT, DAY_FORMAT, foldDay, hasSymptoms, validateDayEvent, type ActivityKind, type DayDecision, type DayEvent, type ReadinessSpec, type RelaxKind } from "./day.ts";
import type { Issue } from "./types.ts";
import type { SessionFile } from "./progress.ts";

export function readinessFor(templates: TemplateBundle, product: string): ReadinessSpec | null {
  const rules = templates.rules?.readiness;
  const spec = rules?.byProduct?.[product];
  const p = templates.manifest.products.find(x => x.name === product);
  return rules?.version === 1 && p && spec && p.age === spec.age && p.venue === spec.venue && spec.questions?.length ? spec : null;
}

export function queryExternalMoves(templates: TemplateBundle, product: string, query: string) {
  const q = query.trim().toLowerCase();
  return (templates.rules?.externalMoves ?? []).filter(r => r.products.includes(product) &&
    [r.name, ...r.aliases].some(x => x.toLowerCase().includes(q))).map(({ hint: _hint, ...row }) => ({ ...row, products: [product], ...(row.locations ? { locations: row.locations.filter(x => x.product === product) } : {}) }));
}

export const isRecoveryTrigger = (r: Record<string, any>, reason: string, event: string, by: string) =>
  r?.kind === "触发" && r.reasons?.includes(reason) && (reason === "生病住院" ? r.eventDate >= event && r.eventDate <= r.doctorDate : r.eventDate === event || r.eventDates?.includes(event)) &&
  r.date >= event && r.date <= by && r.doctorCleared === true && r.doctorDate >= event && r.doctorDate <= by;

export function profileDayState(bundle: ProfileBundle, templates: TemplateBundle, date: string) {
  const events = (bundle.dayEvents ?? []).filter(e => !validateDayEvent(e).length);
  const state = foldDay(date, events);
  const tz = resolveTimeZone(bundle.timeZone, bundle.profile);
  const proof = new Set(bundle.completedRecoveryIds ?? []);
  const reviews = bundle.assessments.map(a => a.raw);
  if (state.conflict) state.blocked = true;
  // 服务端显式给出冲突复核结果。复核只能纠正统计，当日仍不能重开。
  if (bundle.dayConflict !== undefined) state.conflict = bundle.dayConflict;
  state.medicalIds = state.medicalIds.filter(id => !bundle.clearedMedicalIds?.includes(id));
  state.fallIds = state.fallIds.filter(id => {
    const event = events.find(e => e.id === id)!;
    return !reviews.some(r => isRecoveryTrigger(r, "摔倒", event.date, date));
  });
  const rules = assessRules(templates.rules);
  const senior = bundle.profile.age === "a65" || (!!rules && ageAt(bundle.profile, date, rules.assess).age === "a65");
  state.recoveries = state.recoveries.flatMap(r => {
    if (r.kind !== "senior" && proof.has(r.id)) return [];
    if (r.kind !== "senior" && !senior) return [r];
    const restarted = reviews.some(a => isRecoveryTrigger(a, "生病住院", r.date, date) &&
      bundle.profile.segments?.some((s: Record<string, any>, i: number) => i > 0 && s.week === 1 && s.n > bundle.profile.segments[i - 1].n &&
        s.start >= a.date && s.start >= a.doctorDate && s.start <= date && s.phase !== "稳定" &&
        templates.manifest.products.some(p => p.name === s.product && p.age === "a65")));
    if (!restarted) return [{ ...r, kind: "senior" as const }];
    // 跨龄时仍保留原来尚未完成的退烧等待和首次半量。
    return r.kind === "senior" ? [] : [r];
  });
  for (const start of state.starts) {
    const e = events.find(x => x.id === start.id);
    if (state.recoveries.some(r => r.kind === "senior" || !start.half || e?.schema !== DAY_FORMAT || !e.recoveredIds?.includes(r.id))) state.blocked = true;
  }
  for (const s of bundle.sessions) {
    const t = Date.parse(s.raw?.startedAt);
    if (!Number.isFinite(t) || dateInZone(new Date(t), tz) !== date) continue;
    const start = state.starts.find(x => s.startEventId ? x.id === s.startEventId : x.courseRecordId === s.courseRecordId);
    if (!start) state.blocked = true; // 没有开练标记的旧记录也占用当日
    else {
      state.closedStartIds.push(start.id);
      if (s.completed && !hasSymptoms(s.raw?.symptoms)) state.completedStartIds.push(start.id);
    }
    for (const k of ["pain", "dizzy", "chest"] as const) if (s.raw?.symptoms?.[k]) state.symptoms[k] = true;
  }
  if (hasSymptoms(state.symptoms)) { state.blocked = true; state.decision = "今天不练"; }
  return state;
}

export function dayRecordIssues(bundle: ProfileBundle, date: string): Issue[] {
  const issues: Issue[] = [];
  const err = (message: string) => issues.push({ level: "error", path: "当天状态", message });
  const seen = new Map<string, DayEvent>();
  for (const e of bundle.dayEvents ?? []) {
    const invalid = validateDayEvent(e);
    if (invalid.length) { issues.push(...invalid.map(x => ({ ...x, path: "当天状态/" + x.path }))); continue; }
    if (seen.has(e.id)) err("有重复的事件编号");
    seen.set(e.id, e);
    if (e.date > date) err("不能提前记录未来日期");
  }
  if (issues.length) return issues;
  for (const e of seen.values()) if (e.schema === DAY_FORMAT) {
    for (const id of e.recoveredIds ?? []) {
      const prior = seen.get(id);
      if (prior?.schema !== DAY_FORMAT || !prior.recovery || prior.recovery === "senior" || prior.date >= e.date) err("病后恢复须对应此前的停练记录");
    }
    for (const id of e.checkedIds ?? []) {
      const prior = seen.get(id);
      if (prior?.schema !== DAY_FORMAT || !prior.pending || prior.date > e.date) err("待核记录不存在或日期不对");
    }
  }
  return issues;
}

export function daySafetyIssues(bundle: ProfileBundle, templates: TemplateBundle, date: string): Issue[] {
  const issues = dayRecordIssues(bundle, date);
  const err = (message: string) => issues.push({ level: "error", path: "当天状态", message });
  const state = profileDayState(bundle, templates, date);
  if (state.conflict) err("当天开练有冲突，请在复盘中核对");
  if (state.pendingIds.length) err("先补完安全问题");
  if (state.medicalIds.length) err("先问医生。需在自托管版核对针对本次限制的同意，旧离线记录不能解除。");
  if (state.fallIds.length) err("摔倒后先问医生，做摔倒触发评估");
  if (state.recoveries.some(r => r.kind === "senior")) err("生病后先问医生，做生病住院触发评估并回起始期第一周");
  return issues;
}

export function weekDaySummary(bundle: Pick<ProfileBundle, "dayEvents" | "sessions" | "profile" | "timeZone">, start: string) {
  const end = addDays(start, 6);
  const inside = (date: string) => start <= date && date <= end;
  const events = (bundle.dayEvents ?? []).filter(e => !validateDayEvent(e).length && inside(e.date));
  const tz = resolveTimeZone(bundle.timeZone, bundle.profile);
  const dated = bundle.sessions.filter(s => Number.isFinite(Date.parse(s.raw?.startedAt)))
    .map(({ raw }) => ({ raw, date: dateInZone(new Date(raw.startedAt), tz) })).filter(x => inside(x.date));
  const symptoms = { pain: false, dizzy: false, chest: false };
  const decisions: Partial<Record<DayDecision, number>> = {};
  const relax: Partial<Record<RelaxKind, number>> = {};
  const byCategory = new Map<ActivityKind, { category: ActivityKind; minutes: number; count: number }>();
  const days = new Set(events.filter(e => e.schema === DAY_FORMAT).map(e => e.date));
  for (const date of days) {
    const decision = foldDay(date, events).decision;
    decisions[decision] = (decisions[decision] ?? 0) + 1;
    const done = new Set(events.flatMap(e => e.schema === DAY_FORMAT && e.date === date ? e.relax ?? [] : []));
    for (const k of done) relax[k] = (relax[k] ?? 0) + 1;
  }
  for (const e of events) if (e.schema === ACTIVITY_FORMAT) {
    const total = byCategory.get(e.category) ?? { category: e.category, minutes: 0, count: 0 };
    total.minutes += e.minutes;
    total.count++;
    byCategory.set(e.category, total);
  }
  for (const s of [...events.map(e => e.symptoms), ...dated.map(d => d.raw?.symptoms)]) {
    for (const k of ["pain", "dizzy", "chest"] as const) if (s?.[k] === true) symptoms[k] = true;
  }
  const distinct = (test: (e: DayEvent) => boolean) => new Set(events.filter(test).map(e => e.date)).size;
  return {
    decisions, relax, symptoms, activities: [...byCategory.values()],
    dizzy: distinct(e => e.symptoms.dizzy), falls: distinct(e => e.schema === DAY_FORMAT && e.fall === "fall"),
    nearFalls: distinct(e => e.schema === DAY_FORMAT && e.fall === "near"),
    minimumTrainings: trainingCount(dated.filter(x => String(x.raw.course?.source?.variant).startsWith("minimum-"))),
    shortTrainings: trainingCount(dated.filter(x => ["short", "pe", "lower"].includes(x.raw.course?.source?.variant)))
  };
}

// 仅用于需要时间顺序的安全核对，不得混入 sessions、轮换、达标和中断计数。
export function adverseDays(events?: DayEvent[]): DayEvent[] {
  return (events ?? []).filter(e => e?.date && (hasSymptoms(e.symptoms) || (e.schema === DAY_FORMAT && (!!e.fall || !!e.medical))));
}

export function isVariantSession(s: SessionFile): boolean {
  return !!s.raw?.course?.source?.variant;
}
