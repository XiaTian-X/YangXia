// 缺确认的提示条（排课、评估、助手几页共用）：说清楚停在哪，带到"家庭与档案"去看、去确认。
import type { ConsentItem, ProfileSummary, TabId } from "../types.ts";

export const profileNav = "手机网页点「档案」，电脑点「家庭与档案」";

/** 只解释服务端给出的待办。独立未成年档案的持有人是监护人，孩子并没有对应的网页账号。 */
export function teenRiskHint(code: string, item: Pick<ConsentItem, "by" | "canConfirm" | "needInPerson">) {
  if (item.by === "监护人") return "还差监护人。请登记监护人打开网页。" + profileNav +
    "，到「" + code + " 的确认 → 训练安全须知 · 监护人」阅读并确认。";
  const phone = "还差孩子本人。请孩子打开自己的绑定手机「今天 → 去看、确认」。";
  if (!item.canConfirm) return phone + "如未绑定，请登记监护人取码。" + profileNav + "，选「" + code + " → 手机扫码绑定」。";
  return phone + (item.needInPerson
    ? "也可在「训练安全须知 · 孩子本人」点「本人在场，一起看」，由孩子本人阅读并确认。"
    : "也可在下方「训练安全须知 · 孩子本人」亲自阅读并确认。");
}

export function ConsentHint({ profile, onNavigate }: {
  profile: ProfileSummary;
  onNavigate: (tab: TabId) => void;
}) {
  const go = <div><button type="button" class="btn small primary" onClick={() => onNavigate("profiles")}>去"家庭与档案"看</button></div>;
  if (profile.withdrawRequestedAt) {
    return <div class="banner danger" role="status"><strong>本人撤回了同意：已经停课、停助手</strong><span>要接着用，请{profile.age === "a13" ? "监护人和本人都重新看完健康信息、各确认一次" : "本人重新看完健康信息、再确认"}；不用了，到"家庭与档案"删除。</span>{go}</div>;
  }
  if (profile.consentBlocked) {
    return <div class="banner warn" role="status"><strong>还有告知没确认：不出课、不出计划单</strong>
      <span>{profile.age === "a13"
        ? profileNav + "，到「" + profile.code + " 的确认」核对缺项，由相应的监护人或孩子本人阅读并确认。"
        : "请" + (profile.age === "a06" ? "监护人" : "本人") + "阅读并确认缺少的告知。若健康信息确认不齐，先办好这一项再补传记录。"}</span>{go}</div>;
  }
  return null;
}
