import { expect, it } from "vitest";
import { legacyEmergencyWarning } from "../src/lib/emergency.ts";

it("旧版成人告知前另列立即呼救提示，新版及一般文字不重复提示",()=>{
  const old = "胸痛、胸闷坐下休息几分钟仍不缓解";
  expect(legacyEmergencyWarning("**"+old+"**")).toMatch(/不要等待症状缓解.*立即拨打 120.*不等保存或同步/);
  expect(legacyEmergencyWarning("突发胸痛、胸闷，在中国大陆立即拨打 120。")).toBeNull();
  expect(legacyEmergencyWarning("评估记录保留原文")).toBeNull();
});

it.each([
  ["胸口疼休息几分钟不缓解，或者伴有大汗、喘不上气", "家长"],
  ["胸痛、胸闷休息几分钟不缓解，或伴大汗、喘不上气、晕倒", "大人"],
  ["胸痛、胸闷、胸口发紧（**坐下休息几分钟仍不缓解，或者伴有大汗、气短", "扶稳"],
  ["胸痛、胸闷或胸口发紧，坐下几分钟不缓解或伴大汗气短", "扶稳"],
])("识别旧版和截取的独立页，急救行动在先 %s", (legacy, who) => {
  const note = legacyEmergencyWarning(legacy);
  expect(note).toContain("120");
  expect(note).toContain(who);
  expect(note).toContain("等待的说法已失效");
  expect(note).not.toContain("几分钟");
});

it("非急症的一般休息、恢复等待不触发旧版警告", () => {
  expect(legacyEmergencyWarning("休息几分钟后再看。关节疼不缓解，要就医。")).toBeNull();
});
