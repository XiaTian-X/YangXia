// 每例独立的临时站点和合成测试音。校验发布行为，不核定真实录音或听感。
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sourceStatements } from "../../../scripts/voice-pack-cli-schema.ts";
import { siteExample } from "../test/voice-pack-files.ts";
import { t022Wav } from "../test/t022-fixture.ts";
import { api } from "./api.ts";
import { startLiveTestServer } from "./server.ts";

const base = "/api/admin/voice-packs";
const btn = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const folder = (page: Page) => page.getByLabel("选择站点短口令文件夹");
const status = (page: Page, text: string) => page.getByRole("status").filter({ hasText: text });
type Server = Awaited<ReturnType<typeof startLiveTestServer>>;
let temp: string;
let srv: Server;
test.beforeEach(async () => {
  temp = mkdtempSync(join(tmpdir(), "yx-pack-web-"));
  srv = await startLiveTestServer();
});
test.afterEach(async () => {
  if (srv) await srv.close();
  if (temp) rmSync(temp, { recursive: true, force: true });
});

async function open(page: Page, setup?: () => Promise<void>) {
  await page.goto(srv.baseUrl);
  for (const [name, value] of Object.entries({ password: "ShortVoice2026!", confirmPassword: "ShortVoice2026!", setupCode: srv.setupCode }))
    await page.locator("input[name=" + name + "]").fill(value);
  await btn(page, "创建管理员并进入").click();
  await btn(page, "系统管理").click();
  if (setup) await setup();
  await btn(page, "管理跟练声音").click();
  await btn(page, "短口令").click();
  await expect(btn(page, "检查文件")).toBeVisible();
  const sent: string[] = [];
  page.on("request", r => {
    if (r.method() === "POST" && r.url().includes(base)) sent.push(new URL(r.url()).pathname.slice(base.length));
  });
  return sent;
}

async function preview(page: Page) {
  const consent = page.getByLabel(/我已核实整包人声|我已另行核实全部合成/);
  await expect(consent).not.toBeChecked();
  await expect(btn(page, "核对差异")).toBeDisabled();
  await consent.check();
  await btn(page, "核对差异").click();
}

async function submit(page: Page) {
  await preview(page);
  await btn(page, "授权并发布短口令").click();
  await expect(status(page, "短口令已发布")).toBeVisible();
}

test("个人采用包不上传，丢回执只查一次，重排同内容零新增，撤回后才能删除", async ({ page }) => {
  const sent = await open(page);
  const privatePack = join(temp, "owner");
  mkdirSync(privatePack);
  writeFileSync(join(privatePack, "adoption.json"), '{"schema":"yangxia.private-short-adoption/1"}');
  await folder(page).setInputFiles(privatePack);
  await expect(page.getByRole("alert")).toContainText("仅限本机");
  const valid = siteExample(temp, "valid");
  await folder(page).setInputFiles(valid.dest);
  await expect(page.getByText(/女声.*合成声音.*27 条短词/)).toBeVisible();
  await expect(page.getByText(/这是我本人的录音/)).toHaveCount(0);
  expect(sent).toEqual([]);
  await page.route("**" + base + "/publish", async route => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await route.abort();
  });
  await submit(page);
  expect(sent).toEqual(["/preview", "/publish", "/receipt"]);
  await expect(btn(page, "核对同声")).toHaveCount(0);
  const before = await api(page, base);
  const reordered = siteExample(temp, "reordered", { swap: true });
  await folder(page).setInputFiles(reordered.dest);
  await expect(page.getByText(/28 条人声内容相同/)).toBeVisible();
  await preview(page);
  await expect(status(page, "未新增版本或授权")).toBeVisible();
  expect(await api(page, base)).toEqual(before);
  expect(sent).toEqual(["/preview", "/publish", "/receipt", "/preview"]);
  await btn(page, "调整使用范围").click();
  await page.getByLabel(/重新授权给本人/).check();
  await preview(page);
  await btn(page, "确认更新范围").click();
  await expect(status(page, "已更新使用范围")).toBeVisible();
  expect(sent.filter(p => p === "/publish")).toHaveLength(1);
  await expect(btn(page, "删除短口令版本")).toHaveCount(0);
  for (const action of ["停止新用", "撤回短口令", "删除短口令版本"]) {
    await btn(page, action).click();
    await btn(page, "确认" + action).click();
  }
  await expect(status(page, "已删除此版本")).toBeVisible();
  expect((await api(page, base)).releases).toHaveLength(0);
});

test("只改家庭范围不上传，新版不默认选人，冲突保留本机文件，回滚需明示", async ({ page }) => {
  const sent = await open(page, async () => {
    await api(page, "/api/admin/users", { username: "voiceguest", password: "NewVoice2026!", role: "member" });
  });
  const extra = { permittedUse: "site-family" } as const;
  const first = siteExample(temp, "first", { extra });
  const second = siteExample(temp, "second", { pitch: .31, extra });
  await folder(page).setInputFiles(first.dest);
  await page.getByLabel(/voiceguest/).check();
  await submit(page);
  await btn(page, "设为家庭默认").click();
  await btn(page, "确认设为家庭默认").click();
  await expect(status(page, "已设为家庭默认")).toBeVisible();
  await folder(page).setInputFiles(first.dest);
  await btn(page, "单独调整使用范围").click();
  await page.getByLabel(/重新授权给voiceguest/).check();
  await preview(page);
  await btn(page, "确认更新范围").click();
  await expect(status(page, "已更新使用范围")).toBeVisible();
  expect(sent.filter(p => p === "/publish")).toHaveLength(1);
  await folder(page).setInputFiles(second.dest);
  await expect(page.getByLabel(/voiceguest/)).not.toBeChecked();
  await page.getByLabel(/voiceguest/).check();
  await preview(page);
  await expect(btn(page, "授权并发布短口令")).toBeVisible();
  const old = await api(page, base);
  await api(page, "/api/admin/users", { username: "otherguest", password: "NewVoice2026!", role: "member" });
  await btn(page, "授权并发布短口令").click();
  await expect(page.getByRole("alert")).toContainText("这次修改没有生效");
  expect((await api(page, base)).releases).toEqual(old.releases);
  await btn(page, "重新读取并比较").click();
  await expect(status(page, "已保留本机文件")).toBeVisible();
  await expect(page.getByLabel(/voiceguest/)).not.toBeChecked();
  await page.getByLabel(/voiceguest/).check();
  await submit(page);
  await folder(page).setInputFiles(first.dest);
  await page.getByLabel(/另将第 1 版内容作为新版/).check();
  await expect(page.getByLabel(/voiceguest/)).not.toBeChecked();
  await page.getByLabel(/otherguest/).check();
  await page.getByLabel(/停止旧版新开练/).check();
  await submit(page);
  const { releases } = await api(page, base);
  expect(releases).toHaveLength(3);
  expect(releases).toEqual(expect.arrayContaining([
    expect.objectContaining({ releaseSeq: 1, status: "active", default: true }),
    expect.objectContaining({ releaseSeq: 2, status: "stopped" }),
    expect.objectContaining({ releaseSeq: 3, status: "active", contentId: first.sheet.contentId }),
  ]));
});

test("只有本人录制的两份获准录音可另核同声，取消关联不撤回录音", async ({ page }) => {
  await open(page, async () => {
    const path = "/api/admin/voices";
    const { version } = await api(page, path);
    const { previewId } = await api(page, path + "/preview", { version, scope: "self", targets: [], approved: true });
    const { session } = await api(page, "/api/auth/me");
    const response = await page.request.post(srv.baseUrl + path + "/publish", {
      headers: { "Content-Type": "audio/wav", Origin: srv.baseUrl, "X-YangXia-Session": session.id,
        "X-YangXia-CSRF": "1", "X-YangXia-Preview": previewId }, data: t022Wav(),
    });
    expect(response.ok()).toBe(true);
  });
  await folder(page).setInputFiles(siteExample(temp, "recorded", { extra: {
    sourceKind: "recorded", sourceStatement: sourceStatements.recorded, supersedes: "f".repeat(64),
  } }).dest);
  await page.getByLabel(/核实整包人声/).check();
  await expect(btn(page, "核对差异")).toBeDisabled();
  await page.getByLabel(/前代的实际身份/).check();
  await btn(page, "核对差异").click();
  await btn(page, "授权并发布短口令").click();
  await btn(page, "核对同声").click();
  await btn(page, "核对这份讲解").click();
  await page.getByLabel(/核听依据编号/).fill("fixture-ab");
  await expect(btn(page, "确认关联这两个版本")).toBeDisabled();
  await page.getByLabel(/我已确认两份都是我本人的真实录音/).check();
  await btn(page, "确认关联这两个版本").click();
  await expect(status(page, "已核对这两个版本")).toBeVisible();
  await btn(page, "取消同声关联").click();
  await btn(page, "确认取消关联").click();
  await expect(status(page, "已取消同声关联")).toBeVisible();
  expect((await api(page, base)).releases[0].status).toBe("active");
  expect((await api(page, "/api/admin/voices")).releases[0].status).toBe("active");
});

test("短口令回执和首次查询均丢失时，只能读原提交，不能再发一次", async ({ page }) => {
  const sent = await open(page);
  const { dest } = siteExample(temp, "unconfirmed");
  await folder(page).setInputFiles(dest);
  await preview(page);
  await page.route("**" + base + "/publish", async route => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await route.abort();
  });
  await page.route("**" + base + "/receipt", route => route.abort(), { times: 1 });
  await btn(page, "授权并发布短口令").click();
  await expect(page.getByRole("alert")).toContainText("结果待核对");
  await expect(btn(page, "授权并发布短口令")).toHaveCount(0);
  await expect(btn(page, "调整使用范围")).toHaveCount(0);
  await btn(page, "查询原回执").click();
  await expect(status(page, "短口令已发布")).toBeVisible();
  expect(sent).toEqual(["/preview", "/publish", "/receipt", "/receipt"]);
  expect((await api(page, base)).releases).toHaveLength(1);
});

test("核听件、个人用途、来源不符、只改摘要的目录全部在本机拦下", async ({ page }) => {
  const sent = await open(page);
  const { dest, sheet } = siteExample(temp, "isolated");
  writeFileSync(join(dest, "candidate.json"), '{"allowPublish":false}');
  await folder(page).setInputFiles(dest);
  await expect(page.getByRole("alert")).toContainText("仅限本机");
  rmSync(join(dest, "candidate.json"));
  for (const [wrong, message] of [
    [{ permittedUse: "owner-devices" }, "来源声明"],
    [{ sourceStatement: sourceStatements.recorded }, "来源声明"],
    [{ contentId: "f".repeat(64) }, "不一致"],
  ] as const) {
    writeFileSync(join(dest, "site.json"), JSON.stringify({ ...sheet, ...wrong }, null, 2) + "\n");
    await folder(page).setInputFiles(dest);
    await expect(page.getByRole("alert")).toContainText(message);
    await expect(btn(page, "核对差异")).toHaveCount(0);
  }
  expect(sent).toEqual([]);
});

test("原回执到期后可退出查询并核对最新目录，断网时保留核对入口，不能自动重发", async ({ page }) => {
  const sent = await open(page);
  await folder(page).setInputFiles(siteExample(temp, "lost-receipt").dest);
  await preview(page);
  await page.route("**" + base + "/publish", async route => {
    const result = await route.fetch();
    expect(result.ok()).toBe(true);
    srv.setNow(new Date("2026-11-02T03:11:00Z"));
    await route.abort();
  });
  await btn(page, "授权并发布短口令").click();
  await expect(page.getByRole("alert")).toContainText("结果待核对");
  await expect(page.getByText(/10 分钟内可查/)).toBeVisible();
  await btn(page, "查询原回执").click();
  await expect(page.getByRole("alert")).toContainText("结果待核对");
  const exit = btn(page, "结束查询并核对目录");
  await page.route("**" + base, route => route.abort(), { times: 1 });
  await exit.click();
  await expect(exit).toBeEnabled();
  await expect(btn(page, "确认更新范围")).toHaveCount(0);
  await exit.click();
  await expect(page.getByRole("alert")).toContainText("本次提交仍未核实");
  await expect(page.getByRole("alert")).toContainText("当前目录中有相同内容和对象");
  await expect(btn(page, "查询原回执")).toHaveCount(0);
  await expect(btn(page, "调整使用范围")).toBeEnabled();
  expect(sent).toEqual(["/preview", "/publish", "/receipt", "/receipt"]);
  expect((await api(page, base)).releases).toHaveLength(1);
});

test("家庭默认的同名同版短包可按系列与手机核对，切换前列明原推荐", async ({ page }) => {
  await open(page, async () => {
    await api(page, "/api/admin/users", { username: "voiceguest", password: "NewVoice2026!", role: "member" });
  });
  for (const name of ["family-one", "family-two"]) {
    await folder(page).setInputFiles(siteExample(temp, name, {
      pitch: name === "family-one" ? .12 : .25, extra: { permittedUse: "site-family", sourceRef: name },
    }).dest);
    await page.getByLabel(/voiceguest/).check();
    await submit(page);
  }
  const catalog = await api(page, base);
  const series = (name: string) => catalog.releases.find((r: { sourceRef: string }) => r.sourceRef === name);
  const first = series("family-one");
  const second = series("family-two");
  for (const r of [first, second]) {
    const card = page.locator("#pack-" + r.id);
    await expect(card).toContainText("第 1 版");
    await expect(card).toContainText("系列 " + r.seriesId.slice(0, 8));
    await expect(card).toContainText("修订 " + r.revision.slice(0, 10));
  }
  await page.locator("#pack-" + first.id).getByRole("button", { name: "设为家庭默认" }).click();
  await btn(page, "确认设为家庭默认").click();
  await expect(status(page, "已设为家庭默认")).toContainText("系列 " + first.seriesId.slice(0, 8));
  await btn(page, "设为家庭默认").click();
  await expect(page.getByText(/原家庭默认/)).toContainText("系列 " + first.seriesId.slice(0, 8));
  await btn(page, "确认设为家庭默认").click();
  await expect(status(page, "已设为家庭默认")).toContainText("系列 " + second.seriesId.slice(0, 8));
});

async function blockReview(page: Page, reason = "发音有误") {
  await page.getByRole("radio", { name: reason }).check();
  await page.getByLabel(/核实依据编号/).fill("check.short-1");
  await page.getByLabel(/我已核实依据和影响范围/).check();
  await btn(page, "核对停用决定").click();
  await expect(btn(page, "确认永久停用")).toBeVisible();
}

test("撤回单版不影响其他版本，内容停用需另核依据和范围，丢回执只查一次原目标", async ({ page }) => {
  const sent = await open(page, async () => {
    await api(page, "/api/admin/users", { username: "voiceguest", password: "NewVoice2026!", role: "member" });
  });
  const original = siteExample(temp, "private-first");
  const another = siteExample(temp, "another-reference", { extra: { sourceRef: "second" } });
  for (const pack of [original, another]) {
    await folder(page).setInputFiles(pack.dest);
    await submit(page);
  }
  const family = siteExample(temp, "same-family", { extra: { permittedUse: "site-family" } });
  await folder(page).setInputFiles(family.dest);
  await page.getByLabel(/voiceguest/).check();
  await submit(page);
  const { releases } = await api(page, base);
  const first = releases.find((r: { scope: string; sourceRef: string }) => r.scope === "self" && r.sourceRef === "fixture-1");
  const card = page.locator("#pack-" + first.id);
  await card.getByRole("button", { name: "撤回短口令" }).click();
  await expect(card).toContainText("仅撤回这一版");
  await btn(page, "确认撤回短口令").click();
  await expect(card).toContainText("已撤回");
  await expect(btn(page, "调整使用范围")).toHaveCount(2);
  expect(sent).not.toContain("/block");

  await card.getByRole("button", { name: "核对相同内容" }).click();
  await expect(page.getByText(/当前目录可见 2 个相同内容版本/)).toBeVisible();
  await expect(page.getByText(/这版已单独撤回/)).toBeVisible();
  await expect(page.getByText(/无法远程删除安装包/)).toBeVisible();
  await expect(page.getByText(/包括内置口令/)).toBeVisible();
  await expect(btn(page, "核对停用决定")).toBeDisabled();
  await page.getByRole("radio", { name: "授权失效" }).check();
  await page.getByLabel(/核实依据编号/).fill("/bad");
  await expect(page.getByLabel(/我已核实依据和影响范围/)).toBeDisabled();
  await blockReview(page);
  await btn(page, "返回修改").click();
  const approved = page.getByLabel(/我已核实依据和影响范围/);
  await expect(approved).not.toBeChecked();
  await approved.check();
  await page.getByRole("radio", { name: "授权失效" }).check();
  await expect(approved).not.toBeChecked();
  await blockReview(page, "授权失效");
  expect(sent).not.toContain("/block");

  await page.route("**" + base + "/block", async route => {
    expect(route.request().postDataJSON()).toMatchObject({ id: first.id, approved: true, reason: "rights", evidence: "check.short-1" });
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await page.route("**" + base, req => req.abort(), { times: 1 });
    await route.abort();
  });
  await btn(page, "确认永久停用").click();
  await expect(page.getByRole("alert")).toContainText("未能读取最新目录");
  await expect(btn(page, "确认永久停用")).toHaveCount(0);
  await btn(page, "只查停用结果").click();
  await expect(status(page, "相同内容已停用")).toBeVisible();
  expect(sent.filter(x => x === "/block")).toHaveLength(1);
  const after = await api(page, base);
  expect(after.blockedIds).toEqual([first.id]);
  expect(after.releases.filter((r: { blocked: boolean }) => r.blocked)).toHaveLength(2);
  expect(after.releases).toContainEqual(expect.objectContaining({ scope: "family", blocked: false, status: "active" }));
  await expect(card).toContainText("删除版本也不会恢复");
  await expect(card.getByRole("button", { name: "核对相同内容" })).toHaveCount(0);
  const previous = [...sent];
  await folder(page).setInputFiles(another.dest);
  await expect(page.getByRole("alert")).toContainText("已在本范围永久停用");
  await expect(btn(page, "核对差异")).toHaveCount(0);
  expect(sent).toEqual(previous);
});

test("家庭内容停用先说明跨管理员影响，目录变化后清空旧确认，旧站点不显示入口", async ({ page }) => {
  const sent = await open(page, async () => {
    await api(page, "/api/admin/users", { username: "voiceguest", password: "NewVoice2026!", role: "member" });
  });
  await folder(page).setInputFiles(siteExample(temp, "family-content", { extra: { permittedUse: "site-family" } }).dest);
  await page.getByLabel(/voiceguest/).check();
  await submit(page);
  await btn(page, "核对相同内容").click();
  await expect(page.getByText(/包括其他管理员发布的版本/)).toBeVisible();
  await expect(page.getByText(/只想撤回这一个版本/)).toBeVisible();
  await blockReview(page);
  const fresh = await api(page, base);
  await api(page, base + "/change", { version: fresh.version, id: fresh.releases[0].id, action: "stop" });
  await btn(page, "确认永久停用").click();
  await expect(page.getByRole("alert")).toContainText("请返回目录重新核对");
  await expect(btn(page, "确认永久停用")).toHaveCount(0);
  await btn(page, "返回并刷新目录").click();
  await expect(page.getByText("已停止新用", { exact: true })).toBeVisible();
  await btn(page, "核对相同内容").click();
  await expect(page.getByLabel(/核实依据编号/)).toHaveValue("");
  await expect(btn(page, "核对停用决定")).toBeDisabled();
  await btn(page, "返回短口令").click();
  expect(sent.filter(x => x === "/block")).toHaveLength(1);
  await page.route("**" + base, async route => {
    const response = await route.fetch();
    const old = await response.json();
    delete old.releases[0].canBlock;
    await route.fulfill({ json: old });
  });
  await btn(page, "刷新短口令").click();
  await expect(btn(page, "核对相同内容")).toHaveCount(0);
  await expect(btn(page, "撤回短口令")).toBeEnabled();
});

test("其他管理员只看家庭范围，不能凭目标消失宣称停用，须按原编号读回", async ({ page }) => {
  const password = "FixtureAdmin2027!";
  const sent = await open(page, async () => {
    await api(page, "/api/admin/users", { username: "another", password, role: "admin" });
    await api(page, "/api/admin/users", { username: "voiceguest", password, role: "member" });
  });
  await folder(page).setInputFiles(siteExample(temp, "hidden-self").dest);
  await submit(page);
  await folder(page).setInputFiles(siteExample(temp, "visible-family", { extra: { permittedUse: "site-family" } }).dest);
  await page.getByLabel(/voiceguest/).check();
  await submit(page);
  await api(page, "/api/auth/login", { username: "another", password, kind: "web" });
  await page.reload();
  await btn(page, "系统管理").click();
  await btn(page, "管理跟练声音").click();
  await btn(page, "短口令").click();
  const state = await api(page, base);
  expect(state.releases).toHaveLength(1);
  const [target] = state.releases;
  expect(target).toMatchObject({ mine: false, scope: "family", blockCount: 1, targets: [] });
  await expect(btn(page, "调整使用范围")).toHaveCount(0);
  await btn(page, "核对相同内容").click();
  await expect(page.getByText(/当前目录可见 1 个相同内容版本/)).toBeVisible();
  await blockReview(page);
  await page.route("**" + base + "/block", async route => {
    expect((await route.fetch()).ok()).toBe(true);
    await page.route("**" + base, async get => {
      const fresh = await (await get.fetch()).json();
      expect(fresh.releases).toEqual([]);
      expect(fresh.blockedIds).toEqual([target.id]);
      await get.fulfill({ json: { ...fresh, blockedIds: ["unrelated"] } });
    }, { times: 1 });
    await route.abort();
  });
  await btn(page, "确认永久停用").click();
  await expect(page.getByRole("alert")).toContainText("还不能确认");
  await btn(page, "只查停用结果").click();
  await expect(status(page, "相同内容已停用")).toBeVisible();
  expect(sent.filter(x => x === "/block")).toHaveLength(1);
});
