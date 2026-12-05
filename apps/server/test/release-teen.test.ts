import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { hashPassword, verifyPassword } from "../src/crypto/password.ts";
import { openDatabase } from "../src/db/database.ts";
import { verifyOwnership } from "../src/domain/ownership-ledger.ts";
import { releaseTeen, teenReleaseCandidate } from "../src/domain/release-teen.ts";

const old = "OldFixturePassword1", next = "NewFixturePassword2";
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const clean: (() => void)[] = [];
afterEach(() => { while (clean.length) clean.pop()!(); });

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "yx-teen-release-"));
  const path = join(dir, "yangxia.sqlite");
  const db = openDatabase(path);
  clean.push(() => { if (db.isOpen) db.close(); rmSync(dir, { recursive:true, force:true }); });
  const hash = await hashPassword(old);
  const insert = db.prepare("INSERT INTO users(id,username,password_hash,role,created_at) VALUES(?,?,?,?, '2026')");
  insert.run("t", "formerTeen", hash, "member");
  insert.run("other", "owner", hash, "member");
  db.exec(`
    INSERT INTO teen_accounts VALUES('t');
    INSERT INTO profiles(id,code,owner_user_id,profile_json,created_at,updated_at) VALUES('p','其他档案','other','{}','2026','2026');
    INSERT INTO agent_threads(id,user_id,profile_id,title,created_at,updated_at) VALUES('chat','t',NULL,'保留','2026','2026');
    INSERT INTO auth_sessions(id,token_hash,user_id,kind,expires_at,absolute_expires_at,last_used_at,created_at)
      VALUES('s','fixture','t','web','2027','2027','2026','2026'),('o','fixture2','other','web','2027','2027','2026','2026');
    INSERT INTO pairing_codes(id,code_hash,profile_id,created_by,expires_at,created_at) VALUES('code','unused','p','t','2027','2026');
  `);
  return { db, dir, path, env: { ...process.env, YANGXIA_DATA_DIR:dir, YANGXIA_DB_PATH:path } };
}

it("只受理有效、仍受限且没有持有或关联档案的普通账号，最终提交时重查", async () => {
  const { db, dir } = await setup();
  const seen = teenReleaseCandidate(db, "formerteen");
  const submit = () => releaseTeen(db, dir, seen, next);
  await expect(releaseTeen(db, dir, seen, old)).rejects.toThrow(/不能沿用/);
  await expect(releaseTeen(db, dir, seen, "短")).rejects.toThrow(/8/);
  for (const [sql, undo] of [
    ["UPDATE users SET role='admin' WHERE id='t'", "UPDATE users SET role='member' WHERE id='t'"],
    ["UPDATE users SET disabled_at='2026' WHERE id='t'", "UPDATE users SET disabled_at=NULL WHERE id='t'"],
    ["DELETE FROM teen_accounts", "INSERT INTO teen_accounts VALUES('t')"],
    ["UPDATE profiles SET owner_user_id='t'", "UPDATE profiles SET owner_user_id='other'"],
    ["UPDATE profiles SET member_user_id='t',identity_state='history'", "UPDATE profiles SET member_user_id=NULL,identity_state='active'"],
  ]) {
    db.exec(sql);
    expect(() => teenReleaseCandidate(db, "formerteen")).toThrow();
    await expect(submit()).rejects.toThrow();
    db.exec(undo);
  }
  // 读完确认后凭据发生变化也不能提交。
  db.prepare("UPDATE users SET password_hash=? WHERE id='t'").run(await hashPassword("DifferentFixture3"));
  await expect(submit()).rejects.toThrow(/重新办理/);
  expect(db.prepare("SELECT revoked_at FROM auth_sessions WHERE id='s'").get()?.revoked_at).toBeNull();
  expect(db.prepare("SELECT COUNT(*) AS n FROM ownership_receipts").get()?.n).toBe(0);
  expect(db.prepare("SELECT COUNT(*) AS n FROM audit_logs").get()?.n).toBe(0);
});

it("解除后旧会话和配对码失效，只改账号，保留未关联对话并阻止恢复旧凭据", async () => {
  const { db, dir } = await setup();
  const path = join(dir, "before.sqlite");
  await backup(db, path);
  const seen = teenReleaseCandidate(db, "formerTeen");
  await releaseTeen(db, dir, seen, next);
  expect(db.prepare("SELECT * FROM teen_accounts").all()).toEqual([]);
  expect(db.prepare("SELECT id FROM agent_threads").all()).toEqual([{ id:"chat" }]);
  expect(db.prepare("SELECT owner_user_id,member_user_id FROM profiles").all()).toEqual([{ owner_user_id:"other", member_user_id:null }]);
  expect(db.prepare("SELECT id FROM auth_sessions WHERE revoked_at IS NULL").all()).toEqual([{ id:"o" }]);
  expect(db.prepare("SELECT id FROM pairing_codes").all()).toEqual([]);
  const hash = String(db.prepare("SELECT password_hash FROM users WHERE id='t'").get()?.password_hash);
  expect(await verifyPassword(next, hash)).toBe(true);
  expect(await verifyPassword(old, hash)).toBe(false);
  expect(db.prepare("SELECT actor_user_id,profile_id,action,rule_or_reason FROM audit_logs").all()).toEqual([{
    actor_user_id:"t", profile_id:null, action:"cli.teen_release", rule_or_reason:"adult_verified_in_person",
  }]);
  verifyOwnership(db, dir);
  const snapshot = new DatabaseSync(path, { readOnly:true });
  try { expect(() => verifyOwnership(snapshot, dir, false)).toThrow(/权限变更/); }
  finally { snapshot.close(); }
});

it("命令拒绝从管道读取确认和密码", async () => {
  const {env} = await setup();
  const r = spawnSync(process.execPath, [cli, "teen-release", "formerTeen"], { env, input:"", encoding:"utf8" });
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("交互终端");
});

// 用系统的伪终端走实际问答，观察输出是否回显密码。没有 POSIX 伪终端时仍跑上述域和管道测试。
const hasPty = process.platform !== "win32" && spawnSync("python3", ["-c", "import pty"]).status === 0;
it.skipIf(!hasPty)("停服后双方分别核对、本人不回显输入新密码；取消或仍在用库都不变更", async () => {
  const { db, dir, path, env } = await setup();
  const script = `
import errno, os, pty, select, sys, time
mode = sys.argv[3]
pid, fd = pty.fork()
if not pid:
    os.execv(sys.argv[1], [sys.argv[1], sys.argv[2], 'teen-release', 'formerTeen'])
got = b''
def until(text):
    global got
    deadline = time.monotonic() + 6
    while text.encode() not in got:
        delay = deadline - time.monotonic()
        if delay <= 0 or not select.select([fd], [], [], delay)[0]: raise RuntimeError(text)
        got += os.read(fd, 65536)
def send(line):
    os.write(fd, (line + '\\n').encode())
try:
    if mode == 'locked':
        until('请先停服')
    else:
        until('请原监护人核实')
        send('formerTeen' if mode != 'guardian' else '取消')
        if mode != 'guardian':
            until('请本人核实以上各项')
            send('formerTeen' if mode != 'subject' else '取消')
            if mode != 'subject':
                until('请让本人单独操作')
                send('NewFixturePassword2')
                until('请本人再次输入新密码')
                send('NewFixturePassword2' if mode == 'success' else 'MismatchFixture4')
        until({'success':'已解除青少年账号限制', 'mismatch':'两次密码不同'}.get(mode, '已取消'))
    status = os.waitpid(pid, 0)[1]
    assert os.waitstatus_to_exitcode(status) == (0 if mode == 'success' else 1)
    assert b'NewFixturePassword2' not in got and b'MismatchFixture4' not in got
finally:
    os.close(fd)
`;
  const run = (mode: string) => {
    const r = spawnSync("python3", ["-c", script, process.execPath, cli, mode], {env, encoding:"utf8", timeout:12_000});
    expect(r.status, mode + ": " + r.stderr).toBe(0);
  };
  run("locked");
  db.close();
  for (const mode of ["guardian", "subject", "mismatch"]) run(mode);
  const before = new DatabaseSync(path);
  try { expect(before.prepare("SELECT user_id FROM teen_accounts").all()).toEqual([{user_id:"t"}]); }
  finally { before.close(); }
  run("success");
  const after = new DatabaseSync(path);
  try { expect(after.prepare("SELECT user_id FROM teen_accounts").all()).toEqual([]); verifyOwnership(after, dir); }
  finally { after.close(); }
}, 30_000);
