import { describe, expect, it } from "vitest";
import { coursePreview, previewVersion } from "../src/figure/guide.ts";
import { previewCourses } from "./fixtures/preview-course.ts";

const version = "v2026.12.13";

describe("练前示意只读同版实收原件", () => {
  it("旧包、重名标记、无来源或无导出日期均不提供预览版本", () => {
    const marker = `format=yangxia.package/1;motions=${version};motionsHash=${"a".repeat(64)};source=${"b".repeat(64)}`;
    const root = (...contents: string[]) => ({ querySelectorAll: () => contents.map(content => ({ content })) }) as unknown as ParentNode;
    const date = "2026-11-24";
    expect(previewVersion(root(marker), date, marker)).toBe(version);
    expect(previewVersion(root(marker), null, marker)).toBeNull();
    expect(previewVersion(root(), date, marker)).toBeNull();
    expect(previewVersion(root(marker, marker), date, marker)).toBeNull();
    for (const old of [marker.replace("bbbb", "cccc"), marker.replace("aaaa", "dddd"), marker.replace(version, "v0")]) {
      expect(previewVersion(root(old), date, marker)).toBeNull();
    }
    const noSource = marker.replace(/source=.*/, "source=none");
    expect(previewVersion(root(noSource), date, noSource)).toBeNull();
  });

  it("旧版、非课程包、缺随课项目或改动的课不能借用原图", () => {
    const [c] = previewCourses("A");
    const before = JSON.stringify(c);
    expect(coursePreview(c, version)).toBe("dead-bug");
    expect(JSON.stringify(c)).toBe(before);
    expect(coursePreview(c, null)).toBeUndefined();
    expect(coursePreview(c, "v0")).toBeUndefined();
    expect(coursePreview({ ...c, offlineFollow: undefined }, version)).toBeUndefined();
    expect(coursePreview({ ...c, age: "a13" }, version)).toBeUndefined();
    expect(coursePreview({ ...c, edited: true }, version)).toBeUndefined();
    for (const change of [{ offlineId: undefined }, { offlineId: "x" }, { product: "18-39岁-纯徒手版" },
      { phase: "稳定" }, { segment: 2 }, { day: "B" }, { week: 3 }, { variant: "short" }, { plan: undefined }]) {
      expect(coursePreview({ ...c, source: { ...c.source, ...change } }, version)).toBeUndefined();
    }
  });

  it("保留教学的前半课没有死虫式，后半课还须核对实际首侧、要领、原文和重复项", () => {
    const parts = previewCourses("A", { training: true });
    expect(parts.map(c => coursePreview(c, version))).toEqual([undefined, "dead-bug"]);
    const c = parts[1];
    expect(coursePreview({ ...c, id: parts[0].id }, version)).toBeUndefined();
    const items = c.blocks[0].items;
    const bug = items.find(i => i.exercise === "dead-bug")!;
    items.push(bug);
    expect(coursePreview(c, version)).toBeUndefined();
    items.pop();
    items.reverse();
    expect(coursePreview(c, version)).toBeUndefined();
    items.reverse();
    bug.alternate!.first = "leftLeg";
    expect(coursePreview(c, version)).toBeUndefined();
    bug.alternate!.first = "rightLeg";
    bug.quote = ["其他做法"];
    expect(coursePreview(c, version)).toBeUndefined();
  });

  it("肩点只核实收第二级宽脚手动卡，不能换位或把并脚改名", () => {
    const [c] = previewCourses("B");
    expect(coursePreview(c, version)).toBe("shoulder-tap");
    expect(coursePreview(previewCourses("B", { level: 1 })[0], version)).toBeUndefined();
    const m = c.coaching!.manualAlternate!;
    m.at--;
    expect(coursePreview(c, version)).toBeUndefined();
    m.at++;
    m.cues.how = "双脚并拢";
    expect(coursePreview(c, version)).toBeUndefined();
    delete c.coaching!.manualAlternate;
    expect(coursePreview(c, version)).toBeUndefined();
  });

  it("YTW 只认本部分原另做说明，整量和半量不互借，跳过、位置不符、重名都无图", () => {
    for (const day of ["C", "B+C"] as const) for (const half of [true, false]) {
      const [c] = previewCourses(day, { half });
      expect(coursePreview(c, version)).toBe("ytw");
      const ytw = c.offlineFollow!.find(f => f.name === "俯卧 YTW")!;
      const other = previewCourses(day, { half: !half })[0].offlineFollow!.find(f => f.name === ytw.name)!;
      const moved = { ...ytw, at: 0, reason: ytw.reason.replace(/^.*? · /, "播放开始前 · ") };
      for (const rows of [[], [ytw, ytw], [{ ...ytw, at: 0 }], [{ ...ytw, reason: "跳过" }], [moved], [other]]) {
        expect(coursePreview({ ...c, offlineFollow: rows }, version)).toBeUndefined();
      }
    }
  });
});
