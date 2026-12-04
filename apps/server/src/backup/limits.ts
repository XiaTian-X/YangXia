import { AppError } from "../db/lock.ts";

// 加密文件含文件头。数据库大小按去除密钥并整理后的实际快照计。
export const backupLimits = { fileBytes: 60 * 1024 * 1024, databaseBytes: 200 * 1024 * 1024 } as const;

export function tooLarge(kind: keyof typeof backupLimits) {
  const limit = backupLimits[kind];
  const label = kind === "fileBytes" ? "加密备份文件" : "解压后的数据库";
  return new AppError(413, "BACKUP_TOO_LARGE", label + "超过 " + limit / 1048576 + " MiB 上限。请保留原库和已有备份，联系部署者核对容量。");
}

export function checkSize(kind: keyof typeof backupLimits, bytes: number) {
  if (bytes > backupLimits[kind]) throw tooLarge(kind);
}
