import { returnToLogin } from "../lib/logout.ts";
import { useState } from "preact/hooks";
import { notifyOtherTabs, apiRequest, formatApiError } from "../lib/api.ts";
import type { ProfileSummary } from "../types.ts";

export function HandoverPanel({ profile, username }: { profile: ProfileSummary | null; username: string }) {
  const [birth, setBirth] = useState("");
  const [mode, setMode] = useState<"offer" | "accept" | null>(null);
  const [code, setCode] = useState("");
  const [other, setOther] = useState("");
  const [password, setPassword] = useState("");
  const [invite, setInvite] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [adult, setAdult] = useState(false);
  const [devices, setDevices] = useState(false);
  const [access, setAccess] = useState(false);
  const offer = mode === "offer";
  const open = (m: typeof mode) => {
    setMode(m); setCode(""); setOther(""); setPassword(""); setInvite(""); setNotice("");
    setAdult(false); setDevices(false); setAccess(false);
  };
  const submit = async (cancel = false) => {
    setBusy(true); setNotice("");
    try {
      const common = { code, adult, devices, access };
      if (offer && profile) {
        const url = "/api/profiles/" + profile.id + "/handover";
        if (cancel) {
          await apiRequest(url, { method: "DELETE" });
          open(null); setNotice("已取消待接收的交接。");
        } else {
          const result = await apiRequest<{ id: string }>(url, { method: "POST", body: { ...common, recipient: other, expectedVersion: profile.version } });
          setInvite(result.id);
        }
      } else if (!cancel && !offer) {
        await apiRequest("/api/handover/accept", { method: "POST", body: { ...common, id: other, password } });
        open(null);
        notifyOtherTabs();
        returnToLogin("已接收。请用新密码登录，到评估与复盘换成人版，并通知部署者重新备份。");
      }
    } catch (e) { setNotice(formatApiError(e)); }
    finally { setPassword(""); setBusy(false); }
  };
  return <details class="section">
    <summary>{profile?.graduateWithoutBirth ? "毕业后核对年龄或成年交接" : "成年交接"}</summary>
    {!mode && profile?.graduateWithoutBirth && <details>
      <summary>已毕业但未满十八岁，继续按高中安排</summary>
      <p>只有仍未满十八岁时才在这里补年月。已成年请直接办理交接。</p>
      <label class="field2">出生年月<input type="month" value={birth} onInput={e => setBirth(e.currentTarget.value)} /></label>
      <button class="btn" disabled={busy || !birth} onClick={async () => {
        setBusy(true);
        try {
          await apiRequest("/api/profiles/" + profile.id + "/graduate", { method: "POST", body: { expectedVersion: profile.version, birth } });
          window.location.reload();
        } catch (e) { setNotice(formatApiError(e)); } finally { setBusy(false); }
      }}>保存年月</button>
    </details>}
    {!mode && <div class="row">
      {profile?.age === "a13" && !profile.adultPending && <button class="btn" onClick={() => open("offer")}>发起或取消交接</button>}
      <button class="btn" onClick={() => open("accept")}>本人接收档案</button>
    </div>}
    {mode && <fieldset class="stack" disabled={busy}>
      <legend>{offer ? "移交 " + profile?.code : "本人接收"} · 当前账号 {username}</legend>
      <p>双方当面各自登录。接收后保留原档案、记录和限制，原监护人不能再访问。双方退出登录，旧绑定和旧课失效，关联对话封存。这一步不能在网页撤销。</p>
      {invite ? <p>只当面交给本人。本人在十分钟内用自己的账号打开“本人接收档案”，填写代号和交接编号 <strong style={{ overflowWrap: "anywhere" }}>{invite}</strong>。接收后请双方关闭原页面，本人用新密码重新登录，进入评估与复盘换成人版。请部署者重新备份。</p> : <>
        <label class="field2">档案代号<input value={code} onInput={e => setCode(e.currentTarget.value)} /></label>
        <label class="field2">{offer ? "接收人的普通账号" : "当面取得的交接编号"}
          <input autoComplete="off" value={other} onInput={e => setOther(e.currentTarget.value)} />
        </label>
        {!offer && <label class="field2">本人单独设置新密码，至少八位
          <input type="password" autoComplete="new-password" value={password} onInput={e => setPassword(e.currentTarget.value)} />
        </label>}
        <label class="row"><input type="checkbox" checked={adult} onChange={e => setAdult(e.currentTarget.checked)} />已当面核对双方身份、代号和接收账号，本人确已满十八岁，在校的已高中毕业</label>
        <label class="row"><input type="checkbox" checked={devices} onChange={e => setDevices(e.currentTarget.checked)} />已逐台同步，处理完待传、冲突、旧离线课和本机副本</label>
        <label class="row"><input type="checkbox" checked={access} onChange={e => setAccess(e.currentTarget.checked)} />已处理备份、导出文件、未关联对话和其他副本，确认原监护人不再掌握管理员、主机、密钥或接收账号权限</label>
        <p>无法核实时请勿交接。系统不能远程收回旧副本。若原监护人也是管理员，先按使用说明移交管理员权限。</p>
        <button class="btn primary" disabled={!adult || !devices || !access || !code || !other || (offer ? code !== profile?.code : password.length < 8)}
          onClick={() => submit()}>{offer ? "生成交接编号" : "确认接收并退出登录"}</button>
      </>}
      {offer && <button class="btn" onClick={() => submit(true)}>取消这份档案的待接收交接</button>}
      <button class="btn" onClick={() => open(null)}>收起填写</button>
    </fieldset>}
    {notice && <p role="status">{notice}</p>}
  </details>;
}
