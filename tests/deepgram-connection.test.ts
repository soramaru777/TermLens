import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { WebSocketServer } from "ws";
import { DeepgramSttAdapter } from "../src/stt/deepgram.js";
import { SttError } from "../src/stt/errors.js";

/** `DeepgramSttAdapter` を**ローカルサーバー**に繋いで確かめる（#71）。外部には接続しない。 */

test("接続を 401 で拒まれたら、onError と reject の両方に恒久エラーを渡す", async () => {
  const server = createServer();
  server.on("upgrade", (_req, socket) => {
    socket.end("HTTP/1.1 401 X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const stt = new DeepgramSttAdapter(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const seen: Error[] = [];
    stt.onError((e) => seen.push(e));
    await assert.rejects(stt.start({ keywords: [] }), (e) => {
      seen.push(e as Error);
      return true;
    });
    assert.equal(seen.length, 2);
    for (const e of seen) assert.ok(e instanceof SttError && e.permanent && e.code === "http_401");
  } finally {
    server.close();
  }
});

test("stop() は CloseStream を送り、その後に届く final を渡してから終わる", async () => {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  wss.on("connection", (ws) => {
    ws.on("message", (data) => {
      if (!data.toString().includes("CloseStream")) return;
      ws.send(
        JSON.stringify({
          type: "Results",
          is_final: true,
          channel: { alternatives: [{ transcript: "すえ" }] },
        }),
      );
      ws.close();
    });
  });
  try {
    const stt = new DeepgramSttAdapter(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`);
    const finals: string[] = [];
    stt.onTranscript((e) => finals.push(e.text));
    await stt.start({ keywords: [] });
    await stt.stop();
    assert.deepEqual(finals, ["すえ"]);
    assert.equal(stt.endedCleanly, false, "完了の知らせが無いまま切れている");
  } finally {
    wss.close();
  }
});

test("停止の完了を Metadata で知る", async () => {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  wss.on("connection", (ws) => {
    ws.on("message", () => {
      ws.send(JSON.stringify({ type: "Metadata" }));
      ws.close();
    });
  });
  try {
    const stt = new DeepgramSttAdapter(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`);
    await stt.start({ keywords: [] });
    await stt.stop();
    assert.equal(stt.endedCleanly, true);
  } finally {
    wss.close();
  }
});
