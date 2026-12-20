// 测试专用。七个窗口各放一段合成音，不录音，也不作为口播内容验收依据。
import { VOICE_BYTES } from "../src/domain/voice-format.ts";
import type { TestServerHandle } from "./helpers.ts";

export function syntheticVoice(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(VOICE_BYTES);
  const wav = Buffer.from(bytes.buffer);
  wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(44100, 24); wav.writeUInt32LE(88200, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("yxsg", 36); wav.writeUInt32LE(10, 40);
  wav.write("T022-r1/00data", 44); wav.writeUInt32LE(wav.length - 62, 58);
  for (const [n, start] of [0, 6, 18, 30, 35, 40, 43].entries()) {
    for (let i = 0; i < 22050; i++) {
      const value = 2500 * Math.sin(2 * Math.PI * (220 + n * 50) * i / 44100);
      wav.writeInt16LE(Math.round(value), 62 + 2 * (start * 44100 + i));
    }
  }
  return bytes;
}

export async function publishVoice(srv: TestServerHandle, cookie: string, targets?: string[]): Promise<void> {
  const base = "/api/admin/voices";
  const opts = { cookie, csrf: true, origin: "http://localhost", method: "POST" };
  const current = await (await srv.req(base, { cookie })).json();
  const scope = targets ? "family" : "self";
  const previous = current.releases.find((r: {scope:string;mine:boolean;status:string}) =>
    r.mine && r.scope === scope && r.status !== "revoked");
  const preview = await (await srv.req(base + "/preview", {
    ...opts, headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ version: current.version, scope, targets: targets ?? [], approved: true, releaseId: previous?.id })
  })).json();
  if (!preview.previewId) throw Error(preview.message);
  const res = await srv.req(base + "/publish", {
    ...opts, headers: { "Content-Type": "audio/wav", "X-YangXia-Preview": preview.previewId }, body: syntheticVoice(),
  });
  if (!res.ok) throw Error(await res.text());
}
