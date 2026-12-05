// 撤回并删除（S1c 设计稿）：说清楚删什么、删不到什么，输代号才能点。
import { useEffect, useState } from "preact/hooks";
import { notifyOtherTabs, ApiError, apiRequest, formatApiError } from "../lib/api.ts";
import type { ProfileSummary } from "../types.ts";

interface WithdrawPreview { dayRecords: number; scopeHash: string; devices: number; memberUsername: string | null; memberDeleted: boolean; backupKeep: string }

export function WithdrawView({ profile, onCancel, onDone }: { profile: ProfileSummary; onCancel: () => void; onDone: (msg: string) => Promise<void> }) {
  const [pre, setPre] = useState<WithdrawPreview | null>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    apiRequest<{ preview: WithdrawPreview }>(`/api/profiles/${profile.id}/withdraw/preview`).then((r) => {
      if (!live) return;
      if (!r.preview.scopeHash) throw new Error("请更新服务端再核对删除范围");
      setPre(r.preview);
    }).catch((e) => { if (live) setError(formatApiError(e)); });
    return () => { live = false; };
  }, [profile.id, attempt]);
  const retry = () => {
    setPre(null);
    setTyped("");
    setAttempt((n) => n + 1);
  };
  const ok = !!pre && typed.trim() === profile.code;

  const del = async () => {
    if (!ok || !pre || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await apiRequest<{ deletedMember: boolean; scrubbed: boolean }>(`/api/profiles/${profile.id}/withdraw`, { method: "POST", body: { code: typed.trim(), scopeHash: pre.scopeHash } });
      notifyOtherTabs();
      await onDone(`已经删除「${profile.code}」。${r.deletedMember && pre?.memberUsername ? `成员账号 ${pre.memberUsername} 一起删了；` : ""}绑定的手机已经失效。自动备份里的到期清掉，导出过的备份文件请自己删。${r.scrubbed ? "" : "服务器上删过的内容还没擦干净（磁盘空间不够，或者数据库被占用）：重启服务会再擦。"}`);
    } catch (e) {
      // 上一次其实删了、回应没收到：按已经删了处理
      if (e instanceof ApiError && e.code === "PROFILE_NOT_FOUND") await onDone(`「${profile.code}」已经删除了。`);
      else {
        setError(formatApiError(e));
        if (e instanceof ApiError && e.code === "WITHDRAW_PREVIEW_CHANGED") retry();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="stack" style={{ gap: "18px", maxWidth: "860px", margin: "0 auto", width: "100%" }}>
      <div class="page-head">
        <div>
          <div class="crumb">家庭与档案</div>
          <h1>撤回并删除「{profile.code}」</h1>
        </div>
      </div>
      {error && <div class="banner danger" role="alert">{error}</div>}
      <section class="section">
        <div class="grid-2">
          <div class="stack">
            <h2 class="h2" style={{ color: "var(--danger-ink)" }}>会删掉</h2>
            <ul class="tell-list">
              <li>档案和所有课程、练习记录、复盘、评估、计划单、菜单</li>
              <li>绑这份档案的助手对话</li>
              {!!pre?.dayRecords && <li>同时删除当天状态和其他运动记录，共 {pre.dayRecords} 条。</li>}
              <li>{pre ? (pre.devices ? `扫码绑定的手机（${pre.devices} 台）绑定失效，手机联网得知后锁课` : "现在没有扫码绑定的手机") : "扫码绑定的手机马上失效"}</li>
              {pre?.memberUsername && <li>{pre.memberDeleted ? `成员账号 ${pre.memberUsername}：只关联这一份档案，一起删` : `成员账号 ${pre.memberUsername} 不删（还有别的档案，或者是管理员），只解除关联`}</li>}
              <li>操作留痕；只留什么时候确认、什么时候撤回、看的是哪一版、谁操作的，和档案、账号的编号</li>
              <li>自动备份里的，到期清掉{pre ? `（${pre.backupKeep}；备份一直没做成的，最新的一份会留着，请自己删）` : ""}</li>
            </ul>
          </div>
          <div class="stack">
            <h2 class="h2" style={{ color: "var(--warn-ink)" }}>删不到</h2>
            <ul class="tell-list">
              <li>已经发给大模型服务商的内容</li>
              <li>别人手里导出的备份文件、以前从命令行导入时的原文件</li>
              <li>不绑档案的助手对话：自己到助手页删</li>
              <li>家里别人的档案、全家菜单里写到的</li>
              <li>手机上已经下好的课，联网之前还打得开</li>
              <li>硬盘、快照这一层做不到物理擦除</li>
            </ul>
          </div>
        </div>
        <div class="muted">删了就回不来：以后恢复旧备份，这份档案也会再删一遍。只是想歇一阵的不用删，不发课就行。</div>
      </section>
      <section class="section danger-zone">
        {!pre && (error ? <button type="button" class="btn" onClick={() => { setError(null); retry(); }}>重新读取删除范围</button> : <p>正在核对删除范围…</p>)}
        <label class="field2" for="wd-code" style={{ maxWidth: "340px" }}>
          输入档案代号「{profile.code}」确认
          {profile.isManaged && <span class="hint">代管的档案，请照本人或监护人的意思来</span>}
          <input id="wd-code" disabled={!pre || busy} type="text" autocomplete="off" value={typed} onInput={(e) => setTyped((e.target as HTMLInputElement).value)} />
        </label>
        <div class="row" style={{ gap: "12px" }}>
          <button type="button" class="btn big danger-solid" disabled={!ok || busy} onClick={() => void del()}>{busy ? "正在删…" : "删除，不能恢复"}</button>
          <button type="button" class="btn big" onClick={onCancel} disabled={busy}>不删了</button>
          {!ok && <span class="muted">代号对上了才能点</span>}
        </div>
      </section>
    </div>
  );
}
