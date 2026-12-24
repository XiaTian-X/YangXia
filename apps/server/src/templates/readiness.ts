import { isTeenSafetyReady, readinessFor, type TemplateBundle } from "@yangxia/course-core";

/** 旧青少年规则仍可核对历史，但不能用于发课、安排活动或开练。 */
export function trainingReadiness(t: TemplateBundle, product: string) {
  const age = t.manifest.products.find(p => p.name === product)?.age;
  const spec = readinessFor(t, product);
  return !age || (age === "a13" && !isTeenSafetyReady(spec)) ? null : spec;
}
