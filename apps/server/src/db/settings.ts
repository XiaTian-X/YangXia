// 系统设置（app_settings）的非机密项：读取，以及大模型服务商、它在哪（安全与适配 S1b）、定期备份这几项的规矩。
import type { DatabaseSync } from "node:sqlite";
import type { ConsentChannel, ConsentRegion } from "@yangxia/course-core";
import { AppError } from "./lock.ts";

export function readSetting(db: DatabaseSync, key: string): string | null {
  const row = db.prepare("SELECT value_enc FROM app_settings WHERE key = ? AND is_secret = 0").get(key) as { value_enc: string } | undefined;
  return row?.value_enc ?? null;
}

export function writeSetting(db: DatabaseSync, key: string, value: string | null, nowIso: string): void {
  if (value === null) {
    db.prepare("DELETE FROM app_settings WHERE key = ?").run(key);
    return;
  }
  db.prepare(
    `INSERT INTO app_settings (key, value_enc, iv, tag, is_secret, updated_at)
     VALUES (?, ?, '', '', 0, ?)
     ON CONFLICT(key) DO UPDATE SET value_enc = excluded.value_enc, iv = '', tag = '', is_secret = 0, updated_at = excluded.updated_at`,
  ).run(key, value, nowIso);
}

const REGIONS: readonly string[] = ["境内", "境外", "本机"];
/** 官方地址的服务商在哪；自己填了地址的、OpenAI 兼容的看不出来，要管理员选。 */
const PRESET: Record<string, ConsentRegion> = { deepseek: "境内", openai: "境外", anthropic: "境外" };

/**
 * 健康信息会发给谁（确认版本和告知用）：看服务商设置，不看有没有 API Key——恢复备份会去掉 Key，不该让全家重新确认。
 * 没写服务商但填过 Key 的，实际用的是默认的 DeepSeek（runtime/config.ts 同一个默认）。
 */
export function consentChannel(db: DatabaseSync): Extract<ConsentChannel, { channel: "服务端" }> {
  const hasKey = !!db.prepare("SELECT 1 FROM app_settings WHERE key = 'agent.apiKey'").get();
  const provider = readSetting(db, "agent.provider") ?? (hasKey ? "deepseek" : null);
  if (!provider) return { channel: "服务端", provider: null, region: null };
  const baseUrl = readSetting(db, "agent.baseUrl")?.trim() || null;
  const stored = readSetting(db, "agent.providerRegion");
  const region = REGIONS.includes(stored ?? "") ? (stored as ConsentRegion) : baseUrl ? null : (PRESET[provider] ?? null);
  // 填了地址的，实际发给的是那个地址（vercel-ai.ts），不是官方：告知里写地址，换地址算换了一家
  return { channel: "服务端", provider, region, ...(provider === "openai-compatible" || baseUrl ? { label: hostOf(baseUrl) } : {}) };
}

/** OpenAI 兼容没填地址时实际用的地址（runtime/vercel-ai.ts 同一个默认）。 */
const COMPAT_DEFAULT = "http://127.0.0.1:11434/v1";

function hostOf(baseUrl: string | null): string {
  try {
    return `自定义服务 ${new URL(baseUrl ?? COMPAT_DEFAULT).host}`;
  } catch {
    return "自定义服务";
  }
}

/** 定期备份的设置（没设的按默认）。 */
export function backupSettings(db: DatabaseSync): { autoEnabled: boolean; intervalHours: number; keepCount: number; lastAutoAt: string | null } {
  const num = (key: string, dft: number) => Math.max(1, Number(readSetting(db, key)) || dft);
  return { autoEnabled: readSetting(db, "backup.autoEnabled") === "true", intervalHours: num("backup.intervalHours", 24), keepCount: num("backup.keepCount", 7), lastAutoAt: readSetting(db, "backup.lastAutoAt") };
}

const VALID: Record<string, { ok: (v: string) => boolean; say: string }> = {
  "agent.provider": { ok: (v) => ["deepseek", "openai", "anthropic", "openai-compatible"].includes(v), say: "模型服务商不认识" },
  "agent.providerRegion": { ok: (v) => REGIONS.includes(v), say: "服务商在哪写 境内、境外 或 本机" },
  "backup.autoEnabled": { ok: (v) => v === "true" || v === "false", say: "定期备份写开或关" },
  "backup.intervalHours": { ok: (v) => /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 720, say: "备份间隔写 1 到 720 小时" },
  "backup.keepCount": { ok: (v) => /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 100, say: "保留份数写 1 到 100" },
};

/**
 * 改设置之前核对这几项；换服务商、换地址的，"在哪"跟着清掉（同一次里重新选了的除外）——新的一家在哪要重新说清楚。
 * 返回要一起清掉的键。
 */
export function checkSettingsPatch(db: DatabaseSync, items: { key: string; value: string | null }[]): string[] {
  for (const it of items) {
    if (it.key === "backup.lastAutoAt") throw new AppError(400, "SETTING_READONLY", "上次备份时间由系统记，不能改");
    const rule = VALID[it.key];
    if (rule && it.value !== null && !rule.ok(it.value)) throw new AppError(400, "INVALID_SETTING", rule.say);
  }
  const changed = (key: string) => items.some((it) => it.key === key && (it.value ?? null) !== readSetting(db, key));
  const region = items.some((it) => it.key === "agent.providerRegion");
  return !region && (changed("agent.provider") || changed("agent.baseUrl")) ? ["agent.providerRegion"] : [];
}
