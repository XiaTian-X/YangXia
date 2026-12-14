// 服务端依赖容器：封装 SQLite 连接（原子恢复热替换 + 互斥锁）、配置、模板管理器、master.key、限速器与可注入时钟。
import type { DatabaseSync } from "node:sqlite";
import type { ServerConfig } from "./config.ts";
import { AUTH_LIMIT_POLICY, PAIR_LIMIT_POLICY, RateLimiter } from "./auth/rate-limit.ts";
import { atomicStageRestoreSqliteFile } from "./backup/backup.ts";
import { DEFAULT_SCRYPT, type ScryptOptions } from "./crypto/password.ts";
import { openServerDatabase } from "./db/open.ts";
import { revokeRestoredSessions } from "./domain/identity.ts";
import { purgeExpiredPreparations } from "./domain/prepare-store.ts";
import { verifyOwnership } from "./domain/ownership-ledger.ts";
import { applyWithdrawals, withdrawalsPath } from "./domain/withdraw.ts";
import { AppError } from "./db/lock.ts";
import type { AgentRuntime } from "./agent/runtime/interface.ts";
import { memorySetupCode, type SetupCodeStore } from "./auth/setup-code.ts";
import type { TemplatesManager } from "./templates/manager.ts";

export interface ServerContext {
  config: ServerConfig;
  templates: TemplatesManager;
  masterKey: Buffer;
  scrypt: ScryptOptions;
  now: () => Date;
  authLimiter: RateLimiter;
  pairLimiter: RateLimiter;
  setupLimiter: RateLimiter;
  /** 首次初始化口令（还没有账号时有效）。 */
  setupCode: SetupCodeStore;
  /** 可选注入自定义 AgentRuntime（如测试中的 Mock LLM 或未来切换 dsh）。 */
  agentRuntimeFactory?: () => AgentRuntime;
  getDb(): DatabaseSync;
  restoreSqliteBytes(sqliteBytes: Buffer): void;
  close(): void;
}

export interface CreateServerContextOptions {
  db: DatabaseSync;
  config: ServerConfig;
  templates: TemplatesManager;
  masterKey: Buffer;
  scrypt?: ScryptOptions;
  now?: () => Date;
  agentRuntimeFactory?: () => AgentRuntime;
  /** 首次初始化口令；不传的没有口令可用（初始化一律拒绝），生产入口由 fileSetupCode 生成。 */
  setupCode?: SetupCodeStore;
  /** 测试用自定义恢复回调（例如使用内存库时替换成临时文件库）。 */
  onRestoreDb?: (sqliteBytes: Buffer, currentDb: DatabaseSync) => DatabaseSync;
}

export function createServerContext(opts: CreateServerContextOptions): ServerContext {
  let currentDb = opts.db;
  let restoring = false;
  const now = opts.now ?? (() => new Date());
  purgeExpiredPreparations(currentDb, opts.config.dataDir, now());
  opts.templates.recheckAll(currentDb, now());

  return {
    config: opts.config,
    templates: opts.templates,
    masterKey: opts.masterKey,
    scrypt: opts.scrypt ?? DEFAULT_SCRYPT,
    now,
    authLimiter: new RateLimiter(AUTH_LIMIT_POLICY),
    pairLimiter: new RateLimiter(PAIR_LIMIT_POLICY),
    setupLimiter: new RateLimiter(AUTH_LIMIT_POLICY),
    setupCode: opts.setupCode ?? memorySetupCode(null),
    agentRuntimeFactory: opts.agentRuntimeFactory,
    getDb() {
      return currentDb;
    },
    restoreSqliteBytes(sqliteBytes: Buffer) {
      if (restoring) {
        throw new AppError(409, "RESTORE_IN_PROGRESS", "已有备份恢复正在执行，请稍后再试");
      }
      restoring = true;
      try {
        if (opts.onRestoreDb) {
          const candidate = opts.onRestoreDb(sqliteBytes, currentDb);
          verifyOwnership(candidate, opts.config.dataDir, false);
          applyWithdrawals(candidate, withdrawalsPath(opts.config.dataDir));
          revokeRestoredSessions(candidate, now());
          opts.templates.recheckAll(candidate, now());
          verifyOwnership(candidate, opts.config.dataDir);
          purgeExpiredPreparations(candidate, opts.config.dataDir, now());
          currentDb = candidate;
          return;
        }
        if (opts.config.dbPath === ":memory:") {
          throw new AppError(400, "MEMORY_DB_RESTORE_UNSUPPORTED", "内存数据库不支持文件级恢复");
        }
        // 1. 先关闭原连接，原子 rename 暂存原库为 .bak 并切入新库
        currentDb.close();
        let staged: ReturnType<typeof atomicStageRestoreSqliteFile> | undefined;
        let candidate: DatabaseSync | undefined;
        try {
          staged = atomicStageRestoreSqliteFile(opts.config.dbPath, sqliteBytes);
          // 先重放撤回，再按当前规则复核，全部成功才开放取课。
          candidate = openServerDatabase(opts.config,false);
          revokeRestoredSessions(candidate, now());
          opts.templates.recheckAll(candidate, now());
          verifyOwnership(candidate, opts.config.dataDir);
          purgeExpiredPreparations(candidate, opts.config.dataDir, now());
          staged.commit();
          currentDb = candidate;
        } catch (err) {
          candidate?.close();
          staged?.rollback();
          currentDb = openServerDatabase(opts.config);
          throw err;
        }
      } finally {
        restoring = false;
      }
    },
    close() {
      try {
        currentDb.close();
      } catch {
        /* ignore */
      }
    },
  };
}
