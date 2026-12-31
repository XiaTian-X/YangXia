import { useEffect, useState } from "preact/hooks";
import type { ProfileSummary, ScheduleCheckResponse, ScheduleResponse } from "../types.ts";
import { apiRequest, formatApiError } from "./api.ts";

interface CheckState {
  key: string;
  result?: ScheduleCheckResponse;
  error?: string;
}

// 日期、档案、版本、成品和发布选项均参与本次检查。等待期间不沿用上次的成功状态。
export function useScheduleCheck(
  profile: ProfileSummary | null,
  data: ScheduleResponse | null,
  selection: { day: string; half: boolean; picks: Record<string, string>; confirmedNoFall: boolean },
  revision: number,
) {
  const [state, setState] = useState<CheckState>();
  const id = profile?.id;
  const body =
    profile?.canManage && data?.profileId === id && data && !profile.withdrawRequestedAt && !profile.adultPending
      ? JSON.stringify({
          expectedVersion: data.version,
          templateHash: data.templateHash,
          date: data.date,
          week: data.currentSegment?.week,
          ...selection,
          day: selection.day || undefined,
        })
      : "";
  const key = JSON.stringify([id, body, profile?.consentBlocked, profile?.version, revision]);
  useEffect(() => {
    if (!body || !id) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
    apiRequest<ScheduleCheckResponse>("/api/profiles/" + id + "/schedule/check", {
      method: "POST",
      grantId: profile?.grantId,
      body: JSON.parse(body),
      signal,
    })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (
          !result ||
          result.profileId !== id ||
          result.version !== data?.version ||
          result.date !== data.date ||
          result.templateHash !== data.templateHash ||
          !Array.isArray(result.items)
        )
          throw Error("档案、日期或成品已变化，请重新读取。");
        setState({ key, result });
      })
      .catch((err) => {
        if (!controller.signal.aborted) setState({ key, error: formatApiError(err) });
      });
    return () => controller.abort();
  }, [key, !!data]);
  return body && state?.key === key ? state : undefined;
}
