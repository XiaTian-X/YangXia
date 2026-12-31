// 只在管理网页中使用的预览。发布前仍由服务端按当前权限、原训练周和实练事实校验。
import { addDays, adjacentFormalProblem, courseIdFor, formalProblem, isLessonProduct, lessonLabel, MAX_PARTS, suggestedDay, timelineIssue, weekday } from "@yangxia/course-core";
import type { CalendarEntry, CalendarPublication, ScheduleCalendar, ScheduleResponse } from "../types.ts";

/** 导航换行时按实际高度避开顶部固定栏。 */
export function focusWeekTarget(node: HTMLElement) {
  const bar = document.querySelector(".appbar");
  if (bar) node.style.scrollMarginTop = Math.ceil(bar.getBoundingClientRect().height + 12) + "px";
  node.focus({ preventScroll: true });
  node.scrollIntoView({ block: "start" });
}

export type CalendarEdits = Record<string, CalendarEntry[]>;
export type Schedule = ScheduleResponse & { calendar: ScheduleCalendar; date: string };
export type Hold = { date: string; start: string; end: string };

export const empty = (date: string): CalendarEntry => ({ date, kind: "empty" });
export const sortTime = (a: CalendarEntry, b: CalendarEntry) => (a.start || "99:99").localeCompare(b.start || "99:99");
export const formalOf = (rows: CalendarEntry[]) => rows.find(row => row.kind === "formal");
export const isElective = (row: CalendarEntry) => row.kind === "recovery" && row.elective === "full-stretch";
export const electiveTitle = "全身拉伸 · 恢复选修";
export const recoveryOf = (rows: CalendarEntry[]) => rows.filter(row => row.kind === "recovery");
export const byDate = (entries: CalendarEntry[]) => [...new Set(entries.map(e => e.date))];
export const on = <T extends {date: string}>(entries: T[], date: string) => entries.filter(e => e.date === date);

/** 复制时只携带可编辑字段，不能把原批次、完成状态或占位发回去。 */
export function copy(entry: CalendarEntry, date = entry.date): CalendarEntry {
  const { kind, day, half, picks, relaxId, start, end } = entry;
  if (kind === "formal") return { date, kind, day, half, picks, start, end };
  if (kind === "recovery") return { date, kind, relaxId, start, end, ...(entry.elective !== undefined && { elective: entry.elective }) };
  return empty(date);
}

export function normalize(date: string, entries: CalendarEntry[]) {
  const selected = entries.filter(e => e.kind !== "empty");
  return selected.length ? selected.map(e => copy(e, date)).sort(sortTime) : [empty(date)];
}

export function group(entries: CalendarEntry[]): CalendarEdits {
  return Object.fromEntries(byDate(entries).map(d => [d, normalize(d, on(entries, d))]));
}

export function sameEntries(a: CalendarEntry[], b: CalendarEntry[]) {
  const canonical = (items: CalendarEntry[]) => JSON.stringify(items.map(e => copy(e)).sort(sortTime)
    .map(e => [e.date, e.kind, e.day, e.relaxId, e.elective, e.start, e.end, !!e.half, Object.entries(e.picks ?? {}).sort()]));
  return canonical(a) === canonical(b);
}

/** 待重核的旧发布也会回填到 drafts。仅真实保存的草稿参与覆盖确认和断线回读。 */
export function savedDraft(cal: ScheduleCalendar, date: string) {
  if (!(cal.savedDraftDates?.includes(date) ?? !cal.staleDates?.includes(date))) return [];
  return on(cal.drafts, date);
}

// 仅当量是这一天唯一的变化时，明确写出日期和半量的发布按钮可同时确认替换草稿。
export function halfOnly(data: Schedule, proposed: CalendarEntry[]) {
  const { calendar: cal } = data;
  const [row] = proposed;
  if (!cal.pilot || !cal.returnHalf || !cal.managed || !cal.returnStart || cal.paused || cal.entryRequired ||
      data.hasConflict || proposed.length !== 1 || row.kind !== "formal" || !row.half || !row.day ||
      !data.days.includes(row.day) || !row.start || !row.end || !inPrescription(cal, row.date) ||
      row.date < data.date || row.date > cal.through || cal.locked.includes(row.date) ||
      cal.clearedDates?.includes(row.date) || cal.unknownFormalDates?.includes(row.date) ||
      cal.withdrawableDates?.includes(row.date) || needsDateReview(cal,row.date) ||
      cal.stalePublished?.some(e => e.date === row.date) || cal.published.some(e => e.date === row.date)) return false;
  const original = savedDraft(cal,row.date);
  return original.length === 1 && !original[0].half && sameEntries(original,[{ ...row, half:false }]);
}

/** 旧青少年模板仅提供原训练周边界以便撤回，不提供新排课规则。 */
export function withdrawalOnly({ age, calendar }: Pick<ScheduleResponse, "age" | "calendar">) {
  return age === "a13" && !!calendar?.weekStart && !!calendar.weekEnd && !calendar.policy;
}

/** 选课、半量和轮换只适用于原成品。重选前只保留时段和独立活动。 */
export function resetFormalChoice(row: CalendarEntry): CalendarEntry {
  const { date, kind, start, end } = row;
  return kind === "formal" ? { date, kind, start, end } : row;
}

/** 服务端原意向仍保留在 cal.drafts，只清空编辑副本。 */
export function editableDrafts(cal: ScheduleCalendar) {
  return cal.drafts.map(row => cal.unknownFormalDates?.includes(row.date) ? resetFormalChoice(row) : row);
}

export type CalendarReceipt = {
  profileId: string; date: string; version: number; templateHash: string; product: string | undefined;
  calendar: ScheduleCalendar; action: "save" | "publish" | "pause" | "resume"; entries: CalendarEntry[];
  publication?: CalendarPublication;
};

/** 仅在 verifiedDates 已核完整批发布后使用。保留项按原编号核对，已有记录的项目不再列作新时段。 */
export function pickupRows(receipt: CalendarReceipt, current: ScheduleCalendar) {
  const dates = byDate(receipt.entries);
  const inScope = (calendar: ScheduleCalendar) => calendar.published
    .filter(row => row.kind !== "empty" && dates.includes(row.date))
    .sort((a, b) => a.date.localeCompare(b.date) || sortTime(a, b));
  const rows = inScope(current);
  const original = inScope(receipt.calendar);
  const kept = rows.filter(row => row.completed || row.activityState || current.protectedActivities?.includes(row.id) ||
    original.some(old => old.id === row.id && sameEntries([old], [row])));
  const removed = original.filter(old => !rows.some(row => row.id === old.id));
  return { rows, kept, removed, changed: rows.filter(row => !kept.includes(row)) };
}

/** 失联后只描述原请求，不用新周的成品、时段或活动选项改写旧日。 */
export function requestedDay(receipt: CalendarReceipt, date: string) {
  const { calendar, product } = receipt;
  const options = [...calendar.trainingOptions, ...calendar.recoveryOptions];
  return on(receipt.entries, date).map(row => {
    if (row.kind === "empty") return "留空";
    const time = row.start && row.end ? row.start + "–" + row.end : "时间待填";
    if (row.kind === "recovery")
      return time + " " + (isElective(row) ? electiveTitle : options.find(item => item.id === row.relaxId)?.label ?? "原独立活动");
    const title = lessonLabel(product, row.day)?.title ?? (!calendar.pilot && row.day ? row.day + " 日" : "原成品主课");
    return [time + " " + title, row.half && "半量", ...Object.values(row.picks ?? {})].filter(Boolean).join(" · ");
  }).join("、");
}

/** 只见到周历时段还不够。同批正式课的原版应已完整交付，派生版本不替代缺少的原版部分。 */
export function hasPublishedCourse(read: ScheduleResponse, row: CalendarEntry & { batchId?: string }) {
  const segment = read.currentSegment;
  if (!segment || !row.batchId || !row.day || !Array.isArray(read.activeCourses)) return false;
  const parts = read.activeCourses.filter(c => c.batchId === row.batchId && c.variant === "");
  if (!parts.length || parts.length > MAX_PARTS || new Set(parts.map(c => c.part)).size !== parts.length ||
      new Set(parts.map(c => c.id)).size !== parts.length || new Set(parts.map(c => c.courseId)).size !== parts.length) return false;
  for (const c of parts) {
    const course = c.envelope?.course;
    const source = course?.source;
    const part = course?.coaching?.part;
    if (!Number.isInteger(c.part) || c.part < 1 || c.part > parts.length || c.parts !== parts.length ||
        !c.id || c.status !== "active" || c.segment !== segment.n || c.week !== segment.week ||
        c.day !== row.day || c.half !== !!row.half || c.envelope?.templateHash !== read.templateHash ||
        !source || source.product !== segment.product || source.segment !== segment.n || source.week !== segment.week ||
        source.type !== segment.type || source.day !== row.day || !!source.half !== !!row.half || source.variant ||
        Object.entries(row.picks ?? {}).some(([group, id]) => source.picks?.[group] !== id)) return false;
    // 同一份课程改外层序号，仍不能充当另一部分。课程编号按核心库原规则重算。
    if (parts.length === 1 ? part !== undefined : part?.n !== c.part || part.of !== c.parts) return false;
    if (course.id !== c.courseId || c.courseId !== courseIdFor(segment.product, segment.n, segment.type,
        segment.week, row.day, c.half, part)) return false;
  }
  return true;
}

/** 只针对这一天，比较当前发布与另存草稿。刷新变动后原来的保留选择和确认都会失效。 */
export function publicationKey(cal: ScheduleCalendar, date: string, includeDraft = true) {
  const posted = on(cal.published, date).sort(sortTime).map(e => [
    copy(e), e.id, e.batchId, !!e.completed, e.activityState,
  ]);
  return JSON.stringify([posted, !!cal.clearedDates?.includes(date), !!cal.staleDates?.includes(date),
    on(cal.stalePublished ?? [], date).sort(sortTime).map(e => [copy(e), e.product, e.id, e.batchId]),
    includeDraft && !!cal.outdatedDraftDates?.includes(date),
    includeDraft && savedDraft(cal, date).sort(sortTime).map(e => copy(e)),
    includeDraft && !!cal.unknownFormalDates?.includes(date)]);
}

/** 日期批量写入必须整批回读，断线时也不能只清掉匹配的一天或自动重发。 */
export function verifiedDates(sent: CalendarReceipt, read?: ScheduleResponse) {
  const none = new Set<string>();
  const cal = read?.calendar;
  if (!read || !cal || read.profileId !== sent.profileId || read.templateHash !== sent.templateHash ||
      read.currentSegment?.product !== sent.product || !sent.product && sent.entries.some(e => e.kind === "formal") ||
      read.date !== sent.date || read.version !== sent.version || !!cal.pilot !== !!sent.calendar.pilot) return none;
  if (sent.action === "publish" && (read.coursesHidden || !cal.managed || cal.paused || cal.entryRequired ||
      cal.weekStart !== sent.calendar.weekStart || cal.weekEnd !== sent.calendar.weekEnd)) return none;
  const retain = sent.action === "publish" && withdrawalOnly({ age: read.age, calendar: sent.calendar });
  if (retain && (!withdrawalOnly(read) || !cal.managed || cal.paused ||
      sent.entries.some(e => e.kind !== "empty" || !sent.calendar.withdrawableDates?.includes(e.date)))) return none;
  const dates = byDate(sent.entries);
  if (sent.action === "publish" || sent.action === "save") {
    // 同一天跨过预排开窗时只比对原有窗口。未选的发布、留空和草稿必须仍在原位。
    for (let d = sent.date, n = 0; d <= sent.calendar.through && n < 14; d = addDays(d, 1), n++) {
      const retained = !dates.includes(d);
      if ((retained || sent.action === "save") &&
          publicationKey(cal, d, retained) !== publicationKey(sent.calendar, d, retained)) return none;
    }
  }
  for (const d of dates) {
    const items = on(sent.entries, d);
    const draft = savedDraft(cal, d);
    if (sent.action === "save") {
      // 同一时段的旧稿也可能遇到其他资料更新。已知待重核时，必须读到新版标记已清除。
      if (cal.outdatedDraftDates?.includes(d) ||
          sent.calendar.outdatedDraftDates?.includes(d) && !Array.isArray(cal.outdatedDraftDates)) return none;
      if (cal.unknownFormalDates?.includes(d) || !sameEntries(items, draft)) return none;
      continue;
    }
    const actual = on(cal.published, d);
    const saved = cal.clearedDates?.includes(d) ? [...actual, empty(d)] : actual;
    if (!sameEntries(draft, retain ? savedDraft(sent.calendar, d) : []) ||
        cal.staleDates?.includes(d) || cal.stalePublished?.some(e => e.date === d) ||
        !actual.length && cal.withdrawableDates?.includes(d) || !sameEntries(items, saved)) return none;
    // 留空标记或新课都不能证明原批次已撤回。仅成人周课表上原样保留的项目还可沿用原批次。
    const removed = on(sent.calendar.published, d).filter(old =>
      !cal.pilot || !actual.some(row => row.id === old.id && sameEntries([row], [old])));
    for (const old of [...removed, ...on(sent.calendar.stalePublished ?? [], d)]) {
      if (cal.published.some(row => row.id === old.id) ||
          old.kind === "formal" && (!old.batchId || !Array.isArray(read.activeCourses) ||
            read.activeCourses.some(course => course.batchId === old.batchId))) return none;
    }
    for (const row of actual) {
      if (!row.id || row.kind === "formal" && !hasPublishedCourse(read, row)) return none;
      const prior = cal.pilot && sent.calendar.published.find(old => sameEntries([old], [row]));
      if (prior) {
        if (row.id !== prior.id || row.batchId !== prior.batchId || !!row.completed !== !!prior.completed ||
            row.activityState !== prior.activityState) return none;
      } else if (sent.calendar.published.some(old => old.id === row.id || row.batchId && row.batchId === old.batchId)) return none;
    }
  }
  if (sent.publication && !matchesPublication(sent.publication, read, dates)) return none;
  return new Set(dates);
}

/** 只核所选日期。明确回执还须逐条核对原编号、课程批次与快照，缺件不能仅凭相同的时段提示成功。 */
function matchesPublication(proof: CalendarPublication, read: ScheduleResponse, dates: string[]) {
  if (!Array.isArray(proof.entries) || !Array.isArray(proof.courses)) return false;
  const actual = read.calendar!.published.filter(e => dates.includes(e.date));
  if (actual.length !== proof.entries.length || new Set(actual.map(e => e.id)).size !== actual.length ||
      !actual.every(e => proof.entries.some(r => r?.id === e.id && r.date === e.date && r.batchId === e.batchId))) return false;
  const batches = new Set(actual.flatMap(e => e.batchId ? [e.batchId] : []));
  const courses = read.activeCourses.filter(c => batches.has(c.batchId));
  return courses.length === proof.courses.length && new Set(courses.map(c => c.id)).size === courses.length &&
    courses.every(c => c.snapshotHash && proof.courses.some(r =>
      r?.id === c.id && r.batchId === c.batchId && r.snapshotHash === c.snapshotHash));
}

export type DirectRequest = {
  before: ScheduleResponse;
  day: string;
  half: boolean;
  picks: Record<string, string>;
  receipt?: { version: number; batchId: string; parts: { id: string; snapshotHash: string }[] };
};

/** 无日期同周重发不能用旧课代替。本次回执丢失时只指认当前唯一新批次，不声明是谁发布。 */
export function directPublication(request: DirectRequest, read?: ScheduleResponse) {
  const { before, day, half, picks, receipt } = request;
  const segment = read?.currentSegment, prior = before.currentSegment;
  if (!read || !segment || !prior || read.coursesHidden || read.calendar?.managed || read.calendar?.paused ||
      read.calendar?.entryRequired || read.profileId !== before.profileId || !before.templateHash ||
      read.templateHash !== before.templateHash || !before.date || read.date !== before.date ||
      read.version !== before.version + 1 || segment.n !== prior.n || segment.week !== prior.week ||
      segment.type !== prior.type || segment.product !== prior.product ||
      read.calendar?.weekStart !== before.calendar?.weekStart || read.calendar?.weekEnd !== before.calendar?.weekEnd) return;
  const batch = read.activeCourses.filter(c => c.segment === segment.n && c.week === segment.week &&
    c.day === day && c.half === half && !c.variant).sort((a,b) => a.part - b.part);
  const first = batch[0];
  if (!first?.batchId || batch.some(c => c.batchId !== first.batchId ||
      before.activeCourses.some(old => old.id === c.id || old.batchId === c.batchId)) ||
      !hasPublishedCourse(read, { date: read.date!, kind: "formal", day, half, picks, batchId: first.batchId })) return;
  if (receipt && (receipt.version !== read.version || receipt.batchId !== first.batchId ||
      !Array.isArray(receipt.parts) || receipt.parts.length !== batch.length ||
      batch.some((r, i) => !r.snapshotHash || receipt.parts[i]?.id !== r.id ||
        receipt.parts[i].snapshotHash !== r.snapshotHash))) return;
  return first;
}

export function inPrescription(cal: ScheduleCalendar, date: string) {
  return !!cal.weekStart && !!cal.weekEnd && date >= cal.weekStart && date <= cal.weekEnd;
}

/** 只替换这批将提交的日期，保留已练、相邻周和其他已发布日期。 */
export function withChanges(cal: ScheduleCalendar, entries: CalendarEntry[]) {
  const known = new Map(cal.knownFormal);
  for (const e of entries) known.delete(e.date);
  for (const e of entries) if (e.kind === "formal" && e.day) known.set(e.date, e.day);
  return known;
}

export function formalConflict(cal: ScheduleCalendar, entries: CalendarEntry[]) {
  const unconfirmed = entries.find(row => row.kind === "formal" && !row.day);
  if (unconfirmed) return unconfirmed.date + " 的原安排来自其他成品，请先重新选择正式课";
  if (!cal.policy || !entries.some(row => row.kind !== "empty")) return;
  return formalProblem(cal.policy, withChanges(cal, entries));
}

/** 相邻自然周的草稿也要提醒，但不能替换实练和已发布记录，更不能据此拒绝本周发布。 */
export function draftFormals(cal: ScheduleCalendar, edits: CalendarEdits) {
  const drafts = { ...group(editableDrafts(cal)), ...edits };
  return new Map(Object.entries(drafts).flatMap(([date, rows]) => {
    if (cal.locked.includes(date) || !edits[date] && !savedDraft(cal, date).length) return [];
    const day = formalOf(rows)?.day;
    return day ? [[date, day] as const] : [];
  }));
}

export function adjacentNotice(cal: ScheduleCalendar, row: CalendarEntry, edits: CalendarEdits, batch: CalendarEntry[]) {
  const { policy } = cal;
  if (!cal.pilot || !policy || !row.day) return;
  const known = withChanges(cal, batch);
  const drafts = draftFormals(cal, edits);
  for (const item of batch) drafts.delete(item.date);
  const issue = adjacentFormalProblem(policy, known, row.date, row.day);
  if (issue) return issue;
  const intent = adjacentFormalProblem(policy, drafts, row.date, row.day);
  if (intent) return "请同时核对另一天的草稿。" + intent;
  if (weekday(row.date) !== 7) return;
  const next = addDays(row.date, 1);
  if (batch.some(e => e.date === next) || known.has(next) || cal.locked.includes(next) || cal.clearedDates?.includes(next) ||
      edits[next] || cal.drafts.some(e => e.date === next) || cal.published.some(e => e.date === next)) return;
  const monday = suggestedDay(policy, next);
  if (!monday || !adjacentFormalProblem(policy, new Map([[next, monday]]), row.date, row.day)) return;
  return `如果 ${next} 周一要练${lessonLabel(policy.product, monday)?.title ?? "正式课"}，就不能把这次排在周日。请另选可用空日，挪不开就跳过这次`;
}

/** 本次候选才用当前成品。历史和已发版本按各自的课程快照展示。 */
export function plannedLesson(data: ScheduleResponse, row: Pick<CalendarEntry, "day" | "half" | "picks"> & { date?: string }) {
  const product = data.currentSegment?.product;
  const { day, half, picks, date } = row;
  const unknown = !day || !product || !data.days.includes(day) || data.calendar?.pilot && !isLessonProduct(product);
  const label = unknown ? undefined : lessonLabel(product, day);
  const title = label?.title ?? (unknown || isLessonProduct(product) ? "待核对的课程" : day + " 日");
  const current = !date || !data.calendar || inPrescription(data.calendar, date);
  const subtitle = [label?.category, label && current && data.currentSegment?.type === "减量" && "减量",
    half && "半量", Object.values(picks ?? {}).join("、")].filter(Boolean).join(" · ");
  // 日历格仅有当前整量、默认轮换的估算。其他选择须等单日预览，不能借用整量的有氧。
  const preview = day && current && !half && !Object.keys(picks ?? {}).length && data.dayPreview[day];
  const before = preview && label?.category === "综合" ? cardioCue(preview) : undefined;
  return { title, subtitle, text: [title, subtitle].filter(Boolean).join(" · "), label, before };
}

export const missingFollow = "未能核对另做项目，请查看原安排。";

function cardioCue(preview: ScheduleResponse["dayPreview"][string]) {
  const activity = preview.beforeCardio;
  const follow = preview.parts ? preview.parts[0]?.follow : preview.follow;
  if (!activity || !Array.isArray(follow) || !follow.length) return;
  return "先另做" + (activity === "动感单车" ? "单车有氧" : activity);
}

/** 有氧名称与先后只取本次整课的预览。半量的同一行是跳过说明。 */
export function cardioNotice(lesson: ReturnType<typeof plannedLesson>, preview: ScheduleResponse["dayPreview"][string], half?: boolean) {
  if (lesson.label?.category !== "综合") return;
  const before = cardioCue(preview);
  if (!before) return missingFollow;
  return half ? "本次半量跳过有氧，不补做。" :
    `按本周核定的安排${before}，再跟练${lesson.title}。有氧不在自动跟练里。`;
}

/** 成品当前不允许同日重复同一编号。只在原日匹配到恰好那一项，完成事实不带去目标日。 */
export function protectedOn(cal: ScheduleCalendar, date: string) {
  return cal.published.filter(e => e.date === date && e.kind === "recovery" && e.relaxId &&
    (e.completed || e.activityState || cal.protectedActivities?.includes(e.id)));
}

export function protectedActivity(cal: ScheduleCalendar, row: CalendarEntry) {
  return row.kind === "recovery" ? protectedOn(cal, row.date).find(e => e.relaxId === row.relaxId) : undefined;
}

/** 先比较原意向和刚取回的真实项目，不能自动补回已处理项后把旧意向当作本人核过。 */
export function conflictsWithRecord(cal: ScheduleCalendar, date: string, rows: CalendarEntry[]) {
  return protectedOn(cal, date).some(old => !rows.some(row => sameEntries([old], [row])));
}

/** 原草稿比刚同步的事实旧时，必须保留实际发生项。其他冲突在预览中明确处理。 */
export function preserveActivities(cal: ScheduleCalendar, date: string, rows: CalendarEntry[]) {
  const kept = protectedOn(cal, date);
  if (!kept.length) return rows;
  return normalize(date, [...rows.filter(row => !protectedActivity(cal, row)), ...kept]);
}

export function overlaps(a: Pick<CalendarEntry, "start"|"end"|"date">, b: Hold) {
  return a.date === b.date && !!a.start && !!a.end && a.start < b.end && b.start < a.end;
}

export function timeIssues(rows: CalendarEntry[], cal: ScheduleCalendar, holds: Hold[] = []) {
  if (rows.some(row => row.kind === "formal" && !row.day)) return ["原安排来自其他成品，请先重新选择正式课。"];
  const kept = protectedOn(cal, rows[0]?.date);
  if (kept.length && conflictsWithRecord(cal, kept[0].date, rows))
    return ["请保留已记录的活动与原预留时段。"];
  const elective = rows.find(isElective);
  if (elective && !protectedActivity(cal, elective)) {
    const slot = cal.fridayRecovery;
    if (!slot || elective.date !== slot.date || elective.start !== slot.start || elective.end !== slot.end ||
        elective.relaxId !== "stretch" || formalOf(rows))
      return ["恢复选修条件已变化，请回周五核对安排或移除选修。"];
    const existing = on(cal.published, elective.date);
    if (!existing.some(isElective) && [...existing, ...savedDraft(cal, elective.date)].some(old =>
        !rows.some(row => sameEntries([old], [row]))))
      return ["首次加入恢复选修需保留原时段。要更改散步，请先移除预览里的选修，核对并发布周五安排后再选。"];
  }
  const issue = timelineIssue(rows, formalOf(rows) ? cal.trainingOptions : cal.recoveryOptions, cal.exclusiveGroups,
    new Set(kept.map(e => e.relaxId!)));
  if (issue) {
    if (issue.startsWith("时间重叠")) {
      const ordered = [...rows].sort(sortTime);
      const index = ordered.findIndex((e,i) => i > 0 && e.start! < ordered[i - 1].end!);
      if (index > 0) {
        const name = (e: CalendarEntry) => e.kind === "formal" ? "正式课" :
          (formalOf(rows) ? cal.trainingOptions : cal.recoveryOptions).find(o => o.id === e.relaxId)?.label ?? "独立活动";
        return [name(ordered[index - 1]) + "和" + name(ordered[index]) + issue];
      }
    }
    return [issue];
  }
  const hold = holds.find(h => rows.some(e => overlaps(e, h)));
  return hold ? [hold.start + "–" + hold.end + " 是已保留的时间，请换时段。"] : [];
}

export function lockedReason(data: Schedule, date: string) {
  const cal = data.calendar;
  const items = on(cal.published, date);
  const main = !!formalOf(items);
  if (items.some(e => isElective(e) && e.activityState === "started"))
    return "这节恢复选修已开始。请用本人账号回原手机“今天 → 刷新”，在全身拉伸原时段按实际情况确认完成或结束这次，再联网同步。";
  if (items.some(e => e.activityState === "started"))
    return "这一天还有进行中的活动。请先在原手机“今天”结束计时，按实际情况确认完成或结束这次，再联网同步。";
  if (date === data.date && cal.movingTodayBlocked)
    return main ? "当天已有开练记录或其他限制，不能改主课。请在原手机“今天”联网刷新并核对。" :
      "当天的记录或限制暂不允许调整活动。请在原手机“今天”联网刷新并核对。";
  const remaining = items.filter(e => !e.completed && !e.activityState && !protectedActivity(cal, e));
  if (date === data.date && remaining.length === 1 && isElective(remaining[0]))
    return "今天只剩固定时段的恢复选修，不能改时间。可以保留，或用本人账号在原手机“今天 → 刷新”找到全身拉伸，选「只跳过这次」。";
  if (date !== data.date || !remaining.length)
    return "这一天已锁定，没有可改的未开始项目。已记录的安排会保留。";
  // 与 Android「今天」保持一致，活动日没有主课改期按钮。
  const [entry, help] = !main ? ["调整未开始活动的时段", "怎么调整活动时段？"] :
    items.some(e => e.kind === "recovery") ? ["主课 · 查看可改日期", "主课怎么调整日期？"] :
    ["查看可改日期", "怎么调整日期？"];
  return `这一天已锁定。请在原手机“今天 → ${entry}”（手机无管理权时选“${help}”）同步，10 分钟内刷新网页再核对。` +
    (main ? "已开练的主课不能移动。" : "");
}

export function skipMainToday(cal: ScheduleCalendar) {
  return !!cal.pilot && !!cal.movingTodayBlocked && !cal.allowInitialHalfToday;
}

export function moveBlock(data: Schedule, date: string) {
  const { calendar: cal } = data;
  if (!cal.pilot || !cal.policy || !inPrescription(cal, date) || date < data.date || date > cal.through)
    return "只能在本次已放行的训练周内改日期。";
  if (cal.paused) return "计划已暂停，请先核对恢复条件。";
  if (cal.locked.includes(date)) return lockedReason(data, date);
  if (date === data.date && cal.movingTodayBlocked) return "今天的状态或记录还不允许调课，请在原设备同步并核对。";
  if (needsDateReview(cal, date)) return "这一天的课或草稿有变化，请先重新核对。";
  if (on(cal.published, date).some(isElective) || on(cal.drafts, date).some(isElective))
    return "周五已选恢复课，不能移入主课。请回周课表核对。";
  const from = formalOf(on(cal.published, date));
  const options = from ? cal.recoveryOptions : cal.trainingOptions;
  const kept = protectedOn(cal, date).find(e => !options.some(o => o.id === e.relaxId));
  if (kept) {
    const label = [...cal.recoveryOptions, ...cal.trainingOptions].find(o => o.id === kept.relaxId)?.label ?? "活动";
    return label + "已有记录，必须保留，不能" + (from ? "移走" : "移入") + "正式课。";
  }
}

/** 挪课只替换主课。即使从周日挪到周一也必须同时提交两天，不能先撤旧课。 */
export function moveOptions(data: Schedule, date: string, dates: string[], edits: CalendarEdits) {
  const { calendar: cal } = data;
  const from = on(cal.published, date);
  const lesson = formalOf(from);
  if (!lesson || moveBlock(data, date) || edits[date]) return [];
  return dates.filter(to => to !== date).map(to => {
    const target = on(cal.published, to);
    const rows = [...normalize(date, recoveryOf(from)), ...normalize(to, [...target, lesson])];
    const protectedDay = moveBlock(data, to) ||
      (edits[to] ? "这天有未保存的修改，请先处理。" :
        cal.clearedDates?.includes(to) ? "已明确留空休息。" :
        formalOf(target) ? "已有正式课。" : undefined);
    const conflict = protectedDay || formalConflict(cal, rows);
    const notice = conflict ? undefined : adjacentNotice(cal, { ...lesson, date: to }, edits, rows);
    return { date: to, rows, conflict, notice };
  });
}

/** 旧发布与另存草稿可同时存在。批量操作不能代替本人选择。 */
export function needsDateReview(cal: ScheduleCalendar, date: string) {
  return !!(cal.staleDates?.includes(date) || cal.outdatedDraftDates?.includes(date));
}

export type DailyAction = "add" | "reserve" | "change" | "remove";
/** 只有本人按日明确换选时才允许替换，整周填入和模型建议仍须保留原项。 */
export function activityReplacement(cal: ScheduleCalendar, rows: CalendarEntry[], id: string) {
  const matches = recoveryOf(rows).filter(r => r.relaxId && r.relaxId !== id &&
    cal.exclusiveGroups.some(group => group.includes(id) && group.includes(r.relaxId!)));
  return matches.length === 1 ? matches[0] : undefined;
}

export function activityChange(cal: ScheduleCalendar, date: string, rows: CalendarEntry[], holds: Hold[],
  action: DailyAction | "replace", id: string, slot: Pick<Hold,"start"|"end">) {
  const hold = { date, ...slot };
  const old = action === "replace" ? activityReplacement(cal,rows,id) :
    rows.find(e => e.relaxId === id && e.kind === "recovery");
  const refuse = (reason: string) => ({ reason, items: [] as CalendarEntry[] });
  if (cal.locked.includes(date)) return refuse("已锁定");
  if (action !== "reserve" && needsDateReview(cal, date)) return refuse("原安排或草稿待重核，请先点日期选择");
  if (action !== "remove" && (!slot.start || !slot.end || slot.start >= slot.end))
    return refuse("请填写有效时段");
  if (action === "reserve") {
    if (rows.some(r => overlaps(r, hold)) || holds.some(r => overlaps(r, hold))) return refuse("与已有安排重叠");
    return { items: [], reason: "" };
  }
  if ((id === "stretch" || id === "ride") && action !== "remove" &&
      [...rows, ...on(cal.published, date), ...on(cal.drafts, date)].some(isElective))
    return refuse("周五已有恢复选修，请先核对原安排");
  if (old && isElective(old)) return refuse("恢复选修不能批量改动，请点周五核对");
  if (old && protectedActivity(cal, old)) return refuse("已开始或已记录");
  if (action === "replace" && (!cal.pilot || rows.some(e => e.date !== date))) return refuse("请重新选择当天的活动");
  if (action === "add") {
    if (old) return refuse("已有这项活动");
    if (rows[0]?.kind === "empty" || cal.clearedDates?.includes(date)) return refuse("已明确留空");
  } else if (!old) return refuse("没有该项活动");
  const rest = rows.filter(e => e !== old);
  const items = normalize(date, action === "remove" ? rest : [...rest, { date, kind: "recovery", relaxId: id, ...slot }]);
  return { items, reason: timeIssues(items, cal, holds)[0] ?? "" };
}

/** 只有同一种日型能同时安排午、晚两项时才提供合选。 */
export function canPairWalks(cal: ScheduleCalendar) {
  return !!cal.pilot && [cal.recoveryOptions, cal.trainingOptions].some(options =>
    options.some(o => o.id === "lunch") && options.some(o => o.id === "walk")) &&
    !cal.exclusiveGroups.some(group => group.includes("lunch") && group.includes("walk"));
}

/** 只把两项都能加入的整天交给预览。第二项也要与第一项核对时段。 */
export function addWalkPair(cal: ScheduleCalendar, date: string, rows: CalendarEntry[], holds: Hold[],
  lunch: Pick<Hold, "start" | "end">, evening: Pick<Hold, "start" | "end">) {
  const refuse = (reason: string) => ({ reason, items: [] as CalendarEntry[] });
  if (!canPairWalks(cal)) return refuse("这份计划未开放两次散步");
  if (cal.locked.includes(date)) return refuse("已锁定");
  if (needsDateReview(cal, date)) return refuse("原安排或草稿待重核，请先点日期选择");
  if (rows[0]?.kind === "empty" || cal.clearedDates?.includes(date)) return refuse("已明确留空");
  // 草稿可能删掉了手机仍在使用的某次散步，不能借合选悄悄重排该项。
  const hidden = cal.published.find(e => e.date === date && e.kind === "recovery" &&
    (e.relaxId === "lunch" || e.relaxId === "walk") && !rows.some(row => row.relaxId === e.relaxId));
  if (hidden) return refuse(`已发布${hidden.relaxId === "lunch" ? "午间" : "晚间"}散步，和预览不同，请点日期核对`);
  const first = activityChange(cal, date, rows, holds, "add", "lunch", lunch);
  if (first.reason) return refuse("午间散步 · " + first.reason);
  const second = activityChange(cal, date, first.items, holds, "add", "walk", evening);
  if (second.reason) return refuse("晚间散步 · " + second.reason);
  return second;
}

/** 仅从本周本人逐项选中的活动预填下周同星期。无隐式续订，不覆盖下周的手工例外。 */
export function reuseActivities(data: Schedule, days: string[], choices: (d: string) => CalendarEntry[],
  holds: Hold[], selected: string[]) {
  const cal = data.calendar;
  const changes: CalendarEdits = {};
  const next = cal.nextStart;
  const options: { key: string; item: CalendarEntry; date: string; reason: string }[] = [];
  if (!cal.pilot || !next || cal.paused) return { options, changes };
  const past = (cal.currentWeekActivities ?? []).filter(e => e.date < data.date);
  const current = days.filter(d => !needsDateReview(cal, d)).flatMap(choices);
  for (const item of recoveryOf([...past, ...current])) {
    const date = addDays(item.date, 7);
    if (isElective(item) || !item.start || !item.end || !item.relaxId || date < next || date > cal.through ||
        item.date >= next || protectedActivity(cal, item)?.activityState) continue;
    const key = [item.date, item.relaxId, item.start, item.end].join("/");
    const old = changes[date] ?? choices(date);
    const result = activityChange(cal, date, old, holds, "add", item.relaxId, { start: item.start, end: item.end });
    const reason = needsDateReview(cal, date) ? "下周原安排待重核" : result.reason;
    options.push({ key, item, date, reason });
    if (selected.includes(key) && !reason) changes[date] = result.items;
  }
  return { options, changes };
}
