import { expect, test, type Page } from "@playwright/test";
import { ASSESS_FORMAT, DAY_FORMAT, DECLARATION, buildReviewRecord } from "@yangxia/course-core";
import { api } from "./api.ts";
import { startLiveTestServer } from "./server.ts";
import { createByApi } from "./wizard.ts";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const pwd = "AdminPass123!";
const day = (n: number) => new Date(Date.UTC(2026, 10, 2 + n)).toISOString().slice(0, 10);
type Server = Awaited<ReturnType<typeof startLiveTestServer>>;

// 只铺好已完成的原周。段末录入、保存和故障后的重读均走网页。
async function setup(page: Page, srv: Server, early = false) {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(srv.baseUrl);
  await page.locator('input[name="setupCode"]').fill(srv.setupCode);
  await page.locator('input[name="password"]').fill(pwd);
  await page.locator('input[name="confirmPassword"]').fill(pwd);
  await button(page,"创建管理员并进入").click();
  await expect(page.getByRole("heading",{name:"尚未建立或选择档案"})).toBeVisible();
  const answers = { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版" };
  const items = (await api(page, "/api/intake/form", answers)).form.screening.items as string[];
  const { id } = await createByApi(page, api, "/api/profiles/from-intake", {
    input: { answers:{...answers, screening:Object.fromEntries(items.map(k=>[k,"否"])), conditions:{ 高血压:false }},
      startDate: day(0), timezone:"Asia/Shanghai", code:"段末甲", wake:"07:00", birth:"1995-05", body:"不记", choices:["table-row"] },
    initialAssessment:{ schema:ASSESS_FORMAT, date:day(0), kind:"入门", base:2, tests:[{id:"pushup-test",level:2,value:8}] },
  });
  const path = "/api/profiles/" + id;
  for (let week=1; week<=(early ? 1 : 4); week++) {
    srv.setNow(new Date(day(week*7)+"T03:00:00Z"));
    await api(page, "/api/auth/login", { username:"admin", password:pwd, kind:"web" });
    const { form, version } = await api(page,path+"/reviews/form",{});
    const reviewJson = buildReviewRecord(form,{ trainings:4, symptoms:false,
      "habits.散步":5, "habits.冥想":5, steadyCheck:false });
    await api(page,path+"/reviews",{startDate:form.start, week, expectedVersion:version, reviewJson,
      reviewMd:DECLARATION+"\n\n本周按实际填写", next:week===4?"end":"advance"});
  }
  if (early) await api(page,"/api/mobile/day-events",{profileId:id, offline:true, event:{
    schema:DAY_FORMAT, id:"unrelated-doctor", date:day(7),decision:"今天不练",medical:true,
    symptoms:{pain:false,dizzy:false,chest:true}
  }});
  await page.reload();
  await page.getByRole("button",{name:/^评估与?复盘$/}).click();
  return path;
}

async function fill(page: Page) {
  await button(page,"去做段末评估").click();
  await fillExercises(page);
}

async function fillExercises(page: Page) {
  await expect(page.locator("#as-date")).toHaveValue(day(28));
  await page.getByRole("button",{name:/还差.*做的是第几级/}).click();
  const level = page.locator("#f-tests-pushup-test-level");
  await expect(level).toBeFocused();
  await level.selectOption("2");
  await page.locator("#f-tests-pushup-test-value").fill("8");
  await button(page,"稳态分钟").click();
  await page.locator("#f-tests-bike-test-value").fill("20");
}

for (const lost of [false,true]) {
  test("初次记身高并补记前一日，保存结果与开段依据分开 · "+(lost?"丢回执":"正常"),async({page})=>{
    const srv = await startLiveTestServer();
    try {
      const path = await setup(page,srv);
      const {version} = await api(page,path);
      await api(page,path,{expectedVersion:version,patch:{body:"记"}},"PATCH");
      await page.reload();
      await page.getByRole("button",{name:/^评估与?复盘$/}).click();
      await fill(page);
      const height = page.locator("#f-body-height"), date = page.locator("#as-date");
      await height.fill("170");
      await date.fill(day(27));
      await expect(page.locator('[id^="f-body-"]')).toHaveCount(0);
      await expect(page.locator("#f-tests-bike-test-value")).toHaveValue("20");
      await expect(button(page,"保存段末评估")).toBeEnabled();
      await date.fill(day(28));
      await expect(height).toHaveValue("");
      await height.fill("170");
      await page.locator("#f-body-weight").fill("65");
      await page.locator("#f-body-waist").fill("78");
      await button(page,"保存段末评估").click();
      await button(page,"重新填写段末评估").click();
      await fillExercises(page);
      await expect(height).toHaveCount(0);
      await expect(page.locator("#f-body-weight")).toBeVisible();
      await date.fill(day(27));
      await expect(page.locator('[id^="f-body-"]')).toHaveCount(0);
      let writes = 0;
      await page.route("**"+path+"/assessments",async route=>{
        if (route.request().method()!=="POST") return route.continue();
        writes++;
        const { record } = route.request().postDataJSON();
        expect(record.date).toBe(day(27));
        expect(record.body).toBeUndefined();
        expect(record.goal).toBeUndefined();
        const result = await route.fetch();
        expect(result.status()).toBe(201);
        return lost ? route.abort() : route.fulfill({ response:result });
      });
      await button(page,"保存段末评估").click();
      if (lost) await button(page,"核对保存结果").click();
      await expect(page.locator(".end-assessment")).toContainText(day(27)+" 的段末评估已保存。下一段仍按 "+day(28)+" 的评估决定");
      await expect(button(page,"查看下一段安排")).toBeVisible();
      await expect(button(page,"核对保存结果")).toHaveCount(0);
      expect(writes).toBe(1);
      const { assessments } = await api(page,path+"/assessments");
      const rows = assessments.filter((a:{kind:string})=>a.kind==="段末");
      expect(rows).toHaveLength(2);
      expect(rows.find((a:{date:string})=>a.date===day(28)).record.body).toEqual({height:170,weight:65,waist:78});
      expect(rows.find((a:{date:string})=>a.date===day(27)).record.body).toBeUndefined();
    } finally { await srv.close(); }
  });
}

test("停记后不追问原日数字，保留查看已存评估的入口",async({page})=>{
  const srv = await startLiveTestServer();
  try {
    const path = await setup(page,srv);
    const change = async (body: string) => {
      const { version } = await api(page,path);
      await api(page,path,{expectedVersion:version,patch:{body}},"PATCH");
    };
    await change("记");
    srv.setNow(new Date(day(29)+"T03:00:00Z"));
    await api(page,"/api/auth/login",{username:"admin",password:pwd,kind:"web"});
    await change("停记");
    await page.reload();
    await page.getByRole("button",{name:/^评估与?复盘$/}).click();
    await button(page,"去做段末评估").click();
    await expect(page.locator("#as-date")).toHaveValue(day(29));
    await expect(page.locator('[id^="f-body-"]')).toHaveCount(0);
    await page.locator("#as-date").fill(day(28));
    await expect(page.locator('[id^="f-body-"]')).toHaveCount(0);
    await expect(page.locator(".end-assessment")).toContainText("不能补填这次评估");
    await expect(page.getByText("查看本段已存评估与复盘汇总")).toBeVisible();
    await expect(button(page,"保存段末评估")).toBeDisabled();
  } finally { await srv.close(); }
});

test("第 2 周出现就医限制，不能说末周已有复盘",async({page})=>{
  const srv = await startLiveTestServer();
  try {
    await setup(page,srv,true);
    await expect(page.locator(".ns-state.danger")).toContainText("先看医生");
    await expect(page.getByLabel("核对哪一周")).toHaveValue(day(7));
    await expect(page.getByText(/最后一周的复盘已经写了/)).toHaveCount(0);
    await expect(page.getByRole("group",{name:"开法"})).toHaveCount(0);
  } finally { await srv.close(); }
});

for (const scenario of ["正常","未送达","丢回执","并发"] as const) {
  test("段末评估回原周保留录入，保存后只核对一次 · "+scenario,async({page})=>{
    const srv = await startLiveTestServer();
    try {
      const path = await setup(page,srv);
      await fill(page);
      await expect(page.locator(".end-assessment")).toContainText("按保持核对");
      await expect(page.locator(".end-assessment")).not.toContainText(/减脂|增肌|进食困扰/);
      await button(page,"回原周核对").click();
      await expect(page.getByLabel("核对哪一周")).toHaveValue(day(21));
      await button(page,"继续填写段末评估").click();
      await expect(page.locator("#f-tests-bike-test-value")).toHaveValue("20");
      let writes = 0;
      await page.route("**"+path+"/assessments", async route=>{
        if (route.request().method()!=="POST") return route.continue();
        writes++;
        if (scenario==="未送达") return route.abort();
        if (scenario==="正常") return route.continue();
        const result=await route.fetch();
        expect(result.status()).toBe(201);
        if (scenario==="并发") {
          const {version}=await result.json();
          expect((await route.fetch({postData:{...route.request().postDataJSON(),expectedVersion:version}})).status()).toBe(201);
        }
        return route.abort();
      });
      await button(page,"保存段末评估").click();
      if (scenario!=="正常") {
        await button(page,"核对保存结果").click();
        if (scenario==="未送达") {
          await button(page,"保留填写，返回核对").click();
          await expect(page.locator("#f-tests-bike-test-value")).toHaveValue("20");
          await expect(button(page,"保存段末评估")).toBeEnabled();
        }
        if (scenario==="并发") {
          await expect(page.getByText(/无法确认是否是这次提交/)).toBeVisible();
          await expect(button(page,"保存段末评估")).toHaveCount(0);
        }
      }
      if (scenario==="正常" || scenario==="丢回执") {
        await expect(page.getByRole("heading",{name:"段末评估已保存"})).toBeVisible();
        await expect(page.locator(".end-assessment")).toContainText("没有另选目标，按保持核对");
        await button(page,"查看下一段安排").click();
        await expect(page.getByRole("group",{name:"开法"})).toBeVisible();
        await expect(button(page,"保存段末评估")).toHaveCount(0);
        if (scenario==="正常") {
          await page.getByRole("group",{name:"开法"}).getByRole("button",{name:/进稳定期/}).click();
          const opening = page.getByRole("button",{name:/照规则核对后开第 2 段/});
          await expect(opening).toBeEnabled();
          await button(page,"回原周核对").click();
          const minutes = page.getByRole("spinbutton",{name:/冥想：这一周达标几天/});
          await minutes.fill("6");
          await expect(opening).toBeDisabled();
          await page.getByRole("tab",{name:"评估",exact:true}).click();
          await expect(page.locator(".end-assessment")).toContainText("原周另有修改未保存");
          await expect(opening).toBeDisabled();
          await button(page,"回原周核对").click();
          await expect(minutes).toHaveValue("6");
        }
      }
      const {assessments} = await api(page,path+"/assessments");
      expect(assessments.filter((a:{kind:string})=>a.kind==="段末")).toHaveLength(scenario==="并发"?2:scenario==="未送达"?0:1);
      expect(writes).toBe(1);
    } finally { await srv.close(); }
  });
}
