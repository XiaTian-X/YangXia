import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { finishLogout, pendingLogout, rememberLogout, returnToLogin, takeLoginNotice } from "./lib/logout.ts";
import { useScheduleTask } from "./components/ScheduleTask.tsx";
import { DeclarationHelp } from "./components/DeclarationHelp.tsx";
import { controlsIdentity, healthPaused, relationship, suspendedHint } from "./lib/identity.ts";
import { ApiError, abandonPage, apiRequest, bindSession, notifyOtherTabs, onIdentityChange } from "./lib/api.ts";
import { HistoryPanel } from "./pages/HistoryPanel.tsx";
import { AdminOpsPage } from "./pages/AdminOpsPage.tsx";
import { AgentChatPage } from "./pages/AgentChatPage.tsx";
import { AssessReviewPage } from "./pages/AssessReviewPage.tsx";
import { DocsMealPage, type DocumentHint } from "./pages/DocsMealPage.tsx";
import { FamilyProfilesPage } from "./pages/FamilyProfilesPage.tsx";
import type { ReviewHandoff } from "./pages/review-handoff.ts";
import { SchedulePage } from "./pages/SchedulePage.tsx";
import { OpenOriginal } from "./pages/OpenOriginal.tsx";
import { SetupLoginView } from "./pages/SetupLoginView.tsx";
import { DECLARATION_TEXT, type AuthMe, type ProfileSummary, type ScheduleCheckItem, type SetupStatusResponse, type TabId } from "./types.ts";

const NAV_ITEMS: { id: TabId; label: string; adminOnly?: boolean }[] = [
  { id: "schedule", label: "排课中心" },
  { id: "assess", label: "评估与复盘" },
  { id: "profiles", label: "家庭与档案" },
  { id: "docs", label: "饮食与模板" },
  { id: "agent", label: "养夏助手" },
  { id: "admin", label: "系统管理", adminOnly: true },
];

const OPEN_ORIGINAL = "#/open";
const CHOOSE_ORIGINAL = "#/open/choose";
const MOVE_ORIGINAL = "#/reschedule";
const CHOOSE_MOVE = "#/reschedule/choose";
const originalRoute = () => [OPEN_ORIGINAL, CHOOSE_ORIGINAL, MOVE_ORIGINAL, CHOOSE_MOVE].includes(window.location.hash);
const calendarRecovery = "如刚在排课，未保存的修改和本页核对信息可能丢失。已发出的请求不会撤销或重发。联网后请用原账号回到「排课中心 → 周课表」，按原日期逐项核对已发布的安排和已存草稿，请勿重复提交。";

export function App() {
  const [rescheduling] = useState(() => [MOVE_ORIGINAL, CHOOSE_MOVE].includes(window.location.hash));
  const chooseRoute = rescheduling ? CHOOSE_MOVE : CHOOSE_ORIGINAL;
  const [opening, setOpening] = useState<"account" | "loading" | "choose" | null>(
    () => originalRoute() ? "account" : null,
  );
  const [booting, setBooting] = useState(true);
  const [loginNotice, setLoginNotice] = useState("");
  const [initialized, setInitialized] = useState(true);
  const [me, setMe] = useState<AuthMe | null>(null);
  const [profiles, setProfiles] = useState<ProfileSummary[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState<string>("");
  const [tab, setTab] = useState<TabId>("schedule");
  const [docHint, setDocHint] = useState<DocumentHint | null>(null);
  // 处理入口只存在当前网页内，切换档案或授权后不沿用另一人的待办。
  const [reviewReturn, setReviewReturn] = useState<{ scope: string; value: ReviewHandoff }>();
  const [calendarDirty, setCalendarDirty] = useState<boolean | "checking" | "draft" | "return" | "returnChecking">(false);
  const [waitingNetwork, setWaitingNetwork] = useState(false);
  const calendarOpen = useRef(false);
  useLayoutEffect(() => { calendarOpen.current = tab === "schedule" && !!calendarDirty; }, [tab, calendarDirty]);
  const [reviewDirty, setReviewDirty] = useState(false);
  useLayoutEffect(() => { setReviewDirty(false); }, [selectedProfileId, tab]);
  const [task, setTask] = useState<{scope:string; item:ScheduleCheckItem}>();
  const [wizardActive,setWizardActive]=useState(false);
  const [fromPending, setFromPending] = useState(false);
  const [resumeId, setResumeId] = useState<string>();
  const [moreOpen, setMoreOpen] = useState(false);
  // 健康信息会发给谁（照服务商设置，和告知一样，不看有没有 Key）：没配置大模型是 null，没读到是 undefined（不写）
  const [sendsTo, setSendsTo] = useState<string | null | undefined>(undefined);

  const [lock, setLock] = useState("");
  // 身份变化可能被多个通道通知。后续通知更新登录提示，保留原页关闭时的通用核对指路。
  const [recoverCalendar, setRecoverCalendar] = useState(false);
  const [exiting, setExiting] = useState(false);
  const closed = useRef(false);
  const shell = useRef<HTMLDivElement>(null);
  const suspended = useRef(false);
  const requests = useRef(0);
  const recipientRequest = useRef(0);
  const latest = useRef<ProfileSummary[]>([]);
  const hide = () => { if (shell.current) shell.current.hidden = true; };
  const close = (message: string, lostCalendar = false) => {
    hide();
    closed.current = true;
    abandonPage();
    latest.current = [];
    setMe(null);
    setProfiles([]);
    if (lostCalendar) setRecoverCalendar(true);
    setLock(message);
  };
  const changed = () => {
    if (!closed.current) close("登录或档案权限已变化，旧页面已关闭。请重新进入并核对账号。", calendarOpen.current);
  };
  function showProfiles(list: ProfileSummary[]) {
    latest.current = list;
    setProfiles(list);
    if (!opening) setSelectedProfileId(prev => list.some(p => p.id === prev) ? prev : fromPending ? "" : list[0]?.id ?? "");
  }
  const loadProfiles = async (signal?: AbortSignal) => {
    const ticket = ++requests.current;
    try {
      const res = await apiRequest<{ profiles: ProfileSummary[] }>("/api/profiles", { signal });
      if (!closed.current && ticket === requests.current) showProfiles(res.profiles);
    } catch {
      if (!closed.current && ticket === requests.current) close("无法核实档案权限，请联网后重试。", calendarOpen.current);
    }
  };

  const loadSendsTo = async () => {
    const ticket = ++recipientRequest.current;
    try {
      const r = await apiRequest<{ providerName: string | null; providerRegion: string | null }>("/api/agent/info");
      if (closed.current || ticket !== recipientRequest.current) return;
      setSendsTo(r.providerName ? `「${r.providerName}」（${r.providerRegion ?? "在哪没有声明"}）` : null);
    } catch {
      if (!closed.current && ticket === recipientRequest.current) setSendsTo(undefined);
    }
  };

  const logout = async (id = me?.session.id) => {
    if (!id) return;
    close("正在核实退出…");
    setExiting(true);
    try {
      rememberLogout(id);
      notifyOtherTabs();
      const result = await finishLogout(id);
      notifyOtherTabs();
      if (result === "revoked") returnToLogin("已退出原会话。");
      else {
        const reason = result === "changed" ? "浏览器已切换登录，未操作新账号。" : "当前登录凭据已丢失或失效。";
        setLock(reason + "无法确认原会话是否已退出，请勿交出设备。请用原账号登录，在“家庭与档案”的“登录和绑定的设备”中核对。如果原设备仍在列表中，请让它下线。");
      }
    } catch {
      setLock("尚未确认退出，请勿交给他人。联网后重试。");
    } finally { setExiting(false); }
  };

  const boot = async () => {
    setBooting(true);
    try {
      if (pendingLogout()) {
        close("尚未确认退出，请勿交给他人。联网后重试。");
        return;
      }
      const notice = takeLoginNotice();
      if (notice) {
        setLoginNotice(notice);
        return;
      }
      const status = await apiRequest<SetupStatusResponse>("/api/setup/status");
      setInitialized(!status.needsSetup);
      if (status.needsSetup) return;
      let who: AuthMe;
      try { who = await apiRequest<AuthMe>("/api/auth/me"); }
      catch (err) {
        if (err instanceof ApiError && err.status === 401) return;
        throw err;
      }
      bindSession(who.session.id);
      void apiRequest("/api/auth/refresh", { method: "POST" }).catch(() => {});
      if (!opening) await Promise.all([loadProfiles(), loadSendsTo()]);
      if (!closed.current) setMe(who);
    } catch {
      if (!closed.current) close("无法核实登录和档案权限，请联网后重试。");
    } finally { setBooting(false); }
  };

  useEffect(() => {
    const stop = onIdentityChange(() => {
      if (closed.current) setLock("登录状态已变，请重新核实。");
      else changed();
    });
    // 在同一标签打开通用入口也需清空此前的选择，重新核对网页账号。
    const reopen = () => {
      if (originalRoute()) {
        hide();
        closed.current = true;
        abandonPage();
        window.location.reload();
      }
    };
    window.addEventListener("hashchange", reopen);
    void boot();
    return () => {
      window.removeEventListener("hashchange", reopen);
      stop();
    };
  }, []);

  useLayoutEffect(() => {
    if (!me) return;
    let round = 0;
    let wait: { timeout: ReturnType<typeof setTimeout>; grantId: string } | undefined;
    const failed = () => {
      if (!closed.current) close("无法核实登录和档案权限，请联网后重试。", calendarOpen.current || wait !== undefined);
    };
    const suspend = () => { round++; suspended.current=true; hide(); };
    const verify = async () => {
      suspend();
      // 浏览器可能先恢复焦点，稍后才派发 hashchange。不要用上次的确认重读档案。
      const reopening = () => !opening ? originalRoute() : opening !== "account" && [OPEN_ORIGINAL,MOVE_ORIGINAL].includes(window.location.hash);
      if (document.hidden || closed.current || reopening()) return;
      const ticket = round;
      // 回到页面先核对权限。没有变化时保留正在填写的内容。
      const rights = (list: ProfileSummary[]) => JSON.stringify(list.map(p =>
        [p.id, p.grantId, p.identityState, p.canManage, p.ownerUserId, p.memberUserId, p.adultPending]).sort());
      const ownCalendar = (p?: ProfileSummary) => p?.id === selectedProfileId && p.canManage && !p.isManaged &&
        p.ownerUserId === me.user.id && p.identityState === "active" && !p.adultPending && !healthPaused(p);
      try {
        // 本人原标签明确离线时，遮挡着等网络片刻。只延后核权，不允许旧页操作，核权失败仍永久关闭。
        const selected = latest.current.find(ownCalendar);
        if (navigator.onLine === false && calendarOpen.current && !pendingLogout() && selected?.grantId) {
          if (!wait) {
            setWaitingNetwork(true);
            wait = { timeout: setTimeout(failed, 30000), grantId: selected.grantId };
          }
          return;
        }
        const [who, result] = await Promise.all([
          apiRequest<AuthMe>("/api/auth/me"),
          opening === "account" || opening === "loading" ? null : apiRequest<{profiles:ProfileSummary[]}>("/api/profiles"),
        ]);
        if (ticket !== round || closed.current || reopening()) return;
        if (pendingLogout() || who.session.id !== me.session.id || who.user.id !== me.user.id ||
            (wait && result?.profiles.find(ownCalendar)?.grantId !== wait.grantId) ||
            who.user.role !== me.user.role || who.isTeen !== me.isTeen || (result && rights(result.profiles) !== rights(latest.current))) {
          changed();
        } else if (shell.current) {
          clearTimeout(wait?.timeout);
          wait = undefined;
          setWaitingNetwork(false);
          // 相同权限下仍可能有异地补答、确认或撤回。使用新摘要，保留正在填写的表单。
          if (result && JSON.stringify(result.profiles)!==JSON.stringify(latest.current)) showProfiles(result.profiles);
          if (result) void loadSendsTo();
          suspended.current=false;
          shell.current.hidden = false;
          // 撤回或缺健康确认时，不再唤醒旧排课页的读取动作。
          if (!result || !result.profiles.some(p=>p.id===selectedProfileId && healthPaused(p))) {
            window.dispatchEvent(new Event("yangxia-schedule-refresh"));
          }
        }
      } catch {
        if (ticket === round) failed();
      }
    };
    const online = () => { if (wait !== undefined) void verify(); };
    const restore = (event: PageTransitionEvent) => { if (event.persisted) void verify(); };
    window.addEventListener("pagehide", suspend);
    window.addEventListener("pageshow", restore);
    window.addEventListener("focus", verify);
    window.addEventListener("online", online);
    document.addEventListener("visibilitychange", verify);
    if (document.hidden) suspend();
    // 选档列表与身份核验可能交错完成。旧核验在 effect 清理时失效，新页面须重新核实再解除遮挡。
    else if (suspended.current) void verify();
    return () => {
      round++;
      clearTimeout(wait?.timeout);
      window.removeEventListener("pagehide", suspend);
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("focus", verify);
      window.removeEventListener("online", online);
      document.removeEventListener("visibilitychange", verify);
    };
  }, [me, opening, fromPending, selectedProfileId]);

  const selectedProfile = profiles.find((p) => p.id === selectedProfileId) ?? null;
  const scope = selectedProfile && selectedProfile.id + ":" + selectedProfile.grantId;
  const goal = useScheduleTask(scope && scope === task?.scope ? task.item : undefined);

  if (lock) return <div key="locked" class="auth-wrap"><div class="card auth-card">
    <p role="alert">{lock}{recoverCalendar && calendarRecovery}</p>
    {!exiting && (pendingLogout()
      ? <button class="btn primary" onClick={() => void logout(pendingLogout())}>重试退出</button>
      : <button class="btn primary" onClick={() => window.location.reload()}>重新进入</button>)}
  </div></div>;

  if (booting) {
    return (
      <div class="auth-wrap">
        <div class="card auth-card">正在连接养夏服务端...</div>
      </div>
    );
  }

  if (!me) {
    if (opening && !initialized) return <div class="auth-wrap"><main class="card auth-card">
      <h1 class="h1">请核对原站点</h1>
      <div class="banner info">{DECLARATION_TEXT}</div>
      <p>当前站点尚未初始化。请打开原来建档的养夏网页，不要为{rescheduling ? "改课" : "补办"}新建管理员。</p>
      <button type="button" class="btn" onClick={()=>window.location.reload()}>重新检查站点</button>
    </main></div>;
    return <SetupLoginView initialized={initialized} originalEntry={!!opening}
      notice={loginNotice || (opening && rescheduling ? "请用有排课权限的原账号登录，再核对档案和日期。" : opening ? "请登录原来的网页账号。补办前请先不要登录手机 App 或扫码绑定。" : "")}
      onSuccess={() => { notifyOtherTabs(); void boot(); }} />;
  }

  if (opening) return <div class="auth-wrap" ref={shell}>
    <OpenOriginal me={me} profiles={profiles} opening={opening} rescheduling={rescheduling}
      onConfirm={async () => {
        if (opening!=="account" || closed.current) return;
        // 相同的片段不会触发 hashchange。读取列表前就换成通用标记，刷新或换账号仍从核对开始。
        window.history.replaceState(null, "", chooseRoute);
        setOpening("loading");
        await loadProfiles();
        if (!closed.current && window.location.hash === chooseRoute) setOpening("choose");
      }}
      onSwitch={()=>void logout()}
      onPending={()=>{
        if (opening!=="choose" || me.isTeen || closed.current) return;
        setSelectedProfileId("");
        setFromPending(true);
        setTab("profiles");
        setTask(undefined);
        window.history.replaceState(null,"",window.location.pathname+window.location.search);
        setOpening(null);
        void loadSendsTo();
      }}
      onSelect={p=>{
        if (opening!=="choose" || closed.current) return;
        if (rescheduling) {
          if (!p.canManage || p.identityState !== "active") return;
          setSelectedProfileId(p.id);
          setTab("schedule");
          setTask(undefined);
          window.history.replaceState(null,"",window.location.pathname+window.location.search);
          setOpening(null);
          void loadSendsTo();
          return;
        }
        setSelectedProfileId(p.id);
        setTab("profiles");
        setTask({scope:p.id+":"+p.grantId,item:{
          target:p.identityState==="active" && p.canManage && !p.adultPending && ["a18","a40"].includes(p.age??"")
            ? p.consentBlocked || healthPaused(p) ? "consent" : "entry" : "profile",
          code:"OPEN_PROFILE",role:"本人",level:"notice",affects:[],message:"核对原档案",
        }});
        // 新入口同样不把用户选择写入地址、持久化存储或查询参数。
        window.history.replaceState(null,"",window.location.pathname+window.location.search);
        setOpening(null);
        void loadSendsTo();
      }}/>
  </div>;

  const visibleNav = NAV_ITEMS.filter((item) => !item.adminOnly || me.user.role === "admin");

  const leaveWizard=()=>!wizardActive || window.confirm("离开会丢失还没保存的填写内容。要留下进度，请先在准备页保存。确定离开？");
  const leaveReview = () => tab !== "assess" || !reviewDirty ||
    window.confirm("离开会丢失本页未保存的复盘填写或评估。取消可留在原周，确定离开？");
  const leaveCalendar = (action: string) => tab !== "schedule" || !calendarDirty ||
    window.confirm(calendarDirty === "returnChecking" ?
      `恢复训练正在核对。离开会丢失本页填写和核对信息，不会撤销已发出的请求。确定离开${action}？` :
      calendarDirty === "return" ? `离开会丢失恢复训练未提交的回答和课表未保存的修改。已存草稿保留。确定离开${action}？` :
      calendarDirty === "checking" ?
      `周课表还在提交或核对。离开会丢失本页核对信息和未保存的修改，不会撤销已发出的请求。确定离开${action}？` :
      `周课表有未保存的修改。取消可留在这里核对${calendarDirty === "draft" ? "，如可保存请先保存草稿" : ""}。确定放弃这些修改${action}？`);
  const handleNavigate = (nextTab: TabId, nextDocHint?: DocumentHint) => {
    if (tab !== nextTab && !leaveReview()) return false;
    if(tab!==nextTab && tab==="profiles" && !leaveWizard()) return false;
    if (nextTab !== tab && !leaveCalendar(nextTab === "assess" ? "去评估与复盘" : "")) return false;
    setReviewReturn(undefined);
    if (tab === "agent" && nextTab !== tab) {
      setSendsTo(undefined);
      void loadSendsTo();
    }
    if(tab!==nextTab) window.scrollTo({top:0});
    setTask(undefined);
    setResumeId(undefined);
    setDocHint(nextDocHint ?? null);
    if(nextTab==="schedule" && profiles.length) void loadProfiles();
    setTab(nextTab);
    return true;
  };

  const historyTarget = goal?.code === "ENTRY_HISTORY" ? goal.historyTarget : undefined;
  const viewHistory = (target:NonNullable<ScheduleCheckItem["historyTarget"]>) => {
    if(!scope || !selectedProfile?.canManage || selectedProfile.identityState!=="active" || healthPaused(selectedProfile)) return;
    const next = target==="docs" ? "docs" : target==="assessments" || target==="reviews" ? "assess" : "schedule";
    if (tab!==next && !handleNavigate(next)) return;
    setTask({scope,item:{code:"ENTRY_HISTORY",target:"entry",historyTarget:target,role:"本人",level:"notice",affects:[],message:"查看原记录"}});
  };
  const openTask=(tab:"profiles"|"assess",item:ScheduleCheckItem)=>{
    if(!scope) return;
    if (item.historyTarget) return viewHistory(item.historyTarget);
    if (handleNavigate(tab)) setTask({scope,item});
  };
  const BOTTOM: { id: TabId; label: string; icon: string }[] = [
    { id: "schedule", label: "排课", icon: "M3 5h18v16H3zM3 10h18M8 3v4M16 3v4" },
    { id: "assess", label: "评估复盘", icon: "M9 11l3 3 8-8M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9" },
    { id: "profiles", label: "档案", icon: "M9 8a3 3 0 1 0 0-.01M3 20a6 6 0 0 1 12 0M17 9a2.5 2.5 0 1 0 0-.01M15 15a5 5 0 0 1 6 5" },
  ];
  const moreItems = visibleNav.filter((n) => !BOTTOM.some((b) => b.id === n.id));
  const go = (id: TabId) => {
    if ((id!==tab || historyTarget) && (!goal || reviewDirty || goal.canLeave())) handleNavigate(id);
    setMoreOpen(false);
  };

  return (<>
    {waitingNetwork && <div class="auth-wrap"><div class="card auth-card" role="status">
      页面已遮挡。请在 30 秒内联网，重新核实登录和档案权限后再核对周课表。
      关闭或超时可能丢失本页修改，已发出的请求不会重发。
    </div></div>}
    <div class={"app-shell"+(wizardActive?" preparing":"")} ref={shell}>
      <header class="appbar">
        <div class="appbar-in">
          <div class="brand">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 19c0-8 5-13 14-14-1 9-6 14-14 14z"></path><path d="M5 19l7-7"></path></svg>
            养夏
          </div>
          <nav class="topnav" aria-label="主导航">
            {visibleNav.map((item) => (
              <button key={item.id} class="nav-btn" aria-current={tab === item.id ? "page" : undefined} onClick={() => go(item.id)}>
                {item.label}
              </button>
            ))}
          </nav>
          <div class="appbar-right">
            {profiles.length > 0 ? (
              <select aria-label="切换当前档案" disabled={wizardActive} title={wizardActive?"结束本次建档后可切换档案":undefined} value={selectedProfileId} onChange={(e) => {
                if (e.currentTarget.value === selectedProfileId) return;
                if (tab === "schedule" ? !leaveCalendar("并切换档案") : reviewDirty ? !leaveReview() : goal && !goal.canLeave()) {
                  e.currentTarget.value = selectedProfileId;
                  return;
                }
                setReviewReturn(undefined); setTask(undefined); setResumeId(undefined); setFromPending(false); setSelectedProfileId(e.currentTarget.value);
              }}>
                {fromPending && !selectedProfile && <option value="" disabled>选择正式档案</option>}
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.code} · {relationship(p, me.user.id)}
                    {!fromPending && !healthPaused(p) && p.identityState==="active" ? " · "+(p.product ?? "还没选成品")+(p.hasConflict ? "（有冲突）" : "") : ""}
                  </option>
                ))}
              </select>
            ) : (
              wizardActive ? null : <span class="tag warn">暂无可用档案</span>
            )}
            <span class="who muted">{me.user.username}{me.user.role === "admin" ? " · 管理员" : me.isTeen ? " · 只能看" : ""}</span>
            <button class="btn small logout" onClick={() => { if (leaveCalendar("并退出登录")) void logout(); }}>退出</button>
          </div>
        </div>
        <div class="declbar" role="note">
          <div class="declbar-in">
            {tab === "admin" ? <DeclarationHelp /> : <strong>{DECLARATION_TEXT}</strong>}
            {tab !== "agent" && sendsTo !== undefined && <span style={tab === "admin" ? {display: "inline", overflowWrap: "anywhere"} : undefined}>
              {sendsTo ? `助手接收方为${sendsTo}。关联档案时可能发送档案摘要。` : "尚未设置助手服务。"}
            </span>}
          </div>
        </div>
      </header>

        <main class="page">
          {selectedProfile && selectedProfile.identityState !== "active" && (["schedule","assess"].includes(tab) || (tab==="docs" && (selectedProfile.identityState!=="history" || healthPaused(selectedProfile))))
            ? <section class="card"><p>{suspendedHint(selectedProfile)}</p><button class="btn" onClick={() => go("profiles")}>去家庭与档案核对</button></section>
            : selectedProfile && healthPaused(selectedProfile) && tab!=="profiles" && tab!=="admin" &&
              (!selectedProfile.adultPending || !!selectedProfile.withdrawRequestedAt || tab!=="assess")
            ? <section class="card stack" role="status">
                <strong>{selectedProfile.withdrawRequestedAt ? "本人撤回了同意：已经停课、停助手" :
                  selectedProfile.adultPending ? "请先完成成年交接后的换版" : "还有告知没确认：不出课、不出计划单"}</strong>
                {selectedProfile.adultPending && !selectedProfile.withdrawRequestedAt
                  ? <button class="btn" onClick={()=>go("assess")}>去办理成人换版</button>
                  : <>
                    <span>暂不读取本档案的健康资料。请到“家庭与档案 → {selectedProfile.code} 的确认”核对健康信息。</span>
                    <div><button class="btn" onClick={()=>openTask("profiles",{target:"consent",kind:"健康信息",code:"CONSENT_REQUIRED",role:"本人",level:"block",affects:["plan","publish"],message:"核对健康信息"})}>去核对告知</button></div>
                  </>}
              </section>
            : selectedProfile?.canManage && (historyTarget==="reviews" || historyTarget==="assessments")
            ? <HistoryPanel key={scope+":"+historyTarget} id={selectedProfile.id} only={historyTarget} onBack={()=>go("schedule")} />
            : <>
          {tab === "schedule" && (
            <SchedulePage
              reviewReturn={scope && reviewReturn?.scope === scope ? reviewReturn.value : undefined}
              markDirty={setCalendarDirty}
              historyTask={historyTarget ? goal : undefined}
              canPrepare={!me.isTeen}
              hasProfiles={profiles.length > 0}
              self={!!selectedProfile && !selectedProfile.isManaged && selectedProfile.ownerUserId === me.user.id}
              canChangePlan={!!selectedProfile && controlsIdentity(selectedProfile, me.user.id)}
              onOpenTask={openTask}
              onResume={id=>{handleNavigate("profiles");setResumeId(id);}}
              key={scope ?? undefined}
              profile={selectedProfile}
              onNavigate={handleNavigate}
              onRefreshProfiles={() => void loadProfiles()}
            />
          )}
          {tab === "assess" && (
            <AssessReviewPage markReviewDirty={setReviewDirty} reviewDirty={reviewDirty} onEntryTask={item=>openTask("profiles",item)} goal={goal} onReturnSchedule={()=>handleNavigate("schedule")} key={scope ?? undefined} profile={selectedProfile} canChangePlan={!!selectedProfile && controlsIdentity(selectedProfile, me.user.id)} isAdmin={me.user.role === "admin"} onRefreshProfiles={() => void loadProfiles()}
              onReviewSchedule={scope && selectedProfile?.canManage && !selectedProfile.isManaged && selectedProfile.ownerUserId === me.user.id
                ? handoff => {
                  if (goal && !goal.canLeave()) return;
                  if (!handleNavigate("schedule")) return;
                  if (handoff) setReviewReturn({ scope, value: handoff });
                } : undefined}
              onOpenPlan={() => handleNavigate("schedule")} onNavigate={handleNavigate} />
          )}
          {tab === "profiles" && (
            <FamilyProfilesPage
              goal={goal}
              onWizardActive={setWizardActive}
              fromPending={fromPending}
              onRecords={(annual,target)=>target ? viewHistory(target) : openTask("assess",{
                target:"assess",kind:"入门",level:"notice",role:"本人",affects:[],
                code:annual?"ENTRY_RECEIPT":"ENTRY_HISTORY",message:"查看评估记录",
              })}
              resumeId={resumeId}
              onResumeConsumed={()=>setResumeId(undefined)}
              onReturnSchedule={()=>{
                if(goal?.code==="ENTRY_FROM_ASSESS"){
                  openTask("assess",{target:"assess",code:"CHECK_ENTRY",kind:goal.kind,role:"本人",level:"notice",affects:[],message:"重新核对"});
                }else handleNavigate("schedule");
              }}
              me={me}
              profiles={profiles}
              selectedProfile={selectedProfile}
              onSelectProfile={(id) => {if(id!==selectedProfileId && goal && !goal.canLeave()) return;setTask(undefined);setFromPending(false);setSelectedProfileId(id);}}
              onRefreshProfiles={loadProfiles}
              onNavigate={handleNavigate}
              sendsTo={sendsTo}
            />
          )}
          {tab === "docs" && <DocsMealPage readHistory={historyTarget==="docs"} key={scope+":"+historyTarget} profile={selectedProfile} initialDocHint={docHint} onNavigate={handleNavigate} />}
          {tab === "agent" && (
            <AgentChatPage key={scope ?? undefined}
              me={me}
              profile={selectedProfile?.identityState === "active" ? selectedProfile : null}
              onNavigate={handleNavigate}
              onRefreshProfiles={() => void loadProfiles()}
            />
          )}
          {tab === "admin" && me.user.role === "admin" && (
            <AdminOpsPage onRefreshProfiles={() => { void loadProfiles(); void loadSendsTo(); }} />
          )}
          </>}
        </main>

      <nav class="bottomnav" aria-label="手机导航">
        {BOTTOM.map((b) => (
          <button key={b.id} aria-current={tab === b.id ? "page" : undefined} onClick={() => go(b.id)}>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={b.icon}></path></svg>
            {b.label}
          </button>
        ))}
        <button aria-expanded={moreOpen} aria-current={moreItems.some((m) => m.id === tab) ? "page" : undefined} onClick={() => setMoreOpen(!moreOpen)}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"></circle><circle cx="12" cy="12" r="1.8"></circle><circle cx="19" cy="12" r="1.8"></circle></svg>
          更多
        </button>
      </nav>
      {moreOpen && (
        <div class="sheet-mask" onClick={() => setMoreOpen(false)}>
          <div class="sheet" role="dialog" aria-label="更多" onClick={(e) => e.stopPropagation()}>
            <div class="row-between"><strong>更多 · {me.user.username}</strong><button class="btn small" onClick={() => setMoreOpen(false)}>关闭</button></div>
            {moreItems.map((m) => (
              <button key={m.id} class="sheet-item" onClick={() => go(m.id)}>{m.label}</button>
            ))}
            <button class="sheet-item danger" onClick={() => { if (leaveCalendar("并退出登录")) void logout(); }}>退出登录</button>
          </div>
        </div>
      )}
    </div>
  </>);
}
