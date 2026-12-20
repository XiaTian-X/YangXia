import { VoiceAdmin } from "./VoiceAdmin.tsx";
import { returnToLogin } from "../lib/logout.ts";
import { useEffect, useState } from "preact/hooks";
import { notifyOtherTabs, apiRequest, formatApiError } from "../lib/api.ts";
import type { BackupStatusResponse } from "../types.ts";

/** 官方地址的服务商在哪（和服务端 db/settings.ts 一致）；自己填了地址的、OpenAI 兼容的要管理员选。 */
const PRESET: Record<string, string> = { deepseek: "DeepSeek 官方：境内", openai: "OpenAI 官方：境外", anthropic: "Anthropic 官方：境外" };
const REGIONS: [string, string][] = [["境内", "境内"], ["境外", "境外"], ["本机", "就在这台机器上"]];
const localTime = (iso: string | null) => (iso ? new Date(iso).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "还没有");

function keepText(intervalHours: string, keepCount: string): string {
  const h = Number(intervalHours) * Number(keepCount);
  if (!Number.isFinite(h) || h <= 0) return "—";
  return h % 24 === 0 ? `${h / 24} 天` : `${h} 小时`;
}

/** 照表单算出来的"在哪"：官方地址按预设，自己填了地址的照选的（没选是 null）。 */
const PRESET_REGION: Record<string, string> = { deepseek: "境内", openai: "境外", anthropic: "境外" };

export function AdminOpsPage({ onRefreshProfiles }: { onRefreshProfiles: () => void }) {
  const [settings, setSettings] = useState<any[]>([]);
  const [users, setUsers] = useState<any[]>([]);
  const [tplMeta, setTplMeta] = useState<any>(null);

  // 外部大模型设置
  const [provider, setProvider] = useState("deepseek");
  const [model, setModel] = useState("deepseek-chat");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [retentionDays, setRetentionDays] = useState("30");
  const [region, setRegion] = useState("");
  /** 现在存着的服务商、地址、在哪（没设过服务商的是 null）：和表单不一样就是要换。 */
  const [saved, setSaved] = useState<{ provider: string | null; baseUrl: string; region: string | null }>({ provider: null, baseUrl: "", region: null });
  const [profileTotal, setProfileTotal] = useState(0);
  /** 现在的设置读到了才能存（没读到不知道是不是在换服务商）。 */
  const [loaded, setLoaded] = useState(false);
  /** 没设过服务商的，动过下拉框（或填了 Key）才算要设：不然存一下"对话留几天"也会变成发给 DeepSeek。 */
  const [providerTouched, setProviderTouched] = useState(false);
  const [backup, setBackup] = useState<BackupStatusResponse | null>(null);
  const [autoOn, setAutoOn] = useState(false);
  const [interval, setIntervalHours] = useState("24");
  const [keep, setKeep] = useState("7");

  // 新增家庭成员
  const [newUsername, setNewUsername] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newRole, setNewRole] = useState<"member" | "admin">("member");

  // 迁移与备份
  const [migrateFile, setMigrateFile] = useState<File | null>(null);
  const [migrateDir, setMigrateDir] = useState("");
  const [migrateManaged, setMigrateManaged] = useState(false);
  const [migrateReport, setMigrateReport] = useState<any>(null);
  const [exportPass, setExportPass] = useState("");
  const [restoreFile, setRestoreFile] = useState<File | null>(null);
  const [restorePass, setRestorePass] = useState("");

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 各块分开刷新：存了这一块，不把另一块没存的改动冲掉
  const loadUsers = async () => setUsers((await apiRequest<{ users: any[] }>("/api/admin/users")).users ?? []);
  const loadTpl = async () => setTplMeta(await apiRequest<any>("/api/templates/meta"));
  const loadBackup = async (form: boolean) => {
    const b = await apiRequest<BackupStatusResponse>("/api/admin/backup/status");
    setBackup(b);
    if (!form) return;
    setAutoOn(b.autoEnabled);
    setIntervalHours(String(b.intervalHours));
    setKeep(String(b.keepCount));
  };
  const loadSettings = async () => {
    const sRes = await apiRequest<{ settings: any[]; profileTotal: number; channel: { provider: string | null; region: string | null } }>("/api/admin/settings");
    const list = sRes.settings ?? [];
    setSettings(list);
    setProfileTotal(sRes.profileTotal ?? 0);
    setProviderTouched(false);
    setLoaded(true);
    const getVal = (k: string) => list.find((x: any) => x.key === k)?.value ?? "";
    if (getVal("agent.provider")) setProvider(getVal("agent.provider"));
    if (getVal("agent.model")) setModel(getVal("agent.model"));
    setBaseUrl(getVal("agent.baseUrl"));
    setRegion(getVal("agent.providerRegion"));
    setSaved({ provider: sRes.channel.provider, baseUrl: getVal("agent.baseUrl"), region: sRes.channel.region });
    if (sRes.channel.provider) setProvider(sRes.channel.provider);
    if (getVal("agent.retentionDays")) setRetentionDays(getVal("agent.retentionDays"));
  };
  /** 只刷新全家几份（导入以后），不动表单里没存的。 */
  const loadTotal = async () => setProfileTotal((await apiRequest<{ profileTotal: number }>("/api/admin/settings")).profileTotal ?? 0);
  const load = async () => {
    try {
      await Promise.all([loadSettings(), loadUsers(), loadTpl(), loadBackup(true)]);
    } catch (err) {
      setError(formatApiError(err));
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const hasApiKeyConfigured = settings.some((s) => s.key === "agent.apiKey" && s.configured);
  const customUrl = provider === "openai-compatible" || baseUrl.trim() !== "";
  // 没设过服务商、也没动过的，不存服务商
  const setsProvider = saved.provider !== null || providerTouched || apiKey.trim() !== "";
  const regionNow = customUrl ? region || null : PRESET_REGION[provider] ?? null;
  // 换服务商、地址、在哪，或者第一次设：家里每个人的健康信息都要重新看
  const switching = profileTotal > 0 && setsProvider && (provider !== saved.provider || baseUrl.trim() !== saved.baseUrl || regionNow !== saved.region);
  const restoreNotice = settings.find((s) => s.key === "system.restore_notice")?.value;

  const saveAgentSettings = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const items: { key: string; value: string | null; isSecret?: boolean }[] = [
        { key: "agent.retentionDays", value: retentionDays.trim() || "0" },
        ...(setsProvider
          ? [
              { key: "agent.provider", value: provider },
              { key: "agent.model", value: model.trim() || "deepseek-chat" },
              { key: "agent.baseUrl", value: baseUrl.trim() || null },
              { key: "agent.providerRegion", value: customUrl ? region || null : null },
            ]
          : []),
      ];
      if (apiKey.trim()) {
        items.push({ key: "agent.apiKey", value: apiKey.trim(), isSecret: true });
      }
      await apiRequest("/api/admin/settings", { method: "PATCH", body: { items } });
      setApiKey("");
      setNotice("已保存大模型配置（API Key 加密存放，不再显示）");
      await loadSettings();
      onRefreshProfiles();
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const createUser = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest("/api/admin/users", {
        method: "POST",
        body: { username: newUsername.trim(), password: newPassword, role: newRole },
      });
      setNewUsername("");
      setNewPassword("");
      setNotice("已创建家庭成员账号");
      await loadUsers();
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const reloadTemplates = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ version: string; coursesInvalidated: number }>("/api/admin/templates/reload", {
        method: "POST",
        body: {},
      });
      setNotice(`已原子热重载模板至版本 ${res.version}，受影响旧课程已自动作废 ${res.coursesInvalidated ?? 0} 节`);
      await loadTpl();
      onRefreshProfiles();
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const runV1Migrate = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    setMigrateReport(null);
    try {
      let res: { report: any };
      if (migrateFile) {
        const fd = new FormData();
        fd.append("file", migrateFile);
        fd.append("isManaged", String(migrateManaged));
        res = await apiRequest<{ report: any }>("/api/profiles/import-v1", { method: "POST", formData: fd });
      } else if (migrateDir.trim()) {
        res = await apiRequest<{ report: any }>("/api/profiles/import-v1", {
          method: "POST",
          body: { directoryPath: migrateDir.trim(), isManaged: migrateManaged },
        });
      } else {
        setError("请选择 v1.0.0 档案 ZIP 压缩包，或填写白名单目录名");
        setBusy(false);
        return;
      }
      setMigrateReport(res.report);
      setNotice("档案已迁入。旧课只作历史保存。请先完成告知，在家庭与档案核对筛查，再重新发布。");
      onRefreshProfiles();
      await loadTotal();
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const exportBackup = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const blob = await apiRequest<Blob>("/api/admin/backup/export", {
        method: "POST",
        body: { passphrase: exportPass },
        blob: true,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `yangxia-backup-${new Date().toISOString().slice(0, 10)}.yxbackup`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportPass("");
      setNotice("已生成并下载换机可用加密备份（已自动物理剥离外部模型 API Key）");
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const saveBackupSettings = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest("/api/admin/settings", {
        method: "PATCH",
        body: { items: [{ key: "backup.autoEnabled", value: autoOn ? "true" : "false" }, { key: "backup.intervalHours", value: interval.trim() }, { key: "backup.keepCount", value: keep.trim() }] },
      });
      setNotice(autoOn ? "已打开定期自动备份" : "已关掉定期自动备份：以前自动备份的到期清掉");
      await loadBackup(true);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const triggerAutoBackup = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ fileName: string; prunedCount: number }>("/api/admin/backup/run-auto", {
        method: "POST",
        body: {},
      });
      setNotice(`已在服务器上备份一次（${res.fileName}，清掉 ${res.prunedCount} 份旧的）`);
      await loadBackup(false);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const restoreBackup = async (e: Event) => {
    e.preventDefault();
    if (!restoreFile) {
      setError("请先选择 .yxbackup 加密备份文件");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const fd = new FormData();
      if (backup?.limits && restoreFile.size > backup.limits.fileBytes) {
        setError("加密备份文件超过 " + backup.limits.fileBytes / 1048576 + " MiB 上限，未上传。请保留原库和已有备份。");
        return;
      }
      fd.append("file", restoreFile);
      fd.append("passphrase", restorePass);
      await apiRequest("/api/admin/backup/restore", {
        method: "POST",
        formData: fd,
      });
      setRestorePass("");
      notifyOtherTabs();
      returnToLogin("备份已恢复。请重新登录，核对账号和档案权限，重新配对并备份。");
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="stack" style={{ gap: "18px" }}>
      <div>
        <div class="eyebrow">管理员控制台</div>
        <h1 class="h1">系统设置、迁移与加密备份</h1>
      </div>

      {restoreNotice && <div class="banner warn">{restoreNotice}</div>}
      {error && (
        <div class="banner danger" role="alert" style={{ whiteSpace: "pre-wrap" }}>
          {error}
        </div>
      )}
      {notice && <div class="banner ok">{notice}</div>}

      <VoiceAdmin />

      <div class="grid-2">
        {/* 外部模型与对话设置 */}
        <form class="card" onSubmit={saveAgentSettings}>
          <div class="row-between">
            <h2 class="h2">大模型（可选）</h2>
            <span class={hasApiKeyConfigured ? "tag ok" : "tag warn"}>
              {hasApiKeyConfigured ? "API Key 已加密存好" : "还没填 API Key"}
            </span>
          </div>
          <div class="grid-2">
            <label class="field">
              <span>服务商</span>
              <select value={provider} onChange={(e) => { setProvider((e.target as HTMLSelectElement).value); setRegion(""); setProviderTouched(true); }}>
                <option value="deepseek">DeepSeek</option>
                <option value="openai">OpenAI</option>
                <option value="anthropic">Anthropic (Claude)</option>
                <option value="openai-compatible">OpenAI 兼容（含本地 Ollama/vLLM）</option>
              </select>
            </label>
            <label class="field">
              <span>模型名称</span>
              <input type="text" value={model} onInput={(e) => { setModel((e.target as HTMLInputElement).value); setProviderTouched(true); }} />
            </label>
          </div>
          <label class="field">
            <span>服务地址（换了地址，下面"在哪"要重新选）</span>
            <input type="text" value={baseUrl} onInput={(e) => { setBaseUrl((e.target as HTMLInputElement).value); setRegion(""); setProviderTouched(true); }} placeholder={provider === "openai-compatible" ? "空着用 http://127.0.0.1:11434/v1（本机 Ollama）" : "空着用官方地址"} />
          </label>
          <div class="stack">
            <div class="h3">这个服务在哪 <span class="muted" style={{ fontWeight: 400 }}>每个人的健康信息告知里会写出来</span></div>
            {!customUrl ? <div class="notice plain">{PRESET[provider]}</div> : (
              <>
                <div class="pills" role="group" aria-label="这个服务在哪">
                  {REGIONS.map(([v, t]) => <button key={v} type="button" class="pill" aria-pressed={region === v} onClick={() => { setRegion(v); setProviderTouched(true); }}>{t}</button>)}
                </div>
                {!region && <div class="notice warn">自己填了地址，看不出在哪：选好之前，绑了档案的助手对话不能用；排课、练、复盘都不受影响。</div>}
              </>
            )}
          </div>
          {switching && (
            <div class="notice warn" role="alert">
              <strong>换服务商之前，先看这两件事</strong>
              <ul class="tell-list" style={{ fontSize: "14px", color: "inherit", marginTop: "6px" }}>
                <li>全家 {profileTotal} 份档案的健康信息都要重新看、重新确认；确认之前，那一份的助手停用，课照常出。</li>
                <li>接着旧对话聊，旧内容会发给新的服务商：建议先到助手页把旧对话清掉。换了服务商，API Key 也要一起换：不填新的，旧的会发给新的一家。</li>
              </ul>
            </div>
          )}
          <div class="grid-2">
            <label class="field">
              <span>新 API Key（留空表示不修改）</span>
              <input
                type="password"
                value={apiKey}
                onInput={(e) => setApiKey((e.target as HTMLInputElement).value)}
                placeholder={hasApiKeyConfigured ? "已保存，如需更换请填写新 Key" : "填写外部模型 API Key"}
              />
            </label>
            <label class="field">
              <span>历史对话自动清理天数（0 = 不自动删）</span>
              <input type="number" min={0} max={3650} value={retentionDays} onInput={(e) => setRetentionDays((e.target as HTMLInputElement).value)} />
            </label>
          </div>
          <button class="btn primary" type="submit" disabled={busy || !loaded}>
            {switching ? "知道了，保存" : "保存大模型配置"}
          </button>
        </form>

        {/* 模板管理 & 家庭账号 */}
        <div class="stack" style={{ gap: "16px" }}>
          <div class="card">
            <div class="row-between">
              <div>
                <h2 class="h2">计划模板版本与热重载</h2>
                <div class="muted">
                  当前版本：<code>{tplMeta?.version ?? "-"}</code> · 校验摘要：<code>{String(tplMeta?.templateHash ?? "").slice(0, 12)}</code>
                </div>
              </div>
              <button class="btn primary small" onClick={reloadTemplates} disabled={busy}>
                重新加载模板
              </button>
            </div>
          </div>

          <div class="card">
            <div class="row-between">
              <h2 class="h2">定期自动备份</h2>
              <button type="button" class="switch" role="switch" aria-checked={autoOn} aria-label="定期自动备份" onClick={() => setAutoOn(!autoOn)}><span class="track"><span class="knob" /></span></button>
            </div>
            {backup && (
              <div class="stat3">
                <div><span class="k">上次备份</span><span class="v num">{localTime(backup.newest ?? backup.lastAutoAt)}</span></div>
                <div><span class="k">目录里有</span><span class="v num">{backup.files} 份</span></div>
                <div><span class="k">备份口令</span><span class="v">{backup.passphraseConfigured ? "配好了" : "没配"}</span></div>
              </div>
            )}
            {backup && !backup.passphraseConfigured && (
              <div class="notice danger">部署时没配备份口令（<code>YANGXIA_BACKUP_PASSPHRASE</code>）：打开了也不会备份。口令只在服务器上配，这里不显示、不能改。</div>
            )}
            {backup && (
              <div class="grid-2">
                <label class="field"><span>隔多少小时备一次（1–720）</span><input type="number" min={1} max={720} value={interval} onInput={(e) => setIntervalHours((e.target as HTMLInputElement).value)} /></label>
                <label class="field"><span>留几份（1–100）</span><input type="number" min={1} max={100} value={keep} onInput={(e) => setKeep((e.target as HTMLInputElement).value)} /></label>
              </div>
            )}
            <div class="muted">
              {autoOn
                ? `加密存在服务器的备份目录里。过了"份数 × 间隔"（${keepText(interval, keep)}）的自动清掉，至少留最新的一份；改小了，下一次检查就按新的清。`
                : `关着：不再备份，以前自动备份的过了"份数 × 间隔"（${keepText(interval, keep)}）也会清掉，一份都不留。手动导出的不受影响。`}
            </div>
            <div class="row">
              {backup?.lastFailure && <p class="notice danger" role="alert">上次定期备份失败。{backup.lastFailure}</p>}
              <p class="muted">备份失败时不按份数轮换。到期清理仍按原期限执行，开启定期备份时至少保留最新一份。</p>
              <button type="button" class="btn primary small" onClick={() => void saveBackupSettings()} disabled={busy}>保存备份设置</button>
              {backup && (autoOn !== backup.autoEnabled || interval !== String(backup.intervalHours) || keep !== String(backup.keepCount)) && <span class="tag warn">改了还没保存</span>}
              <button type="button" class="btn small" onClick={() => void triggerAutoBackup()} disabled={busy || !backup?.passphraseConfigured}>现在备一次</button>
            </div>
          </div>

          <form class="card" onSubmit={createUser}>
            <h2 class="h2">家庭成员账号（{users.length}）</h2>
            <p>每人单独登录。重置密码会退出该账号、撤销未用配对码和相关交接邀请。请重新登录、核对设备并重新备份。</p>
            <div class="grid-3">
              <input
                type="text"
                required
                placeholder="新用户名"
                value={newUsername}
                onInput={(e) => setNewUsername((e.target as HTMLInputElement).value)}
              />
              <input
                type="password"
                required
                placeholder="初始密码（>=8位含字母数字）"
                value={newPassword}
                onInput={(e) => setNewPassword((e.target as HTMLInputElement).value)}
              />
              <select value={newRole} onChange={(e) => setNewRole((e.target as HTMLSelectElement).value as any)}>
                <option value="member">家庭成员 (member)</option>
                <option value="admin">管理员 (admin)</option>
              </select>
            </div>
            <button class="btn primary small" type="submit" disabled={busy}>
              创建成员账号
            </button>
            <div class="row">
              {users.map((u) => (
                <span class="tag" key={u.id}>
                  {u.username} ({u.role})
                </span>
              ))}
            </div>
          </form>
        </div>
      </div>

      {/* v1.0.0 迁移与换机加密备份 */}
      <div class="grid-2">
        <form class="card" onSubmit={runV1Migrate}>
          <h2 class="h2">v1.0.0 本地档案迁移导入</h2>
          <p class="muted" style={{ margin: 0 }}>
            将原 <code>profiles/&lt;代号&gt;/</code> 打包成 ZIP 上传（保留 <code>打卡/</code>、<code>复盘/</code>、<code>评估/</code>、<code>历史/第N段/</code> 全部相对路径依据）。
          </p>
          <label class="field">
            <span>上传 ZIP 压缩包</span>
            <input type="file" accept=".zip" onChange={(e) => setMigrateFile((e.target as HTMLInputElement).files?.[0] ?? null)} />
          </label>
          <label class="field">
            <span>或从服务端白名单目录（YANGXIA_MIGRATE_DIR）导入</span>
            <input type="text" value={migrateDir} onInput={(e) => setMigrateDir((e.target as HTMLInputElement).value)} placeholder="子目录名（如 小夏）" />
          </label>
          <label class="check">
            <input type="checkbox" checked={migrateManaged} onChange={(e) => setMigrateManaged((e.target as HTMLInputElement).checked)} />
            <span>导入为家庭管理员共同代管的档案</span>
          </label>
          <button class="btn primary" type="submit" disabled={busy}>
            开始校验并导入
          </button>
          {migrateReport?.warnings?.filter((w: {code?: string}) => w.code === "screening_missing" || w.code === "BEDTIME_MISMATCH")
            .map((w: {message: string}) => <p key={w.message} class="notice danger" role="alert">{w.message}</p>)}
          {migrateReport && <pre class="code-box">{JSON.stringify(migrateReport, null, 2)}</pre>}
        </form>

        <div class="card">
          <h2 class="h2">换机可用加密备份与恢复（.yxbackup）</h2>
          {backup?.limits && <p>手动和定期备份、恢复使用相同上限。加密文件最多 {backup.limits.fileBytes / 1048576} MiB，解压后的数据库最多 {backup.limits.databaseBytes / 1048576} MiB。</p>}
          <p class="muted" style={{ margin: 0 }}>
            使用独立备份口令（scrypt + AES-256-GCM）加密导出，自动物理剥离原宿主机保存的模型 API Key。恢复后所有设备须重新登录或配对，请核对权限并重新备份。
          </p>
          <form class="row" onSubmit={exportBackup}>
            <input
              type="password"
              required
              minLength={8}
              style={{ flex: 1 }}
              value={exportPass}
              onInput={(e) => setExportPass((e.target as HTMLInputElement).value)}
              placeholder="设置备份口令（至少 8 位）"
            />
            <button class="btn primary small" type="submit" disabled={busy}>
              导出 .yxbackup
            </button>
          </form>

          <hr style={{ border: 0, borderTop: "1px solid var(--line)", width: "100%" }} />

          <div class="muted">撤回并删除过的档案，恢复以后会再删一遍；手机上撤回过的照样停着。换一台机器恢复，把数据目录里的 withdrawals.jsonl 和 ownership/ 一起带过去。缺少后续撤权记录的旧备份无法恢复。</div>
          <form class="stack" onSubmit={restoreBackup}>
            <label class="field">
              <span>从加密备份恢复（将覆盖当前数据库，并在失败时自动回滚）</span>
              <span class="muted">备份不含自录讲解及授权。恢复后，录音者需重新校对和发布。</span>
              <input type="file" accept=".yxbackup" onChange={(e) => setRestoreFile((e.target as HTMLInputElement).files?.[0] ?? null)} />
            </label>
            <div class="row">
              <input
                type="password"
                required
                minLength={8}
                style={{ flex: 1 }}
                value={restorePass}
                onInput={(e) => setRestorePass((e.target as HTMLInputElement).value)}
                placeholder="输入该备份文件的解密口令"
              />
              <button class="btn danger small" type="submit" disabled={busy}>
                校验并恢复备份
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
