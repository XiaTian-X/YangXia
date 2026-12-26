import { expect, it } from "vitest";
import type { NextSegmentResponse } from "../src/types.ts";
import { openingMatch, undoMatch, type Opening } from "../src/pages/segment-receipt.ts";

const before = { profileId:"one", templateHash:"v", today:"2026-11-29", paused:false, count:6,
  last:{ n:1, week:4, start:"2026-11-23", product:"18-39岁-居家版", type:"标准", phase:"起始", goal:"保持", training:false } };
const entry = { ...before.last, n:2, week:1, start:"2026-11-30", product:"18-39岁-居家版（稳定期）", phase:"稳定" };
const sent = { before, version:4, option:{ entry }, training:false } as Opening;
const current = { ...before, count:7, previousStart:before.last.start, last:entry, today:entry.start };
const read = { current, version:5, undoable:null } as NextSegmentResponse;

it("撤回只认原档案、同版模板、唯一减去新段且回到原周，到了起日或换版也可能不再显示撤回", () => {
  const pending = { before:current, version:5, previous:before.last };
  const result = { ...read, options:[], current:before, version:6 };
  expect(undoMatch(pending, result)).toBe("matched");
  expect(undoMatch(pending, { ...read, options:[] })).toBe("unchanged");
  expect(undoMatch(pending, { ...result, version:7 })).toBe("different");
  expect(undoMatch(pending, { ...result, version:4 })).toBe("invalid");
  expect(undoMatch(pending, { ...result, current:{ ...before, profileId:"two" } })).toBe("invalid");
  for (const change of [{templateHash:"later"}, {count:8}, {last:{...before.last,start:"2026-11-16"}},
    {last:{...before.last,week:3}}, {last:{...before.last,product:"换版"}}, {last:{...before.last,goal:"减脂"}}])
    expect(undoMatch(pending, { ...result, current:{ ...before, ...change } })).toBe("different");
});

it("跨日不能撤回仍核对开段，版本、起日和同名课均不能单独作凭证", () => {
  expect(openingMatch(sent, read)).toBe("matched");
  expect(openingMatch(sent, { ...read, current:before, version:4 })).toBe("unchanged");
  expect(openingMatch(sent, { ...read, version:6 })).toBe("different");
  for (const patch of [{profileId:"two"}, {templateHash:"later"}, {previousStart:"2026-11-16"}, {count:8}])
    expect(openingMatch(sent,{...read,current:{...current,...patch}})).toBe("different");
  for (const patch of [{n:3}, {week:2}, {training:true}, {goal:"增肌"}, {type:"减量"}, {start:"2026-12-01"},
    {phase:"起始"}, {product:before.last.product}])
    expect(openingMatch(sent,{...read,current:{...current,last:{...entry,...patch}}})).toBe("different");
});
