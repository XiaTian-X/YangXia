// SQLite 业务表和顺序迁移表 schema_migrations。
// 依赖 Node 24 内置 node:sqlite（SQLite 3.49+，原生支持 GENERATED ALWAYS AS VIRTUAL 与部分唯一索引）。

export interface Migration {
  version: number;
  name: string;
  sql: string;
  disableForeignKeys?: boolean;
}

// 018 及更早的服务不会主动拒绝较新的数据库。升级须停服，以下触发器另拦旧连接的关键写入。
const revisionWrites = [
  ["profiles", "UPDATE OF profile_json"],
  ["reviews", "INSERT"], ["reviews", "UPDATE"],
  ["assessments", "INSERT"], ["assessments", "UPDATE OF assessment_json"],
  ["courses", "INSERT"],
  ["calendar_entries", "INSERT"], ["calendar_entries", "UPDATE"],
].map(([table, op]) => ({ name: `require_revisions_${table}_${op.split(" ")[0]}`, table, op }));

const histories = ["assessment_revisions", "end_review_receipts"];

export const REVISION_TRIGGERS = [
  "append_assessment_revision", "append_end_review_receipt", "keep_assessment_original",
  ...histories.flatMap(table => [`keep_${table}`, `delete_${table}_with_profile`]),
  ...revisionWrites.map(write => write.name),
];

const resumeWrites = revisionWrites.map(w => ({ ...w, name: w.name.replace("revisions", "resume") }));
export const RESUME_TRIGGERS = [
  ...resumeWrites.map(w => w.name),
  "append_resume", "remember_resume", "keep_resume", "delete_resume_with_profile", "retire_resume", "check_retire_resume",
  "freeze_resumed_assessment", "keep_resumed_assessment", "delete_resumed_assessment_with_profile",
];

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "001_initial_selfhosted_schema",
    sql: `
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  created_at TEXT NOT NULL,
  disabled_at TEXT
);

CREATE TABLE profiles (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  owner_user_id TEXT NOT NULL REFERENCES users(id),
  is_managed INTEGER NOT NULL DEFAULT 0 CHECK (is_managed IN (0, 1)),
  member_user_id TEXT REFERENCES users(id),
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  profile_json TEXT NOT NULL,
  age TEXT GENERATED ALWAYS AS (json_extract(profile_json, '$.age')) VIRTUAL,
  stage TEXT GENERATED ALWAYS AS (json_extract(profile_json, '$.stage')) VIRTUAL,
  product TEXT GENERATED ALWAYS AS (json_extract(profile_json, '$.product')) VIRTUAL,
  version INTEGER NOT NULL DEFAULT 1,
  has_conflict INTEGER NOT NULL DEFAULT 0 CHECK (has_conflict IN (0, 1)),
  conflict_json TEXT,
  updated_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_profiles_owner ON profiles(owner_user_id);
CREATE INDEX idx_profiles_member ON profiles(member_user_id);

CREATE TABLE auth_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('web', 'mobile_account', 'mobile_bound')),
  bound_profile_id TEXT REFERENCES profiles(id) ON DELETE CASCADE,
  device_name TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL,
  absolute_expires_at TEXT NOT NULL,
  revoked_at TEXT,
  last_used_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_auth_sessions_user ON auth_sessions(user_id);
CREATE INDEX idx_auth_sessions_bound ON auth_sessions(bound_profile_id);

CREATE TABLE pairing_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL REFERENCES users(id),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_pairing_codes_profile ON pairing_codes(profile_id);

CREATE TABLE courses (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  course_id TEXT NOT NULL,
  segment INTEGER NOT NULL,
  week INTEGER NOT NULL,
  day TEXT NOT NULL,
  half INTEGER NOT NULL DEFAULT 0 CHECK (half IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'invalidated', 'archived')),
  invalidated_reason TEXT,
  archived_segment INTEGER,
  legacy_path TEXT,
  course_json TEXT NOT NULL,
  follow_json TEXT NOT NULL DEFAULT '[]',
  notes_json TEXT NOT NULL DEFAULT '[]',
  template_version TEXT NOT NULL DEFAULT '',
  template_hash TEXT NOT NULL DEFAULT '',
  motion_hashes_json TEXT NOT NULL DEFAULT '{}',
  snapshot_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_courses_active_unique
  ON courses(profile_id, segment, week, day, half)
  WHERE status = 'active';
CREATE INDEX idx_courses_profile_status ON courses(profile_id, status);

CREATE TABLE workout_sessions (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  course_record_id TEXT REFERENCES courses(id) ON DELETE SET NULL,
  course_id TEXT NOT NULL,
  course_snapshot_hash TEXT,
  idempotency_key TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  has_symptoms INTEGER NOT NULL DEFAULT 0 CHECK (has_symptoms IN (0, 1)),
  edited INTEGER NOT NULL DEFAULT 0 CHECK (edited IN (0, 1)),
  stale_course INTEGER NOT NULL DEFAULT 0 CHECK (stale_course IN (0, 1)),
  archived_segment INTEGER,
  legacy_path TEXT,
  session_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(profile_id, course_id, started_at)
);
CREATE UNIQUE INDEX idx_sessions_idempotency
  ON workout_sessions(profile_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX idx_sessions_legacy_path
  ON workout_sessions(profile_id, legacy_path)
  WHERE legacy_path IS NOT NULL;
CREATE INDEX idx_sessions_profile_started ON workout_sessions(profile_id, started_at);

CREATE TABLE reviews (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  segment INTEGER NOT NULL,
  week INTEGER NOT NULL,
  start_date TEXT NOT NULL,
  archived_segment INTEGER,
  legacy_json_path TEXT,
  legacy_md_path TEXT,
  review_json TEXT NOT NULL,
  review_md TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(profile_id, segment, week, start_date)
);
CREATE INDEX idx_reviews_profile ON reviews(profile_id);

CREATE TABLE assessments (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  assess_date TEXT NOT NULL,
  logical_path TEXT NOT NULL,
  archived_segment INTEGER,
  assessment_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(profile_id, logical_path)
);
CREATE INDEX idx_assessments_profile ON assessments(profile_id, assess_date);

CREATE TABLE documents (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  doc_type TEXT NOT NULL CHECK (doc_type IN ('plan', 'menu', 'monthly_summary')),
  title TEXT NOT NULL,
  segment INTEGER,
  week INTEGER,
  week_start TEXT,
  archived_segment INTEGER,
  legacy_path TEXT NOT NULL,
  readonly_legacy INTEGER NOT NULL DEFAULT 0 CHECK (readonly_legacy IN (0, 1)),
  content_md TEXT NOT NULL,
  template_version TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(profile_id, legacy_path)
);
CREATE INDEX idx_documents_profile_type ON documents(profile_id, doc_type);

CREATE TABLE agent_threads (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '新对话',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_agent_threads_user_profile ON agent_threads(user_id, profile_id, updated_at);

CREATE TABLE agent_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES agent_threads(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool', 'system')),
  content_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_agent_messages_thread ON agent_messages(thread_id, created_at);

CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY,
  actor_user_id TEXT,
  actor_session_id TEXT,
  profile_id TEXT,
  action TEXT NOT NULL,
  fields_json TEXT NOT NULL DEFAULT '[]',
  rule_or_reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX idx_audit_logs_profile ON audit_logs(profile_id, created_at);

CREATE TABLE app_settings (
  key TEXT PRIMARY KEY,
  value_enc TEXT NOT NULL,
  iv TEXT NOT NULL DEFAULT '',
  tag TEXT NOT NULL DEFAULT '',
  is_secret INTEGER NOT NULL DEFAULT 0 CHECK (is_secret IN (0, 1)),
  updated_at TEXT NOT NULL
);
`,
  },
  {
    version: 2,
    name: "002_agent_nullable_profile_and_confirmations",
    disableForeignKeys: true,
    sql: `
CREATE TABLE agent_threads_new (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  profile_id TEXT REFERENCES profiles(id) ON DELETE CASCADE,
  skill TEXT NOT NULL DEFAULT 'general',
  title TEXT NOT NULL DEFAULT '新对话',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO agent_threads_new (id, user_id, profile_id, skill, title, created_at, updated_at)
  SELECT id, user_id, profile_id, 'general', title, created_at, updated_at FROM agent_threads;
DROP TABLE agent_threads;
ALTER TABLE agent_threads_new RENAME TO agent_threads;
CREATE INDEX idx_agent_threads_user_profile ON agent_threads(user_id, profile_id, updated_at);

CREATE TABLE agent_pending_confirmations (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES agent_threads(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  profile_id TEXT REFERENCES profiles(id) ON DELETE CASCADE,
  expected_version INTEGER,
  tool_name TEXT NOT NULL,
  summary TEXT NOT NULL,
  preview_json TEXT,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'confirmed', 'cancelled', 'expired')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_agent_confirmations_thread ON agent_pending_confirmations(thread_id, status);
`,
  },
  {
    // 交付信封的练前确认（核心库 PreSessionCheck：65 岁以上的摔倒一问、训练单"每次练之前确认"的条件）
    version: 3,
    name: "003_course_checks",
    sql: `
ALTER TABLE courses ADD COLUMN checks_json TEXT NOT NULL DEFAULT '[]';
`,
  },
  {
    // 阶段 9（9c）：培训期的课估算超过上限时一天拆成几部分，每部分一条课程记录；唯一索引加上第几部分
    version: 4,
    name: "004_course_parts",
    sql: `
ALTER TABLE courses ADD COLUMN part INTEGER NOT NULL DEFAULT 1 CHECK (part >= 1);
ALTER TABLE courses ADD COLUMN parts INTEGER NOT NULL DEFAULT 1 CHECK (parts >= 1);
DROP INDEX idx_courses_active_unique;
CREATE UNIQUE INDEX idx_courses_active_unique
  ON courses(profile_id, segment, week, day, half, part)
  WHERE status = 'active';
`,
  },
  {
    // 安全与适配 S1b：有记录的确认（不放进档案，各版本都留）、撤回记录（和数据目录的 withdrawals.jsonl 对照，跟着备份走）
    version: 5,
    name: "005_consents_and_withdrawals",
    sql: `
CREATE TABLE consents (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('风险告知', '健康信息')),
  scope TEXT NOT NULL DEFAULT '训练' CHECK (scope IN ('训练', '菜单')),
  version TEXT NOT NULL,
  by_whom TEXT NOT NULL CHECK (by_whom IN ('本人', '监护人')),
  via TEXT NOT NULL CHECK (via IN ('网页', '网页·当面', '手机')),
  actor_user_id TEXT,
  session_kind TEXT NOT NULL,
  product TEXT,
  template_version TEXT,
  consent_date TEXT NOT NULL,
  withdrawn_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_consents_profile ON consents(profile_id, kind);
CREATE TABLE withdrawals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('删除', '撤回请求', '恢复')),
  profile_id TEXT NOT NULL,
  at TEXT NOT NULL,
  actor_user_id TEXT,
  member_user_id TEXT,
  scrubbed_at TEXT
);
CREATE INDEX idx_withdrawals_profile ON withdrawals(profile_id, at);
ALTER TABLE profiles ADD COLUMN withdraw_requested_at TEXT;
`,
  },
  {
    version: 6,
    name: "006_course_progress_at_publish",
    sql: `
-- 只保存发布时进度日志的长度和摘要。旧课无依据，沿用原来的保守判断。
ALTER TABLE courses ADD COLUMN progress_count INTEGER;
ALTER TABLE courses ADD COLUMN progress_hash TEXT;
`,
  },
  {
    version: 7,
    name: "007_daily_activity_and_course_variants",
    sql: `
-- 原课保留原编号。没有同批凭据的旧课须重发才能使用新的练前流程。
ALTER TABLE courses ADD COLUMN batch_id TEXT NOT NULL DEFAULT '';
ALTER TABLE courses ADD COLUMN variant TEXT NOT NULL DEFAULT '';
DROP INDEX idx_courses_active_unique;
CREATE UNIQUE INDEX idx_courses_active_unique
  ON courses(profile_id, segment, week, day, half, variant, part) WHERE status = 'active';
CREATE INDEX idx_course_batch ON courses(profile_id, batch_id);

CREATE TABLE day_events (
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  local_day TEXT NOT NULL,
  event_json TEXT NOT NULL,
  PRIMARY KEY(profile_id, id)
);
CREATE INDEX idx_events_day ON day_events(profile_id, local_day);
-- 逐次对应到已同步的停止记录。只记医生实际同意恢复的日期，不收诊断或就诊详情。
CREATE TABLE day_clearances (
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  doctor_date TEXT NOT NULL,
  PRIMARY KEY(profile_id, event_id)
);
-- 普通档案更新不能清除双机冲突。核对后保留同一练的各部分，空数组表示均不计训练。
CREATE TABLE day_conflicts (
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  local_day TEXT NOT NULL,
  keep_ids TEXT,
  PRIMARY KEY(profile_id, local_day)
);
ALTER TABLE workout_sessions ADD COLUMN start_event_id TEXT;
ALTER TABLE workout_sessions ADD COLUMN completed INTEGER NOT NULL DEFAULT 0 CHECK(completed IN (0,1));
CREATE UNIQUE INDEX idx_session_start_event ON workout_sessions(profile_id, start_event_id)
  WHERE start_event_id IS NOT NULL;
`,
  },
  {
    version: 8,
    name: "008_adult_handover",
    sql: `
ALTER TABLE profiles ADD COLUMN adult_pending INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agent_threads ADD COLUMN sealed INTEGER NOT NULL DEFAULT 0;
CREATE TABLE ownership_receipts (id TEXT PRIMARY KEY, profile_id TEXT UNIQUE, former TEXT, owner TEXT);
CREATE TRIGGER forget_deleted_owner AFTER DELETE ON profiles BEGIN
  UPDATE ownership_receipts SET profile_id=NULL,former=NULL,owner=NULL WHERE profile_id=OLD.id;
END;
`,
  },
  {
    version: 9,
    name: "009_document_history",
    sql: `
ALTER TABLE reviews ADD COLUMN readonly_legacy INTEGER NOT NULL DEFAULT 0 CHECK(readonly_legacy IN (0,1));
-- 升级前的资料保持原文，重新生成或更正时按新版校验，保留旧稿。
UPDATE documents SET readonly_legacy=1;
UPDATE reviews SET readonly_legacy=1;
-- 旧网页同一年龄段只能勾选一次。保留原值，排新菜单前复核人数。
UPDATE profiles SET profile_json=json_set(profile_json,'$.householdNeedsReview',json('true'))
  WHERE json_array_length(profile_json,'$.household')>0;
`,
  },
  {
    version: 10,
    name: "010_review_versions",
    sql: `
CREATE TABLE review_versions (
  review_id TEXT NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
  profile_version INTEGER NOT NULL,
  review_json TEXT NOT NULL,
  review_md TEXT NOT NULL,
  changed_at TEXT NOT NULL,
  replaced_week_json TEXT,
  PRIMARY KEY(review_id, profile_version)
);
`,
  },
  {
    version: 11,
    name: "011_identity",
    sql: `
-- 与允许管理员编辑的应用设置分开。备份迁机保留同一实例标识。
CREATE TABLE instance_identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL);
INSERT INTO instance_identity VALUES (1,lower(hex(randomblob(16))));
ALTER TABLE profiles ADD COLUMN grant_id TEXT NOT NULL DEFAULT '';
ALTER TABLE profiles ADD COLUMN grant_changed INTEGER NOT NULL DEFAULT 0;
CREATE TRIGGER initial_grant AFTER INSERT ON profiles WHEN NEW.grant_id='' BEGIN
  UPDATE profiles SET grant_id=lower(hex(randomblob(16))) WHERE id=NEW.id;
END;
-- 旧版改绑只记 profile.update，无法区分普通修改。不能据此认领旧设备队列。
UPDATE profiles SET grant_id=lower(hex(randomblob(16))),grant_changed=1
 WHERE id IN (SELECT profile_id FROM audit_logs WHERE action IN ('profile.update','profile.handover'));
UPDATE profiles SET grant_id=lower(hex(randomblob(16))) WHERE grant_id='';
DELETE FROM pairing_codes WHERE used_at IS NULL;
UPDATE auth_sessions SET revoked_at=datetime('now') WHERE revoked_at IS NULL AND
 bound_profile_id IN (SELECT id FROM profiles WHERE grant_changed=1);
ALTER TABLE auth_sessions ADD COLUMN identity_protocol INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    version: 12,
    name: "012_profile_membership",
    sql: `
-- 旧版没有逐次撤权凭据。首次升级已有账号的库建立不可回退的边界。
-- 重新迁移更早的备份会得到不同摘要，不能据此覆盖已经升级的部署。
INSERT INTO ownership_receipts(id) SELECT lower(hex(randomblob(32))) WHERE EXISTS (SELECT 1 FROM users);
ALTER TABLE profiles ADD COLUMN identity_state TEXT NOT NULL DEFAULT 'active'
  CHECK(identity_state IN ('active','review','history','relink'));
ALTER TABLE profiles ADD COLUMN review_incomplete INTEGER NOT NULL DEFAULT 0;
-- 同一账号管理多名未成年人是允许的。交接待换版的账号已是成年本人。
CREATE VIEW profile_subjects AS
  SELECT id, identity_state, CASE WHEN is_managed=1 THEN member_user_id
    WHEN adult_pending=1 OR age NOT IN ('a06','a13') THEN owner_user_id END AS subject
  FROM profiles;
UPDATE profiles SET identity_state='review' WHERE id IN (
  SELECT id FROM profile_subjects WHERE subject IN (
    SELECT subject FROM profile_subjects WHERE subject IS NOT NULL GROUP BY subject HAVING COUNT(*)>1
  )
);
UPDATE profiles SET identity_state='relink' WHERE identity_state='active' AND is_managed=1 AND member_user_id IS NOT NULL AND (
  age='a06' OR member_user_id=owner_user_id
  OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id=profiles.member_user_id AND u.disabled_at IS NULL)
  OR (age='a13' AND (
    EXISTS (SELECT 1 FROM users u WHERE u.id=profiles.member_user_id AND u.role<>'member')
    OR EXISTS (SELECT 1 FROM profiles p WHERE p.owner_user_id=profiles.member_user_id)
  ))
);
CREATE UNIQUE INDEX one_current_subject ON profiles(
  CASE WHEN is_managed=1 THEN member_user_id
       WHEN adult_pending=1 OR age NOT IN ('a06','a13') THEN owner_user_id END
) WHERE identity_state='active';
-- 删除权不因核对中止。缺失历史不能作为没有限制的证明。
CREATE TRIGGER incomplete_identity_review BEFORE DELETE ON profiles WHEN OLD.identity_state='review' BEGIN
  UPDATE profiles SET review_incomplete=1 WHERE identity_state='review' AND id IN (
    SELECT id FROM profile_subjects WHERE subject=(SELECT subject FROM profile_subjects WHERE id=OLD.id)
  );
END;
-- 无法追认旧管理员的监护确认、未成年人非监护人主持的当面确认。
-- 旧代管修改无法分辨是否换过本人，重新确认。保留历史，不写成用户申请撤回。
CREATE TEMP TABLE uncertain_consents AS SELECT c.id,c.profile_id FROM consents c JOIN profiles p ON p.id=c.profile_id
WHERE c.withdrawn_at IS NULL AND (
  (c.by_whom='监护人' AND (c.actor_user_id IS NOT p.owner_user_id OR c.session_kind<>'web'))
  OR (c.by_whom='本人' AND (
    p.identity_state<>'active' OR (p.is_managed=1 AND p.grant_changed=1)
    OR (p.age IN ('a06','a13') AND (c.via='网页·当面' OR c.session_kind='mobile_bound') AND c.actor_user_id IS NOT p.owner_user_id)
  ))
);
UPDATE consents SET withdrawn_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id IN (SELECT id FROM uncertain_consents);
CREATE TEMP TABLE identity_reset AS SELECT id FROM profiles WHERE identity_state<>'active' OR (is_managed=1 AND grant_changed=1)
  OR id IN (SELECT profile_id FROM uncertain_consents);
-- 未成年人旧扫码手机可能由其他管理员发码。仅保留能证明由监护人发码的会话。
UPDATE auth_sessions SET revoked_at=datetime('now') WHERE revoked_at IS NULL AND (
  bound_profile_id IN (SELECT id FROM identity_reset)
  OR EXISTS (SELECT 1 FROM profiles p WHERE p.id=bound_profile_id AND p.age IN ('a06','a13') AND p.owner_user_id<>auth_sessions.user_id)
);
-- 暂停的旧关联在恢复前不能借以前的账号会话读写。
UPDATE auth_sessions SET revoked_at=datetime('now') WHERE revoked_at IS NULL AND user_id IN
  (SELECT subject FROM profile_subjects WHERE identity_state<>'active');
UPDATE profiles SET grant_changed=1,version=version+1 WHERE id IN (SELECT id FROM identity_reset);
UPDATE courses SET status='invalidated',invalidated_reason='身份升级后重新核对并发布'
  WHERE status='active' AND profile_id IN (SELECT id FROM identity_reset);
UPDATE agent_threads SET sealed=1 WHERE profile_id IN (SELECT id FROM identity_reset);
-- 旧版降权时未封存。仍是代管本人也只能看摘要，不可取回管理时的完整工具结果。
UPDATE agent_threads SET sealed=1 WHERE user_id IN (
  SELECT actor_user_id FROM audit_logs WHERE action='cli.admin_step_down'
) AND EXISTS (SELECT 1 FROM profiles p WHERE p.id=agent_threads.profile_id
  AND p.is_managed=1 AND p.owner_user_id<>agent_threads.user_id);
UPDATE agent_pending_confirmations SET status='cancelled' WHERE status IN ('pending','processing')
  AND (profile_id IN (SELECT id FROM identity_reset) OR thread_id IN (SELECT id FROM agent_threads WHERE sealed=1));
DROP TABLE identity_reset;
DROP TABLE uncertain_consents;
`,
  },
  {
    version: 13,
    name: "013_member_login_and_teen_accounts",
    sql: `
-- 旧版无法证明曾改过的本人关联一直有效。即使当前关系合法，升级前打开的
-- 本人页面也不能继续写确认。012 也可能将已登录账号直接指定为新档本人。
-- 核对审计的入库先后，不用设备日期。缺少关联或该会话登录凭据时要求重登。
UPDATE auth_sessions AS s SET revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE s.revoked_at IS NULL AND s.kind IN ('web','mobile_account') AND EXISTS (
  SELECT 1 FROM profiles p WHERE p.is_managed=1 AND p.member_user_id=s.user_id AND (
    (s.identity_protocol=0 AND p.grant_changed=1) OR NOT EXISTS (
      SELECT 1 FROM audit_logs login WHERE login.action='auth.login'
        AND login.actor_session_id=s.id AND login.actor_user_id=s.user_id
        AND login.rowid > (SELECT max(change.rowid) FROM audit_logs change WHERE change.profile_id=p.id
          AND change.action IN ('profile.create','profile.import_v1','profile.member','cli.identity_review','profile.update'))
    )
  )
);
-- 账号限制独立于档案生命周期。仅保留账号编号，不复制被删档案或监护人资料。
CREATE TABLE teen_accounts(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE);
INSERT INTO teen_accounts(user_id)
  SELECT DISTINCT p.member_user_id FROM profiles p JOIN users u ON u.id=p.member_user_id
  WHERE p.is_managed=1 AND p.age='a13' AND u.role='member'
    AND NOT EXISTS (SELECT 1 FROM profiles q WHERE q.owner_user_id=u.id
      OR (q.member_user_id=u.id AND q.age<>'a13'));
-- 既有部署也不能用尚未保留青少年限制的快照覆盖当前库。
INSERT INTO ownership_receipts(id) SELECT lower(hex(randomblob(32))) WHERE EXISTS (SELECT 1 FROM teen_accounts);
CREATE TRIGGER protect_new_teen AFTER INSERT ON profiles
  WHEN NEW.is_managed=1 AND NEW.age='a13' AND NEW.member_user_id IS NOT NULL AND NEW.identity_state='active'
BEGIN
  INSERT OR IGNORE INTO teen_accounts(user_id) VALUES (NEW.member_user_id);
END;
CREATE TRIGGER protect_linked_teen AFTER UPDATE OF member_user_id,identity_state ON profiles
  WHEN NEW.is_managed=1 AND NEW.age='a13' AND NEW.member_user_id IS NOT NULL AND NEW.identity_state='active'
BEGIN
  INSERT OR IGNORE INTO teen_accounts(user_id) VALUES (NEW.member_user_id);
END;
`,
  },
  {
    version: 14,
    name: "014_intake_preparations",
    sql: `
-- 终止、转正时同步轮换短期凭据。计数不保存可反查的健康信息或代号。
ALTER TABLE auth_sessions ADD COLUMN intake_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE consents ADD COLUMN preparation_version TEXT;
ALTER TABLE consents ADD COLUMN confirmed_at TEXT;
-- 原档案只允许首次核对时修正开始日，删除正式档案时随同清除。
CREATE TABLE entry_start_changes (
  profile_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
  original_start TEXT NOT NULL,
  new_start TEXT NOT NULL,
  notice_version TEXT NOT NULL,
  confirmed_at TEXT NOT NULL
);
-- 待开始记录没有训练周。正式个人档案、课程、配对等接口不会把它当作已开始。
CREATE TABLE intake_preparations (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  owner_user_id TEXT NOT NULL REFERENCES users(id),
  is_managed INTEGER NOT NULL CHECK (is_managed IN (0,1)),
  member_user_id TEXT REFERENCES users(id),
  subject TEXT GENERATED ALWAYS AS (CASE WHEN is_managed=1 THEN member_user_id ELSE owner_user_id END) VIRTUAL,
  age TEXT NOT NULL CHECK (age IN ('a18','a40','a65')),
  timezone TEXT NOT NULL,
  senior_month TEXT NOT NULL,
  expires_on TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (member_user_id IS NULL OR (is_managed=1 AND member_user_id<>owner_user_id))
);
CREATE UNIQUE INDEX idx_preparation_subject ON intake_preparations(subject) WHERE subject IS NOT NULL;
CREATE INDEX idx_preparation_owner ON intake_preparations(owner_user_id);
-- 完成操作的同一账号可查询原请求结果。不保留代号、账号、问卷或评估内容。
CREATE TABLE preparation_receipts (
  digest TEXT PRIMARY KEY,
  result TEXT NOT NULL CHECK(result IN ('activated','deleted','expired','handled'))
);
-- 正常写入在事务内先核对、提供具体错误。触发器兼顾迁入、交接、整档改名等入口。
CREATE TRIGGER check_preparation_reservation BEFORE INSERT ON intake_preparations
WHEN EXISTS (SELECT 1 FROM profiles WHERE id=NEW.id OR code=NEW.code)
  OR EXISTS (SELECT 1 FROM profile_subjects WHERE identity_state<>'history' AND subject=NEW.subject)
BEGIN SELECT RAISE(ABORT, 'intake_reservation_conflict'); END;
CREATE TRIGGER keep_preparation_identity BEFORE UPDATE OF id,code,owner_user_id,is_managed,member_user_id ON intake_preparations
BEGIN SELECT RAISE(ABORT, 'intake_reservation_conflict'); END;
CREATE TRIGGER check_profile_reservation_insert BEFORE INSERT ON profiles
WHEN EXISTS (SELECT 1 FROM intake_preparations WHERE id=NEW.id OR code=NEW.code
  OR (NEW.identity_state<>'history' AND subject=CASE WHEN NEW.is_managed=1 THEN NEW.member_user_id
      WHEN NEW.adult_pending=1 OR json_extract(NEW.profile_json,'$.age') NOT IN ('a06','a13') THEN NEW.owner_user_id END))
BEGIN SELECT RAISE(ABORT, 'intake_reservation_conflict'); END;
CREATE TRIGGER check_profile_reservation_update
BEFORE UPDATE OF id,code,owner_user_id,member_user_id,is_managed,identity_state,adult_pending,profile_json ON profiles
WHEN EXISTS (SELECT 1 FROM intake_preparations WHERE id=NEW.id OR code=NEW.code
  OR (NEW.identity_state<>'history' AND subject=CASE WHEN NEW.is_managed=1 THEN NEW.member_user_id
      WHEN NEW.adult_pending=1 OR json_extract(NEW.profile_json,'$.age') NOT IN ('a06','a13') THEN NEW.owner_user_id END))
BEGIN SELECT RAISE(ABORT, 'intake_reservation_conflict'); END;
`,
  },
  {
    version: 15,
    name: "015_entry_repair_progress",
    sql: `
-- 已有档案不再占用第二个本人位置。这里只保存补办所需的前提和日期，首周仍以原档案为准。
CREATE TABLE entry_repair_progress (
  profile_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
  profile_version INTEGER NOT NULL,
  context_hash TEXT NOT NULL,
  timezone TEXT NOT NULL,
  expires_on TEXT NOT NULL,
  senior_month TEXT NOT NULL,
  gate_json TEXT NOT NULL CHECK (json_valid(gate_json)),
  facts_json TEXT NOT NULL CHECK (json_valid(facts_json))
);
-- 手机撤回、重放撤回和换绑都立即销毁准备内容，重新确认不能恢复这份进度。
CREATE TRIGGER revoke_entry_repair AFTER UPDATE OF withdraw_requested_at,owner_user_id,is_managed,member_user_id,grant_id ON profiles
WHEN NEW.withdraw_requested_at IS NOT NULL OR NEW.owner_user_id IS NOT OLD.owner_user_id
  OR NEW.is_managed IS NOT OLD.is_managed OR NEW.member_user_id IS NOT OLD.member_user_id
  OR NEW.grant_id IS NOT OLD.grant_id
BEGIN DELETE FROM entry_repair_progress WHERE profile_id=NEW.id; END;
`,
  },
  {
    version: 16,
    name: "016_annual_entry",
    sql: `
-- 原档首次补办只有一个提交结果。旧版变更记录不推定为已办年度复评。
ALTER TABLE entry_start_changes ADD COLUMN annual_id TEXT;
ALTER TABLE entry_start_changes ADD COLUMN entry_id TEXT;
ALTER TABLE entry_start_changes ADD COLUMN request_digest TEXT;
ALTER TABLE entry_start_changes ADD COLUMN review_digest TEXT;
ALTER TABLE entry_repair_progress ADD COLUMN operator_id TEXT;
ALTER TABLE entry_repair_progress ADD COLUMN annual_condition INTEGER NOT NULL DEFAULT 0;
-- 到期删除暂存答案和意见。仅保留尚须核对的事项，不留原日期、数值或意见。
ALTER TABLE profiles ADD COLUMN entry_bp_pending INTEGER NOT NULL DEFAULT 0;
ALTER TABLE profiles ADD COLUMN entry_checkup_pending INTEGER NOT NULL DEFAULT 0;
UPDATE profiles SET entry_bp_pending=1 WHERE id IN
  (SELECT profile_id FROM entry_repair_progress WHERE json_extract(facts_json,'$.bp') IS NOT NULL);
UPDATE profiles SET entry_checkup_pending=1 WHERE id IN
  (SELECT profile_id FROM entry_repair_progress WHERE json_extract(facts_json,'$.neverChecked') IS NOT NULL);
CREATE TRIGGER revoke_entry_requirements AFTER UPDATE OF withdraw_requested_at ON profiles
WHEN NEW.withdraw_requested_at IS NOT NULL
BEGIN UPDATE profiles SET entry_bp_pending=0,entry_checkup_pending=0 WHERE id=NEW.id; END;
`,
  },
  {
    version: 17,
    name: "017_calendar",
    sql: `
-- 旧课不推断日期。安排历史和草稿分开，重发生成新 ID，旧 ID 留给离线事实。
ALTER TABLE courses ADD COLUMN assignment_id TEXT NOT NULL DEFAULT '';
DROP INDEX idx_courses_active_unique;
CREATE UNIQUE INDEX idx_courses_active_unique
  ON courses(profile_id, assignment_id, segment, week, day, half, variant, part) WHERE status='active';
CREATE TABLE calendar_entries (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  local_day TEXT NOT NULL,
  slot TEXT NOT NULL,
  revision INTEGER NOT NULL,
  intent TEXT NOT NULL CHECK(json_valid(intent)),
  week_start TEXT,
  template_hash TEXT NOT NULL,
  product TEXT NOT NULL,
  batch_id TEXT,
  completed_event_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('draft','published','retired')),
  UNIQUE(profile_id,local_day,slot,revision)
);
CREATE UNIQUE INDEX current_calendar_entry ON calendar_entries(profile_id,local_day,slot,status) WHERE status<>'retired';
CREATE TABLE plan_pauses (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  local_day TEXT NOT NULL,
  started_at TEXT NOT NULL,
  resumed_on TEXT,
  resumed_at TEXT,
  week_start TEXT
);
CREATE UNIQUE INDEX current_plan_pause ON plan_pauses(profile_id) WHERE resumed_at IS NULL;
CREATE INDEX plan_pause_history ON plan_pauses(profile_id,started_at);
`,
  },
  {
    version: 18,
    name: "018_private_voices",
    sql: `
-- 仅存发布索引和本机许可，声音文件单独存放。家庭备份剥离这三张表的内容。
CREATE TABLE voice_epochs (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO voice_epochs VALUES ('site',lower(hex(randomblob(16))));
CREATE TABLE voice_releases (
  id TEXT PRIMARY KEY,
  author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK(scope IN ('self','family')),
  status TEXT NOT NULL CHECK(status IN ('active','stopped','revoked')),
  revision TEXT NOT NULL UNIQUE,
  digest TEXT NOT NULL,
  choices TEXT NOT NULL CHECK(json_valid(choices)),
  edit TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX voice_own ON voice_releases(author_id) WHERE scope='self' AND status='active';
CREATE UNIQUE INDEX voice_family ON voice_releases(scope) WHERE scope='family' AND status='active';
-- 选择列表和实际权限分开。独立档案删除、撤回不改变作者看到的选择或编辑版本。
CREATE TABLE voice_grants (
  release_id TEXT NOT NULL REFERENCES voice_releases(id) ON DELETE CASCADE,
  permission TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  grant_id TEXT NOT NULL,
  bound_id TEXT REFERENCES auth_sessions(id) ON DELETE CASCADE,
  withdrawal TEXT,
  choice TEXT NOT NULL
);
CREATE INDEX voice_recipient ON voice_grants(profile_id,user_id);
CREATE TRIGGER drop_voice_grants AFTER UPDATE OF withdraw_requested_at,grant_id,owner_user_id,is_managed,member_user_id ON profiles
WHEN NEW.withdraw_requested_at IS NOT NULL OR NEW.grant_id IS NOT OLD.grant_id
 OR NEW.owner_user_id IS NOT OLD.owner_user_id OR NEW.is_managed IS NOT OLD.is_managed
 OR NEW.member_user_id IS NOT OLD.member_user_id
BEGIN
  DELETE FROM voice_grants WHERE profile_id=NEW.id;
END;
-- 重新启用或重新成为管理员不能复活已失效的声音授权，包括确认中的旧预览。
CREATE TRIGGER forget_voice_account AFTER DELETE ON users
BEGIN DELETE FROM voice_epochs WHERE key='user:'||OLD.id; END;
CREATE TRIGGER revoke_voice_account AFTER UPDATE OF role,disabled_at ON users
WHEN NEW.role IS NOT OLD.role OR NEW.disabled_at IS NOT OLD.disabled_at
BEGIN
  INSERT OR REPLACE INTO voice_epochs VALUES ('user:'||NEW.id, lower(hex(randomblob(16))));
  DELETE FROM voice_grants WHERE user_id=NEW.id OR release_id IN
    (SELECT id FROM voice_releases WHERE author_id=NEW.id);
  UPDATE voice_releases SET status='revoked',edit=lower(hex(randomblob(16))) WHERE author_id=NEW.id;
END;
`,
  },
  {
    version: 19,
    name: "019_assessment_revisions",
    sql: `
-- 历史测量的两个补充依据另记。原有正文保持原样，旧评估不猜测原依据、不预填修订。
ALTER TABLE assessments ADD COLUMN prior_body INTEGER NOT NULL DEFAULT 0 CHECK(prior_body IN (0,1));
ALTER TABLE assessments ADD COLUMN prior_wall INTEGER NOT NULL DEFAULT 0 CHECK(prior_wall IN (0,1));
CREATE UNIQUE INDEX assessment_owner ON assessments(profile_id,id);

CREATE TABLE assessment_revisions (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL,
  assessment_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK(typeof(ordinal)='integer' AND ordinal>=0),
  previous_id TEXT REFERENCES assessment_revisions(id),
  original_hash TEXT NOT NULL,
  source_json TEXT NOT NULL CHECK(json_valid(source_json)),
  conclusion_json TEXT NOT NULL CHECK(json_valid(conclusion_json)),
  revision_hash TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  profile_version INTEGER NOT NULL,
  template_hash TEXT NOT NULL,
  UNIQUE(assessment_id,ordinal),
  FOREIGN KEY(profile_id,assessment_id) REFERENCES assessments(profile_id,id) ON DELETE CASCADE,
  CHECK((ordinal=0)=(previous_id IS NULL))
) WITHOUT ROWID;
CREATE INDEX revisions_by_operation ON assessment_revisions(profile_id,operation_id);
CREATE INDEX revisions_by_previous ON assessment_revisions(previous_id);

CREATE TABLE end_review_receipts (
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  profile_version INTEGER NOT NULL,
  week_start TEXT NOT NULL,
  operation_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK(state IN ('update','unchanged','hold')),
  message TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  -- 每次更新逐份登记原件编号、序号和修订摘要。其他回执没有修订。
  members_json TEXT NOT NULL CHECK(json_valid(members_json) AND json_type(members_json)='array'
    AND (state='update')=(json_array_length(members_json)>0)),
  PRIMARY KEY(profile_id,profile_version)
) WITHOUT ROWID;

-- 唯一索引不阻止 INSERT OR REPLACE。写入前拒绝覆盖，只准同一原件接着前一版往后追加。
CREATE TRIGGER append_assessment_revision BEFORE INSERT ON assessment_revisions
WHEN EXISTS (SELECT 1 FROM assessment_revisions WHERE id=NEW.id
  OR (assessment_id=NEW.assessment_id AND ordinal=NEW.ordinal))
  OR (NEW.ordinal>0 AND NOT EXISTS (
    SELECT 1 FROM assessment_revisions WHERE id=NEW.previous_id AND assessment_id=NEW.assessment_id
      AND ordinal=NEW.ordinal-1 AND original_hash=NEW.original_hash))
BEGIN SELECT RAISE(ABORT,'invalid_assessment_revision'); END;
CREATE TRIGGER append_end_review_receipt BEFORE INSERT ON end_review_receipts
WHEN EXISTS (SELECT 1 FROM end_review_receipts WHERE operation_id=NEW.operation_id
  OR (profile_id=NEW.profile_id AND profile_version=NEW.profile_version))
BEGIN SELECT RAISE(ABORT,'duplicate_end_review_receipt'); END;
-- 可归档、补充两项历史依据，不能改写有修订链的原件。
CREATE TRIGGER keep_assessment_original
BEFORE UPDATE OF id,profile_id,kind,assess_date,assessment_json,created_at ON assessments
WHEN EXISTS (SELECT 1 FROM assessment_revisions WHERE assessment_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'assessment_original_readonly'); END;

-- 只有整档级联删除时，父档案才已不存在。
${histories.map(table => `
CREATE TRIGGER keep_${table} BEFORE UPDATE ON ${table}
BEGIN SELECT RAISE(ABORT,'assessment_history_readonly'); END;
CREATE TRIGGER delete_${table}_with_profile BEFORE DELETE ON ${table}
WHEN EXISTS (SELECT 1 FROM profiles WHERE id=OLD.profile_id)
BEGIN SELECT RAISE(ABORT,'assessment_history_readonly'); END;`).join("\n")}

${revisionWrites.map(({ name, table, op }) => `
CREATE TRIGGER ${name} BEFORE ${op} ON ${table}
BEGIN SELECT yangxia_assessment_revisions(); END;`).join("\n")}
`,
  },
  {
    version: 20,
    name: "020_resume_evidence",
    sql: `
-- 不改写旧档正文，也不按周次差、日期差或暂停史给旧周补发凭据。
ALTER TABLE profiles ADD COLUMN resume_head TEXT;
CREATE TABLE resume_evidence (
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  profile_version INTEGER NOT NULL CHECK(typeof(profile_version)='integer' AND profile_version>0),
  week_start TEXT NOT NULL,
  next_start TEXT NOT NULL,
  operation_id TEXT NOT NULL UNIQUE,
  actor_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  template_hash TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  source_json TEXT NOT NULL CHECK(json_valid(source_json) AND json_type(source_json)='object'),
  receipt_json TEXT NOT NULL CHECK(json_valid(receipt_json) AND json_type(receipt_json)='object'),
  digest TEXT NOT NULL,
  undone_by INTEGER CHECK(undone_by>profile_version),
  PRIMARY KEY(profile_id,profile_version)
) WITHOUT ROWID;
CREATE UNIQUE INDEX resume_by_week ON resume_evidence(profile_id,week_start) WHERE undone_by IS NULL;
CREATE TRIGGER append_resume BEFORE INSERT ON resume_evidence
WHEN NEW.undone_by IS NOT NULL OR EXISTS (
  SELECT 1 FROM resume_evidence WHERE operation_id=NEW.operation_id OR
    (profile_id=NEW.profile_id AND (profile_version>=NEW.profile_version OR (week_start=NEW.week_start AND undone_by IS NULL)))
)
BEGIN SELECT RAISE(ABORT,'duplicate_resume'); END;
CREATE TRIGGER remember_resume AFTER INSERT ON resume_evidence
BEGIN UPDATE profiles SET resume_head=NEW.digest WHERE id=NEW.profile_id; END;
CREATE TRIGGER keep_resume BEFORE UPDATE OF profile_id,profile_version,week_start,next_start,operation_id,
  actor_id,grant_id,template_hash,request_hash,created_at,source_json,receipt_json,digest ON resume_evidence
BEGIN SELECT RAISE(ABORT,'resume_readonly'); END;
CREATE TRIGGER delete_resume_with_profile BEFORE DELETE ON resume_evidence
WHEN EXISTS (SELECT 1 FROM profiles WHERE id=OLD.profile_id)
BEGIN SELECT RAISE(ABORT,'resume_readonly'); END;

-- 只有现有撤回操作真的删去末尾新段时才注销其凭据，原件和回执均不删除。
CREATE TRIGGER retire_resume AFTER UPDATE OF profile_json ON profiles
WHEN OLD.resume_head IS NOT NULL AND json_array_length(NEW.profile_json,'$.segments')+1=json_array_length(OLD.profile_json,'$.segments')
  AND json_extract(NEW.profile_json,'$.segments[#-1].n')+1=json_extract(OLD.profile_json,'$.segments[#-1].n')
BEGIN
  UPDATE resume_evidence SET undone_by=NEW.version WHERE profile_id=NEW.id AND undone_by IS NULL
    AND week_start=json_extract(NEW.profile_json,'$.segments[#-1].start')
    AND next_start=json_extract(OLD.profile_json,'$.segments[#-1].start');
END;
CREATE TRIGGER check_retire_resume BEFORE UPDATE OF undone_by ON resume_evidence
WHEN OLD.undone_by IS NOT NULL OR NOT EXISTS (
  SELECT 1 FROM profiles WHERE id=OLD.profile_id AND version=NEW.undone_by
    AND json_extract(profile_json,'$.segments[#-1].start')=OLD.week_start
    AND json_extract(OLD.source_json,'$.next.n')=json_extract(profile_json,'$.segments[#-1].n')+1
)
BEGIN SELECT RAISE(ABORT,'resume_readonly'); END;

-- 同日或回填日期也不能追加培训评估。路径移入历史目录不改变原件。
CREATE TRIGGER freeze_resumed_assessment BEFORE INSERT ON assessments
WHEN EXISTS (SELECT 1 FROM resume_evidence r WHERE r.profile_id=NEW.profile_id AND r.undone_by IS NULL
  AND NEW.kind='培训' AND r.week_start=json_extract(NEW.assessment_json,'$.start'))
  OR EXISTS (SELECT 1 FROM assessments a JOIN resume_evidence r
    ON r.profile_id=a.profile_id AND r.week_start=json_extract(a.assessment_json,'$.start')
    WHERE a.kind='培训' AND (a.id=NEW.id OR (a.profile_id=NEW.profile_id AND a.logical_path=NEW.logical_path)))
BEGIN SELECT RAISE(ABORT,'resumed_assessment_readonly'); END;
CREATE TRIGGER keep_resumed_assessment BEFORE UPDATE OF id,profile_id,kind,assess_date,assessment_json,created_at ON assessments
WHEN EXISTS (SELECT 1 FROM resume_evidence r WHERE
  (r.profile_id=OLD.profile_id AND OLD.kind='培训' AND r.week_start=json_extract(OLD.assessment_json,'$.start')) OR
  (r.profile_id=NEW.profile_id AND NEW.kind='培训' AND r.week_start=json_extract(NEW.assessment_json,'$.start')))
BEGIN SELECT RAISE(ABORT,'resumed_assessment_readonly'); END;
CREATE TRIGGER delete_resumed_assessment_with_profile BEFORE DELETE ON assessments
WHEN OLD.kind='培训' AND EXISTS (SELECT 1 FROM profiles p JOIN resume_evidence r ON r.profile_id=p.id
  WHERE p.id=OLD.profile_id AND r.week_start=json_extract(OLD.assessment_json,'$.start'))
BEGIN SELECT RAISE(ABORT,'resumed_assessment_readonly'); END;
${resumeWrites.map(({ name, table, op }) => `
CREATE TRIGGER ${name} BEFORE ${op} ON ${table}
BEGIN SELECT yangxia_assessment_revisions_020(); END;`).join("\n")}
`,
  },
  {
    version: 21,
    name: "021_voice_catalog",
    sql: `
-- 支持多篇受控动作讲解与多套音色并存。既有记录保持 T022-r1 与 default，原外键、触发器与备份剥离语义不变。
ALTER TABLE voice_releases ADD COLUMN script_id TEXT NOT NULL DEFAULT 'T022-r1'
  CHECK(length(script_id) BETWEEN 1 AND 64 AND script_id NOT GLOB '*[^A-Za-z0-9._-]*');
ALTER TABLE voice_releases ADD COLUMN timbre TEXT NOT NULL DEFAULT 'default'
  CHECK(length(timbre) BETWEEN 1 AND 32 AND timbre NOT GLOB '*[^a-z0-9_-]*');
DROP INDEX voice_own;
DROP INDEX voice_family;
CREATE UNIQUE INDEX voice_own ON voice_releases(author_id, script_id, timbre) WHERE scope='self' AND status='active';
CREATE UNIQUE INDEX voice_family ON voice_releases(scope, script_id, timbre) WHERE scope='family' AND status='active';
`,
  },
  {
    version: 22,
    name: "022_voice_packs",
    sql: `
-- 每个站点独立的短口令目录。系列保留最高序号，撤回、删除或回滚均不能重用旧修订或许可。
CREATE TABLE voice_pack_series (
  id TEXT PRIMARY KEY,
  author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  lineage TEXT NOT NULL,
  highest INTEGER NOT NULL CHECK(highest BETWEEN 1 AND 9007199254740991),
  UNIQUE(author_id,lineage)
);
CREATE TABLE voice_pack_releases (
  id TEXT PRIMARY KEY,
  author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK(scope IN ('self','family')),
  status TEXT NOT NULL CHECK(status IN ('active','stopped','revoked')),
  series_id TEXT NOT NULL REFERENCES voice_pack_series(id) ON DELETE CASCADE,
  release_seq INTEGER NOT NULL CHECK(release_seq>0),
  revision TEXT NOT NULL UNIQUE,
  timbre TEXT NOT NULL CHECK(timbre IN ('male','female')),
  source_kind TEXT NOT NULL CHECK(source_kind IN ('synthetic','recorded')),
  source_ref TEXT NOT NULL,
  permitted_use TEXT NOT NULL CHECK((scope='self' AND permitted_use='site-self')
    OR (scope='family' AND permitted_use='site-family')),
  attestation TEXT NOT NULL CHECK(attestation='short-site-1'),
  valid_until TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  content_id TEXT NOT NULL,
  compat_id TEXT NOT NULL,
  supersedes TEXT,
  rollback_of TEXT,
  media_id TEXT NOT NULL,
  manifest_sha TEXT NOT NULL,
  gzip_sha TEXT NOT NULL,
  pcm_sha TEXT NOT NULL,
  manifest_bytes INTEGER NOT NULL CHECK(manifest_bytes BETWEEN 1 AND 1048576),
  gzip_bytes INTEGER NOT NULL CHECK(gzip_bytes>0 AND 4+manifest_bytes+gzip_bytes<=16777216),
  choices TEXT NOT NULL CHECK(json_valid(choices)),
  edit TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(series_id,release_seq)
);
CREATE INDEX voice_pack_media ON voice_pack_releases(media_id);
-- 原件只能改使用对象、状态和编辑标记。撤回再加、换期限或回滚都须另发新修订。
CREATE TRIGGER keep_pack_identity BEFORE UPDATE OF id,author_id,scope,series_id,release_seq,revision,timbre,
  source_kind,source_ref,permitted_use,attestation,valid_until,approved_at,content_id,compat_id,supersedes,
  rollback_of,media_id,manifest_sha,gzip_sha,pcm_sha,manifest_bytes,gzip_bytes ON voice_pack_releases
BEGIN SELECT RAISE(ABORT,'voice_pack_immutable'); END;
CREATE TRIGGER keep_pack_status BEFORE UPDATE OF status ON voice_pack_releases
WHEN (OLD.status='revoked' AND NEW.status<>'revoked') OR (OLD.status='stopped' AND NEW.status='active')
BEGIN SELECT RAISE(ABORT,'voice_pack_cannot_reopen'); END;
CREATE TRIGGER keep_pack_sequence BEFORE UPDATE ON voice_pack_series
WHEN NEW.id<>OLD.id OR NEW.author_id<>OLD.author_id OR NEW.lineage<>OLD.lineage OR NEW.highest<>OLD.highest+1
BEGIN SELECT RAISE(ABORT,'voice_pack_sequence'); END;
CREATE TABLE voice_pack_grants (
  release_id TEXT NOT NULL REFERENCES voice_pack_releases(id) ON DELETE CASCADE,
  permission TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  grant_id TEXT NOT NULL,
  bound_id TEXT REFERENCES auth_sessions(id) ON DELETE CASCADE,
  withdrawal TEXT,
  choice TEXT NOT NULL
);
CREATE INDEX voice_pack_recipient ON voice_pack_grants(profile_id,user_id);
CREATE TABLE voice_pack_receipts (
  preview_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES auth_sessions(id) ON DELETE CASCADE,
  release_id TEXT NOT NULL REFERENCES voice_pack_releases(id) ON DELETE CASCADE,
  digest TEXT NOT NULL,
  version TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE voice_pairings (
  id TEXT PRIMARY KEY,
  author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  release_id TEXT NOT NULL REFERENCES voice_releases(id) ON DELETE CASCADE,
  revision TEXT NOT NULL,
  digest TEXT NOT NULL,
  short_content TEXT NOT NULL,
  short_compat TEXT NOT NULL,
  short_revision TEXT NOT NULL,
  evidence TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TRIGGER forget_long_pairings AFTER UPDATE OF revision,status ON voice_releases
WHEN NEW.revision<>OLD.revision OR NEW.status='revoked'
BEGIN DELETE FROM voice_pairings WHERE release_id=OLD.id; END;
CREATE TRIGGER forget_short_pairings AFTER UPDATE OF status ON voice_pack_releases
WHEN NEW.status='revoked'
BEGIN DELETE FROM voice_pairings WHERE short_revision=OLD.revision; END;
CREATE TRIGGER forget_pack_defaults AFTER UPDATE OF status ON voice_pack_releases
WHEN NEW.status<>'active'
BEGIN DELETE FROM voice_epochs WHERE key='pack-default' AND value=OLD.id; END;
CREATE TRIGGER drop_pack_defaults AFTER DELETE ON voice_pack_releases
BEGIN
  DELETE FROM voice_epochs WHERE key='pack-default' AND value=OLD.id;
  DELETE FROM voice_pairings WHERE short_revision=OLD.revision;
END;
CREATE TRIGGER drop_voice_pack_grants AFTER UPDATE OF withdraw_requested_at,grant_id,owner_user_id,is_managed,member_user_id ON profiles
WHEN NEW.withdraw_requested_at IS NOT NULL OR NEW.grant_id IS NOT OLD.grant_id
 OR NEW.owner_user_id IS NOT OLD.owner_user_id OR NEW.is_managed IS NOT OLD.is_managed
 OR NEW.member_user_id IS NOT OLD.member_user_id
BEGIN DELETE FROM voice_pack_grants WHERE profile_id=NEW.id; END;
CREATE TRIGGER revoke_voice_pack_account AFTER UPDATE OF role,disabled_at ON users
WHEN NEW.role IS NOT OLD.role OR NEW.disabled_at IS NOT OLD.disabled_at
BEGIN
  DELETE FROM voice_pack_grants WHERE user_id=NEW.id OR release_id IN
    (SELECT id FROM voice_pack_releases WHERE author_id=NEW.id);
  UPDATE voice_pack_releases SET status='revoked',edit=lower(hex(randomblob(16))) WHERE author_id=NEW.id;
  DELETE FROM voice_pairings WHERE author_id=NEW.id;
  DELETE FROM voice_pack_receipts WHERE session_id IN (SELECT id FROM auth_sessions WHERE user_id=NEW.id);
END;
`,
  },
  {
    version: 23,
    name: "023_voice_content_blocks",
    sql: `
-- 同一内容的限制不随媒体或授权删除。不得按文件名、版本号、音色、展示名或客户端上报的摘要停用。
CREATE TABLE voice_pack_blocks (
  domain TEXT NOT NULL,
  content_id TEXT NOT NULL CHECK(length(content_id)=64 AND content_id NOT GLOB '*[^0-9a-f]*'),
  release_id TEXT NOT NULL UNIQUE,
  actor_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(reason IN ('pronunciation','rights')),
  evidence TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (domain,content_id)
);
-- 只记按原档案代次确实领过许可的对象，供日后收紧使用；本表不能作为授予收听权限的依据。
CREATE TABLE voice_pack_recipients (
  domain TEXT NOT NULL,
  content_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  grant_id TEXT NOT NULL,
  bound_id TEXT NOT NULL,
  PRIMARY KEY(user_id,profile_id,grant_id,bound_id,domain,content_id)
);
INSERT OR IGNORE INTO voice_pack_recipients
  SELECT CASE WHEN r.scope='self' THEN 'self:'||r.author_id ELSE 'family' END,
    r.content_id,g.user_id,g.profile_id,g.grant_id,coalesce(g.bound_id,'')
  FROM voice_pack_grants g JOIN voice_pack_releases r ON r.id=g.release_id;
CREATE TRIGGER record_voice_pack_recipient AFTER INSERT ON voice_pack_grants
BEGIN
  INSERT OR IGNORE INTO voice_pack_recipients
    SELECT CASE WHEN scope='self' THEN 'self:'||author_id ELSE 'family' END,
      content_id,NEW.user_id,NEW.profile_id,NEW.grant_id,coalesce(NEW.bound_id,'')
    FROM voice_pack_releases WHERE id=NEW.release_id;
END;
CREATE TRIGGER drop_voice_pack_recipients AFTER UPDATE OF withdraw_requested_at,grant_id,owner_user_id,is_managed,member_user_id ON profiles
WHEN NEW.withdraw_requested_at IS NOT NULL OR NEW.grant_id IS NOT OLD.grant_id
 OR NEW.owner_user_id IS NOT OLD.owner_user_id OR NEW.is_managed IS NOT OLD.is_managed
 OR NEW.member_user_id IS NOT OLD.member_user_id
BEGIN DELETE FROM voice_pack_recipients WHERE profile_id=NEW.id; END;
CREATE TRIGGER forget_bound_recipients AFTER DELETE ON auth_sessions WHEN OLD.kind='mobile_bound'
BEGIN DELETE FROM voice_pack_recipients WHERE bound_id=OLD.id; END;
CREATE TRIGGER reject_blocked_voice_pack BEFORE INSERT ON voice_pack_releases
WHEN EXISTS (SELECT 1 FROM voice_pack_blocks WHERE content_id=NEW.content_id AND
  domain=CASE WHEN NEW.scope='self' THEN 'self:'||NEW.author_id ELSE 'family' END)
BEGIN SELECT RAISE(ABORT,'voice_pack_content_blocked'); END;
`,
  },
];
