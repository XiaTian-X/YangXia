import { useState } from "preact/hooks";
import { apiRequest, formatApiError, notifyOtherTabs } from "../lib/api.ts";
import type { ProfileSummary } from "../types.ts";

export function MemberPanel({ profile, onSaved }: { profile: ProfileSummary; onSaved: () => Promise<void> }) {
  const [mode, setMode] = useState("");
  const [username, setUsername] = useState("");
  const [code, setCode] = useState("");
  const [samePerson, setSame] = useState(false);
  const [synced, setSynced] = useState(false);
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const target = mode === "link" ? username.trim() : null;
  const ready = mode && (mode !== "link" || target) && code === profile.code && samePerson && synced && understood;

  function clearChecks() {
    setCode(""); setSame(false); setSynced(false); setUnderstood(false); setError("");
  }
  async function submit() {
    if (!ready || busy) return;
    setBusy(true);
    try {
      await apiRequest("/api/profiles/" + profile.id + "/member", {
        method: "POST", body: { expectedVersion: profile.version, code, username: target, samePerson, synced, understood },
      });
      notifyOtherTabs();
      await onSaved();
    } catch (err) {
      clearChecks();
      setError(formatApiError(err));
    } finally { setBusy(false); }
  }
  return <details class="section">
    <summary>核对、关联或解除本人账号</summary>
    <fieldset class="stack" disabled={busy}>
      <legend>{profile.code} · 原本人账号 {profile.memberUsername ?? "未关联"}</legend>
      <p>只允许同一个使用者变更账号。换人请新建档案。先同步每台旧设备，核对冲突并结束助手对话。{profile.identityState === "relink" ? "原关联已暂停。如有已同步的待答，重新登录或配对后由本人补答，补完前不能练。" : "先在原设备补完待答。"}</p>
      <div class="row">
        {profile.age !== "a06" && <button class="btn" aria-pressed={mode === "link"}
          onClick={() => { clearChecks(); setMode("link"); }}>关联本人账号</button>}
        {profile.memberUserId && <button class="btn" aria-pressed={mode === "unlink"}
          onClick={() => { clearChecks(); setMode("unlink"); setUsername(""); }}>解除原关联</button>}
      </div>
      {mode && <>
        {mode === "link" && <label class="field">接收的本人账号{profile.age === "a13" ? "（须是青少年专属普通账号）" : ""}
          <input autoComplete="off" value={username} onInput={e => { clearChecks(); setUsername(e.currentTarget.value); }} />
        </label>}
        <p>原账号和新关联的本人账号须重新登录。旧设备授权、未使用的配对码和旧课失效，档案对话封存，待确认操作取消。原记录、限制和仍有效的监护确认保留。本人须重新阅读确认，重新登录或配对。变更后请重新备份。已下载的副本不会远程删除。</p>
        <label class="field">输入当前档案代号
          <input autoComplete="off" value={code} onInput={e => setCode(e.currentTarget.value)} />
        </label>
        <label class="row"><input type="checkbox" checked={samePerson} onChange={e => setSame(e.currentTarget.checked)} />
          已当面核对，还是同一位使用者，{mode === "link" ? "接收账号由本人独用" : "确认解除原关联"}</label>
        <label class="row"><input type="checkbox" checked={synced} onChange={e => setSynced(e.currentTarget.checked)} />
          {profile.identityState === "relink" ? "已核实旧设备同步完整，处理冲突和旧副本，了解仍须补答" : "已同步旧设备，处理待答、待传、冲突和旧副本"}</label>
        <label class="row"><input type="checkbox" checked={understood} onChange={e => setUnderstood(e.currentTarget.checked)} />
          已了解撤权、封存和重新确认的影响</label>
        <button class="btn primary" disabled={!ready} onClick={() => void submit()}>
          {mode === "link" ? "确认关联本人账号" : "确认解除关联"}
        </button>
      </>}
      {error && <p role="alert">{error}</p>}
    </fieldset>
  </details>;
}
