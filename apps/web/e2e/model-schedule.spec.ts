// 独立回环模拟提供方，读真实 API 授权预览，禁用真实模型及真实档案。
import { createServer } from "node:http";
import { expect, test } from "@playwright/test";
import { ASSESS_FORMAT } from "@yangxia/course-core";
import { api } from "./api.ts";
import { startLiveTestServer } from "./server.ts";
import { createByApi } from "./wizard.ts";

test("网页只在本人允许后请求排序，模型方案进入预览并由本人另行发布", async ({page}) => {
  const server = await startLiveTestServer();
  const received: string[] = [];
  const llm = createServer(async (req,res) => {
    let body = "";
    for await (const part of req) body += part;
    received.push(body);
    const { 候选 } = JSON.parse(JSON.parse(body).messages[1].content);
    const content = JSON.stringify({ order: [候选[1].编号,候选[0].编号], reason: 候选[1].匹配[0] });
    res.writeHead(200,{"content-type":"application/json"});
    res.end(JSON.stringify({ id:"fixture", object:"chat.completion", created:1, model:"test-model",
      choices:[{index:0,message:{role:"assistant",content},finish_reason:"stop"}]}));
  });
  await new Promise<void>(done=>llm.listen(0,"127.0.0.1",done));
  try {
    const address = llm.address();
    if (!address || typeof address==="string") throw new Error("回环模拟未就绪");
    await page.goto(server.baseUrl);
    const button = (name:string)=>page.getByRole("button",{name,exact:true});
    await page.locator('input[name="setupCode"]').fill(server.setupCode);
    await page.locator('input[name="password"]').fill("AdminPass123!");
    await page.locator('input[name="confirmPassword"]').fill("AdminPass123!");
    await button("创建管理员并进入").click();
    await expect(page.getByRole("heading",{name:"尚未建立或选择档案"})).toBeVisible();
    await api(page,"/api/admin/settings",{items:[
      {key:"agent.provider",value:"openai-compatible"},
      {key:"agent.model",value:"test-model"},
      {key:"agent.baseUrl",value:"http://127.0.0.1:"+address.port+"/v1"},
      {key:"agent.apiKey",value:"test-only"},
      {key:"agent.providerRegion",value:"本机"},
    ]},"PATCH");
    const answers = { stage:"18–39 岁", venue:"home", product:"18-39岁-居家版" };
    const intake = await api(page,"/api/intake/form",answers);
    const screening = Object.fromEntries((intake.form.screening.items as string[]).map(item=>[item,"否"]));
    const {id} = await createByApi(page,api,"/api/profiles/from-intake",{
      input:{answers:{...answers,screening,conditions:{高血压:false}},startDate:"2026-11-02",timezone:"Asia/Shanghai",
        wake:"07:00",code:"排课样例",birth:"1995-05",body:"不记",choices:["table-row"]},
      initialAssessment:{schema:ASSESS_FORMAT,date:"2026-11-02",kind:"入门",base:0,
        tests:[{id:"pushup-test",level:2,value:8}]},
    });
    const read = async ()=>(await api(page,"/api/profiles/"+id+"/schedule")).calendar.published;
    await page.setViewportSize({width:320,height:800});
    await page.reload();
    const area = page.getByRole("region",{name:"按日期安排课程"});
    for(const [d,name] of [["2026-11-04","全身拉伸"],["2026-11-08","正念散步"]]){
      await area.getByRole("button",{name:new RegExp("^"+d+" ")}).click();
      await area.getByRole("checkbox",{name,exact:true}).check();
      await area.getByLabel(name+"开始时间",{exact:true}).fill("19:30");
      await area.getByLabel(name+"结束时间",{exact:true}).fill("20:00");
    }
    await page.getByText("让模型按偏好再排一版",{exact:true}).click();
    await area.getByRole("checkbox",{name:/2026-11-04 · 全身拉伸/}).check();
    await area.getByRole("checkbox",{name:/2026-11-08 · 正念散步/}).check();
    await area.getByRole("checkbox",{name:/希望周日少外出/}).check();
    // 最后一个一次性路由自动移除时，下一次注册可能与清理交错。全程只注册一个处理器。
    let mock: "prepare" | "rank" | "hold" | undefined = "prepare";
    const intercepted: string[] = [];
    await page.route("**/schedule/model/*", async route => {
      const step = mock;
      if (!step || route.request().method() !== "POST" ||
          !route.request().url().endsWith("/" + (step === "hold" ? "rank" : step))) {
        return route.fallback();
      }
      mock = undefined;
      intercepted.push(step);
      if (step !== "hold") await route.fulfill({ json: { ruleOnly: true } });
    });
    await button("核对候选与拟发送内容").click();
    await expect(area.getByText("本次未请求模型，已保留规则方案。")).toBeVisible();
    expect(received).toEqual([]);
    expect(intercepted).toEqual(["prepare"]);
    mock = "rank";
    await button("核对候选与拟发送内容").click();
    await button("仅本次同意发送并比较").click();
    await expect(area.getByText("本次未采用模型结果，已保留规则方案。")).toBeVisible();
    expect(intercepted).toEqual(["prepare", "rank"]);
    expect(received).toEqual([]);
    await expect(area.getByText(/未请求模型/)).toHaveCount(0);
    await button("核对候选与拟发送内容").click();
    await button("继续用规则").click();
    expect(received).toEqual([]);
    // 请求在到达养夏服务之前挂起，服务端的模型超时还没开始。
    mock = "hold";
    await button("核对候选与拟发送内容").click();
    const revoked = page.waitForRequest("**/schedule/model/cancel");
    await button("仅本次同意发送并比较").click();
    await expect(area.getByText("未能核实比较结果，内容可能已发送。已保留规则方案。")).toBeVisible({ timeout: 10000 });
    await revoked;
    expect(intercepted).toEqual(["prepare", "rank", "hold"]);
    expect(received).toEqual([]);
    expect(await read()).toEqual([]);
    await button("核对候选与拟发送内容").click();
    await expect(button("仅本次同意发送并比较")).toBeVisible();
    expect(received).toEqual([]);
    await button("仅本次同意发送并比较").click();
    await expect(area.getByText("模型推荐 · 周日少外出")).toBeVisible();
    expect(received).toHaveLength(1);
    expect(received[0]).not.toContain(id);
    expect(received[0]).not.toMatch(/2026-|排课样例|19:30|20:00|全身拉伸|正念散步/);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1)).toBe(true);
    await button("采用模型方案").click();
    expect(await read()).toEqual([]);
    await area.getByRole("button",{name:/^2026-11-03 /}).click();
    await area.getByRole("combobox",{name:"正式课",exact:true}).selectOption({label:"胸肩与核心 · 力量"});
    await area.getByLabel("胸肩与核心开始时间").fill("17:00");
    await area.getByLabel("胸肩与核心结束时间").fill("20:00");
    await page.getByText("让模型按偏好再排一版",{exact:true}).click();
    await area.getByLabel("希望主课早点结束").selectOption({label:"2026-11-03 · 胸肩与核心 · 力量 17:00–20:00"});
    await area.getByLabel("另一个可用开始时间").fill("15:00");
    await area.getByLabel("更早的结束时间").fill("18:00");
    await button("核对候选与拟发送内容").click();
    expect(received).toHaveLength(1);
    await button("仅本次同意发送并比较").click();
    await expect(area.getByText("2026-11-03 · 胸肩与核心 · 力量 17:00–20:00 → 胸肩与核心 · 力量 15:00–18:00")).toBeVisible();
    expect(received).toHaveLength(2);
    expect(received[1]).not.toMatch(/2026-|排课样例|17:00|18:00|20:00|胸肩与核心|力量|全身拉伸|正念散步/);
    await button("采用模型方案").click();
    expect(await read()).toEqual([]);
    await button("发布本周安排").click();
    await button("确认发布").click();
    await expect.poll(read).toMatchObject([{date:"2026-11-03",day:"B",start:"15:00",end:"18:00"},
      {date:"2026-11-04",relaxId:"mindful"},{date:"2026-11-08",relaxId:"stretch"}]);
  } finally {
    llm.closeAllConnections();
    llm.close();
    await server.close();
  }
});
