import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { openDatabase } from "../src/db/database.ts";
import { stepDownAdmin } from "../src/domain/admin-handover.ts";

it("管理员退出要保留能登录的独立管理员，原账号退出全部设备，档案另行交接", () => {
  const db = openDatabase(":memory:");
  const dir = mkdtempSync(join(tmpdir(),"yx-admin-"));
  const now = new Date("2026-12-04T04:00:00Z");
  try {
    db.exec(`
      INSERT INTO users(id,username,password_hash,role,created_at) VALUES
        ('a','原账号','fixture','admin','2026'),('b','接任','fixture','admin','2026');
      INSERT INTO profiles(id,code,owner_user_id,member_user_id,profile_json,created_at,updated_at)
        VALUES ('p','甲','a','b','{"age":"a13"}','2026','2026');
      INSERT INTO pairing_codes(id,code_hash,profile_id,created_by,expires_at,created_at) VALUES ('one','fixture','p','a','2027','2026');
      INSERT INTO auth_sessions(id,token_hash,user_id,kind,expires_at,absolute_expires_at,last_used_at,created_at) VALUES
        ('a1','one','a','web','2027','2027','2026','2026'),
        ('a2','two','a','mobile_account','2027','2027','2026','2026'),
        ('b1','three','b','web','2027','2027','2026','2026');
    `);
    const run = () => stepDownAdmin(db,"原账号","接任",now,dir);
    expect(() => stepDownAdmin(db,"接任","接任",now,dir)).toThrow();
    expect(run).toThrow(/未成年/);
    db.exec("UPDATE profiles SET member_user_id=NULL; UPDATE users SET disabled_at='2026' WHERE id='b'");
    expect(run).toThrow();
    db.exec("UPDATE users SET disabled_at=NULL; UPDATE auth_sessions SET expires_at='2025' WHERE user_id='b'");
    expect(run).toThrow(/登录/);
    expect(db.prepare("SELECT role FROM users WHERE id='a'").get()).toMatchObject({role:"admin"});
    db.exec("UPDATE auth_sessions SET expires_at='2027'");
    run();
    expect(db.prepare("SELECT role FROM users WHERE id='a'").get()).toMatchObject({role:"member"});
    expect(db.prepare("SELECT user_id FROM auth_sessions WHERE revoked_at IS NULL").all()).toEqual([{user_id:"b"}]);
    expect(db.prepare("SELECT owner_user_id FROM profiles").get()).toMatchObject({owner_user_id:"a"});
    expect(db.prepare("SELECT id FROM pairing_codes").all()).toEqual([]);
  } finally { db.close(); rmSync(dir,{recursive:true,force:true}) }
});
