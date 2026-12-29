// JSON Schema（contracts/course.schema.json）和 TypeScript 结构校验，对同一批样例要给出同样的判断。
import { validateDayEvent } from "../src/day.ts";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { validateCourse } from "../src/validate.ts";
import { CONTRACTS, courseFixtures, readJson } from "./helpers.ts";

const ajv = new Ajv2020({ allErrors: true, strict: false });
const schema = ajv.compile(readJson(`${CONTRACTS}course.schema.json`) as object);

describe("课程格式：Schema 和 TS 校验一致", () => {
  it("数字优先只用于普通课，旧课无需补字段，新课培训不能关掉领呼", () => {
    const course = readJson<any>(CONTRACTS + "fixtures/courses/speech-digits.json");
    expect(schema(course)).toBe(true);
    expect(validateCourse(course).course).not.toBeNull();
    for (const coaching of [
      { speech: "other" }, { speech: "separate", training: true },
      { speech: "separate", training: true, prefs: { breathLead: 2, breathAfter: "pluck" } },
    ]) {
      const bad = { ...course, coaching };
      expect(schema(bad)).toBe(false);
      expect(validateCourse(bad).course).toBeNull();
    }
  });
  it("交替项必须保留独立模式和起始侧，旧模式和分侧不能混用", () => {
    const course = readJson<any>(CONTRACTS + "fixtures/courses/alternating.json");
    expect(schema(course)).toBe(true);
    expect(validateCourse(course).course).not.toBeNull();
    for (const patch of [{ alternate: undefined }, { alternate: { first: "wrong" } }, { mode: "reps" }, { figure: "dead-bug" }, { exercise: "shoulder-tap" }]) {
      const bad = structuredClone(course);
      Object.assign(bad.blocks[0].items[0], patch);
      expect(schema(bad)).toBe(false);
      expect(validateCourse(bad).course).toBeNull();
    }
  });
  for (const [name, course] of courseFixtures("ok-")) {
    it(`合格样例 ${name}`, () => {
      expect(schema(course), JSON.stringify(schema.errors)).toBe(true);
      expect(validateCourse(course).issues.filter((i) => i.level === "error")).toEqual([]);
    });
  }
  for (const [name, course] of courseFixtures("bad-")) {
    it(`不合格样例 ${name}`, () => {
      expect(schema(course)).toBe(false);
      expect(validateCourse(course).course).toBeNull();
    });
  }
});


describe("当天状态和其他运动分别校验", () => {
  for (const kind of ["day", "activity"]) it(kind + " 样例合格，逐题回答和练习开始时间不能混入", () => {
    const schema = new Ajv2020({ strict: false, formats: { date: true } }).compile(readJson(CONTRACTS + kind + ".schema.json") as object);
    const sample = readJson<Record<string, unknown>>(CONTRACTS + "fixtures/days/ok-" + kind + ".json");
    expect(schema(sample)).toBe(true);
    expect(validateDayEvent(sample)).toEqual([]);
    for (const extra of [{ answers: {} }, { startedAt: "2026-11-02T00:00:00Z" }, { note: "不收备注" }]) {
      const bad = { ...sample, ...extra };
      expect(schema(bad)).toBe(false);
      expect(validateDayEvent(bad).length).toBeGreaterThan(0);
    }
  });
});
