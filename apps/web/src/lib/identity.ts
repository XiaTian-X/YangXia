import type { ProfileSummary } from "../types.ts";

export const minor = (p: ProfileSummary) => !p.adultPending && (p.age === "a06" || p.age === "a13");
export const controlsIdentity = (p: ProfileSummary, userId: string) =>
  p.canManage && (!minor(p) || p.ownerUserId === userId);

export function relationship(p: ProfileSummary, userId: string) {
  if (p.identityState !== "active") return { review: "待核对", history: "历史只读", relink: "待核对关联" }[p.identityState];
  if (minor(p) && p.ownerUserId === userId) return "登记监护人";
  if ((!p.isManaged && p.ownerUserId === userId) || p.memberUserId === userId) return p.canManage ? (p.isManaged ? "本人 · 同时管理" : "本人") : "本人 · 跟练";
  return "家庭代管";
}

export const suspendedHint = (p: ProfileSummary) => ({
  active: "",
  review: "本人有重复档案，已暂停。请联系部署者，按维护说明停服，与持有人和本人当面核对旧设备、记录和限制。无法确认时继续暂停。",
  history: "这是保留的历史档案，只供查阅和撤回。请在已核对的当前档案中继续。",
  relink: "原账号关系需要核对，已暂停。请由有权的管理者核对并重新关联或解除。未成年人须由登记监护人办理。",
})[p.identityState];

// 只改模型渠道时原范围内的训练仍可使用。旧服务没有细分字段时按可用的告知状态保守处理。
export const healthPaused = (p: ProfileSummary | null) =>
  !!p && (!!p.withdrawRequestedAt || (p.healthBlocked ?? p.consentBlocked));
