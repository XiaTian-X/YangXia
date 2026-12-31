import { describe, expect, it } from "vitest";
import { DECLARATION } from "@yangxia/course-core";
import type { CalendarEntry, ReviewFormResponse, ScheduleCalendar } from "../src/types.ts";
import { originalReview, returnOriginal, reviewFields } from "../src/pages/review-draft.ts";
import { halfOnly, type Schedule } from "../src/pages/week-planning.ts";
import {
  checkOption, matchesReturnReceipt, matchesReturnSchedule, matchesReturnWeek,
  needsGap, operationId, originalSubmission, type Option, type Receipt, type Returning,
} from "../src/pages/return-training.ts";

const date = "2026-12-07", start = "2026-11-02", end = "2026-11-08", product = "18-39岁-居家版";
const entry: Returning = {
  start, end, week:1, attempt:1, saved:false, gapRequired:true, gapIfTrained:false,
  unmatched:[], blockers:[], lateMastery:false, intervalSymptoms:false, todayRecorded:false, intervalTrainings:0,
};
const review = {
  returnDue:true, version:7, templateHash:"tpl", today:date, weeks:[{n:1,week:1,start}],
  form:{segment:1,week:1,start,end,product,training:{attempt:1},minTrainings:0,
    sections:[{fields:[
      {key:"trainings",label:"本周练习次数",input:{type:"int",min:0,max:14},value:0,required:true},
      {key:"minimumTrainings",label:"最低可行",input:{type:"int",min:0,max:14},value:0},
      {key:"symptoms",label:"本周不适",input:{type:"yesno"},required:true},
      {key:"habits.散步",label:"散步",input:{type:"int",min:0,max:7},required:true},
    ]}]},
} as unknown as ReviewFormResponse;
const draft: CalendarEntry = {date,kind:"formal",day:"A",start:"16:00",end:"18:00"};
const before = {
  profileId:"p", code:"小禾", date, version:7, templateHash:"tpl", currentSegment:{n:1,week:1,product},
  days:["A","B"], calendar:{pilot:true,managed:true,weekStart:start,weekEnd:end,returning:entry,
    through:"2026-12-13",locked:[],drafts:[draft],published:[],savedDraftDates:[date]},
} as unknown as Schedule;
const option: Option = {
  request:{startDate:start,date,week:1,next:"repeat",operationId:"a",expectedVersion:7,templateHash:"tpl",
    gapClear:true,intervalChecked:true},
  preview:{ok:true,start:date,end:"2026-12-13",week:1,attempt:2,gapRecorded:true,half:true,retired:0,confirmation:"c",goal:"保持",keepTraining:false},
};
const receipt: Receipt = {ok:true,found:true,version:8,currentVersion:8,start:date,week:1,attempt:2,gapRecorded:true};
const active = {...before,version:8,calendar:{...before.calendar,weekStart:date,weekEnd:"2026-12-13",returnStart:date,
  returnHalf:true,returning:undefined}};

describe("未暂停旧周的恢复核对", () => {
  it("仅服务器标明待复核、原周仍是末项且本人未改原值时，才原样送审", () => {
    const saved = {record:{trainings:0,symptoms:false,other:"原项"},md:"原文\n\n",legacy:false};
    const current = {...review,saved,returnRecheck:true,evidence:{minimumTrainings:0}} as ReviewFormResponse;
    expect(returnOriginal(current,true)).toBe(saved);
    expect(returnOriginal(current,false)).toBeUndefined();
    for (const patch of [{returnRecheck:undefined},{returnDue:undefined},{historical:true},{calendar:{paused:true}},
      {form:{...current.form,minTrainings:1}},{form:{...current.form,symptomsLocked:true}}])
      expect(returnOriginal({...current,...patch} as ReviewFormResponse,true)).toBeUndefined();
  });
  it("没有手机记录也要本人明确填次数、不适和习惯。单独保存只带原周与完整声明", () => {
    const edits = originalReview(review);
    expect(edits.values.trainings).toBeUndefined();
    expect(edits.symptoms).toBe("");
    expect(reviewFields(review.form,edits.values,edits.symptoms,0).missing.map(f => f.key)).toEqual(["trainings","symptoms","habits.散步"]);
    edits.values.trainings = 0;
    edits.values["habits.散步"] = 0;
    edits.symptoms = "没有";
    expect(reviewFields(review.form,edits.values,edits.symptoms,0).missing).toEqual([]);
    const sent = originalSubmission(review,edits);
    expect(sent.reviewMd).toBe(DECLARATION);
    expect(sent.reviewJson).toMatchObject({start,week:1,trainings:0,symptoms:false,habits:{散步:0}});
    expect(sent).not.toHaveProperty("next");
    expect(reviewFields({...review.form,minTrainings:1},{...edits.values,trainings:1,minimumTrainings:1},"没有",0).floor).toBe(2);
  });
  it("正数复盘是否触发中断核对取自服务端，不能由登录日期判断", () => {
    expect(needsGap(entry,0)).toBe(true);
    expect(needsGap(entry,1)).toBe(false);
    expect(needsGap({...entry,gapIfTrained:true},1)).toBe(true);
    expect(needsGap({...entry,saved:true},1)).toBe(true);
  });
  it("只接同一成品、段周和遍次的末项", () => {
    expect(matchesReturnWeek(before,review)).toBe(true);
    for (const patch of [{historical:true},{version:8},{today:"2026-12-08"},{returnDue:false},
      {templateHash:"new"},{form:{...review.form,segment:2}},{form:{...review.form,training:{attempt:2}}}])
      expect(matchesReturnWeek(before,{...review,...patch} as ReviewFormResponse)).toBe(false);
  });
  it("预演、操作回查、课表均按各自凭据核对，别的日期、版本或同日另一次办理均不能代替", () => {
    expect(operationId()).not.toBe(operationId());
    expect(checkOption(option.request,option.preview)).toBe(true);
    expect(checkOption(option.request,{...option.preview,gapRecorded:false})).toBe(false);
    expect(checkOption(option.request,{...option.preview,week:2})).toBe(false);
    expect(matchesReturnReceipt(option,receipt)).toBe(true);
    for (const patch of [{found:false},{start},{attempt:1},{week:2},{version:7},{gapRecorded:false}])
      expect(matchesReturnReceipt(option,{...receipt,...patch})).toBe(false);
    expect(matchesReturnSchedule(before,option,active)).toBe(true);
    expect(matchesReturnSchedule(before,option,{...active,profileId:"other"})).toBe(false);
    expect(matchesReturnSchedule(before,option,{...active,calendar:{...active.calendar,drafts:[]}})).toBe(false);
  });
});

describe("恢复后的单节半量确认", () => {
  const half = {...draft,half:true};
  it("确为唯一量差时才将确认合并，不移除其他日期的草稿", () => {
    expect(halfOnly(active,[half])).toBe(true);
    for (const change of [{half:false},{start:"16:15"},{day:"B"},{date:"2026-12-08"},{picks:{pull:"new"}}])
      expect(halfOnly(active,[{...half,...change}])).toBe(false);
  });
  it("首次启用、同日活动、旧发布、已锁定或待重核均走完整核对", () => {
    const walk: CalendarEntry = {date,kind:"recovery",relaxId:"lunch",start:"12:30",end:"12:45"};
    const patches: Partial<ScheduleCalendar>[] = [
      {managed:false}, {returnStart:undefined}, {returnHalf:false}, {locked:[date]}, {outdatedDraftDates:[date]},
      {staleDates:[date]}, {clearedDates:[date]}, {published:[{...walk,id:"p"}]}, {drafts:[walk,draft]},
    ];
    for (const patch of patches) expect(halfOnly({...active,calendar:{...active.calendar,...patch}},[half])).toBe(false);
    expect(halfOnly(active,[half,walk])).toBe(false);
  });
});
