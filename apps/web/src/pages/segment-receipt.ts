import type { NextSegmentOption } from "@yangxia/course-core";
import type { NextSegmentResponse, OpenNextSegmentResponse } from "../types.ts";

export interface Opening {
  before: NonNullable<NextSegmentResponse["current"]>;
  version: number;
  option: NextSegmentOption;
  training: boolean;
}

export type UndoOpening = Pick<Opening, "before" | "version"> & { previous?: Opening["before"]["last"] };

function sameWeek(a: Opening["before"]["last"], b: Opening["before"]["last"]) {
  return a.n === b.n && a.week === b.week && a.start === b.start && a.product === b.product &&
    a.phase === b.phase && a.type === b.type && a.goal === b.goal && a.training === b.training;
}

/** 起日已到或另一个人已发布也会使撤回入口消失，必须核对实际退回的段和周。 */
export function undoMatch(sent: UndoOpening, read: NextSegmentResponse) {
  const { before, previous } = sent;
  const { current, version } = read;
  if (!current?.last || current.profileId !== before.profileId || !version || version < sent.version ||
      !Number.isSafeInteger(version) || !Array.isArray(read.options)) return "invalid";
  if (current.templateHash !== before.templateHash) return "different";
  if (version === sent.version) return current.count === before.count &&
    current.previousStart === before.previousStart && sameWeek(before.last, current.last) ? "unchanged" : "invalid";
  return version === sent.version + 1 && !read.undoable && current.count === before.count - 1 &&
    before.last.week === 1 && current.last.n === before.last.n - 1 && current.last.start === before.previousStart &&
    (!previous || sameWeek(previous, current.last)) ? "matched" : "different";
}

function sameEntry(sent: Opening, row: unknown) {
  const entry = sent.option.entry;
  const actual = row as Record<string, unknown> | null;
  return !!actual && actual.n === entry.n && actual.week === 1 && actual.start === entry.start &&
    actual.product === entry.product && actual.type === entry.type && (actual.phase ?? "起始") === (entry.phase ?? "起始") &&
    actual.training === sent.training && (actual.goal ?? "保持") === (entry.goal ?? "保持");
}

/** POST 的回执只用于核对本次更新的附加信息。能否开始和是否可撤回仍按当前档案判断。 */
export function openingReceipt(sent: Opening, response?: OpenNextSegmentResponse) {
  return response?.ok === true && response.version === sent.version + 1 && response.option?.id === sent.option.id &&
    sameEntry(sent, response.option.entry) && Array.isArray(response.segments) &&
    response.segments.length === sent.before.count + 1 && sameEntry(sent, response.segments.at(-1)) &&
    Array.isArray(response.invalidatedCourses);
}

export function openingMatch(sent: Opening, read: NextSegmentResponse) {
  const { current, version } = read;
  const old = sent.before;
  if (!current || current.profileId !== old.profileId || current.templateHash !== old.templateHash ||
      !current.last || !old.last || old.last.n + 1 !== sent.option.entry.n) return "different";
  if (version === sent.version && current.count === old.count && current.last.n === old.last.n &&
      current.last.start === old.last.start && current.last.product === old.last.product && current.last.week === old.last.week)
    return "unchanged";
  return version === sent.version + 1 && current.count === old.count + 1 &&
    current.previousStart === old.last.start && sameEntry(sent, current.last) ? "matched" : "different";
}
