// 每个数据库连接有自己的短期排课授权。无需创建对话、存摘要或向其他登录暴露请求。
import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import type { ScheduleComparison, scheduleSummary } from "../domain/model-schedule.ts";

interface Job {
  profileId: string;
  sessionId: string;
  controller: AbortController;
  input: z.infer<typeof ScheduleComparison>;
  summary: ReturnType<typeof scheduleSummary>;
  fingerprint: string;
  expires: number;
  running: boolean;
}
const all = new WeakMap<DatabaseSync, Map<string, Job>>();

export function scheduleJobs(db: DatabaseSync) {
  if (!all.has(db)) all.set(db, new Map());
  return all.get(db)!;
}

export function hasScheduleRequest(db: DatabaseSync, profileId: string) {
  return [...scheduleJobs(db).values()].some(job => job.profileId === profileId && job.running);
}

export function cancelScheduleRequests(db: DatabaseSync, profileId: string, sessionId?: string) {
  let count = 0;
  for (const [key, job] of scheduleJobs(db)) {
    if (job.profileId !== profileId || sessionId && job.sessionId !== sessionId) continue;
    if (job.running) count++;
    job.controller.abort();
    scheduleJobs(db).delete(key);
  }
  return count;
}
