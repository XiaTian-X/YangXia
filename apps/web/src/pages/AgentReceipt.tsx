import { useEffect, useState } from "preact/hooks";
import { DECLARATION } from "@yangxia/course-core";
import { ApiError, apiRequest } from "../lib/api.ts";
import type { ProfileSummary, ScheduleResponse, TabId } from "../types.ts";
import { checks, courseStatus, destinations, operation, type Receipt } from "./agent-receipts.ts";

type Navigate = (tab: TabId) => void;

export function ResultLink({ tool, navigate }: {tool: string; navigate: Navigate}) {
  const op = operation(tool);
  if (!op) return null;
  const tab = op[1];
  return <div class="row">
    <button class="btn small" onClick={() => navigate(tab)}>去{destinations[tab]}核对</button>
    {tab === "schedule" && <span>查看「已发布课程」。使用周课表时查看「跟练版本及分课」。</span>}
    {tab === "docs" && <span>查看「已保存资料（只读）」中的{op[0]}。</span>}
    {tool === "submit_weekly_review" && <span>查看「周复盘与个人进度」。计划状态和恢复条件请到「排课中心」核对。</span>}
  </div>;
}

type Course = NonNullable<Receipt["course"]>;

function CourseDelivery({ course, profile, onDenied }: {
  course: Course;
  profile: ProfileSummary;
  onDenied: () => void;
}) {
  const [status, setStatus] = useState("");
  const [partChecks, setPartChecks] = useState<string[][]>([]);
  useEffect(() => {
    let current = true;
    let midnight: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      setStatus("正在核对发布记录…");
      setPartChecks([]);
      try {
        const schedule = await apiRequest<ScheduleResponse>(`/api/profiles/${profile.id}/schedule`, { signal: AbortSignal.timeout(15000) });
        if (!current) return;
        if (schedule.profileId !== profile.id || schedule.coursesHidden) return onDenied();
        setStatus(courseStatus(course, schedule));
        // 发课回复只有第一部分的检查项。拆分课按各部分的原记录补看其余要领。
        setPartChecks(course.parts.map(p => checks(schedule.activeCourses.find(c => c.id === p.id)?.envelope?.checks)
          .filter(item => !course.checks.includes(item))));
        if (schedule.millisecondsUntilDayChange && schedule.millisecondsUntilDayChange > 0) {
          midnight = setTimeout(() => setStatus("日期已变化。请在排课中心核对新一天的安排。"), schedule.millisecondsUntilDayChange);
        }
      } catch (err) {
        if (!current) return;
        if (err instanceof ApiError && ([401, 403, 404].includes(err.status) || err.code === "IDENTITY_PAUSED")) return onDenied();
        setStatus("暂未读到当前安排，请到排课中心核对。");
      }
    }
    void read();
    return () => { current = false; clearTimeout(midnight); };
  }, [course, profile.id, profile.version]);
  return <>
    <div>{profile.code} · {status}</div>
    <div>{DECLARATION.replace(/^> /, "")}</div>
    {course.partsNote && <strong>{course.partsNote}</strong>}
    {course.parts.map((part, index) => <div key={part.id}>
      <strong>{part.name}{course.parts.length > 1 && !part.name.endsWith(`第 ${index + 1} 部分，共 ${course.parts.length} 部分`) &&
        ` · 第 ${index + 1} 部分，共 ${course.parts.length} 部分`}</strong>
      {part.follow.map(item => <div>另做　{item}</div>)}
      {part.notes.map(item => <div>提醒　{item}</div>)}
      {partChecks[index]?.map(item => <div>练前核对　{item}</div>)}
    </div>)}
    {course.checks.map(item => <div>练前核对　{item}</div>)}
    <div>以上是发布时的内容。请核对档案、日期和课名，在手机「今天」刷新后按当天状态办理。</div>
  </>;
}

export function AgentReceipt({ receipt, profile, onDenied, navigate, reread, busy }: {
  receipt: Receipt; profile: ProfileSummary; onDenied: () => void;
  navigate: Navigate; reread: () => void; busy: boolean;
}) {
  const { tool, status, title, course, warnings } = receipt;
  const pending = status === "unknown";
  const success = status === "saved" || status === "cancelled";
  return <section class={success ? "card-soft stack" : "banner warn"} role="status" data-testid="agent-receipt">
    <strong>{!success && (operation(tool)?.[0] ?? "本次操作") + " · "}{title}</strong>
    {receipt.summary && <details><summary>查看原操作</summary>{receipt.summary}</details>}
    {receipt.reason && <span>{receipt.reason}</span>}
    {pending && <div>
      请勿重复提交。重新读取只能核对对话，未看到记录时请到对应页面查看。
      <button class="btn small" disabled={busy} onClick={reread}>核对结果</button>
    </div>}
    {course && <CourseDelivery course={course} profile={profile} onDenied={onDenied} />}
    {warnings?.map(w => <div>提醒　{w}</div>)}
    {status !== "cancelled" && <ResultLink tool={tool} navigate={navigate} />}
  </section>;
}
