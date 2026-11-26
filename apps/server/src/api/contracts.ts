// 网页用到的接口返回值类型（v2 第一轮审查 P1-9）：服务端处理函数用 satisfies 对上，网页用 import type 引用，
// 服务端改了字段，网页类型检查就报错（以前网页自己另写一份，学段字段名不对就是这么漏的）。
// 这个文件只放类型，不 import 运行时代码（网页打包时只引类型）。
import type { AssessmentForm, CourseDeliveryEnvelope, currentSegment, IntakeForm, NextSegmentOption, NextSegmentOptions, ProgressForm, ReviewForm } from "@yangxia/course-core";

export interface SetupStatusResponse {
  needsSetup: boolean;
}

export interface AuthMeResponse {
  user: { id: string; username: string; role: "admin" | "member" };
  session: { id: string; kind: string; boundProfileId: string | null };
  isTeen: boolean;
}

export interface ProfileSummary {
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
  updatedAt: string;
  createdAt: string;
}

export interface ProfilesResponse {
  declaration: string;
  profiles: ProfileSummary[];
}

export interface IntakeFormResponse {
  declaration: string;
  form: IntakeForm;
}

export interface AssessmentFormResponse {
  declaration: string;
  /** 不含命令行打印的 lines。 */
  form: Omit<AssessmentForm, "lines">;
}

export interface ReviewFormResponse {
  declaration: string;
  form: ReviewForm;
}

/** 开下一段（阶段 9-0）：现在能怎么开。 */
export interface NextSegmentResponse extends NextSegmentOptions {
  declaration: string;
  version: number | null;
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
  id: string;
  courseId: string;
  segment: number;
  week: number;
  day: string;
  half: boolean;
  status: "active" | "superseded" | "invalidated" | "archived";
  invalidatedReason: string | null;
  snapshotHash: string;
  createdAt: string;
  updatedAt: string;
  envelope: CourseDeliveryEnvelope;
}

export interface ScheduleResponse {
  declaration: string;
  profileId: string;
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
  activeCourses: ScheduleCourse[];
  invalidatedCourses: { id: string; courseId: string; segment: number; week: number; day: string; half: boolean; invalidatedReason: string | null; updatedAt: string }[];
  recentSessions: { id: string; course_id: string; started_at: string; ended_at: string | null; has_symptoms: number; edited: number; stale_course: number; legacy_path: string | null }[];
}
