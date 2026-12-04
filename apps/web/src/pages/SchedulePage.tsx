import { useEffect, useRef, useState } from "preact/hooks";
import { MarkdownView } from "../components/MarkdownView.tsx";
import { ConsentHint } from "../components/ConsentHint.tsx";
import { apiRequest, formatApiError } from "../lib/api.ts";
import type { ProfileSummary, ScheduleResponse, TabId } from "../types.ts";


import { DayPanel, MoveSearch } from "./DayPanel.tsx";

const variantName = (id: string) => ({ short: "精简版", pe: "体育课后", lower: "降一级少一组", "minimum-push": "最低可行 · 俯卧撑", "minimum-squat": "最低可行 · 深蹲", grip: "握力替换", "low-bar": "低杠划船", "swap-smith": "替换史密斯深蹲", "swap-leg": "替换腿举", "swap-press": "替换坐姿推举", "swap-row": "坐姿划船换支撑划船", "swap-flat": "上斜哑铃卧推换哑铃平板卧推", "swap-cable": "坐姿划船换龙门架低位划船" } as Record<string, string>)[id] ?? "其他版本";

function CourseChecks({ checks }: { checks: import("@yangxia/course-core").CourseDeliveryEnvelope["checks"] }) {
  const required = checks.filter(k => k.kind !== "level");
  return <>
    {required.length > 0 && <div class="muted">
      <strong>每次练之前确认（手机上逐部分核对）</strong>
      {required.map(k => <div key={k.ask}>{k.ask}
        {k.kind === "condition" && (k.requiresYes ? " · " + k.hint : " · 档案记的是" + (k.recorded === null ? "没确认（按保守版本）" : k.recorded ? "是" : "否"))}
      </div>)}
    </div>}
    {checks.map(k => k.kind === "level" && <details key={k.condition}>
      <summary>要领 · {k.ask}</summary><div style={{whiteSpace:"pre-line"}}>{k.hint}</div>
    </details>)}
  </>;
}

export function SchedulePage({
  profile,
  onNavigate,
  onRefreshProfiles,
}: {
  profile: ProfileSummary | null;
  onNavigate: (tab: TabId, docHint?: string) => void;
  onRefreshProfiles: () => void;
}) {
  const [data, setData] = useState<ScheduleResponse | null>(null);
  const [planDoc, setPlanDoc] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 排课选项
  const [day, setDay] = useState("");
  const [half, setHalf] = useState(false);
  const [picks, setPicks] = useState<Record<string, string>>({});
  const [confirmedNoFall, setConfirmedNoFall] = useState(false);

  const generation = useRef(0);
  const load = async () => {
    const request = ++generation.current;
    if (!profile) {
      setData(null);
      setPlanDoc(null);
      return;
    }
    setPlanDoc(null);
    setData(null);
    setLoading(true);
    setError(null);
    try {
      const [sched, docs] = await Promise.all([
        apiRequest<ScheduleResponse>(`/api/profiles/${profile.id}/schedule`),
        apiRequest<{ documents: { docType: string; contentMd: string; currentPlan: boolean }[] }>(
          `/api/profiles/${profile.id}/documents`,
        ),
      ]);
      if (request !== generation.current || sched.profileId !== profile.id) return;
      setData(sched);
      const latestPlan = docs.documents.find((d) => d.docType === "plan" && d.currentPlan);
      setPlanDoc(latestPlan?.contentMd ?? null);
      if (sched.days.length && (!day || !sched.days.includes(day))) {
        setDay(sched.days[0]);
      }
    } catch (err) {
      if (request === generation.current) setError(formatApiError(err));
    } finally {
      if (request === generation.current) setLoading(false);
    }
  };

  // 切换档案由父级 key 重建。当前档案写入后会递增版本，刷新时保留本次操作的结果。
  useEffect(() => {
    setConfirmedNoFall(false);
    setPicks({});
    void load();
  }, [profile?.id, profile?.version]);

  const chosen = Object.fromEntries(Object.entries(picks).filter(([, v]) => Boolean(v)));
  const choice = day && (half || Object.keys(chosen).length) ? JSON.stringify({ day, half, picks: chosen }) : "";
  const [custom, setCustom] = useState<{ key: string; preview: ScheduleResponse["dayPreview"][string] | null } | null>(null);
  const choiceKey = JSON.stringify([profile?.id, data?.version, choice]);
  useEffect(() => {
    let alive = true;
    setCustom(null);
    if (profile?.canManage && data && choice) {
      apiRequest<{ preview: ScheduleResponse["dayPreview"][string] | null; version: number }>(
        "/api/profiles/" + profile.id + "/schedule/preview", { method: "POST", body: JSON.parse(choice) },
      ).then(r => {
        if (!alive) return;
        if (r.version !== data.version) {
          setError("档案已经变化，请刷新后重新排课。");
          return;
        }
        setCustom({ key: choiceKey, preview: r.preview });
      }).catch(err => { if (alive) setError(formatApiError(err)); });
    }
    return () => { alive = false; };
  }, [choiceKey, data]);

  if (!profile) {
    return (
      <div class="card">
        <h2 class="h2">尚未建立或选择档案</h2>
        <p class="muted">
          请先到「家庭与档案」的建档向导里建档（不用配置大模型）。
        </p>
        <div class="row">
          <button class="btn primary" onClick={() => onNavigate("profiles")}>
            去建档
          </button>
        </div>
      </div>
    );
  }

  const handleGeneratePlan = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ contentMd: string; file: string }>(`/api/profiles/${profile.id}/plan-sheet`, {
        method: "POST",
        body: { expectedVersion: data?.version },
      });
      setPlanDoc(res.contentMd);
      setNotice(`已确定性生成本周个人计划单（${res.file}）`);
      onRefreshProfiles();
      await load();
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePublish = async () => {
    if (!data?.currentSegment || !day) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const cleanPicks = Object.fromEntries(Object.entries(picks).filter(([, v]) => Boolean(v)));
      const res = await apiRequest<{ envelope: { course: { name: string } }; parts?: unknown[] }>(
        `/api/profiles/${profile.id}/courses/publish`,
        {
          method: "POST",
          body: {
            expectedVersion: data.version,
            week: data.currentSegment.week,
            day,
            half,
            ...(Object.keys(cleanPicks).length ? { picks: cleanPicks } : {}),
            ...(data.age === "a65" ? { confirmedNoFall } : {}),
          },
        },
      );
      const n = res.parts?.length ?? 1;
      setNotice(n > 1
        ? `已发布第 ${data.currentSegment.week} 周 ${day} 日，拆成 ${n} 部分：手机上按顺序练，练完第 1 部分才开第 2 部分，要当天练完`
        : `已发布跟练课程「${res.envelope.course.name}」，手机端打开即可拉取跟练`);
      onRefreshProfiles();
      await load();
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleInvalidate = async (courseRecordId: string, name: string, parts = 1) => {
    const what = parts > 1 ? `${name}（${parts} 部分一起）` : `「${name}」`;
    const reason = window.prompt(`作废${what}？手机下次同步时会撤回，作废后不能恢复。\n写一句原因：`, "");
    if (reason === null) return;
    if (!reason.trim()) {
      setError("作废要写一句原因");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/api/profiles/${profile.id}/courses/${courseRecordId}/invalidate`, {
        method: "POST",
        body: { expectedVersion: data?.version, reason: reason.trim().slice(0, 200) },
      });
      setNotice(parts > 1 ? `已作废这一天的 ${parts} 部分：手机下次同步时会撤回` : "已作废这节课：手机下次同步时会撤回");
      await load();
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const rotateGroups = day && data ? data.pickGroupsByDay[day] ?? {} : {};
  const canManage = profile.canManage;
  // 阶段 9：每天估算多长、要不要拆（设计稿"排课：一天拆成几部分"）
  const preview = data?.dayPreview ?? {};
  const pending = !!choice && custom?.key !== choiceKey;
  const cur = choice ? (pending ? undefined : custom?.preview) : preview[day];
  const trainingWeek = Object.values(preview).some((p) => p.training);
  // 发布了的课：拆成几部分的按天归在一起（一起列、一起作废）
  const groups = (data?.activeCourses ?? []).reduce<{ key: string; rows: ScheduleResponse["activeCourses"] }[]>((acc, c) => {
    const key = c.parts > 1 ? `${c.batchId}|${c.segment}|${c.week}|${c.day}|${c.half}|${c.variant}` : c.id;
    const g = acc.find((x) => x.key === key);
    if (g) g.rows.push(c);
    else acc.push({ key, rows: [c] });
    return acc;
  }, []).map((g) => ({ ...g, rows: [...g.rows].sort((a, b) => a.part - b.part) }));

  return (
    <div class="stack" style={{ gap: "18px" }}>
      <div class="row-between">
        <div>
          <div class="eyebrow">排课中心</div>
          <h1 class="h1">
            {profile.code} · {data?.currentSegment ? `第 ${data.currentSegment.n} 段第 ${data.currentSegment.week} 周` : profile.product}
          </h1>
          <div class="row" style={{ marginTop: "6px" }}>
            <span class="tag ok">{profile.product}</span>
            {trainingWeek && <span class="tag info">这一周的课带呼吸练习和动作前讲解</span>}
            <span class="tag">时区：{profile.timezone}</span>
            {!canManage && <span class="tag info">只读视图</span>}
          </div>
        </div>
        <div class="row">
          <button class="btn" onClick={() => void load()} disabled={loading}>
            {loading ? "刷新中..." : "刷新"}
          </button>
          {canManage && (
            <button class="btn primary" onClick={handleGeneratePlan} disabled={busy}>
              生成 / 更新本周计划单
            </button>
          )}
        </div>
      </div>
      <ConsentHint profile={profile} onNavigate={onNavigate} />

      {data?.hasConflict && (
        <div class="banner danger" role="alert">
          <strong>存在未处理的不适、进度或当天状态冲突，当前已暂停发布新课程</strong>
          <span>
            {data.conflict?.message ?? "请先同步所有设备，到「评估与复盘」核对实际记录和进度依据。仍无法核实时保持停课。"}
          </span>
          <div class="row">
            <button class="btn small danger" onClick={() => onNavigate("assess")}>
              前往复盘核对
            </button>
            <button class="btn small" onClick={() => onNavigate("profiles")}>
              查看档案审计
            </button>
          </div>
        </div>
      )}

      {error && (
        <div class="banner danger" role="alert" style={{ whiteSpace: "pre-wrap" }}>
          {error}
        </div>
      )}
      {notice && <div class="banner ok">{notice}</div>}

      {data && !data.supportedForWorkout && (
        <div class="banner info">
          <strong>6–12 岁户外与游戏版（家长版）不导出手机跟练课程</strong>
          <span>该年龄段以亲子户外活动与游戏引导为主，请直接阅读家长指导文档。</span>
          <div>
            <button class="btn small primary" onClick={() => onNavigate("docs", profile.product ?? undefined)}>
              打开《{profile.product}》阅读
            </button>
          </div>
        </div>
      )}

      {/* 发布跟练课程卡片 */}
      {data?.supportedForWorkout && <MoveSearch key={profile.id} id={profile.id} />}
      {data?.supportedForWorkout && canManage && <DayPanel key={profile.id + ":" + data.version} id={profile.id} onChanged={() => { onRefreshProfiles(); void load(); }} />}
      {data && data.supportedForWorkout && canManage && (
        <div class="card">
          <div class="row-between">
            <div>
              <h2 class="h2">发布跟练课程到手机</h2>
              <div class="muted">严格按模板训练单、档案安全条件与当前进度确定性导出，自带免责声明与动作示意动图哈希。</div>
            </div>
          </div>

          <div class="day-cards" role="group" aria-label="训练日">
            {data.days.map((d) => {
              const pv = d === day ? cur : preview[d];
              return (
                <button key={d} type="button" class="day-card" aria-pressed={day === d} onClick={() => { setDay(d); setPicks({}); }}>
                  <span class="row-between" style={{ width: "100%", alignItems: "baseline" }}>
                    <span class="d">{d} 日</span>
                    {pv?.minutes != null && <span class="num muted" style={{ fontSize: "15px" }}>约 {pv.minutes} 分钟</span>}
                  </span>
                  {pv ? <span class="m">{pv.moves.join("、")}</span> : <span class="m">{d === day && pending ? "等待预览" : "没有可预览的跟练课，请核对计划单和排课条件"}</span>}
                  {pv && <span class={`chip ${pv.parts ? "choose" : ""}`}>{pv.parts ? `拆成 ${pv.parts.length} 部分` : "一节练完"}</span>}
                </button>
              );
            })}
          </div>

          {cur && <p class="hint">{cur.variants?.length ? "一并发布" + cur.variants.join("、") + "。开练前在手机上按当天情况选一个版本。涉及器材时须现场核对。同批版本一起作废。" : "这一天没有可单独播放的其他版本。培训、半量或原文无法确定做法时，照对应说明处理。"}</p>}
          {cur?.parts && (
            <div class="split-box">
              <div class="row" style={{ gap: "10px" }}>
                <strong style={{ fontSize: "17px" }}>拆成 {cur.parts.length} 部分，要当天练完</strong>
                <span class="muted" style={{ fontSize: "14px" }}>整节约 {cur.minutes} 分钟，超过上限；循环不拆，在动作之间拆</span>
              </div>
              <div class="split-parts">
                {cur.parts.map((pt, k) => {
                  const from = cur.parts!.slice(0, k).reduce((n, x) => n + x.moves.length, 0);
                  return (
                  <div key={pt.n} class="split-part">
                    <div class="row-between"><strong>第 {pt.n} 部分</strong><span class="num muted" style={{ fontSize: "15px" }}>约 {pt.minutes} 分钟</span></div>
                    <ol>
                      {cur.training && <li class="breath"><span class="n">·</span>呼吸练习</li>}
                      {pt.moves.map((m, i) => <li key={m}><span class="n num">{from + i + 1}</span>{m}{cur.training ? <span class="muted"> · 先讲解</span> : null}</li>)}
                    </ol>
                    {pt.follow.length > 0 && <div class="split-follow">照成品做{pt.follow.map((f,i) => <p key={i}>{f}</p>)}</div>}
                  </div>
                  );
                })}
              </div>
              <div class="muted">几部分算一次训练。每部分的热身、拉伸都照成品做。按当前选择估算，发布时重新核对。</div>
            </div>
          )}

          {cur && !cur.parts && cur.follow.length > 0 && <div class="split-follow">照成品做
            {cur.follow.map((f,i) => <p key={i}>{f}</p>)}
          </div>}
          <div class="grid-3">
            {Object.entries(rotateGroups).map(([group, moves]) => (
              <label class="field" key={group}>
                <span>轮换动作（{group}）</span>
                <select
                  value={picks[group] ?? ""}
                  onChange={(e) => setPicks({ ...picks, [group]: (e.target as HTMLSelectElement).value })}
                >
                  <option value="">按规则自动轮换</option>
                  {moves.map((mv) => (
                    <option key={mv} value={mv}>
                      {mv}
                    </option>
                  ))}
                </select>
              </label>
            ))}

            <div class="stack" style={{ justifyContent: "center" }}>
              <label class="check">
                <input type="checkbox" checked={half} onChange={(e) => setHalf((e.target as HTMLInputElement).checked)} />
                <span>半量课（中断后回来的第一次：组数减半向上取整，次数、秒数、休息不变）</span>
              </label>
            </div>
          </div>

          {data.age === "a65" && (
            <div class="banner warn">
              <label class="check">
                <input
                  type="checkbox"
                  checked={confirmedNoFall}
                  onChange={(e) => setConfirmedNoFall((e.target as HTMLInputElement).checked)}
                />
                <span>
                  <strong>65 岁以上发课前必确认</strong>：本人或家人确认最近未发生摔倒、差点摔倒或头晕
                </span>
              </label>
            </div>
          )}

          <div class="row">
            <button
              class="btn primary"
              onClick={handlePublish}
              disabled={busy || pending || !day || data.hasConflict || (data.age === "a65" && !confirmedNoFall)}
            >
              {busy ? "发布中..." : `发布第 ${data.currentSegment?.week ?? 1} 周 ${day} 日课程${cur?.parts ? `（${cur.parts.length} 部分）` : ""}`}
            </button>
          </div>
        </div>
      )}

      {/* 活跃课程 & 计划单 */}
      <div class="grid-2">
        <div class="card">
          <div class="row-between">
            <h2 class="h2">当前可跟练课程（{data?.activeCourses.length ?? 0}）</h2>
          </div>
          {!data?.activeCourses.length ? (
            <p class="muted">暂无已发布活跃课程。先完成入门评估后，即可在上方选择训练日一键发布。</p>
          ) : (
            <div class="stack">
              {groups.map((g) => {
                const c = g.rows[0];
                const details = (
                  <>
                  {c.envelope.follow.length > 0 && (
                      <div class="muted">
                        <strong>照成品做（不在跟练里）：</strong>
                        {c.envelope.follow
                          .map((item: any) =>
                            typeof item === "string" ? item : [item?.name, item?.reason ?? item?.text].filter(Boolean).join("："),
                          )
                          .filter(Boolean)
                          .join("；")}
                      </div>
                    )}
                    <CourseChecks checks={c.envelope.checks ?? []} />
                    {c.envelope.notes.length > 0 && (
                      <div class="muted">
                        <strong>注意事项：</strong>
                        {c.envelope.notes
                          .map((item: any) =>
                            typeof item === "string" ? item : [item?.name, item?.reason ?? item?.text].filter(Boolean).join("："),
                          )
                          .filter(Boolean)
                          .join("；")}
                      </div>
                    )}

                  </>
                );
                if (c.parts <= 1) {
                  return (
                    <div class="card-soft" key={g.key}>
                      <div class="row-between">
                        <strong>{c.envelope.course.name}</strong>
                        <div class="row">
                          <span class="tag ok">第 {c.week} 周 · {c.day} 日{c.half ? " · 半量" : ""}{c.variant ? " · " + variantName(c.variant) : ""}</span>
                          {canManage && (
                            <button class="btn small danger" onClick={() => void handleInvalidate(c.id, c.envelope.course.name)} disabled={busy}>
                              作废
                            </button>
                          )}
                        </div>
                      </div>
                      {details}
                    </div>
                  );
                }
                // 拆成几部分的一天：一起列、一起作废
                return (
                  <div class="part-group" key={g.key}>
                    <div class="part-group-head">
                      <span class="row" style={{ gap: "10px" }}>
                        <strong style={{ fontSize: "16px" }}>第 {c.week} 周 · {c.day} 日{c.half ? " · 半量" : ""}{c.variant ? " · " + variantName(c.variant) : ""}</strong>
                        <span class="chip choose">拆成 {c.parts} 部分 · 要当天练完</span>
                      </span>
                      {canManage && (
                        <button class="btn small danger" onClick={() => void handleInvalidate(c.id, `第 ${c.week} 周 ${c.day} 日`, c.parts)} disabled={busy}>
                          作废这一天（{c.parts} 部分一起）
                        </button>
                      )}
                    </div>
                    {g.rows.map((r) => (
                      <div class="part-row" key={r.id}>
                        <span class="part-n num">{r.part}</span>
                        <span style={{ flex: "1 1 260px" }}>{r.envelope.course.name}</span>
                        <span class="muted" style={{ fontSize: "13px" }}>{r.envelope.course.blocks.flatMap((b) => b.items.map((it) => it.name)).join("、")}</span>
                        <CourseChecks checks={(r.envelope.checks ?? []).filter(k => k.kind === "level")} />
                        {r.envelope.follow.length > 0 && (
                          <span class="muted" style={{ flexBasis: "100%", fontSize: "13px" }}>照成品做：{r.envelope.follow.map((f: any) => (typeof f === "string" ? f : [f?.name, f?.reason].join(" · "))).filter(Boolean).join("、")}</span>
                        )}
                      </div>
                    ))}
                    <div class="part-row" style={{ flexDirection: "column", alignItems: "flex-start" }}>
                      <CourseChecks checks={(c.envelope.checks ?? []).filter(k => k.kind !== "level")} />
                      {c.envelope.notes.length > 0 && (
                        <div class="muted"><strong>注意事项：</strong>{c.envelope.notes.map((item: any) => (typeof item === "string" ? item : item?.name)).filter(Boolean).join("；")}</div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {data && data.invalidatedCourses.length > 0 && (
            <div class="stack" style={{ marginTop: "8px" }}>
              <h3 class="h3">作废了的课（手机同步时会撤回）</h3>
              {data.invalidatedCourses.map((ic) => (
                <div class="banner warn" key={ic.id}>
                  <span>
                    第 {ic.segment} 段第 {ic.week} 周 {ic.day} 日{ic.half ? "（半量）" : ""} —{" "}
                    {ic.invalidatedReason || "规则已变更"}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div class="card">
          <div class="row-between">
            <h2 class="h2">本周个人计划单</h2>
            <button class="btn small" onClick={() => onNavigate("docs")}>查看历史计划和资料</button>
            {canManage && (
              <button class="btn small" onClick={handleGeneratePlan} disabled={busy}>
                重新生成
              </button>
            )}
          </div>
          {planDoc ? (
            <MarkdownView content={planDoc} />
          ) : (
            <p class="muted">暂无适用的本周计划单。旧单可在历史资料中查看。{canManage && "完成入门评估后，可重新生成本周安排。"}</p>
          )}
        </div>
      </div>

      {/* 近期手机同步练习记录 */}
      <div class="card">
        <h2 class="h2">近期练习记录（{data?.recentSessions.length ?? 0}）</h2>
        {!data?.recentSessions.length ? (
          <p class="muted">暂无练习记录。手机端完成跟练并同步后会自动显示在这里。</p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table class="tbl">
              <thead>
                <tr>
                  <th>开始时间</th>
                  <th>课程标识</th>
                  <th>状态标记</th>
                </tr>
              </thead>
              <tbody>
                {data.recentSessions.map((s) => (
                  <tr key={s.id}>
                    <td>{s.started_at.replace("T", " ").slice(0, 16)}</td>
                    <td><code>{s.course_id}</code></td>
                    <td class="row">
                      {s.has_symptoms === 1 ? <span class="tag danger">记录了不适</span> : <span class="tag ok">无不适</span>}
                      {s.edited === 1 && <span class="tag warn">已调整，不作加量依据</span>}
                      {s.stale_course === 1 && <span class="tag warn">基于旧版课</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
