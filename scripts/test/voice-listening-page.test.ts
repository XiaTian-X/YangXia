import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { listeningPage, type ListeningInput } from "../voice-listening-page.ts";

function sample() {
  // 只测页面，不读取素材。静音短 WAV 足以触发真实的播放、暂停和完整结束事件。
  const buf = Buffer.alloc(44 + 22050);
  buf.write("RIFF"); buf.writeUInt32LE(buf.length - 8, 4); buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(22050, 24); buf.writeUInt32LE(44100, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(buf.length - 44, 40);
  return buf.toString("base64");
}
function fixture(): ListeningInput {
  const wav = sample();
  function unit(id: string, group: string, text: string, keys: string[]) {
    return {id, group, label: group + " " + text, text, keys, hash: "hash-" + id, wav, required: true};
  }
  return {
    timbre: "male", lock: "review-1",
    sources: [{id: "tok:吸", origin: "沿用旧件", role: "A", anchor: "B", sha256: "fixture"}],
    warnings: ["不要把文件名当读音"],
    units: [
      unit("item-1", "词元", "吸", ["tok:吸"]), unit("item-2", "词元", "呼", ["tok:呼"]),
      unit("item-28", "整句", "11", ["phrase:11"]), unit("splice-28", "拼读", "11", ["tok:10_short", "tok:1"]),
      unit("sequence", "连听", "11", ["phrase:11"]), unit("context-1", "原拍", "十一", ["phrase:11"]),
    ],
  };
}

describe("短口令本机复听页", () => {
  it("只接受可唯一定位的版本与条目", () => {
    const src = fixture();
    expect(() => listeningPage({...src, lock: ""})).toThrow();
    expect(() => listeningPage({...src, units: []})).toThrow();
    expect(() => listeningPage({...src, units: src.units.concat(src.units[0])})).toThrow();
  });
  it("清单文字不能插入标签，内容安全策略覆盖实际页面脚本和样式", () => {
    const src = fixture();
    src.warnings.push("</script><img src=bad />");
    const html = listeningPage(src);
    expect(html).toBe(listeningPage(src));
    expect(html).not.toContain("<img");
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/unsafe-(inline|eval)/);
    for (const tag of ["style", "script"]) {
      const blocks = [...html.matchAll(new RegExp("<" + tag + ">([^]*?)</" + tag + ">", "g"))];
      expect(blocks).toHaveLength(1);
      const hash = createHash("sha256").update(blocks[0][1]).digest("base64");
      expect(html).toContain(tag + "-src 'sha256-" + hash + "'");
    }
  });

  // 安装过项目的 Playwright Chromium 后启动专检，普通单测不下载浏览器。
  it.runIf(process.env.YANGXIA_LISTENING_BROWSER === "1")("离线盲听、标疑、断点、跨版及反馈导出", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch({headless: true});
    const dir = mkdtempSync(join(tmpdir(), "listen-"));
    try {
      const src = fixture();
      const file = join(dir, "听辨.html");
      const context = await browser.newContext({viewport: {width: 360, height: 800}});
      const page = await context.newPage();
      page.setDefaultTimeout(4_000);
      const errors: string[] = [];
      page.on("pageerror", e => errors.push(e.message));
      page.on("request", req => { if (/^https?:/.test(req.url())) errors.push(req.url()); });
      page.on("dialog", dialog => dialog.accept());
      const open = async () => {
        writeFileSync(file, listeningPage(src));
        await page.goto(pathToFileURL(file).href);
        await page.waitForSelector("#app:not([hidden])");
      };
      await open();
      expect(await page.locator("#label").innerText()).not.toContain("吸");
      expect(await page.locator("#app").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.click("#single");
      await page.click("#single");
      expect(await page.isDisabled("#heard")).toBe(true);
      expect(await page.isDisabled("#batch")).toBe(true);
      await page.click("#play");
      await page.waitForSelector("#batch:enabled");
      expect(await page.locator("#count").innerText()).toContain("0 / 6");
      expect(await page.locator("#label").innerText()).toContain("呼");
      expect(await page.locator("#play").innerText()).toContain("重听本组");
      await page.click("#redo");
      await page.click("#queue button:first-child");
      expect(await page.locator("#source").innerText()).toContain("沿用旧件 · A · 任务基准 B");
      await page.click("#batch");
      expect(await page.locator("#count").innerText()).toContain("1 / 6");
      await page.reload();
      expect(await page.locator("#flags").innerText()).toContain("1");
      await page.click("#compare");
      await page.waitForSelector("#heard:enabled");
      expect(await page.isHidden("#splice")).toBe(true);
      await page.click("#compare");
      await page.click("#splice");
      const [download] = await Promise.all([page.waitForEvent("download"), page.click("#export")]);
      expect(download.suggestedFilename()).toBe("male-listening.json");
      expect(JSON.parse(readFileSync(await download.path(), "utf8"))).toEqual({
        schema: "yangxia.listening/1", lock: src.lock, timbre: src.timbre,
        decisions: [{id: "item-1", hash: "hash-item-1", decision: "heard"},
          {id: "item-2", hash: "hash-item-2", decision: "redo"},
          {id: "item-28", hash: "hash-item-28", decision: "splice"}],
      });
      await page.click("#undo");
      expect(await page.isDisabled("#heard")).toBe(true);
      src.lock = "review-2";
      src.carried = ["item-1", "context-1", "sequence", "other"];
      await open();
      expect(await page.locator("#count").innerText()).toContain("1 / 6");
      expect(await page.isVisible("#carried")).toBe(true);
      await page.click("#queue button:first-child");
      await page.click("#undo");
      await page.reload();
      expect(await page.locator("#count").innerText()).toContain("0 / 6");
      src.timbre = "female";
      delete src.carried;
      await open();
      expect(await page.locator("#title").innerText()).toContain("女声");
      expect(await page.locator("#count").innerText()).toContain("0 / 6");
      // 未听清或未成功播放的条目不能交回已确认，新窗口改动使过期页停止导出。
      await page.click("#single");
      await page.click("#later");
      expect(await page.isDisabled("#batch")).toBe(true);
      const [pending] = await Promise.all([page.waitForEvent("download"), page.click("#export")]);
      expect(pending.suggestedFilename()).toBe("female-listening.json");
      expect(JSON.parse(readFileSync(await pending.path(), "utf8")).decisions).toEqual([]);
      src.units[1].wav = "AAAA";
      src.lock = "bad-audio";
      await open();
      await page.click("#queue button:nth-child(2)");
      await page.click("#single");
      await page.waitForSelector("#message:has-text('未能完整播放')");
      expect(await page.isDisabled("#heard")).toBe(true);
      const other = await context.newPage();
      await other.goto(pathToFileURL(file).href);
      await other.click("#queue button:first-child");
      await page.waitForSelector("#export:disabled");
      expect(await page.isVisible("#storage")).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
      rmSync(dir, {recursive: true, force: true});
    }
  }, 30_000);
});
