import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import WebSocket from "ws";
import {
  SttError,
  toDeepgramError,
  toSonioxError,
  toSonioxResponseError,
  toSttError,
} from "../src/stt/errors.js";

/** STT の失敗の分類と、外部サービスの文言を外へ出さないこと（#71）。 */

/** ローカルサーバーにハンドシェイクを拒否させ、`ws` が実際に投げるエラーを得る。 */
async function handshakeError(status: number): Promise<Error> {
  const server = createServer();
  server.on("upgrade", (_req, socket) => {
    socket.end(`HTTP/1.1 ${status} X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const { port } = server.address() as AddressInfo;
    return await new Promise<Error>((resolve) => {
      new WebSocket(`ws://127.0.0.1:${port}`).on("error", resolve);
    });
  } finally {
    server.close();
  }
}

test("Deepgram の接続拒否は状態コードで恒久・一時を分ける", async () => {
  // 文言は ws ライブラリのもの。版が上がって変われば、ここが落ちて気づける
  for (const status of [400, 401, 402, 403]) {
    const e = toDeepgramError(await handshakeError(status));
    assert.equal(e.permanent, true, String(status));
    assert.equal(e.code, `http_${status}`);
  }
  for (const status of [408, 429, 500, 503]) {
    const e = toDeepgramError(await handshakeError(status));
    assert.equal(e.permanent, false, String(status));
    assert.equal(e.code, `http_${status}`);
  }
});

test("通信エラーは一時的とし、Node のエラーコードだけを残す", () => {
  const reset = toDeepgramError(Object.assign(new Error("read"), { code: "ECONNRESET" }));
  assert.equal(reset.permanent, false);
  assert.equal(reset.code, "ECONNRESET");
  assert.equal(toDeepgramError("x").code, undefined);
});

test("元のエラー文はどこにも残らない", () => {
  const secret = "keyterm=山田太郎";
  const err = Object.assign(new Error(`bad ${secret}`), { code: secret });
  for (const e of [toDeepgramError(err), toSonioxError(err), toSttError(err)]) {
    const all = JSON.stringify([e.message, e.userMessage, e.code, e.stack, e.cause]);
    assert.equal(all.includes(secret), false);
  }
});

test("Soniox のエラーは、接続時も接続後も同じコードで分類する", async () => {
  for (const code of [400, 401, 402, 403]) {
    assert.equal(toSonioxResponseError(code).permanent, true, String(code));
    assert.match(toSonioxResponseError(code).userMessage, /^Soniox .*確認してください。$/);
  }
  for (const code of [408, 413, 429, 500, 503, "401", "toString", null, 1.5]) {
    assert.equal(toSonioxResponseError(code).permanent, false, String(code));
  }
  const e = toSonioxError(await handshakeError(401));
  assert.deepEqual([e.permanent, e.code], [true, "http_401"]);
});

test("分類済みのエラーはそのまま通す", () => {
  const e = new SttError("m", true, "c");
  assert.equal(toSttError(e), e);
});
