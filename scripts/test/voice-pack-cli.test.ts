import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { siteExample } from "../../apps/web/test/voice-pack-files.ts";
import { pretty } from "../voice-io.ts";
import { checkSitePack, voicePackCommand } from "../voice-pack-cli.ts";
import { sourceStatements } from "../voice-pack-cli-schema.ts";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "yx-site-packs-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));
describe("短口令站点候选独立核定", () => {
  it("inspect 只输出未核单，prepare 另存核定件，check 复验且不改原件", () => {
    const { source, approval, dest, sheet } = siteExample(root, "short");
    const raw = join(source, "audio_manifest.json");
    const original = readFileSync(raw);
    expect(JSON.parse(voicePackCommand(["inspect", source]))).toMatchObject({
      sourceKind: null, sourceRef: null, sourceStatement: null, allRolesReviewed: false,
      permittedUse: null, validUntil: null, timbre: "female",
    });
    expect(voicePackCommand(["prepare", source, approval, dest])).toContain("未上传");
    expect(voicePackCommand(["check", dest])).toContain("合成");
    expect(checkSitePack(dest)).toEqual({ sheet, phraseCount: 1 });
    expect(readFileSync(raw)).toEqual(original);
    expect(() => voicePackCommand(["prepare", source, approval, join(source, "new")])).toThrow(/之外/);
    expect(() => voicePackCommand(["publish", dest])).toThrow(/离线/);
  });

  it("录制与合成声明互斥，期限、站点用途、每项摘要及核听确认都不可省略", () => {
    const { source, approval, sheet } = siteExample(root, "short");
    for (const conflicting of [
      { schema: "yangxia.private-short-adoption/1" }, { allowPublish: false }, { sourceRef: "folder/example" },
      { sourceKind: "recorded" }, { sourceStatement: sourceStatements.recorded },
      { permittedUse: "local-review" }, { validUntil: "2001-02-03T00:00:00.000Z" }, { validUntil: undefined },
      { attestationVersion: "legacy" }, { allRolesReviewed: false }, { timbre: "male" }, { supersedes: sheet.contentId },
      ...["contentId", "compatId", "manifestSha256", "pcmSha256", "gzipSha256"].map(key => ({ [key]: "0".repeat(64) })),
    ]) {
      writeFileSync(approval, pretty({ ...sheet, ...conflicting }));
      expect(() => voicePackCommand(["prepare", source, approval, join(root, "bad")])).toThrow();
    }
    writeFileSync(approval, JSON.stringify(sheet).replace("{", '{"schema":"old",'));
    expect(() => voicePackCommand(["prepare", source, approval, join(root, "bad")])).toThrow(/重复键/);
  });

  it("原采用、复听和嵌套目录不能改走站点入口，拒收链接与换包", () => {
    const { source, dest } = siteExample(root, "one");
    const other = siteExample(root, "two", { pitch: 0.21 });
    writeFileSync(join(dest, "audio_pcm.gz"), readFileSync(join(other.dest, "audio_pcm.gz")));
    expect(() => checkSitePack(dest)).toThrow();
    for (const name of ["candidate.json", "adoption.json", "assembly.json", "听辨.html"]) {
      writeFileSync(join(root, name), "{}");
      expect(() => voicePackCommand(["inspect", source])).toThrow(/仅限本机/);
      rmSync(join(root, name));
    }
    symlinkSync(other.source, join(root, "link"));
    expect(() => voicePackCommand(["inspect", join(root, "link")])).toThrow(/链接/);
  });

  it("重排文件时内容与兼容性一致，文件摘要分开核对", () => {
    const { sheet } = siteExample(root, "first");
    const other = siteExample(root, "new-container", { swap: true, extra: { supersedes: "1".repeat(64) } });
    expect(other.sheet.contentId).toBe(sheet.contentId);
    expect(other.sheet.compatId).toBe(sheet.compatId);
    expect(other.sheet.gzipSha256).not.toBe(sheet.gzipSha256);
    expect(other.sheet.manifestSha256).not.toBe(sheet.manifestSha256);
  });
});
