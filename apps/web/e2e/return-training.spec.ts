// 仅用一次性合成档和真实网页。日期由测试服务设置，不改变系统或浏览器日期。
import { expect, test, type Page } from "@playwright/test";
import { addDays, ASSESS_FORMAT, buildAssessmentRecord, DAY_FORMAT } from "@yangxia/course-core";
import type { CalendarEntry, ReviewFormResponse, ScheduleResponse } from "../src/types.ts";
import { api } from "./api.ts";
import { createByApi } from "./wizard.ts";
import { startLiveTestServer } from "./server.ts";

const start = "2026-11-02", today = "2026-12-07", password = "AdminPass123!";
const button = (p: Page,name: string) => p.getByRole("button",{name,exact:true});
const panel = (p: Page) => p.getByRole("region",{name:"恢复训练核对"});
const first = (p: Page) => button(p,"改为半量并只发布 12 月 7 日");
const old = {date:start,kind:"formal" as const,day:"A",start:"16:00",end:"18:00"};
const rows = [0,1,3,5].map((offset,i) => ({...old,date:addDays(today,offset),day:"ABCD"[i]}));

type Server = Awaited<ReturnType<typeof startLiveTestServer>>;
async function setup(page:Page,srv:Server, date=today, managed=true, product="18-39岁-居家版") {
  await page.goto(srv.baseUrl);
  await page.locator('input[name="setupCode"]').fill(srv.setupCode);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('input[name="confirmPassword"]').fill(password);
  await button(page,"创建管理员并进入").click();
  await expect(page.getByRole("heading",{name:"尚未建立或选择档案"})).toBeVisible();
  const older = product.startsWith("40"), bw = product.includes("徒手");
  const answers = { stage:older ? "40–64 岁" : "18–39 岁", venue:bw ? "bw" : "home", product };
  const { form } = await api(page,"/api/intake/form",answers);
  const screening = Object.fromEntries(form.screening.items.map((s:string) => [s,"否"]));
  const {id} = await createByApi(page,api,"/api/profiles/from-intake",{
    isManaged:false,
    input:{answers:{...answers,screening,conditions:{高血压:false}},startDate:start,timezone:"Asia/Shanghai",
      wake:"07:00",code:"恢复甲",birth:older ? "1978-01" : "1995-05",body:"不记",choices:[bw ? "no-row-support" : "table-row"]},
    initialAssessment:{schema:ASSESS_FORMAT,date:start,kind:"入门",base:0,...(older && {prereqs:{checkup:true,bpOk:true}}),
      tests:[{id:"pushup-test",level:2,value:8},...(bw ? [{id:"wallsit-test",value:20}] : [])]},
  });
  const path = "/api/profiles/" + id;
  const read = () => api<ScheduleResponse>(page,path+"/schedule");
  const original = () => api<ReviewFormResponse>(page,path+"/reviews/form",{startDate:start});
  const update = async (action:string, entries:CalendarEntry[]) => {
    const s = await read();
    return api(page,path+"/calendar",{action,expectedVersion:s.version,templateHash:s.templateHash,date:s.date,pilotRevision:1,entries});
  };
  if (managed) await update("publish",[old]);
  else await api(page,path+"/courses/publish",{week:1,day:"A"});
  srv.setNow(new Date(date+"T03:00:00Z"));
  await api(page,"/api/auth/login",{username:"admin",password,kind:"web"});
  return { id, path, read, original, update };
}

async function fill(page:Page,n=0) {
  await button(page,"恢复训练").click();
  await expect(panel(page).getByRole("group",{name:"这一周实际练了几次"}).locator('[aria-pressed="true"]')).toHaveCount(0);
  await expect(button(page,"查看恢复安排")).toBeDisabled();
  if (n) {
    await button(page,"练过").click();
    await panel(page).getByLabel("正式训练次数").selectOption(String(n));
  } else await button(page,"没练").click();
  await panel(page).getByRole("button",{name:"没有",exact:true}).click();
  await panel(page).getByLabel("散步达标天数").selectOption("3");
  await panel(page).getByLabel("冥想达标天数").selectOption("2");
}

async function preview(page:Page,gap=true) {
  await button(page,"没有遗漏").click();
  if (gap) {
    await expect(button(page,"查看恢复安排")).toBeDisabled();
    await button(page,"没有变化").click();
  } else await expect(button(page,"没有变化")).toHaveCount(0);
  await button(page,"查看恢复安排").click();
  await expect(button(page,"保存并从今天重练")).toBeVisible();
}

async function recover(page:Page) {
  await fill(page);
  await preview(page);
  await button(page,"保存并从今天重练").click();
  await expect(panel(page)).toContainText("已从 2026-12-07 恢复");
}

for (const lost of [false,true]) test("35 天未暂停，四天意向直接接续并仅发布今天半量" + (lost ? "，丢回执只重读" : ""), async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const { path, read, original } = await setup(page,srv);
    if (lost) await page.setViewportSize({width:352,height:800});
    await page.reload();
    const cal = page.getByRole("region",{name:"按日期安排课程"});
    await expect(panel(page)).toContainText("上次训练周已结束");
    await cal.getByLabel("正式课统一开始时间").fill("16:00");
    await cal.getByLabel("正式课统一结束时间").fill("18:00");
    await button(page,"按建议安排").click();
    await expect(button(page,"发布本周安排")).toBeDisabled();
    await expect(cal).not.toContainText("改为按日发布");
    await button(page,"保存本周草稿").click();
    await button(page,"确认保存草稿").click();
    await expect(page.getByText("已保存草稿，未发布到手机。")).toBeVisible();
    const drafts = (await read()).calendar!.drafts;
    expect(drafts).toMatchObject(rows);
    const writes:string[] = [];
    page.on("request", req => {
      if (req.method() === "POST" && ["/calendar","/return-training","/assessments","/reviews"].some(s => req.url().endsWith(path+s)) &&
          !req.postDataJSON().preview) writes.push(new URL(req.url()).pathname.slice(path.length));
    });
    await fill(page);
    await preview(page);
    expect((await original()).saved).toBeNull();
    await expect(panel(page)).toContainText("中断触发评估");
    await expect(panel(page)).toContainText("第 2 遍");
    if (lost) {
      await page.route("**/return-training",async route => {
        const res = await route.fetch(); expect(res.ok()).toBe(true); await route.abort();
      },{times:1});
      await page.route("**/return-training/receipt",route=>route.abort(),{times:1});
    }
    await button(page,"保存并从今天重练").click();
    if (lost) {
      await expect(button(page,"保存并从今天重练")).toHaveCount(0);
      await button(page,"联网核对保存结果").click();
    }
    await expect(panel(page)).toContainText("已从 2026-12-07 恢复");
    await expect(page.getByText("已保存草稿，未发布到手机。")).toHaveCount(0);
    await expect(page.getByText("暂不能发布课程",{exact:true})).toHaveCount(0);
    await expect(page.getByText(/确认可以排课后，仍需手动发布/)).toHaveCount(0);
    await expect(panel(page)).toContainText("第一练需要半量");
    const saved = await original();
    expect(saved.saved?.record).toMatchObject({trainings:0,symptoms:false,habits:{散步:3,冥想:2}});
    expect(saved.weeks.map(w => w.start)).toEqual([start,today]);
    expect(saved.weeks[1].assessments).toContain("触发");
    expect((await read()).calendar!.drafts).toEqual(drafts);
    await expect(first(page)).toBeEnabled();
    await expect(page.getByRole("checkbox",{name:/放弃以上旧草稿/})).toHaveCount(0);
    if (lost) await page.route("**/calendar",async route=>{
      const res = await route.fetch(); expect(res.ok()).toBe(true); await route.abort();
    },{times:1});
    await first(page).click();
    if (lost) await button(page,"重新读取并检查").click();
    await expect(page.getByText("已发布日期安排",{exact:true})).toBeVisible();
    const posted = (await read()).calendar!;
    expect(posted.published).toMatchObject([{...rows[0],half:true}]);
    expect(posted.drafts).toEqual(drafts.slice(1));
    const receipt = page.getByRole("status").filter({hasText:"已发布日期安排"});
    await expect(receipt).toContainText("3 天仍是草稿");
    await expect(receipt).toContainText("今天 → 刷新");
    await expect(receipt).toContainText("半量");
    await expect(page.getByText("暂不能发布课程",{exact:true})).toHaveCount(0);
    await expect(page.getByText(/确认可以排课后，仍需手动发布/)).toHaveCount(0);
    await expect(page.getByText(/本周已有主课发布，无需重复发布/)).toBeVisible();
    expect((await receipt.innerText()).match(/今天 → 刷新/g)).toHaveLength(1);
    expect(writes).toEqual(["/return-training","/calendar"]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  } finally { await srv.close(); }
});

test("未上传和身体变化均不推周，单独保存后读回原周正数，不重复问答",async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const { read, original } = await setup(page,srv);
    await page.reload();
    await fill(page,1);
    await button(page,"有或不确定").click();
    await expect(button(page,"查看恢复安排")).toBeDisabled();
    await expect(panel(page)).toContainText("仍有遗漏或无法确认时保留待核");
    await expect(panel(page).getByRole("button",{name:"核对当天记录"})).toHaveCount(0);
    await button(page,"没有遗漏").click();
    await button(page,"说不清").click();
    await expect(button(page,"去做身体变化评估")).toBeVisible();
    await expect(button(page,"查看恢复安排")).toBeDisabled();
    await button(page,"只保存原周复盘").click();
    await expect(panel(page)).toContainText("原周复盘已保存");
    await expect(panel(page)).toContainText("正式训练 1 次");
    await expect(button(page,"去做身体变化评估")).toBeVisible();
    await expect(button(page,"查看恢复安排")).toBeDisabled();
    expect((await read()).calendar?.weekStart).toBe(start);
    expect((await original()).saved?.record.trainings).toBe(1);
    await page.reload();
    await button(page,"恢复训练").click();
    await expect(button(page,"没练")).toHaveCount(0);
    await expect(panel(page)).toContainText("散步 3 天");
    await expect(button(page,"没有变化")).toHaveAttribute("aria-pressed","false");
  } finally { await srv.close(); }
});

test("旧页不推到过去，次周最后一天仍保留原入口，到第 15 天才按今天重练",async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const { read } = await setup(page,srv,"2026-11-15");
    await page.reload();
    await expect(page.getByRole("region",{name:"按日期安排课程"})).toBeVisible();
    await expect(button(page,"恢复训练")).toHaveCount(0);
    await button(page,"评估与复盘").click();
    await expect(page.getByRole("button",{name:/第 1 周重来一次/})).toBeEnabled();
    srv.setNow(new Date("2026-11-16T03:00:00Z"));
    await page.evaluate(() => window.dispatchEvent(new Event("yangxia-schedule-refresh")));
    await expect(button(page,"去排课中心恢复训练")).toBeVisible();
    await expect(page.getByRole("region",{name:"原周已结束"})).toContainText("原训练周为 2026-11-02 至 2026-11-08");
    await expect(page.getByRole("button",{name:/第 1 周重来一次/})).toHaveCount(0);
    await button(page,"去排课中心恢复训练").click();
    await fill(page);
    await preview(page,false);
    await button(page,"保存并从今天重练").click();
    await expect(panel(page)).toContainText("已从 2026-11-16 恢复");
    expect((await read()).calendar!.weekStart).toBe("2026-11-16");
  } finally { await srv.close(); }
});

test("原周迟评保留实际日期，同日还有活动时先看明细，首发不能丢活动",async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const { path, update, read } = await setup(page,srv);
    const { form } = await api(page,path+"/assessments/form?kind="+encodeURIComponent("培训"));
    const values = Object.fromEntries(["covered","breath","form","force"].map(id=>["tests."+id+".value",false]));
    await api(page,path+"/assessments",{record:buildAssessmentRecord(form,values,today)});
    const lunch: CalendarEntry = {date:today,kind:"recovery",relaxId:"lunch",start:"12:30",end:"12:50"};
    await update("save",[lunch,...rows]);
    await page.reload();
    await expect(panel(page)).toContainText("补评");
    await recover(page);
    await expect(first(page)).toHaveCount(0);
    await button(page,"核对 12 月 7 日 的全部安排").click();
    const confirm = page.getByRole("region",{name:"核对调整"});
    await expect(confirm).toContainText("午餐后散步");
    await expect(confirm).toContainText("半量");
    await expect(button(page,"确认发布")).toBeDisabled();
    await confirm.getByRole("checkbox",{name:/已核对差异/}).check();
    await button(page,"确认发布").click();
    await expect(page.getByText("已发布日期安排",{exact:true})).toBeVisible();
    expect((await read()).calendar?.published).toHaveLength(2);
  } finally { await srv.close(); }
});

test("原周开练无总结时，主动登记再核对，不引导补点暂停",async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const { path, id } = await setup(page,srv,start,false);
    const { activeCourses:[row] } = await api<ScheduleResponse>(page,path+"/schedule");
    await api(page,"/api/mobile/day-events",{profileId:id,event:{
      schema:DAY_FORMAT,id:"return-gap",date:start,decision:"照常",symptoms:{pain:false,dizzy:false,chest:false},
      courseRecordId:row.id,batchId:row.batchId,variant:"",half:false,part:1,parts:row.parts,
    }});
    srv.setNow(new Date(today+"T03:00:00Z"));
    await api(page,"/api/auth/login",{username:"admin",password,kind:"web"});
    await page.reload();
    await expect(button(page,"恢复训练")).toHaveCount(0);
    await button(page,"登记并核对未结束的开练").click();
    await expect(page.locator("#day-conflict-"+start)).toContainText("有开练回执，尚未收到练习记录");
    await expect(page.getByRole("checkbox",{name:/当天没有实际训练/})).not.toBeChecked();
  } finally { await srv.close(); }
});

for (const product of ["18-39岁-纯徒手版","40-64岁-居家版","40-64岁-纯徒手版"])
  test(product+" 无草稿时可以只排首课，首发仍核对半量",async ({page}) => {
    const srv = await startLiveTestServer();
    try {
      const { read } = await setup(page,srv,today,true,product);
      await page.reload();
      await recover(page);
      await button(page,"只排今天").click();
      const cal = page.getByRole("region",{name:"按日期安排课程"});
      await cal.getByLabel("腿臀训练开始时间",{exact:true}).fill("16:00");
      await cal.getByLabel("腿臀训练结束时间",{exact:true}).fill("18:00");
      await expect(button(page,"按日发布")).toBeDisabled();
      await cal.getByRole("checkbox",{name:/半量安排/}).check();
      await button(page,"按日发布").click();
      await button(page,"确认发布").click();
      await expect(page.getByText("已发布日期安排",{exact:true})).toBeVisible();
      expect((await read()).calendar!.published).toMatchObject([{...rows[0],half:true}]);
    } finally { await srv.close(); }
  });

test("原周补报正数重算间隔。28 天返回不重复办理不再需要的中断评估",async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const { original } = await setup(page,srv,"2026-11-30");
    await page.reload();
    await fill(page,1);
    await preview(page,false);
    await button(page,"保存并从今天重练").click();
    await expect(panel(page)).toContainText("已从 2026-11-30 恢复");
    expect((await original()).weeks.at(-1)?.assessments).not.toContain("触发");
  } finally { await srv.close(); }
});

test("确认前跨日先核对新日期，保留原周填写，当天回答重选，不补发昨天",async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const { update, original } = await setup(page,srv);
    await update("save",rows);
    await page.reload();
    await fill(page);
    await preview(page);
    srv.setNow(new Date("2026-12-08T03:00:00Z"));
    await button(page,"保存并从今天重练").click();
    await expect(button(page,"核对最新记录并保留填写")).toBeVisible();
    expect((await original()).weeks).toHaveLength(1);
    await button(page,"核对最新记录并保留填写").click();
    await expect(panel(page).getByLabel("散步达标天数")).toHaveValue("3");
    await expect(button(page,"没有变化")).toHaveAttribute("aria-pressed","false");
    await preview(page);
    await button(page,"保存并从今天重练").click();
    await expect(panel(page)).toContainText("已从 2026-12-08 恢复");
    await expect(first(page)).toHaveCount(0);
    await expect(button(page,"改为半量并只发布 12 月 8 日")).toBeEnabled();
    expect((await original()).weeks.map(w=>w.start)).toEqual([start,"2026-12-08"]);
  } finally { await srv.close(); }
});

test("确认首发时另一端改时，显示原时段、未保存的选择和最新时段，不能自动重发",async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const { update, read } = await setup(page,srv);
    await update("save",rows);
    await page.reload();
    await recover(page);
    await expect(first(page)).toBeEnabled();
    await update("save",[{...rows[0],start:"18:00",end:"20:00"}]);
    await first(page).click();
    const diff = page.getByRole("region",{name:today + " 的最新安排"});
    await expect(diff).toContainText("编辑前草稿 · 16:00–18:00");
    await expect(diff).toContainText("最新草稿 · 18:00–20:00");
    await expect(diff).toContainText(/本页未保存 · 16:00–18:00.*半量/);
    await expect(first(page)).toHaveCount(0);
    expect((await read()).calendar!.published).toHaveLength(0);
    await button(page,"放弃当天修改，查看最新安排").click();
    await first(page).click();
    await expect(page.getByText("已发布日期安排",{exact:true})).toBeVisible();
    expect((await read()).calendar!.published).toMatchObject([{...rows[0],start:"18:00",end:"20:00",half:true}]);
  } finally { await srv.close(); }
});

test("首次改为日期课表，完整核对无日期旧课及用量，不能用单项确认",async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const { update, read } = await setup(page,srv,today,false);
    await update("save",rows);
    const prior = await read();
    // 长中断重核已作废无日期旧课。不能把它列为本次即将撤回的有效课。
    expect(prior.activeCourses).toHaveLength(0);
    expect(prior.invalidatedCourses.length).toBeGreaterThan(0);
    await page.reload();
    await fill(page);
    await preview(page);
    await expect(panel(page)).toContainText("已经作废的无日期旧课不会恢复");
    await expect(panel(page)).not.toContainText("以下旧课和同批版本将停用");
    await button(page,"保存并从今天重练").click();
    await expect(panel(page)).toContainText("已从 2026-12-07 恢复");
    await expect(first(page)).toHaveCount(0);
    await button(page,"核对 12 月 7 日 的全部安排").click();
    const confirm = page.getByRole("region",{name:"核对调整"});
    await expect(confirm).toContainText("不能再直接发布无日期的课程");
    await expect(button(page,"确认发布")).toBeDisabled();
    await confirm.getByRole("checkbox",{name:/已核对差异/}).check();
    await button(page,"确认发布").click();
    await expect(page.getByText("已发布日期安排",{exact:true})).toBeVisible();
    expect((await read()).calendar!.published).toMatchObject([{...rows[0],half:true}]);
  } finally { await srv.close(); }
});

test("未送达的恢复须重新预览。当天主课时段已过不点亮首发，仍可单独发布其他日的活动",async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const { update, original, read } = await setup(page,srv);
    const lunch:CalendarEntry = {date:rows[1].date,kind:"recovery",relaxId:"lunch",start:"12:15",end:"12:45"};
    await update("save",[{...rows[0],start:"08:00",end:"10:00"},lunch,...rows.slice(2)]);
    await page.reload();
    await fill(page);
    await preview(page);
    await page.route("**/return-training",route=>route.abort(),{times:1});
    await button(page,"保存并从今天重练").click();
    await expect(panel(page)).toContainText("未查到本次办理");
    expect((await original()).weeks).toHaveLength(1);
    await button(page,"查看恢复安排").click();
    await button(page,"保存并从今天重练").click();
    await expect(panel(page)).toContainText("已从 2026-12-07 恢复");
    await expect(page.getByRole("region",{name:"恢复后首节安排"})).toContainText(/已过|已经过去/);
    await expect(first(page)).toBeDisabled();
    await page.getByText("选择要发布的日期",{exact:true}).click();
    const checked = page.getByRole("checkbox",{name:/12 月 8 日 · 1 项/});
    await expect(checked).not.toBeChecked();
    await checked.check();
    await button(page,"核对所选日期").click();
    await button(page,"确认发布").click();
    await expect(page.getByText("已发布日期安排",{exact:true})).toBeVisible();
    const cal = (await read()).calendar!;
    expect(cal.published).toMatchObject([lunch]);
    expect(cal.drafts.map(e=>e.date)).toEqual([today,rows[2].date,rows[3].date]);
  } finally { await srv.close(); }
});

test("仍有效的无日期旧课先列明批次影响，只看预览或保留草稿不撤课",async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const { read } = await setup(page,srv,"2026-11-16",false);
    const prior = await read();
    expect(prior.activeCourses.length).toBeGreaterThan(0);
    await page.reload();
    await fill(page);
    await preview(page,false);
    await expect(panel(page)).toContainText("以下旧课和同批版本将停用");
    await expect(panel(page)).toContainText("腿臀训练");
    expect((await read()).activeCourses.map(r=>r.id)).toEqual(prior.activeCourses.map(r=>r.id));
    await button(page,"保存并从今天重练").click();
    await expect(panel(page)).toContainText("已从 2026-11-16 恢复");
    const result = await read();
    expect(result.activeCourses).toHaveLength(0);
    for (const r of prior.activeCourses) expect(result.invalidatedCourses.map(c=>c.id)).toContain(r.id);
  } finally { await srv.close(); }
});

test("过期原周掌握评估发出前断网，返回后能只存原周，不要求选择隐藏的下一周", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const { path, original } = await setup(page,srv);
    await page.reload();
    await button(page,"查看原周记录").click();
    await page.locator("#rv-tr").fill("4");
    await page.getByRole("group",{name:"有没有疼痛、头晕、胸闷"}).getByRole("button",{name:"没有"}).click();
    await page.getByRole("spinbutton",{name:/散步：这一周达标几天/}).fill("3");
    await page.getByRole("spinbutton",{name:/冥想：这一周达标几天/}).fill("2");
    await button(page,"去做掌握评估").click();
    for (const q of [/这一周排的跟练课程都练过/,/每一组都跟上了呼吸/,/对照要领卡/,/每个动作都知道哪里发力/]) {
      await page.getByRole("group",{name:q}).getByRole("button",{name:"否",exact:true}).click();
    }
    await page.route("**"+path+"/assessments",route =>
      route.request().method() === "POST" ? route.abort() : route.continue());
    await button(page,"保存掌握评估").click();
    await button(page,"重新核对评估").click();
    await button(page,"保留复盘，按最新记录继续").click();
    await expect(page.getByText(/已按最新记录返回/)).toBeVisible();
    await expect(page.locator("#rv-tr")).toHaveValue("4");
    await expect(page.locator(".next-opt")).toHaveCount(0);
    const req = page.waitForRequest(r => r.url().endsWith(path+"/reviews"));
    await button(page,"只保存本周复盘").click();
    expect((await req).postDataJSON()).toMatchObject({expectedDate:today,templateHash:expect.any(String)});
    await expect(page.locator(".review-receipt")).toContainText("尚未创建新周");
    const read = await original();
    expect(read.weeks).toHaveLength(1);
    expect(read.saved?.record.trainings).toBe(4);
    expect(read.weeks[0].assessments).not.toContain("培训");
  } finally { await srv.close(); }
});

test("正数后不再缺中断评估，同页仍须核对说不清的身体变化和已经保存的不适",async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const { path, original } = await setup(page,srv,"2026-11-30");
    await page.reload();
    await fill(page);
    await button(page,"说不清").click();
    await button(page,"练过").click();
    await panel(page).getByLabel("正式训练次数").selectOption("1");
    await panel(page).getByRole("button",{name:"有",exact:true}).click();
    await expect(button(page,"去做身体变化评估")).toBeVisible();
    const sent = page.waitForRequest(r=>r.url().endsWith(path+"/reviews"));
    await button(page,"只保存原周复盘").click();
    const body = (await sent).postDataJSON();
    expect(body.expectedDate).toBe("2026-11-30");
    expect(body.templateHash).toBeTruthy();
    expect(body).not.toHaveProperty("gapClear");
    await expect(panel(page)).toContainText("原周复盘已保存");
    await expect(panel(page)).toContainText("原周已记录不适");
    await expect(button(page,"去做身体变化评估")).toBeVisible();
    await button(page,"没有遗漏").click();
    await expect(button(page,"查看恢复安排")).toBeDisabled();
    expect((await original()).saved?.record).toMatchObject({trainings:1,symptoms:true});
  } finally { await srv.close(); }
});

test("有间隔事实按实际日期核对，不跳到只覆盖原周的当天记录",async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const { id } = await setup(page,srv);
    await api(page,"/api/mobile/day-events",{profileId:id,offline:true,event:{
      schema:DAY_FORMAT,id:"interval-day",date:"2026-11-11",decision:"今天不练",symptoms:{pain:false,dizzy:false,chest:false},
    }});
    await page.reload();
    await fill(page);
    await button(page,"有或不确定").click();
    await expect(panel(page)).toContainText("已收到记录的日期 · 2026-11-11");
    await expect(panel(page).getByRole("button",{name:"核对当天记录"})).toHaveCount(0);
    await expect(button(page,"查看恢复安排")).toBeDisabled();
  } finally { await srv.close(); }
});

test("旧复盘页只存原周，提交成功后换模板且丢回执，按原件核实且不推周", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const { path, original } = await setup(page,srv);
    await page.reload();
    await button(page,"查看原周记录").click();
    await page.locator("#rv-tr").fill("0");
    await page.getByRole("group",{name:"有没有疼痛、头晕、胸闷"}).getByRole("button",{name:"没有"}).click();
    await page.getByRole("spinbutton",{name:/散步：这一周达标几天/}).fill("2");
    await page.getByRole("spinbutton",{name:/冥想：这一周达标几天/}).fill("1");
    let committed = false;
    await page.route("**"+path+"/reviews/form",async route=>{
      if (!committed) return route.continue();
      const res = await route.fetch();
      await route.fulfill({response:res,json:{...await res.json(),templateHash:"a".repeat(64)}});
    });
    await page.route("**"+path+"/reviews",async route=>{
      const res=await route.fetch();
      expect(res.status()).toBe(201);
      committed=true;
      await route.abort();
    });
    await button(page,"只保存本周复盘").click();
    await button(page,"重新核对原周").click();
    await expect(page.getByText(/已核实原周复盘。模板已有变化/)).toBeVisible();
    const saved=await original();
    expect(saved.weeks).toHaveLength(1);
    expect(saved.saved?.record.trainings).toBe(0);
  } finally { await srv.close(); }
});
