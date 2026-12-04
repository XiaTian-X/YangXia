// 存储按人逐项列年龄段。显示时合计，保存时不能把同龄多人去重。
export const ages = [
  ["a06", "6–12 岁"], ["a13", "13–17 岁"], ["a18", "18–39 岁"], ["a40", "40–64 岁"], ["a65", "65 岁以上"],
] as const;

export function countsOf(members: string[] = []): Record<string, string> {
  return Object.fromEntries(ages.map(([age]) => [age, String(members.filter(x => x === age).length)]));
}

export function householdFrom(counts: Record<string, string>, ownAge: string) {
  const members: string[] = [];
  for (const [age] of ages) {
    if (!/^\d+$/.test(counts[age]) || Number(counts[age]) > 20) return { error: "每项请填 0 到 20 的整数。" };
    members.push(...Array<string>(Number(counts[age])).fill(age));
  }
  if (!members.includes(ownAge)) return { error: "请把本人也算进去，本人所在年龄段至少 1 人。" };
  if (members.length > 20) return { error: "当前每份档案最多记录 20 人。" };
  return { members };
}

export function householdLabel(members: string[]) {
  const counts = countsOf(members);
  return ages.filter(([age]) => Number(counts[age])).map(([age, label]) => label + " " + counts[age] + " 人").join("、");
}
