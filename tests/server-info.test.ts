import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { resolveSttProvider } from "../public/stt-provider.js";

/**
 * `/api/info` の形（#71）。**ここから選択肢が消えると、開始ボタンが全員で押せなくなる。**
 * `/healthz` は 200 のままなので、デプロイは成功扱いになり気づけない。
 *
 * `server.ts` は import した時点で待ち受けを始めるので、別プロセスで起動する。
 */
test("/api/info の応答から、クライアントがエンジンを選べる", { timeout: 20_000 }, async () => {
  const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    env: { ...process.env, PORT: "0", STT_PROVIDER: "deepgram", DEEPGRAM_API_KEY: "dummy" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const port = await new Promise<string>((resolve, reject) => {
      let out = "";
      const read = (d: Buffer) => {
        out += d;
        const m = /Server listening at http:\/\/[^:]+:(\d+)/.exec(out);
        if (m) resolve(m[1]);
      };
      child.stdout.on("data", read);
      child.stderr.on("data", read);
      child.on("exit", () => reject(new Error(out)));
    });
    const info = await (await fetch(`http://127.0.0.1:${port}/api/info`)).json();
    assert.equal(info.sttProvider, "deepgram", "旧クライアントが読む既存の項目");
    assert.deepEqual(resolveSttProvider(null, info), {
      id: "deepgram",
      label: "Deepgram",
      model: process.env.DEEPGRAM_MODEL ?? "nova-3",
    });
    assert.equal(JSON.stringify(info).includes("dummy"), false, "キーが応答に混ざっている");
  } finally {
    child.kill();
  }
});
