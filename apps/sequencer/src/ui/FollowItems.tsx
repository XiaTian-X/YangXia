import type { Course } from "@yangxia/course-core";

/** 「今天」与练后页按各自的课程快照列出原件中的另做安排。 */
export function FollowItems({ course, edited }: { course: Course; edited: boolean }) {
  return <>
    {edited && <p class="issue warning">以下是原课安排。改动后位置或用量可能不再适用，请先对照原课。</p>}
    {course.offlineFollow?.map((f, i) => <p key={i}><strong>{f.name}</strong> · {f.reason}</p>)}
  </>;
}
