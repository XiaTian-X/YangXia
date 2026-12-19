// 缺确认的提示条（排课、评估、助手几页共用）：说清楚停在哪，带到"家庭与档案"去看、去确认。
import type { ProfileSummary, TabId } from "../types.ts";

export function ConsentHint({ profile, onNavigate }: {
  profile: ProfileSummary;
  onNavigate: (tab: TabId) => void;
}) {
  const go = <div><button type="button" class="btn small primary" onClick={() => onNavigate("profiles")}>去"家庭与档案"看</button></div>;
  if (profile.withdrawRequestedAt) {
    return <div class="banner danger" role="status"><strong>本人撤回了同意：已经停课、停助手</strong><span>要接着用，请{profile.age === "a13" ? "监护人和本人都重新看完健康信息、各确认一次" : "本人重新看完健康信息、再确认"}；不用了，到"家庭与档案"删除。</span>{go}</div>;
  }
  if (profile.consentBlocked) {
    return <div class="banner warn" role="status"><strong>还有告知没确认：不出课、不出计划单</strong><span>请{profile.age === "a06" ? "监护人" : profile.age === "a13" ? "监护人和本人" : "本人"}看完、自己确认（缺健康信息的，助手也先停用）。周复盘、触发评估、练习记录照常。</span>{go}</div>;
  }
  return null;
}
