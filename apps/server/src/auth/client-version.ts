// 最低客户端版本（安全与适配 S1 决定 8）：旧版安卓不认识确认页、没有当天自查，收不到课，提示升级。
// 用于取课、配对、登录和当天事件。练习补传、撤回、登出不受新增取课条件影响。
import type { Context } from "hono";
import { AppError } from "../db/lock.ts";

/** 安卓的 versionCode 低于这个就收不到课。 */
export const MIN_ANDROID_VERSION_CODE = 3;
export const CLIENT_HEADER = "x-yangxia-client";

export const supportsGymSwaps = (c: Context) => c.req.header("x-yangxia-course") === "4";

export function requireClientVersion(c: Context, offlineUpload = false): void {
  const m = /^android\/(\d{1,9})$/.exec(c.req.header(CLIENT_HEADER) ?? "");
  if (m && Number(m[1]) >= MIN_ANDROID_VERSION_CODE) {
    // 同一开发版本的旧包不识别离线到期和逐次陪护核对。补传、撤回和退出仍走原接口。
    if (offlineUpload || supportsGymSwaps(c) || c.req.header("x-yangxia-course") === "3") return;
    throw new AppError(426, "UPGRADE_REQUIRED", "请安装支持离线复核和逐次陪护核对的新版养夏，再联网取课。待传记录仍可同步。");
  }
  throw new AppError(426, "UPGRADE_REQUIRED", "这个版本的养夏太旧了：请装新版再练（没上传的练习记录照常会传）", { minAndroidVersionCode: MIN_ANDROID_VERSION_CODE });
}
