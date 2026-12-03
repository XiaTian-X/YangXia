// 缺确认的提示条（排课、评估、助手几页共用）：说清楚停在哪，带到"家庭与档案"去看、去确认。
import type { ProfileSummary, TabId } from "../types.ts";

export function ConsentHint({ profile, agent, onNavigate }: {
  profile: ProfileSummary;
  /** 助手页：健康信息要重新确认的也提示（助手停用，课照常）。 */
  agent?: boolean;
  onNavigate: (tab: TabId) => void;
}) {
  const go = <div><button type="button" class="btn small primary" onClick={() => onNavigate("profiles")}>去"家庭与档案"看</button></div>;
  if (profile.withdrawRequestedAt) {
    return <div class="banner danger" role="status"><strong>本人撤回了同意：已经停课、停助手</strong><span>要接着用，请{profile.age === "a13" ? "监护人和本人都重新看完健康信息、各确认一次" : "本人重新看完健康信息、再确认"}；不用了，到"家庭与档案"删除。</span>{go}</div>;
  }
  if (profile.consentBlocked) {
    return <div class="banner warn" role="status"><strong>还有告知没确认：不出课、不出计划单</strong><span>请{profile.age === "a06" ? "监护人" : profile.age === "a13" ? "监护人和本人" : "本人"}看完、自己确认（缺健康信息的，助手也先停用）。周复盘、触发评估、练习记录照常。</span>{go}</div>;
  }
  if (agent && profile.consentMissing > 0) {
    return <div class="banner info" role="status"><strong>健康信息要重新确认：这份档案的助手先停用</strong><span>健康信息告知有更新，请核对记录哪些信息、发给谁。单独这项更新不影响训练。</span>{go}</div>;
  }
  return null;
}
