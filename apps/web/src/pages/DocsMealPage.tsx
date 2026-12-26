import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { MarkdownView } from "../components/MarkdownView.tsx";
import { DocumentPreview } from "../components/DocumentPreview.tsx";
import { ApiError, apiRequest, formatApiError } from "../lib/api.ts";
import { newDocumentDraft, savedDocument } from "../lib/document-draft.ts";
import { householdLabel } from "../lib/household.ts";
import type { ProfileSummary, TabId } from "../types.ts";

const names = { plan: "个人计划单", menu: "菜单", monthly_summary: "月度总结" };
type Kind = keyof typeof names;
type Editable = Exclude<Kind, "plan">;
type Navigate = (tab: TabId) => void;
export type DocumentHint = string | { topic: "sleep" | "food" };
interface SavedDoc {
  id: string;
  docType: string;
  title: string;
  contentMd: string;
  currentPlan: boolean;
  readonlyLegacy: boolean;
  archivedSegment: number | null;
  segment: number | null;
  week: number | null;
  weekStart: string | null;
  updatedAt: string;
}
interface Library {
  version: number;
  dietNote?: string;
  documents: SavedDoc[];
  household?: string[];
  householdNeedsReview?: boolean;
}

export function DocsMealPage({profile, initialDocHint, onNavigate, readHistory}: {
  readHistory?:boolean;
  profile: ProfileSummary | null;
  initialDocHint?: DocumentHint | null;
  onNavigate: Navigate;
}) {
  const topic = typeof initialDocHint === "object" && initialDocHint?.topic;
  return <div class="stack" style={{ gap:"18px" }}>
    <h1 class="h1">档案资料、饮食与模板</h1>
    {topic && <div class="row-between">
      <strong>{topic === "sleep" ? "先看作息" : "先看饮食"} · 浏览原文不会建档或开始训练</strong>
      <button class="btn" onClick={() => onNavigate("schedule")}>返回排课中心</button>
    </div>}
    {initialDocHint && <Templates hint={initialDocHint} />}
    {profile
      ? <ProfileDocs readHistory={readHistory} key={profile.id} profile={profile} onNavigate={onNavigate} />
      : topic ? null : <p>选定档案后，这里会显示个人资料。</p>}
    {!readHistory && !initialDocHint && <Templates />}
  </div>;
}

function Templates({hint}: {hint?: DocumentHint}) {
  const topic = typeof hint === "object" ? hint.topic : null;
  const [meta, setMeta] = useState<{version:string; docs:string[]} | null>(null);
  const [selected, setSelected] = useState("");
  const [content, setContent] = useState("");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const reader = useRef<HTMLDivElement>(null);
  const [found, setFound] = useState(false);

  useEffect(() => {
    let current = true;
    setError("");
    setContent("");
    setMeta(null);
    setSelected("");
    apiRequest<NonNullable<typeof meta>>("/api/templates/meta").then(m => {
      if (!current) return;
      if (!Array.isArray(m.docs) || !m.docs.every(name => typeof name === "string")) throw Error("模板目录无法读取。");
      setMeta(m);
      // 未选年龄段或找不到指定材料时只给目录，不取其他人的默认成品。
      setSelected(topic === "food" ? m.docs.find(name => /^全家餐饮模板(?:\.md)?$/.test(name)) ?? ""
        : topic === "sleep" ? "" : typeof hint === "string" && m.docs.includes(hint) ? hint : m.docs[0] ?? "");
    }).catch(e => { if (current) setError(formatApiError(e)); });
    return () => { current = false; };
  }, [hint, reload]);

  useEffect(() => {
    if (!selected) return;
    let current = true;
    setError("");
    apiRequest<{content:string}>(`/api/templates/docs/${encodeURIComponent(selected)}`)
      .then(d => {
        if (!current) return;
        if (!d.content?.trim()) throw Error("未能读取模板正文。");
        setContent(d.content);
      })
      .catch(e => { if (current) setError(formatApiError(e)); });
    return () => { current = false; };
  }, [selected]);

  useLayoutEffect(() => {
    const view = reader.current;
    if (!view) return;
    const heading = topic === "sleep" && content && Array.from(view.querySelectorAll("h2")).find(h => h.textContent?.includes("每日作息"));
    setFound(!!heading);
    // 只在正文容器里定位。保留完整原文以及顶部的模板选择、版本和声明。
    view.scrollTop = heading ? view.scrollTop + heading.getBoundingClientRect().top - view.getBoundingClientRect().top : 0;
  }, [content, topic]);

  return <section class="card" style={{minWidth:0}}>
    <div class="row-between">
      <div>
        <h2 class="h2">计划模板原文（只读 · 版本 {meta?.version ?? "-"}）</h2>
        <div class="muted">{topic === "sleep" ? "请选择对应年龄段和场地的计划，查看“每日作息”。" :
          topic === "food" ? "在这里浏览全家餐饮模板。保存个人菜单前需选择可管理的档案，核对人数和菜单须知。" :
          "含家长版、热身和放松、附册、官方食养指南与全家餐饮模板。"}</div>
      </div>
      <select aria-label="选择模板" style={{width:"100%",maxWidth:"340px"}} value={selected}
        onChange={e => { setContent(""); setSelected(e.currentTarget.value); }}>
        {!selected && <option value="" disabled>{meta ? "选择模板" : "读取目录中"}</option>}
        {meta?.docs.map(name => <option key={name}>{name}</option>)}
      </select>
    </div>
    {error && <div role="alert" class="banner danger">{error}
      <div><button class="btn small" onClick={() => setReload(n => n + 1)}>重新读取模板目录</button></div>
    </div>}
    {meta && (!meta.docs.length || topic === "food" && !selected) && <div role="status">
      {meta.docs.length ? "未找到全家餐饮模板，可在目录里选择其他资料。" : "当前模板目录为空，请核对已加载的模板。"}
    </div>}
    {topic === "sleep" && content && (found
      ? <div role="status">已定位到每日作息。<button class="btn small" onClick={() => reader.current?.scrollTo({top:0})}>回到原文开头</button></div>
      : <div role="status">未找到“每日作息”章节。请查看原文，或从上方目录另选计划。</div>)}
    <div ref={reader} style={{maxHeight:"620px",overflow:"auto"}}>
      {content && <MarkdownView content={content} />}
    </div>
  </section>;
}

function description(d: SavedDoc) {
  const week = d.segment && d.week ? `第 ${d.segment} 段第 ${d.week} 周` : "";
  return [d.title,week,d.weekStart,new Date(d.updatedAt).toLocaleString()].filter(Boolean).join(" · ");
}

function ProfileDocs({profile,onNavigate,readHistory}: {profile:ProfileSummary; readHistory?:boolean; onNavigate:Navigate}) {
  const active = !readHistory && profile.identityState === "active";
  const path = `/api/profiles/${profile.id}/documents`;
  const [library,setLibrary] = useState<Library | null>(null);
  const [kind,setKind] = useState<Kind>("plan");
  const [selected,setSelected] = useState("");
  const [edit,setEdit] = useState<Editable>("menu");
  const [drafts,setDrafts] = useState({menu:{title:"第1周",body:""},monthly_summary:{title:"",body:""}});
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [notice,setNotice] = useState("");
  // 同一档案的版本只会前进。即使父级摘要尚未刷新，也不能在冲突后重新用旧版本保存。
  const minimumVersion = useRef(0);
  const draft = drafts[edit];
  const title = draft.title.trim().replace(/[/\\]+/g,"-");
  const prepared = newDocumentDraft(draft.body);
  const docs = (library?.documents ?? []).filter(d => d.docType === kind);
  const current = docs.find(d => d.id === selected) ?? docs[0];
  const matches = (library?.documents ?? []).filter(d => d.docType === edit && d.title === title);
  const members = library?.household ?? [];
  const needsMembers = !!library?.householdNeedsReview || !members.includes(profile.age ?? "");
  const canEdit = active && profile.canManage && !profile.withdrawRequestedAt && !profile.adultPending;
  const dietNote = canEdit && library && library.version >= profile.version ? library.dietNote : null;
  const stale = active && !!library && library.version < profile.version;
  const canSave = canEdit && !stale && !!library?.version && !!title && prepared.hasBody && !busy && (edit !== "menu" || !needsMembers);

  async function load(afterSave = false, conflict = false) {
    setBusy(true);
    setError("");
    try {
      const saved=await apiRequest<Library>(path);
      // 历史只读入口可能只返回原件。只有允许写入时才要求本次档案版本。
      if (!Array.isArray(saved?.documents) || (canEdit && (!Number.isSafeInteger(saved.version) || saved.version < 1)))
        throw new Error("无法读取资料列表。");
      if (canEdit && saved.version < Math.max(profile.version, minimumVersion.current)) throw new Error("资料仍是旧版本。");
      if (canEdit) minimumVersion.current = saved.version;
      setLibrary(saved);
      if (conflict) setError(`档案已更新，本次${names[edit]}未保存。草稿已保留，请核对最新资料后再保存。`);
      const recent=saved.documents[0];
      if (readHistory && recent && recent.docType in names) {
        setKind(recent.docType as Kind);
        setSelected(recent.id);
      }
    }
    catch (e) {
      setLibrary(null);
      const retry = readHistory ? "请点上方「刷新资料」。" : "请点上方「刷新资料，保留草稿」。";
      const result = conflict ? `本次${names[edit]}未保存，草稿已保留。未能读取最新资料。`
        : afterSave ? "资料已保存，列表暂未更新，无需再提交。" : "";
      setError(result + formatApiError(e) + " " + retry);
    }
    finally { setBusy(false); }
  }
  // 整个组件按档案重建。切换成员后，旧请求只能更新已卸载的组件。
  useEffect(() => { void load(); }, [path]);
  // 跨端更新只重读列表，保留本人正编辑的标题和正文。保存回执后的列表可以先于父级摘要更新。
  useEffect(() => { if (stale && !busy) void load(); }, [stale, busy]);

  async function save(e:Event) {
    e.preventDefault();
    if (!canSave || !library) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const saved = await apiRequest<unknown>(path,{method:"POST",body:{
        expectedVersion:library.version,docType:edit,title,contentMd:prepared.content,
      }});
      if (!savedDocument(saved, library.version)) throw new Error("缺少有效保存回执");
      minimumVersion.current = saved.version;
      setNotice(`已保存${names[edit]}「${title}」。原有资料保留。`);
      setKind(edit);
      setSelected(saved.id);
      setDrafts({...drafts,[edit]:{title:"",body:""}});
      await load(true);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === "VERSION_CONFLICT") {
        const current = (err.details as { currentVersion?: number } | undefined)?.currentVersion;
        minimumVersion.current = Math.max(library.version + 1, Number.isSafeInteger(current) ? current! : 0);
        setLibrary(null);
        if (edit === "menu" && kind === "monthly_summary") setKind("menu");
        await load(false, true);
      } else if (err instanceof ApiError && err.status < 500 && err.status !== 408) setError(formatApiError(err));
      else {
        setLibrary(null);
        setKind(edit);
        setSelected("");
        setError("还不能确认资料是否已保存。草稿已保留，请点「刷新资料，保留草稿」核对已保存资料，先不要重复提交。");
      }
    }
    finally { setBusy(false); }
  }

  return <>
    <div class="row-between">
      <h2 class="h2">{profile.code} 的资料</h2>
      <button class="btn small" disabled={busy} onClick={() => void load()}>{readHistory ? "刷新资料" : "刷新资料，保留草稿"}</button>
      {readHistory ? <button class="btn small" onClick={() => onNavigate("schedule")}>返回排课中心</button> : active
        ? <button class="btn small" onClick={() => onNavigate("assess")}>去评估与周复盘</button>
        : <button class="btn small" onClick={() => onNavigate("profiles")}>返回家庭与档案查阅记录</button>}
    </div>
    {error && <div class="banner danger" role="alert" style={{whiteSpace:"pre-wrap"}}>{error}</div>}
    {notice && <div class="banner ok" role="status">{notice}</div>}
    <div class={(profile.canManage && active) ? "grid-2" : "stack"}>
      <section class="card" style={{minWidth:0,overflowWrap:"anywhere"}}>
        <h2 class="h2">已保存资料（只读）</h2>
        <div class="pills" role="group" aria-label="浏览资料">
          {(Object.keys(names) as Kind[]).filter(k => profile.canManage || k === "plan").map(k =>
            <button key={k} class="pill" aria-pressed={kind === k} onClick={() => {setKind(k);setSelected("");}}>{names[k]}</button>)}
        </div>
        {dietNote && kind !== "monthly_summary" && <div class="notice warn">
          <strong>当前饮食安排</strong>　{dietNote} 历史原文保留，不沿用其中的个人份量增减。
        </div>}
        {current ? <>
          <label class="field">
            <span>选择{names[kind]}（共 {docs.length} 份）</span>
            <select style={{maxWidth:"100%"}} value={current.id} onChange={e => setSelected(e.currentTarget.value)}>
              {docs.map((d,i) => <option key={d.id} value={d.id}>{i+1}. {description(d)}</option>)}
            </select>
          </label>
          <strong>{description(current)}</strong>
          {stale ? <p class="notice warn">资料已有更新，暂不沿用旧单。请刷新资料，保留草稿。</p> :
            active && current.currentPlan ? <span class="tag">适用的本周计划单</span> :
            <p class="muted">{current.readonlyLegacy || current.archivedSegment != null ? "已归档或来自旧版。":"保存时的原文。"}
              {active ? "使用前请按当前档案、家庭人数和最新规则核对。历史计划不能直接用来开练。" : "这份档案只供查阅，请勿据此开练。"}</p>}
          <div key={current.id} style={{maxHeight:"520px",overflow:"auto"}}>
            <MarkdownView content={current.contentMd} />
          </div>
        </> : <p class="muted">{library ? `暂无${names[kind]}。` : "资料尚未载入。"}</p>}
        {active && kind === "plan" && <button class="btn small" onClick={() => onNavigate("schedule")}>到排课中心查看本周安排</button>}
      </section>

      {canEdit && <form class="card" style={{minWidth:0}} onSubmit={save}>
        <h2 class="h2">{edit === "menu" ? "保存全家一周菜单" : "写月度总结"}（{profile.code}）</h2>
        <div class="pills" role="group" aria-label="新写资料">
          {(["menu","monthly_summary"] as const).map(k => <button type="button" key={k} class="pill" disabled={busy && !!library}
            aria-pressed={edit === k} onClick={() => {setEdit(k);setError("");setNotice("");}}>写{names[k]}</button>)}
        </div>
        {edit === "menu" && <>
          {dietNote && <p class="notice plain">全家菜单只写共用菜谱，不写个人增减份量或身体情况。个人饮食按已有要求执行。</p>}
          {library && <p>{needsMembers ? "保存菜单前，请先补齐并核对一起吃饭的人数，含本人。" :
            `含本人共 ${members.length} 人（${householdLabel(members)}）。`}</p>}
          <p class="muted">首次保存前请按档案角色分别确认菜单的安全须知。标题和正文按全家年龄段检查。</p>
          <button class="btn small" type="button" onClick={() => onNavigate("profiles")}>去家庭与档案核对人数和告知</button>
        </>}
        <label class="field">
          <span>{names[edit]}标题</span>
          <input required maxLength={80} disabled={busy && !!library} value={draft.title}
            onInput={e => setDrafts({...drafts,[edit]:{...draft,title:e.currentTarget.value}})} />
        </label>
        <label class="field">
          <span>{edit === "menu" ? "菜单与采购清单正文" : "月度总结正文"}</span>
          <textarea required rows={8} disabled={busy && !!library} value={draft.body} aria-describedby="doc-hint" aria-invalid={!!prepared.error}
            onInput={e => setDrafts({...drafts,[edit]:{...draft,body:e.currentTarget.value}})} />
        </label>
        <div id="doc-hint" class="muted">保存时自动添加完整声明。切换档案或离开本页会清空未保存的草稿。</div>
        {draft.body.trim() && <DocumentPreview key={edit} draft={prepared} requireBody />}
        {matches.length > 0 && <p role="status">同名{names[edit]}已有 {matches.length} 份。全部保留，本次另存一份。</p>}
        <button class="btn primary" disabled={!canSave} type="submit">
          {busy ? "请稍候" : (matches.length ? "另存同名" : "检查并保存") + names[edit]}
        </button>
      </form>}
    </div>
  </>;
}
