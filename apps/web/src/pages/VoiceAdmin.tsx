import { useRef, useState } from "preact/hooks";
import { ApiError, apiRequest, formatApiError } from "../lib/api.ts";
import { VoiceReview } from "./VoiceReview.tsx";
import { DECLARATION_TEXT } from "../types.ts";

type Scope = "self" | "family";
type Release = {
  id: string; scope: Scope; status: "active" | "stopped" | "revoked";
  mine: boolean; targets: string[]; updatedAt: string;
};
type State = {
  version: string; restored: boolean; releases: Release[];
  options: { kind: "account" | "managed" | "device"; id: string; label: string }[];
};
type Change = "stop" | "revoke" | "delete";
type Edit = { release?: Release; mode: "recording" | "scope" };
const base = "/api/admin/voices";
const descriptions = {
  stop: ["停止作为默认", "手机收到更新后，新开练的课不再使用这份录音。已经开始的课可以在原授权内播完。要立即停发并清除，请选「撤回授权」。"],
  revoke: ["撤回授权", "停止下发和续期。手机收到撤回后会停播并清除这份录音。断网设备可能继续播放至原期限，最长 7 天。另存的文件无法收回。课程和练习记录保留。"],
  delete: ["删除播放副本", "删除服务器上的这份录音，删除后无法找回。你自己保管的分段和试听稿不受影响。"],
};
const toggle = (items: string[], id: string) => items.includes(id) ? items.filter(x => x !== id) : items.concat(id);
const timeout = () => AbortSignal.timeout(30000);

export function VoiceAdmin() {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<State | null>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [scope, setScope] = useState<Scope | null>(null);
  const [targets, setTargets] = useState<string[]>([]);
  const [renew, setRenew] = useState<string[]>([]);
  const [ready, setReady] = useState<Blob | null>(null);
  const [pending, setPending] = useState<{ id: string; action: Change } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [unknown, setUnknown] = useState(false);
  const lock = useRef(false);

  function begin(next: Edit | null) {
    setReady(null);
    setPending(null);
    setScope(next?.release?.scope ?? null);
    setTargets(next?.release?.targets ?? []);
    setRenew([]);
    setEdit(next);
    setError("");
    setNotice("");
  }

  async function run(write?: () => Promise<string>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    let sent = false;
    try {
      if (write) {
        const message = await write();
        sent = true;
        begin(null);
        setNotice(message);
      }
      const fresh = await apiRequest<State>(base, { signal: timeout() });
      setState(fresh);
      setUnknown(false);
    } catch (e) {
      if (sent || !write) {
        setUnknown(true);
        setError("当前讲解读取失败。请重新核对。" + formatApiError(e));
      } else if (!(e instanceof ApiError) || e.status >= 500 || e.status === 409) {
        setUnknown(true);
        setError(formatApiError(e) + " 请先重新核对「当前讲解」，确认是否已生效。");
      } else setError(formatApiError(e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  function refresh() {
    begin(null);
    setOpen(true);
    void run();
  }

  const options = state?.options ?? [];
  const label = (id: string) => options.find(t => t.id === id)?.label ?? "原对象已不可用";
  const missing = targets.filter(id => !options.some(t => t.id === id));
  const available = scope === "self" || (scope === "family" && targets.length > 0 && !missing.length);
  const hasRecording = edit?.mode === "scope" || !!ready;
  const authorizing = edit?.mode === "scope" ? "授权并更新范围" : "授权并发布";
  const other = state?.releases.find(r => !r.mine && r.status === "active" && r.scope === "family");
  const existing = state?.releases.find(r => r.mine && r.status === "active" && r.scope === scope);

  function publish() {
    if (!edit || !scope || !state || !available || !hasRecording || unknown) return;
    void run(async () => {
      const { previewId } = await apiRequest<{previewId: string}>(base + "/preview", {
        method: "POST", signal: timeout(),
        body: { version: state.version, scope, targets, renew, releaseId: edit.release?.id, approved: true },
      });
      if (edit.mode === "scope") {
        await apiRequest(base + "/scope", { method: "POST", body: { previewId }, signal: timeout() });
        return "已更新使用范围。移出的成员将在手机收到更新或授权到期后停用。";
      }
      await apiRequest(base + "/publish", {
        method: "POST", voice: { wav: ready!, previewId }, signal: timeout(),
      });
      return "已发布。手机下次同步时，有匹配的培训课才会下载。无需重新发课。";
    });
  }

  function change(id: string, action: Change) {
    if (!state || unknown) return;
    void run(async () => {
      await apiRequest(base + "/change", {
        method: "POST", signal: timeout(), body: { version: state.version, id, action },
      });
      return action === "revoke" ? "已撤回。断网手机在下次核对或授权到期后停用。"
        : action === "stop" ? "已停止作为默认。正在跟练的课仍按原授权处理。" : "已删除服务器上的播放副本。";
    });
  }

  return <section class="card" aria-label="跟练声音">
    <div class="row-between">
      <div>
        <h2 class="h2">跟练声音</h2>
        <span class="muted">自录动作讲解 · 匹配的培训课会自动同步到手机</span>
      </div>
      <button type="button" class="btn" aria-expanded={open} disabled={busy}
        onClick={() => open ? setOpen(false) : edit ? setOpen(true) : refresh()}>
        {open ? "收起跟练声音" : "管理跟练声音"}
      </button>
    </div>
    {open && <>
      <div role="note" class="banner info">{DECLARATION_TEXT}</div>
      {state?.restored && <div class="banner warn">家庭备份不含录音。恢复后，请重新选择本机文件并授权发布。</div>}
      {notice && <div role="status" class="banner ok">{notice}</div>}
      {busy && <div role="status">正在核对，请稍候…</div>}
      {error && <div class="banner danger" role="alert">{error}</div>}
      {unknown && <div><button type="button" class="btn" disabled={busy} onClick={refresh}>重新核对当前讲解</button></div>}
      {state && !unknown && !edit && <div class="stack">
        <div class="row-between">
          <h3 class="h3">当前讲解</h3>
          <div class="row">
            <button type="button" class="btn" disabled={busy} onClick={refresh}>刷新</button>
            <button type="button" class="btn primary" disabled={busy} onClick={() => begin({ mode: "recording" })}>添加跟练讲解</button>
          </div>
        </div>
        {!state.releases.length && <span class="muted">还没有自录讲解。可在编排器「更多 → 声音与节奏 → 自己录讲解」录制并下载完整试听稿。</span>}
        {state.releases.map(r => <div class="card-soft" key={r.id}>
          <div class="row-between">
            <strong>徒手深蹲 · 50 秒 · {r.scope === "self" ? "仅自己" : "指定成员和设备"}</strong>
            <span class={r.status === "active" ? "tag ok" : "tag"}>{r.status === "active" ? "已发布" : r.status === "stopped" ? "已停止默认" : "已撤回"}</span>
          </div>
          <span class="muted">{new Date(r.updatedAt).toLocaleString("zh-CN")} · {r.mine ? "本人发布" : "其他管理员发布"}</span>
          {r.mine && r.scope === "family" && <span>{r.targets.map(label).join("、") || "没有可继续使用的对象"}</span>}
          {r.mine && r.status === "stopped" && <span class="muted">要重新使用，请添加跟练讲解并再次授权。</span>}
          <div class="row">
            {r.mine && r.status === "active" && <>
              <button type="button" class="btn" disabled={busy} onClick={() => begin({ mode: "recording", release: r })}>更换录音</button>
              <button type="button" class="btn" disabled={busy} onClick={() => begin({ mode: "scope", release: r })}>调整使用范围</button>
              <button type="button" class="btn" disabled={busy} onClick={() => setPending({ id: r.id, action: "stop" })}>停止作为默认</button>
            </>}
            {r.status !== "revoked" && <button type="button" class="btn danger" disabled={busy}
              onClick={() => setPending({ id: r.id, action: "revoke" })}>撤回授权</button>}
            {r.mine && r.status === "revoked" && <button type="button" class="btn danger" disabled={busy}
              onClick={() => setPending({ id: r.id, action: "delete" })}>删除播放副本</button>}
          </div>
          {pending?.id === r.id && <div class="banner warn">
            <strong>{descriptions[pending.action][0]}？</strong>
            <span>{descriptions[pending.action][1]}</span>
            <div class="row">
              <button type="button" disabled={busy} class="btn" onClick={() => setPending(null)}>取消</button>
              <button type="button" disabled={busy} class="btn danger" onClick={() => change(r.id, pending.action)}>确认{descriptions[pending.action][0]}</button>
            </div>
          </div>}
        </div>)}
      </div>}
      {edit && !unknown && <div class="stack">
        <div class="row-between">
          <h3 class="h3">{edit.mode === "scope" ? "调整使用范围" : edit.release ? "更换录音" : "添加跟练讲解"}</h3>
          <button type="button" class="btn" disabled={busy} onClick={() => begin(null)}>取消并返回</button>
        </div>
        {edit.mode === "recording" && <VoiceReview onReady={wav => {
          setReady(wav);
          if (!wav) {
            // 更换本机文件或重新校对，不沿用上一份草稿临时选中的接收人。
            setScope(edit.release?.scope ?? null);
            setTargets(edit.release?.targets ?? []);
            setRenew([]);
          }
        }} disabled={busy} />}
        {hasRecording && <div class="card-soft">
          <h3 class="h3">哪些人可以听？</h3>
          <div class="muted">仅替换成人居家、纯徒手起始期培训第 1 周「腿臀训练」标准全量课里，一级徒手深蹲原有的 50 秒讲解。普通课不会增加讲解。</div>
          <fieldset disabled={busy} class="voice-targets">
            <legend>使用范围</legend>
            {(["self", "family"] as const).map(key => {
              const unavailable = edit.release ? edit.release.scope !== key : key === "family" && !!other;
              if (unavailable && edit.release) return null;
              return <label class="check" key={key}>
                <input type="radio" name="voice-scope" value={key} disabled={unavailable} checked={scope === key}
                  onChange={() => { setScope(key); setTargets([]); setRenew([]); }} />
                {key === "self" ? "仅自己" : "指定现有成员和设备"}
              </label>;
            })}
            {other && !edit.release && <div class="muted">其他管理员已发布家庭讲解。如需更换，请先在「当前讲解」核对原授权。</div>}
            {scope === "self" && <div class="muted">仅限本人登录账号下已有的本人独立档案，不含扫码设备。优先使用本人讲解。</div>}
            {scope === "family" && <>
              <div class="muted">只选你愿意分享录音的对象。同一账号的本人独立档案、代管档案和扫码设备分别授权。换绑后需重选设备。</div>
              {(["account", "managed", "device"] as const).map(kind => {
                const items = options.filter(o => o.kind === kind);
                if (!items.length) return null;
                return <div key={kind}>
                  <strong>{{account: "账号下已有的本人独立档案", managed: "代管成人的本人账号", device: "本次扫码绑定的设备"}[kind]}</strong>
                  {items.map(o => <label class="check" key={o.id}>
                    <input type="checkbox" checked={targets.includes(o.id)} onChange={() => {
                      setTargets(toggle(targets, o.id));
                      setRenew(renew.filter(id => id !== o.id));
                    }} />
                    {o.label}
                  </label>)}
                </div>;
              })}
              {missing.map(id => <button key={id} type="button" class="btn" onClick={() => setTargets(toggle(targets, id))}>移除不可用的对象</button>)}
              {!targets.length && <div class="muted">请在上方至少选择一个账号或设备。</div>}
            </>}
            {edit.release && (scope === "self" ? ["self"] : targets.filter(id => edit.release?.targets.includes(id))).map(id =>
              <label class="check" key={id}>
                <input type="checkbox" checked={renew.includes(id)} onChange={() => setRenew(toggle(renew, id))}/>
                {id.startsWith("device:") ? "重新授权给这次绑定的设备 · " + label(id)
                  : "重新授权给" + (id === "self" ? "本人" : label(id)) + "，包括目前新增或重新关联的适用档案"}
              </label>)}
          </fieldset>
          {existing && !edit.release && existing.status === "active" && <div class="banner warn">
            这个范围已有讲解。请返回「当前讲解」选择「更换录音」，避免覆盖原授权。
          </div>}
          {scope && available && <>
            <strong>本次选择 · {scope === "self" ? "仅自己" : targets.map(label).join("、")}</strong>
            <div>这些对象以后符合条件的课也会使用。新增账号和档案不自动加入。录音会保存在获准的手机上，断网最多可用 7 天。撤回后，离线手机要等联网核对或到期才会停用，另存的文件无法收回。</div>
            {edit.mode === "recording" && <div class="muted">仅上传校对过的完整播放副本。家庭备份不包含录音和授权，请保管好原件。</div>}
            {location.protocol === "http:" && <div class="banner warn">当前使用明文连接，录音可能被网络中的人读取或篡改。请仅在可信家庭网络中使用，优先使用 HTTPS。</div>}
            <div>点击下方按钮即确认这是我本人的录音，同意在以上范围内使用。</div>
            <div class="row">
              <button type="button" class="btn primary" disabled={busy || (!edit.release && existing?.status === "active")} onClick={publish}>{authorizing}</button>
              <button type="button" class="btn" disabled={busy} onClick={() => begin(null)}>取消</button>
            </div>
          </>}
        </div>}
      </div>}
    </>}
  </section>;
}
