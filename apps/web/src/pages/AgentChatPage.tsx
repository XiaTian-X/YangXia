import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { ApiError, apiRequest, formatApiError, streamSsePost } from "../lib/api.ts";
import { ConsentHint } from "../components/ConsentHint.tsx";
import type { AuthMe, ConsentStatus, ProfileSummary, TabId } from "../types.ts";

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

interface PendingCard {
  id: string;
  toolName: string;
  summary: string;
  preview?: Record<string, unknown> | null;
  warnings?: { path: string; message: string }[];
}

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
    <Conversation key={profile?.id ?? "unbound"} {...props} profile={profile} />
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
  const [busyConfirm, setBusyConfirm] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [loading, setLoading] = useState(true);
  const [mutating, setMutating] = useState(false);
  const busy = loading || mutating || streaming || !!busyConfirm || checking;
  const alive = useRef(true);
  const detail = useRef(0);
  const recipientRead = useRef(0);
  const scope = profile?.id ?? null;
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

  const loadThreadDetail = async (tid: string) => {
    const ticket = ++detail.current;
    const det = await apiRequest<{
      thread: {id: string; profileId: string | null; skill: string};
      messages: any[];
      pendingConfirmations: PendingCard[];
    }>(`/api/agent/threads/${tid}`);
    if (!alive.current || ticket !== detail.current) return;
    if (det.thread.id !== tid || det.thread.profileId !== scope) throw new Error("对话关联已变化，请重新进入");
    setMessages(det.messages ?? []);
    setPendingCards(det.pendingConfirmations ?? []);
    setSkill(det.thread.skill);
  };

  const select = async (tid: string | null) => {
    ++detail.current;
    setActiveThreadId(tid);
    setInputText(""); setMessages([]); setPendingCards([]); setError(null); setCircuitNotice(null);
    if (!tid) return;
    setLoading(true);
    try { await loadThreadDetail(tid); }
    catch (err) { setActiveThreadId(null); setError(formatApiError(err)); }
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
      setMessages([]); setPendingCards([]); setInputText("");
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
      await select(null);
      await loadThreads();
    } catch (err) { setError(formatApiError(err)); }
    finally { setMutating(false); }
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

    const pendingId = `local-${Date.now()}`;
    setInputText("");
    setMessages((prev) => [...prev, { id: pendingId, role: "user", content: { text } }]);
    setStreaming(true);
    setStreamingText("");

    const ac = new AbortController();
    abortRef.current = ac;

    try {
      await streamSsePost(
        `/api/agent/threads/${tid}/messages`,
        { text, skill, expectedRecipient: info.recipientVersion },
        (ev) => {
          if (ev.event === "text_delta" && typeof ev.data?.text === "string") {
            setStreamingText((prev) => prev + ev.data.text);
          } else if (ev.event === "confirmation_required") {
            setPendingCards((prev) => [
              {
                id: ev.data.confirmationId,
                toolName: ev.data.toolName,
                summary: ev.data.summary,
                preview: ev.data.preview,
                warnings: ev.data.warnings,
              },
              ...prev.filter((c) => c.id !== ev.data.confirmationId),
            ]);
          } else if (ev.event === "circuit_breaker") {
            setCircuitNotice(ev.data?.message ?? "工具多次校验失败已自动熔断，请改用网页可视表单");
          } else if (ev.event === "error") {
            setError(ev.data?.message ?? "模型响应异常");
          }
        },
        ac.signal,
      );
      if (!alive.current) return;
      await loadThreadDetail(tid);
      onRefreshProfiles();
    } catch (err: any) {
      // 仅处理明确发生在建立流之前的拒绝。中途断网时无法保证消息未发出。
      if (alive.current && err instanceof ApiError &&
          ["AGENT_RECIPIENT_CHANGED", "CONSENT_REQUIRED", "AGENT_NOT_CONFIGURED", "PROVIDER_REGION_REQUIRED"].includes(err.code)) {
        setInputText(inputText);
        setMessages(prev => prev.filter(m => m.id !== pendingId));
        setRecipientChanged(err.code === "AGENT_RECIPIENT_CHANGED");
        if (err.code !== "AGENT_RECIPIENT_CHANGED") setError(formatApiError(err));
        onRefreshProfiles();
        await checkRecipient();
      } else if (err?.name !== "AbortError") {
        setError(formatApiError(err));
      }
    } finally {
      abortRef.current = null;
      setStreaming(false);
      setStreamingText("");
    }
  };

  const handleConfirm = async (confirmationId: string, decision: "confirm" | "cancel") => {
    if (!activeThreadId) return;
    setBusyConfirm(confirmationId);
    setError(null);
    try {
      await apiRequest(`/api/agent/threads/${activeThreadId}/confirm`, {
        method: "POST",
        body: { confirmationId, decision },
      });
      await loadThreadDetail(activeThreadId);
      onRefreshProfiles();
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusyConfirm(null);
    }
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
                一键清空删除对话
              </button>
            )}
          </div>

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

          {/* 高危写入两阶段确认卡（展示防盲签结构化 preview） */}
          {pendingCards.map((card) => (
            <div class="confirm-card" key={card.id} data-testid="agent-confirm-card">
              <div class="row-between">
                <strong>高危写入待你确认（{card.toolName}）</strong>
                <span class="tag warn">未落库 · 需显式确认</span>
              </div>
              <div>{card.summary}</div>
              {card.preview && <pre class="code-box">{JSON.stringify(card.preview, null, 2)}</pre>}
              {card.warnings && card.warnings.length > 0 && (
                <div class="muted">
                  提醒：{card.warnings.map((w) => w.message).join("；")}
                </div>
              )}
              <div class="row">
                <button
                  class="btn primary small"
                  disabled={busy}
                  onClick={() => void handleConfirm(card.id, "confirm")}
                >
                  {busyConfirm === card.id ? "提交中..." : "确认并保存"}
                </button>
                <button
                  class="btn danger small"
                  disabled={busy}
                  onClick={() => void handleConfirm(card.id, "cancel")}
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
