import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { ApiError, apiRequest, formatApiError, streamSsePost } from "../lib/api.ts";
import { ConsentHint } from "../components/ConsentHint.tsx";
import type { AuthMe, ConsentStatus, ProfileSummary, TabId } from "../types.ts";
import { AgentReceipt, ResultLink } from "./AgentReceipt.tsx";
import {
  completePreview, confirmationReceipt, directReceipt, mergePreview, operation, samePreview, uncertain,
  type Decision, type PendingCard, type Receipt,
} from "./agent-receipts.ts";

interface AgentInfo {
  configured: boolean;
  providerName: string | null;
  providerRegion: string | null;
  recipientVersion?: string;
  declaration: string;
  disclosure: string;
  minModelRequirement: string;
  skills: string[];
}

const readInfo = () => apiRequest<AgentInfo>("/api/agent/info", { signal: AbortSignal.timeout(8000) });

type PageReceipt = Receipt & { thread: string; key: string; cardId?: string };

const SKILL_LABELS: Record<string, string> = {
  general: "综合助手",
  onboard: "建档讲解",
  "course-export": "排课发布",
  "weekly-review": "每周复盘",
  assess: "阶段评估",
  "meal-plan": "全家排菜单",
};

interface Props {
  me: AuthMe;
  profile: ProfileSummary | null;
  onNavigate: (tab: TabId) => void;
  onRefreshProfiles: () => void;
}

export function AgentChatPage(props: Props) {
  const [unbound, setUnbound] = useState(false);
  const profile = unbound ? null : props.profile;
  return <>
    <div class="row">
      <strong>当前对话 · {profile ? "档案 " + profile.code : "未关联档案"}</strong>
      {props.profile && <button class="btn small" onClick={() => setUnbound(!unbound)}>
        {unbound ? "回到当前档案对话" : "查看未关联对话和建档讲解"}
      </button>}
    </div>
    <Conversation key={JSON.stringify([props.me.user.id, props.me.session.id, profile?.id, profile?.grantId, profile?.canManage])}
      {...props} profile={profile} />
  </>;
}

function Conversation({ me, profile, onNavigate: navigate, onRefreshProfiles }: Props) {
  const [info, setInfo] = useState<AgentInfo | null>(null);
  const [checking, setChecking] = useState(true);
  const [recipientChanged, setRecipientChanged] = useState(false);
  const [healthReady, setHealthReady] = useState<boolean>();
  const [threads, setThreads] = useState<any[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [messages, setMessages] = useState<any[]>([]);
  const [pendingCards, setPendingCards] = useState<PendingCard[]>([]);
  const [skill, setSkill] = useState<string>("general");
  const [inputText, setInputText] = useState("");
  const [streamingText, setStreamingText] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [circuitNotice, setCircuitNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyConfirm, setBusyConfirm] = useState<{id: string; decision: Decision} | null>(null);
  const deciding = useRef(false);
  // 只在当前身份和档案的页面内保留。切回同一对话也不允许陈旧的待办解锁原卡。
  const [receipts, setReceipts] = useState<PageReceipt[]>([]);
  const previews = useRef(new Map<string, PendingCard>());
  const [readError, setReadError] = useState("");
  const turn = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const [loading, setLoading] = useState(true);
  const [mutating, setMutating] = useState(false);
  const busy = loading || mutating || streaming || !!busyConfirm || checking;
  const alive = useRef(true);
  const detail = useRef(0);
  const threadGeneration = useRef(0);
  const renderedGeneration = threadGeneration.current;
  const recipientRead = useRef(0);
  const scope = profile?.id ?? null;
  const canWrite = !!profile?.canManage && !me.isTeen && !profile.withdrawRequestedAt && !profile.adultPending;
  const results = receipts.filter(r => r.thread === activeThreadId);
  const cards = pendingCards.filter(c => !results.some(r => r.cardId === c.id && r.status !== "refused"));
  const historyTools = [...new Set<string>(messages.filter(m => m.role === "tool" && m.content?.ok === true &&
    !m.content.pendingConfirmation && operation(m.content.toolName) && !results.some(r => r.tool === m.content.toolName))
    .map(m => m.content.toolName))];
  const onNavigate = (tab: TabId) => {
    if (!inputText.trim() || window.confirm("离开助手会清空未发送的草稿。确定离开？")) navigate(tab);
  };

  // 接收方与历史对话分别读取。失败时不能从空值推断服务没有配置。
  const checkRecipient = async (beforeSend = false) => {
    const ticket = ++recipientRead.current;
    const active = () => alive.current && ticket === recipientRead.current;
    setChecking(true);
    try {
      const current = await readInfo();
      if (!active()) return false;
      setInfo(current);
      const changed = beforeSend && (current.recipientVersion !== info?.recipientVersion ||
        current.providerName !== info?.providerName || current.providerRegion !== info?.providerRegion);
      if (beforeSend) setRecipientChanged(changed);
      if (changed) onRefreshProfiles();
      // 仅缺训练须知不影响助手。多项同时缺失时，不能凭总数推断健康确认。
      let ready = true;
      if (profile && current.configured) {
        try {
          const { status } = await apiRequest<{status: ConsentStatus}>(`/api/profiles/${profile.id}/consents`, { signal: AbortSignal.timeout(8000) });
          if (!active()) return false;
          const health = status.items.filter(i => i.kind === "健康信息");
          ready = status.profileId === profile.id && !status.withdrawRequestedAt && health.length > 0 && health.every(i => i.status === "齐");
        } catch {
          if (active()) setHealthReady(undefined);
          return false;
        }
      }
      setHealthReady(ready);
      return !changed && ready && current.configured && !!current.providerName && (!profile || !!current.providerRegion);
    } catch {
      if (active()) setInfo(null);
      return false;
    } finally {
      if (active()) setChecking(false);
    }
  };

  const loadThreads = async () => {
    const res = await apiRequest<{ threads: any[] }>("/api/agent/threads?profileId=" + (scope ?? ""));
    const rows = res.threads.filter(t => t.profileId === scope);
    if (alive.current) setThreads(rows);
    return rows;
  };

  const forgetThread = (tid: string) => {
    ++threadGeneration.current;
    abortRef.current?.abort();
    ++detail.current;
    setActiveThreadId(null);
    setThreads(prev => prev.filter(t => t.id !== tid));
    setReceipts(prev => prev.filter(r => r.thread !== tid));
    for (const key of previews.current.keys()) if (key.startsWith(tid + "/")) previews.current.delete(key);
    setInputText(""); setMessages([]); setPendingCards([]); setReadError(""); setStreamingText(""); setCircuitNotice(null);
  };

  const lostAccess = (tid: string) => {
    if (!alive.current) return;
    forgetThread(tid);
    setError("对话已删除或当前无权查看，请重新核对账号和档案。");
    onRefreshProfiles();
  };

  const loadThreadDetail = async (tid: string) => {
    const ticket = ++detail.current;
    const det = await apiRequest<{
      thread: {id: string; profileId: string | null; skill: string};
      messages: any[];
      pendingConfirmations: PendingCard[];
    }>(`/api/agent/threads/${tid}`, { signal: AbortSignal.timeout(15000) });
    if (!alive.current || ticket !== detail.current) return;
    if (det.thread.id !== tid || det.thread.profileId !== scope) throw new ApiError(403, "SCOPE_CHANGED", "对话关联已变化，请重新进入");
    const next = (det.pendingConfirmations ?? []).map(card => mergePreview(card, previews.current.get(tid + "/" + card.id)));
    setMessages(det.messages ?? []);
    setPendingCards(next);
    setReadError("");
    setSkill(det.thread.skill);
    return next;
  };

  // 单独重读，不发送消息、不重试确认，也不凭卡片出现或消失推断结果。
  const reread = async (tid: string, message = "对话暂未更新。") => {
    const generation = threadGeneration.current;
    setLoading(true);
    try { await loadThreadDetail(tid); }
    catch (err) {
      if (!alive.current || generation !== threadGeneration.current) return;
      if (err instanceof ApiError && [401, 403, 404].includes(err.status)) lostAccess(tid);
      else setReadError(message);
    } finally { setLoading(false); }
  };

  const select = async (tid: string | null) => {
    ++threadGeneration.current;
    ++detail.current;
    // 切回原对话先核对归属，不能先展示上次留在页面里的回执。
    setActiveThreadId(null);
    setInputText(""); setMessages([]); setPendingCards([]); setError(null); setCircuitNotice(null); setReadError("");
    if (!tid) return;
    setLoading(true);
    try { if (await loadThreadDetail(tid)) setActiveThreadId(tid); }
    catch (err) {
      if (err instanceof ApiError && [401, 403, 404].includes(err.status)) lostAccess(tid);
      else { setActiveThreadId(null); setError(formatApiError(err)); }
    }
    finally { setLoading(false); }
  };

  useLayoutEffect(() => {
    alive.current = true;
    void loadThreads()
      .then(async rows => {
        if (!alive.current) return;
        await select(rows[0]?.id ?? null);
      })
      .catch(err => setError(formatApiError(err)))
      .finally(() => setLoading(false));
    return () => {
      alive.current = false;
      abortRef.current?.abort();
    };
  }, []);

  // 其他设备完成确认后，应用回到前台会先重读档案摘要。只刷新可发送状态，不重选对话或清空草稿。
  useLayoutEffect(() => {
    void checkRecipient();
  }, [profile?.version, profile?.consentMissing, profile?.consentBlocked]);

  const createNewThread = async () => {
    setMutating(true); setError(null); setCircuitNotice(null);
    try {
      const res = await apiRequest<{ thread: {id:string; profileId:string|null} }>("/api/agent/threads", {
        method: "POST",
        body: {
          profileId: scope, skill,
          title: (SKILL_LABELS[skill] ?? "对话") + (profile ? " · " + profile.code : ""),
        },
      });
      if (res.thread.profileId !== scope) throw new Error("对话关联已变化，请重新进入");
      await loadThreads();
      if (!alive.current) return null;
      setMessages([]); setPendingCards([]); setInputText(""); setReadError("");
      ++threadGeneration.current;
      setActiveThreadId(res.thread.id);
      return res.thread.id;
    } catch (err) {
      setError(formatApiError(err));
      return null;
    } finally { setMutating(false); }
  };

  const deleteCurrentThread = async () => {
    if (!activeThreadId || busy) return;
    setMutating(true);
    try {
      await apiRequest(`/api/agent/threads/${activeThreadId}`, { method: "DELETE" });
      if (!alive.current) return;
      forgetThread(activeThreadId);
      await loadThreads();
    } catch (err) {
      if (err instanceof ApiError && [401, 403, 404].includes(err.status)) lostAccess(activeThreadId);
      else setError(formatApiError(err));
    }
    finally { setMutating(false); }
  };

  const record = (receipt: PageReceipt) => {
    setReceipts(prev => [receipt, ...prev.filter(r => r.thread !== receipt.thread || r.key !== receipt.key)]);
  };

  const canSend = info?.configured && !!info.providerName && (!profile || (!!info.providerRegion && healthReady));
  const sendMessage = async (e: Event) => {
    e.preventDefault();
    const text = inputText.trim();
    if (!text || busy || !canSend || !info) return;
    setError(null);
    setCircuitNotice(null);
    // 编辑期间设置可能改变。保留草稿，先让使用者看到新的接收方。
    if (!await checkRecipient(true) || !alive.current) return;

    let tid = activeThreadId;
    if (!tid) {
      tid = await createNewThread();
      if (!tid || !alive.current) return;
    }

    const currentTurn = ++turn.current;
    const thread = tid;
    const generation = threadGeneration.current;
    const active = () => alive.current && threadGeneration.current === generation;
    const pendingId = `local-${currentTurn}`;
    setInputText("");
    setMessages((prev) => [...prev, { id: pendingId, role: "user", content: { text } }]);
    setStreaming(true);
    setStreamingText("");

    const ac = new AbortController();
    abortRef.current = ac;
    let finished = false;

    try {
      await streamSsePost(
        `/api/agent/threads/${tid}/messages`,
        { text, skill, expectedRecipient: info.recipientVersion },
        (ev) => {
          if (!active()) return;
          if (ev.event === "text_delta" && typeof ev.data?.text === "string") {
            setStreamingText((prev) => prev + ev.data.text);
          } else if (ev.event === "confirmation_required" && canWrite) {
            const card: PendingCard = {
              id: ev.data.confirmationId, toolName: ev.data.toolName, summary: ev.data.summary,
              preview: ev.data.preview, warnings: ev.data.warnings === undefined ? [] : ev.data.warnings,
            };
            previews.current.set(tid + "/" + card.id, card);
            setPendingCards(prev => [card, ...prev.filter(c => c.id !== card.id)]);
          } else if (ev.event === "tool_result" && canWrite && typeof ev.data?.toolCallId === "string") {
            const r = directReceipt(ev.data.toolName, ev.data.result);
            if (r) record({ ...r, thread, key: `turn-${currentTurn}-${ev.data.toolCallId}` });
          } else if (ev.event === "done") {
            finished = true;
          } else if (ev.event === "circuit_breaker") {
            setCircuitNotice(ev.data?.message ?? "工具多次校验失败已自动熔断，请改用网页可视表单");
          } else if (ev.event === "error") {
            finished = true;
            setError(ev.data?.code === "TURN_TIMEOUT" ? "模型响应超时，请先核对本轮操作，勿重复提交。" :
              ev.data?.code === "AGENT_RUNTIME_ERROR" ? "模型响应异常，请先核对已有结果，勿重复提交。" :
              ev.data?.message ?? "模型响应异常");
          }
        },
        ac.signal,
      );
      if (!active()) return;
      if (!finished) setError("回复中断，请先核对本轮操作，勿重复提交。");
      await reread(tid);
      if (!active()) return;
      onRefreshProfiles();
    } catch (err: any) {
      if (!active()) return;
      // 仅处理明确发生在建立流之前的拒绝。中途断网时无法保证消息未发出。
      if (alive.current && err instanceof ApiError &&
          ["AGENT_RECIPIENT_CHANGED", "CONSENT_REQUIRED", "AGENT_NOT_CONFIGURED", "PROVIDER_REGION_REQUIRED"].includes(err.code)) {
        setInputText(inputText);
        setMessages(prev => prev.filter(m => m.id !== pendingId));
        setRecipientChanged(err.code === "AGENT_RECIPIENT_CHANGED");
        if (err.code !== "AGENT_RECIPIENT_CHANGED") setError(formatApiError(err));
        onRefreshProfiles();
        await checkRecipient();
      } else if (err instanceof ApiError && [401, 403, 404].includes(err.status)) {
        lostAccess(tid);
      } else if (err instanceof ApiError) {
        setError(formatApiError(err));
      } else {
        setError("本轮回复已中断，请先核对已有结果，勿重复提交。");
        await reread(tid);
        if (active()) onRefreshProfiles();
      }
    } finally {
      abortRef.current = null;
      setStreaming(false);
      setStreamingText("");
    }
  };

  const handleConfirm = async (card: PendingCard, decision: Decision) => {
    const tid = activeThreadId;
    if (!tid || busy || deciding.current || !canWrite || !cards.includes(card)) return;
    if (decision === "confirm" && !completePreview(card)) return;
    const generation = threadGeneration.current;
    const active = () => alive.current && generation === threadGeneration.current;
    const tool = card.toolName;
    const key = { thread: tid, cardId: card.id, key: "card-" + card.id, summary: card.summary };
    deciding.current = true;
    setBusyConfirm({ id: card.id, decision });
    setError(null);
    let sent = false;
    let outcome: Receipt;
    try {
      // 其他标签页可能已处理，时钟与服务器也可能不同。重读只核对，不代确认。
      const live = (await loadThreadDetail(tid))?.find(c => c.id === card.id);
      if (!active()) return;
      if (!live) {
        record({ ...key, ...uncertain(tool, decision, "这张卡已不在待办中，可能已处理或过期。") });
        return;
      }
      if (!samePreview(card, live) || (decision === "confirm" && (!completePreview(live) ||
          JSON.stringify(live.warnings) !== JSON.stringify(card.warnings)))) {
        setError((decision === "confirm" ? "尚未保存。" : "尚未发出取消请求。") + "预览或提醒有变化，请先核对更新后的卡片。");
        return;
      }
      sent = true;
      const response = await apiRequest<unknown>(`/api/agent/threads/${tid}/confirm`, {
        method: "POST", body: { confirmationId: card.id, decision }, signal: AbortSignal.timeout(20000),
      });
      outcome = confirmationReceipt(card, decision, response);
    } catch (err) {
      if (!active()) return;
      if (err instanceof ApiError && ([401, 403].includes(err.status) || (!sent && err.status === 404) || err.code === "THREAD_NOT_FOUND")) {
        lostAccess(tid);
        return;
      }
      if (!sent) {
        setReadError((decision === "confirm" ? "尚未保存。" : "尚未发出取消请求。") + "暂时无法核对原卡，请重新读取对话。");
        return;
      }
      if (err instanceof ApiError && ["VERSION_CONFLICT", "CONFIRMATION_EXPIRED", "TOOL_REMOVED",
          "INVALID_CONFIRMATION_PAYLOAD", "CONFIRMATION_PROFILE_MISMATCH"].includes(err.code)) {
        outcome = { tool, status: "stale", title: "原确认卡已失效，请核对后重新预览。", reason: formatApiError(err) };
      } else if (err instanceof ApiError && decision === "confirm" &&
          ((err.status === 422 && !["TOOL_ERROR", "HTTP_ERROR"].includes(err.code)) || err.code === "CONSENT_REQUIRED")) {
        outcome = { tool, status: "refused", title: "尚未保存，请先处理以下问题。", reason: formatApiError(err) };
      } else {
        outcome = uncertain(tool, decision);
      }
    } finally {
      deciding.current = false;
      setBusyConfirm(null);
    }
    if (!active()) return;
    record({ ...key, ...outcome });
    const confirmed = outcome.status === "saved" || outcome.status === "cancelled";
    await reread(tid, confirmed ? "对话暂未更新。无需再次提交。" : "暂时无法重新读取对话。");
    if (active()) onRefreshProfiles();
  };

  return (
    <div class="stack" style={{ gap: "16px" }}>
      <div class="row-between">
        <div>
          <h1 class="h1">养夏助手</h1>
        </div>
        <div class="row">
          <button class="btn small" onClick={() => onNavigate("assess")}>
            前往表单录入
          </button>
          {me.user.role === "admin" && info && !info.configured && (
            <button class="btn small primary" onClick={() => onNavigate("admin")}>
              到系统管理核对模型
            </button>
          )}
        </div>
      </div>

      {profile && info?.configured && profile.consentBlocked && <ConsentHint profile={profile} onNavigate={onNavigate} />}
      {/* 必显隐私披露与最低模型提示 */}
      {info && (
        <div class="banner info">
          <strong>隐私披露与模型说明</strong>
          <span>{info.disclosure}</span>
          <span style={{ fontSize: "13px", opacity: 0.9 }}>{info.minModelRequirement}</span>
        </div>
      )}

      {error && (
        <div class="banner danger" role="alert">
          {error}
        </div>
      )}
      {circuitNotice && (
        <div class="banner warn" role="alert">
          <strong>触发校验熔断护栏</strong>
          <span>{circuitNotice}</span>
          <div>
            <button class="btn small primary" onClick={() => onNavigate("assess")}>
              立即切换至网页可视表单
            </button>
          </div>
        </div>
      )}

      <div class="chat-layout">
        {/* 左侧对话列表 */}
        <div class="card">
          <label class="field">
            <span>这次要做什么</span>
            <select disabled={busy} value={skill} onChange={(e) => setSkill((e.target as HTMLSelectElement).value)}>
              {Object.entries(SKILL_LABELS).filter(([k]) => !profile || k !== "onboard").map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <button class="btn primary small" disabled={busy} onClick={() => void createNewThread()}>
            + 新建对话
          </button>
          <div class="stack" style={{ maxHeight: "420px", overflowY: "auto" }}>
            {threads.map((t) => (
              <button
                key={t.id}
                class={activeThreadId === t.id ? "btn small primary" : "btn small"}
                style={{ justifyContent: "flex-start", textAlign: "left" }}
                disabled={busy || activeThreadId === t.id} onClick={() => void select(t.id)}
              >
                {t.title}
              </button>
            ))}
          </div>
        </div>

        {/* 右侧对话窗口 */}
        <div class="card">
          <div class="row-between">
            <div class="row">
              <strong>{threads.find((t) => t.id === activeThreadId)?.title ?? "新对话"}</strong>
              <span class="tag">{SKILL_LABELS[skill] ?? skill}</span>
              {me.isTeen && <span class="tag info">青少年只读保护模式</span>}
            </div>
            {activeThreadId && (
              <button class="btn small danger" onClick={() => void deleteCurrentThread()} disabled={busy}>
                删除当前对话
              </button>
            )}
          </div>

          {activeThreadId && <span class="muted">删除对话不会撤销已经保存的记录。</span>}
          <div class="chat-messages">
            {messages
              .filter((m) => m.role !== "tool")
              .map((m) => (
                <div class={`bubble ${m.role}`} key={m.id}>
                  {m.content?.text ?? ""}
                </div>
              ))}
            {streamingText && <div class="bubble assistant">{streamingText}</div>}
          </div>

          {canWrite && profile && activeThreadId && results.map(r =>
            <AgentReceipt key={r.thread + "/" + r.key} receipt={r} profile={profile}
              onDenied={() => { if (threadGeneration.current === renderedGeneration) lostAccess(r.thread); }}
              navigate={onNavigate} busy={busy} reread={() => void reread(r.thread)} />)}
          {readError && activeThreadId && <div class="banner warn" role="alert">
            {readError}
            <button class="btn small primary" disabled={busy} onClick={() => void reread(activeThreadId, readError)}>重新读取对话</button>
          </div>}
          {canWrite && historyTools.length > 0 && <details>
            <summary>核对之前的操作</summary>
            {historyTools.map(tool => <ResultLink key={tool} tool={tool} navigate={onNavigate} />)}
          </details>}

          {/* 保留完整预览与后果。只有本人核对、点击后才可提交。 */}
          {canWrite && cards.map((card) => (
            <div class="confirm-card" key={card.id} data-testid="agent-confirm-card">
              <div class="row-between">
                <strong>{operation(card.toolName)?.[0] ?? "本次操作"}待你确认</strong>
                <span class="tag warn" role="status">{busyConfirm?.id === card.id ?
                  (busyConfirm.decision === "confirm" ? "正在核对保存结果" : "正在核对取消结果") : "请核对预览"}</span>
              </div>
              <div>{card.summary}</div>
              {card.preview && <pre class="code-box">{JSON.stringify(card.preview, null, 2)}</pre>}
              {card.warnings && card.warnings.length > 0 && (
                <div class="muted">
                  提醒：{card.warnings.map((w) => w.message).join("；")}
                </div>
              )}
              {!busy && !completePreview(card) && <div class="banner warn">
                无法核对原预览、提醒或有效期。请重新读取对话，仍不完整时先取消旧卡，再重新发起。
                {!readError && activeThreadId && <button class="btn small" onClick={() => void reread(activeThreadId)}>重新读取对话</button>}
              </div>}
              <div class="row">
                <button
                  class="btn primary small"
                  disabled={busy || !completePreview(card)}
                  onClick={() => void handleConfirm(card, "confirm")}
                >
                  确认并保存
                </button>
                <button
                  class="btn danger small"
                  disabled={busy}
                  onClick={() => void handleConfirm(card, "cancel")}
                >
                  取消
                </button>
              </div>
            </div>
          ))}

          <div id="agent-recipient" class="agent-recipient" role="status">
            {checking ? "正在核对接收方…" :
              !info || (info.configured && !info.providerName) ? "暂时无法核对接收方，请重新核对后再发送。" :
              !info.configured ? <>
                {info.providerName ? `已设置「${info.providerName}」（${info.providerRegion ?? "地区未声明"}），助手暂不可用。` : "尚未设置助手服务。"}
                可继续使用排课和评估页面。
              </> : <>
                {recipientChanged && <strong>接收方已变化，消息未发送。请重新核对。</strong>}
                <strong>接收方为「{info.providerName}」（{info.providerRegion ?? "地区未声明"}）</strong>
                <span>发送本次消息及相关对话历史。{profile ? `已关联「${profile.code}」，可能按权限发送档案摘要和工具返回的相关资料。` : "当前对话未关联档案。"}</span>
                {profile && !info.providerRegion && <span>服务地区尚未声明。请联系管理员核对后再发送。</span>}
                {profile && healthReady === false && <>
                  <strong>健康信息要重新确认：这份档案的助手先停用</strong>
                  <span>请在“{profile.code} 的确认”核对接收方和记录范围。</span>
                  <div><button type="button" class="btn small" onClick={() => onNavigate("profiles")}>去家庭与档案核对</button></div>
                </>}
                {profile && healthReady === undefined && <span>暂时无法核对健康信息确认，请重试。</span>}
              </>}
            {!checking && !canSend &&
              <div><button class="btn small" disabled={busy} onClick={() => void checkRecipient()}>重新核对接收方</button></div>}
          </div>
          <form class="row" onSubmit={sendMessage}>
            <input
              type="text"
              aria-label="消息" aria-describedby="agent-recipient"
              style={{ flex: 1, minWidth: 0 }}
              value={inputText}
              disabled={busy}
              onInput={(e) => setInputText((e.target as HTMLInputElement).value)}
              placeholder="输入问题或指令"
            />
            {streaming ? (
              <button type="button" class="btn danger" onClick={() => abortRef.current?.abort()}>
                停止生成
              </button>
            ) : (
              <button type="submit" class="btn primary" aria-describedby="agent-recipient" disabled={busy || !canSend || !inputText.trim()}>
                发送
              </button>
            )}
          </form>
        </div>
      </div>
    </div>
  );
}
