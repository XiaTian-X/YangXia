import { expect, it } from "vitest";
import { legacyEmergencyWarning } from "../src/lib/emergency.ts";

it("旧版成人告知前另列立即呼救提示，新版及一般文字不重复提示",()=>{
  const old = "胸痛、胸闷坐下休息几分钟仍不缓解";
  expect(legacyEmergencyWarning("**"+old+"**")).toMatch(/不要等待症状缓解.*立即拨打 120.*不等保存或同步/);
  expect(legacyEmergencyWarning("突发胸痛、胸闷，在中国大陆立即拨打 120。")).toBeNull();
  expect(legacyEmergencyWarning("评估记录保留原文")).toBeNull();
});
