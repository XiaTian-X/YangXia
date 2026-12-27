export const emergencyNotice = "若突发胸痛、胸闷等急症，在中国大陆请立即拨打 120，不等保存或同步。其他地区拨当地急救电话。安全后再核对记录。";

/** 不把周记录里的不适当作当下症状，也不要求先登录才能呼救。 */
export function emergencyFor(age?: string) {
  const phone = "在中国大陆立即拨打 120，其他地区拨当地急救电话。";
  if (age === "a06") return "孩子玩时突发胸痛、喘不上气或晕倒，马上停止活动。" + phone + "先呼救，再联系家长。";
  if (age === "a13") return "若突发胸痛、胸闷或喘不上气，马上停下。" + phone + "同时喊身边的大人，不等家长赶到。";
  if (age === "a65") return "若突发胸痛、胸闷、胸口发紧或喘不上气，马上停下。" + phone +
    "站着先扶稳，确认有稳固座位再坐下。跌倒后不要贸然起身。别等吃糖后再看。意识不清或不能安全吞咽时，不喂食、不喂水。";
  return emergencyNotice;
}

// 只识别已核对的旧句，包括可单独打印的长者贴墙卡。原文和签署依据不替换。
export function legacyEmergencyWarning(content:string) {
  const text = content.replace(/[*\s]/g, "");
  const age = text.includes("胸口疼休息几分钟不缓解") ? "a06" :
    text.includes("胸痛、胸闷休息几分钟不缓解") ? "a13" :
    /胸痛、胸闷[、或]胸口发紧[（，]坐下(?:休息)?几分钟仍?不缓解/.test(text) ? "a65" :
    text.includes("胸痛、胸闷坐下休息几分钟仍不缓解") ? "adult" : undefined;
  if (!age) return null;
  const who = age === "a06" ? "家长和照看者" : age === "a13" ? "青少年和家长" : age === "a65" ? "长者和陪护人" : "成人";
  return who + "请注意，以下是旧版原文，胸痛时等待的说法已失效。遇到急症不要等待症状缓解。" + emergencyFor(age);
}
