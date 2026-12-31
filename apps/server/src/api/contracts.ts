// 网页用到的接口返回值类型（v2 第一轮审查 P1-9）：服务端处理函数用 satisfies 对上，网页用 import type 引用，
// 服务端改了字段，网页类型检查就报错（以前网页自己另写一份，学段字段名不对就是这么漏的）。
// 这个文件只放类型，不 import 运行时代码（网页打包时只引类型）。
import type { AssessmentForm, CourseDeliveryEnvelope, currentSegment, GuideSequence, IntakeForm, NextSegmentOption, NextSegmentOptions, ProgressForm, WeekRules } from "@yangxia/course-core";

export interface SetupStatusResponse {
  needsSetup: boolean;
}

export interface AuthMeResponse {
  mobileIdentity?: { instanceId: string; principalId: string };
  user: { id: string; username: string; role: "admin" | "member" };
  session: { id: string; kind: string; boundProfileId: string | null };
  isTeen: boolean;
}

export interface ProfileSummary {
  identityState: "active" | "review" | "history" | "relink";
  ownerUsername: string;
  memberUsername: string | null;
  canChangeMember: boolean;
  grantId: string;
  graduateWithoutBirth?: boolean;
  adultPending?: boolean;
  canPairForChange?: boolean;
  id: string;
  code: string;
  ownerUserId: string;
  isManaged: boolean;
  memberUserId: string | null;
  timezone: string;
  age: string | null;
  stage: string | null;
  product: string | null;
  version: number;
  hasConflict: boolean;
  conflict: Record<string, any> | null;
  canManage: boolean;
  currentSegment: { n: number; week: number; product: string; phase: string; type: string } | null;
  /** 训练用的确认缺几条、过期几条（菜单的另算）。 */
  consentMissing: number;
  /** 缺确认（或者本人撤回了），不出课。 */
  consentBlocked: boolean;
  /** 未补健康确认或已撤回时，只展示账号、代号和可用的确认操作。 */
  healthBlocked?: boolean;
  withdrawRequestedAt: string | null;
  updatedAt: string;
  createdAt: string;
}

/** 一条要有的确认（安全与适配 S1b）。 */
export interface ConsentItem {
  needsHealthUpdate?: boolean;
  kind: "风险告知" | "健康信息";
  by: "本人" | "监护人";
  scope: "训练" | "菜单";
  status: "齐" | "缺" | "过期";
  /** 现在的告知是哪一版（确认时带上看的那一版）；成品里没有《安全须知》是 null。 */
  version: string | null;
  message: string | null;
  /** 最近一次确认：哪一版、哪天、在哪；从来没确认过是 null。 */
  have: { version: string; date: string; via: string } | null;
  /** 现在这个会话能不能确认这一条。 */
  canConfirm: boolean;
  /** 要勾"本人在场、自己看完了告知"才能在网页上当面确认。 */
  needInPerson: boolean;
  /** 不能确认的原因（请谁在哪确认）。 */
  why: string | null;
}

/** 告知全文。 */
export interface ConsentNotice {
  kind: "风险告知" | "健康信息";
  audience: "本人" | "监护人";
  scope: "训练" | "菜单";
  version: string;
  text: string;
}

export interface ConsentStatus {
  profileId: string;
  age: string;
  managed: boolean;
  /** 本人在手机上撤回了、还没删的时间。 */
  withdrawRequestedAt: string | null;
  items: ConsentItem[];
  /** 要看的告知：缺的、过期的那几条（查确认的接口给全部，齐的也能再看一遍）。 */
  notices: ConsentNotice[];
}

/** 撤回并删除之前给人看的：会连带什么。 */
export interface WithdrawPreview {
  dayRecords: number;
  scopeHash: string;
  /** 绑定这份档案的手机几台。 */
  devices: number;
  memberUsername: string | null;
  /** 保留旧协议字段。当前服务端恒为 false，旧端返回 true 时不可继续删除。 */
  memberDeleted: boolean;
  /** 自动备份多久清掉，一句话。 */
  backupKeep: string;
}

export interface BackupStatusResponse {
  limits: { fileBytes: number; databaseBytes: number };
  lastFailure: string | null;
  passphraseConfigured: boolean;
  autoEnabled: boolean;
  intervalHours: number;
  keepCount: number;
  lastAutoAt: string | null;
  files: number;
  newest: string | null;
}

export interface ProfilesResponse {
  declaration: string;
  profiles: ProfileSummary[];
}

export interface IntakeFormResponse {
  today: string;
  /** 按填写的 IANA 时区，从服务端本次取时起到当地日期改变还剩多久。 */
  millisecondsUntilDayChange: number;
  declaration: string;
  form: IntakeForm;
}

export interface EntryReviewResponse {
  reviewTicket?: string;
  ok: true;
  conclusionText: string[];
}

export interface AssessmentFormResponse {
  today?: string;
  templateHash?: string;
  version?: number;
  reports?: { id: string; reason: string }[];
  declaration: string;
  /** 不含命令行打印的 lines。 */
  form: Omit<AssessmentForm, "lines">;
}

export type ReviewFormResponse = ReturnType<typeof import("../domain/review-history.ts").reviewWorkspace> & {
  returnDue?: boolean;
  returnWeek?: boolean;
  returnRecheck?: boolean;
  today?: string;
  templateHash?: string;
  calendar?: {managed:boolean; paused:boolean; formal:number; recovery:number; completed:number; recoveryCompleted:number; electiveCount?:number; electiveCompleted?:number};
  declaration: string;
};

/** 开下一段（阶段 9-0）：现在能怎么开。 */
export interface NextSegmentResponse extends NextSegmentOptions {
  declaration: string;
  version: number | null;
  /** 已到起日、不能撤回的开段也能核对。仅原档案管理人可读取。 */
  current?: {
    profileId: string;
    templateHash: string;
    today: string;
    paused: boolean;
    /** 试点起始段暂停后，恢复核对是否要求先办段末。 */
    pauseNeedsEnd?: boolean;
    count: number;
    previousStart?: string;
    archiveWait?: string;
    undoBlocked?: string;
    previousArchived?: boolean;
    last: { n: number; week: number; start: string; product: string; type: string; phase: string; training: boolean; goal: string };
  };
  /** 刚开的新一段还能撤回（开始日期没到、这一段没发过课）：刷新、切页以后网页照这个显示"开好了"和撤回。 */
  undoable?: NextSegmentUndoable | null;
}

export interface NextSegmentUndoable {
  segment: number;
  start: string;
  product: string;
  phase: string;
  type: string;
  training: boolean;
}

export interface OpenNextSegmentResponse {
  ok: true;
  version: number;
  option: NextSegmentOption;
  segments: unknown[];
  invalidatedCourses: { name: string; courseId: string; reason: string }[];
}

export interface ProgressFormResponse {
  declaration: string;
  form: ProgressForm;
  version: number | undefined;
}

export interface ProgressLogResponse {
  ok: true;
  version: number;
  progress: Record<string, unknown>;
  invalidatedCourses: unknown[];
  warnings: { level: string; path: string; message: string; code?: string }[];
}

export interface AssessmentListItem {
  originalConclusionText?: string[];
  revisions?: { at: string; from: string; to: string; start?: string }[];
  id: unknown;
  kind: unknown;
  date: unknown;
  logicalPath: unknown;
  archivedSegment: unknown;
  record: Record<string, any>;
  /** 结论的人话（conclusionLines）。 */
  conclusionText: string[];
  createdAt: unknown;
}

/** 排课中心：一份档案现在这一段、能发布哪几天、发了的课、作废了的课、最近的练习记录。 */
export interface ScheduleCourse {
  batchId: string;
  variant: string;
  id: string;
  courseId: string;
  segment: number;
  week: number;
  day: string;
  half: boolean;
  /** 一天拆成几部分时第几部分、一共几部分（不拆的 1 / 1）。 */
  part: number;
  parts: number;
  status: "active" | "superseded" | "invalidated" | "archived";
  invalidatedReason: string | null;
  snapshotHash: string;
  createdAt: string;
  updatedAt: string;
  envelope: CourseDeliveryEnvelope;
}

/** 排课页每天的预览（阶段 9）：按现在这一周、默认轮换、整量估算多长，要不要拆成几部分。 */
export interface DayPreview {
  /** 管理网页当前预览的原件。核不齐就沿用原文字，不随发布写入课表或课程信封。 */
  figures?: {
    templateHash: string; product: string; segment: number; week: number; day: string; type: string; half: boolean;
    warmup?: GuideSequence;
    cooldown?: GuideSequence;
    /** 不拆时 part 为 1。index 指向同一部分的实际 moves 或 follow，不按标题猜测。 */
    examples?: { exercise: "dead-bug" | "ytw" | "shoulder-tap"; part: number; index: number; text: string }[];
  };
  beforeCardio?: string;
  budgetMinutes?: number;
  balanceMinutes?: number;
  warmup?: string[];
  stretch?: string[];
  variants?: string[];
  /** 整节课约几分钟（向上取整）。 */
  minutes: number | null;
  /** 这一周的课带培训期的内容（呼吸练习、讲解）。 */
  training: boolean;
  moves: string[];
  /** 估算超过上限、在动作之间拆开的几部分；不拆是 null。 */
  parts: { n: number; minutes: number; moves: string[]; follow: string[] }[] | null;
  /** 不拆时照成品做、不在跟练里的几项。 */
  follow: string[];
}

export type ScheduleCheckTarget = "consent" | "screening" | "doctor" | "entry" | "conditions" | "choices"
  | "review" | "assess" | "changePlan" | "day" | "half" | "noFall" | "profile" | "phone"
  | "clearance" | "nextSegment" | null;
export type EntryHistoryTarget = "courses" | "invalidated" | "sessions" | "day" | "docs" | "reviews" | "assessments";
export interface ScheduleCheckItem {
  historyTarget?: EntryHistoryTarget;
  code: string;
  /** 仅开练或下一周的提醒可为空。 */
  affects: ("plan" | "publish")[];
  level: "stop" | "block" | "notice";
  role: string;
  target: ScheduleCheckTarget;
  message: string;
  /** 复盘周起始日或开练冲突发生日。 */
  start?: string;
  kind?: "健康信息" | "风险告知" | "入门" | "培训" | "段末" | "周期末" | "触发";
  by?: "本人" | "监护人";
  reason?: string;
}
export interface ScheduleCheckResponse {
  profileId: string;
  version: number;
  templateHash: string;
  date: string;
  /** checked 仅代表本次核对未发现阻碍，正式操作仍重新核对。 */
  plan: "blocked" | "unchecked" | "checked";
  publish: "blocked" | "unchecked" | "checked";
  items: ScheduleCheckItem[];
}

export interface CalendarEntry {
  start?: string;
  end?: string;
  date: string;
  kind: "formal" | "recovery" | "empty";
  day?: string;
  relaxId?: string;
  elective?: "full-stretch";
  half?: boolean;
  picks?: Record<string,string>;
}
export interface ScheduleCalendar {
  /** 有管理权的网页使用。日期只用于定位；预演和提交仍从档案重新计算。 */
  returning?: {
    start: string; end: string; week: number; attempt?: number; saved: boolean;
    gapRequired: boolean; gapIfTrained?: boolean; gapDate?: string;
    unmatched: string[]; blockers: ScheduleCheckItem[];
    lateMastery: boolean; masteryDate?: string;
    intervalDates?: string[]; intervalTrainings: number; intervalSymptoms: boolean; todayRecorded: boolean;
  };
  returnHalf?: boolean;
  returnStart?: string;
  pilot?: boolean;
  savedDraftDates?: string[];
  /** 仅管理网页。旧发布不能作为有效课程，也不能遮住同日另存的意向。 */
  stalePublished?: (CalendarEntry & { id: string; product: string; batchId?: string })[];
  outdatedDraftDates?: string[];
  protectedActivities?: string[];
  movingTodayBlocked?: boolean;
  allowInitialHalfToday?: boolean;
  currentWeekActivities?: CalendarEntry[];
  entryRequired?: boolean;
  policy?: WeekRules;
  knownFormal?: [string, string][];
  clearedDates?: string[];
  /** 有已发布内容，可主动撤回旧安排，含模板变化后待核对的日期。 */
  withdrawableDates?: string[];
  managed: boolean;
  paused: boolean;
  pauseDate?: string;
  through: string;
  nextStart?: string;
  millisecondsUntilRefresh: number;
  weekStart?: string;
  weekEnd?: string;
  target: number;
  completed: number;
  recoveryCompleted: number;
  /** 属于原有恢复统计的子集，不重复增加训练或恢复次数。 */
  electiveCount?: number;
  electiveCompleted?: number;
  fridayRecovery?: {date: string; start: string; end: string};
  trainingOptions: ScheduleCalendar["recoveryOptions"];
  exclusiveGroups: string[][];
  resumeChoices?: {value:"repeat"|"advance";label:string}[];
  recoveryOptions: {id:string; label:string; text:string; seconds?:number}[];
  /** 仅供管理网页查看原文。非训练日和腿臀整理分开，不能据此开始或记录。 */
  stretchGuides?: { rest?: GuideSequence; A?: GuideSequence };
  published: (CalendarEntry & {id:string; batchId?:string; completed?:boolean; activityState?:"started"|"skipped"})[];
  drafts: CalendarEntry[];
  unknownFormalDates?: string[];
  locked: string[];
  staleDates?: string[];
  resumeIssues: string[];
  notes: string[];
  suggestions: CalendarEntry[];
}
/** 仅回传这次按日发布的项目与实际保留、签发的批次，不能凭日期相同认领别人的发布。 */
export interface CalendarPublication {
  entries: { id: string; date: string; batchId?: string }[];
  courses: { id: string; batchId: string; snapshotHash: string }[];
}
export interface ScheduleResponse {
  calendar?: ScheduleCalendar;
  coursesHidden?: boolean;
  millisecondsUntilDayChange?: number;
  declaration: string;
  profileId: string;
  templateHash?: string;
  date?: string;
  code: string;
  age: string | null;
  version: number;
  hasConflict: boolean;
  conflict: Record<string, any> | null;
  currentSegment: ReturnType<typeof currentSegment>;
  supportedForWorkout: boolean;
  days: string[];
  /** 每一天里"轮换"的组：组名 → 能选的动作。 */
  pickGroupsByDay: Record<string, Record<string, string[]>>;
  /** 阶段 9：这一周每天估算多长、要不要拆成几部分（按默认轮换、整量）。 */
  dayPreview: Record<string, DayPreview>;
  activeCourses: ScheduleCourse[];
  invalidatedCourses: { id: string; displayTitle?: string; courseId: string; segment: number; week: number; day: string; half: boolean; part: number; parts: number; invalidatedReason: string | null; updatedAt: string }[];
  recentSessions: { id: string; displayTitle?: string; course_id: string; started_at: string; ended_at: string | null; has_symptoms: number; edited: number; stale_course: number; legacy_path: string | null }[];
}
