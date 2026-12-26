export const emergencyNotice = "若突发胸痛、胸闷等急症，在中国大陆请立即拨打 120，不等保存或同步。安全后再核对记录。";

// 升级前的成人成品可在原告知、文档历史中出现。提示单列，避免改写原件及确认所对应的版本。
export function legacyEmergencyWarning(content:string) {
  return content.includes("胸痛、胸闷坐下休息几分钟仍不缓解")
    ? "以下是旧版原文。遇到急症不要等待症状缓解。" + emergencyNotice : null;
}
