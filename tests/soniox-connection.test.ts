import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import test, { mock, type TestContext } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { SttError } from "../src/stt/errors.js";
import { SonioxSttAdapter, toSonioxTerms } from "../src/stt/soniox.js";

/** `SonioxSttAdapter` の通信（#71）。**ローカルサーバーだけに繋ぐ。** 実 API は呼ばない。 */

const KEY = "dummy-key";

interface Frame {
  binary: boolean;
  text: string;
}
interface Server {
  url: string;
  frames: Frame[];
  requests: IncomingMessage[];
  /** 最後に繋がった接続 */
  peer: () => WebSocket;
  send: (msg: unknown) => void;
}

/** `reply` はフレームごとに呼ばれる。既定では ping に pong を返し、終了の合図に finished を返す */
async function server(t: TestContext, reply?: (f: Frame, s: Server) => void): Promise<Server> {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  let peer: WebSocket;
  const s: Server = {
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
    frames: [],
    requests: [],
    peer: () => peer,
    send: (msg) => peer.send(JSON.stringify(msg)),
  };
  const respond =
    reply ??
    ((f: Frame) => {
      if (isPing(f)) s.send({ type: "pong", id: 1 });
      if (isEnd(f)) finish(s);
    });
  wss.on("connection", (ws, req) => {
    peer = ws;
    s.requests.push(req);
    ws.on("message", (data, binary) => {
      const f = { binary, text: data.toString() };
      s.frames.push(f);
      respond(f, s);
    });
  });
  t.after(() => {
    for (const c of wss.clients) c.terminate();
    wss.close();
  });
  return s;
}
const isPing = (f: Frame) => !f.binary && f.text.includes('"ping"');
const isEnd = (f: Frame) => !f.binary && f.text === "";
const finish = (s: Server, tokens: unknown[] = []) => {
  s.send({ tokens });
  s.send({ tokens: [], finished: true });
  s.peer().close();
};
const fin = (text: string, speaker = "1") => ({ text, is_final: true, speaker });

interface Client {
  stt: SonioxSttAdapter;
  /** 届いた順の記録。`F:` final、`I:` 途中表示、`D` 集計、`E:` エラー、`C` 切断 */
  log: string[];
  errors: SttError[];
  /** final ごとの「発話の終わりか」 */
  ends: boolean[];
}
type Timings = ConstructorParameters<typeof SonioxSttAdapter>[0]["timings"];
function client(t: TestContext, s: Server, timings: Timings = {}): Client {
  const stt = new SonioxSttAdapter({ apiKey: KEY, model: "stt-rt-v6", url: s.url, timings });
  const log: string[] = [];
  const errors: SttError[] = [];
  const ends: boolean[] = [];
  stt.onTranscript((e) => {
    log.push(`${e.isFinal ? "F" : "I"}:${e.text}`);
    if (e.isFinal) ends.push(e.speechFinal ?? false);
  });
  stt.onSplitDiag(() => log.push("D"));
  stt.onError((e) => {
    errors.push(e as SttError);
    log.push("E");
  });
  stt.onClose(() => log.push("C"));
  t.after(() => stt.stop());
  return { stt, log, errors, ends };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await sleep(5);
  }
  assert.fail(`時間内に起きなかった: ${what}`);
}

test("キーはヘッダーだけで送り、設定メッセージには入れない", async (t) => {
  const s = await server(t);
  const { stt } = client(t, s);
  await stt.start({ keywords: [" Kubernetes ", "", "RAG", "RAG"] });
  assert.equal(s.requests[0].headers.authorization, `Bearer ${KEY}`);
  assert.equal(s.requests[0].url?.includes(KEY), false);
  assert.deepEqual(JSON.parse(s.frames[0].text), {
    model: "stt-rt-v6",
    audio_format: "pcm_s16le",
    sample_rate: 16000,
    num_channels: 1,
    language_hints: ["ja"],
    enable_speaker_diarization: true,
    enable_endpoint_detection: false,
    context: { terms: ["Kubernetes", "RAG"] },
  });
  assert.equal(s.frames.some((f) => f.text.includes(KEY)), false);
});

test("用語集が空なら context ごと省く", async (t) => {
  const s = await server(t);
  await client(t, s).stt.start({ keywords: [" "] });
  assert.equal("context" in JSON.parse(s.frames[0].text), false);
});

test("用語集は合計文字数を超えた分を後ろから省く", () => {
  const long = "あ".repeat(3000);
  assert.deepEqual(toSonioxTerms(["a", long, "い".repeat(1000), "b"]), {
    terms: ["a", long],
    dropped: 2,
  });
  assert.deepEqual(toSonioxTerms(["あ".repeat(4000)]).dropped, 0);
});

test("接続が開いただけでは開始成功にしない。応答を受けて成功にする", async (t) => {
  const s = await server(t, () => {});
  const { stt } = client(t, s);
  let started = false;
  const p = stt.start({ keywords: [] }).then(() => (started = true));
  await until(() => s.frames.length >= 2, "設定と ping の送信");
  await sleep(20);
  assert.equal(started, false, "認証の結果が分からないまま成功にしている");
  stt.sendAudio(Buffer.from([1, 2]));
  s.send({ tokens: [] });
  await p;
  stt.sendAudio(Buffer.alloc(0));
  stt.sendAudio(Buffer.from([3, 4]));
  await until(() => s.frames.some((f) => f.binary), "音声の送信");
  assert.equal(s.frames.filter((f) => f.binary).length, 1, "開始前の音声か、空の音声を送っている");
});

test("接続後の認証エラーで reject し、外部の文言を含めない", async (t) => {
  const secret = "山田太郎";
  const s = await server(t, (f, s) => {
    if (!isPing(f)) return;
    s.send({ tokens: [], error_code: 401, error_type: secret, error_message: `bad ${secret}` });
    s.peer().close();
  });
  const { stt, log } = client(t, s);
  await assert.rejects(stt.start({ keywords: [secret] }), (e: SttError) => {
    assert.ok(e instanceof SttError);
    assert.deepEqual([e.permanent, e.code], [true, "http_401"]);
    assert.equal(JSON.stringify([e.message, e.stack, e.cause]).includes(secret), false);
    return true;
  });
  await sleep(20);
  assert.deepEqual(log, [], "reject に加えて error / close まで通知している");
});

test("ヘッダーに使えない文字を含むキーは、再接続しないエラーにする", async (t) => {
  const s = await server(t);
  const stt = new SonioxSttAdapter({ apiKey: "a\nb", model: "m", url: s.url });
  await assert.rejects(stt.start({ keywords: [] }), (e: SttError) => {
    assert.deepEqual([e instanceof SttError, e.permanent, e.code], [true, true, "invalid_key"]);
    return true;
  });
  await stt.stop();
});

test("開始前に切断された・応答が無いときは、一時的なエラーで reject する", async (t) => {
  const closing = await server(t, (_f, s) => s.peer().close());
  await assert.rejects(client(t, closing).stt.start({ keywords: [] }), { permanent: false, code: "closed" });
  const silent = await server(t, () => {});
  await assert.rejects(client(t, silent, { start: 30 }).stt.start({ keywords: [] }), {
    permanent: false,
    code: "start_timeout",
  });
});

test("final を送ってから、残りの途中表示を送る", async (t) => {
  const s = await server(t);
  const { stt, log } = client(t, s);
  await stt.start({ keywords: [] });
  s.send({ tokens: [fin("はい。"), { text: "次", is_final: false }] });
  await until(() => log.length === 3, "3件の通知");
  assert.deepEqual(log, ["F:はい。", "D", "I:次"]);
});

test("確定が増えないまま時間が経ったら出す。未確定だけの更新では延ばさない", async (t) => {
  const s = await server(t);
  const { stt, log } = client(t, s, { settle: 60 });
  await stt.start({ keywords: [] });
  s.send({ tokens: [fin("なので")] });
  // 未確定の更新を settle より短い間隔で送り続ける
  const timer = setInterval(() => s.send({ tokens: [{ text: "え", is_final: false }] }), 15);
  try {
    await until(() => log.includes("F:なので"), "時間による区切り");
  } finally {
    clearInterval(timer);
  }
  assert.equal(log[log.indexOf("F:なので") + 2], "I:え", "区切った後に途中表示が消えたままになる");
});

test("停止は空のテキストフレームで伝え、finished までに届いた末尾を出す", async (t) => {
  const s = await server(t, (f, s) => {
    if (isPing(f)) s.send({ type: "pong", id: 1 });
    if (isEnd(f)) finish(s, [fin("です")]);
  });
  const { stt, log, ends } = client(t, s);
  await stt.start({ keywords: [] });
  s.send({ tokens: [fin("以上")] });
  await until(() => log.length > 0, "途中表示");
  const stopped = stt.stop();
  stt.sendAudio(Buffer.from([1, 2]));
  assert.equal(stt.stop(), stopped, "2回目の停止が別の処理を始めている");
  await stopped;
  assert.deepEqual(log.slice(-2), ["F:以上です", "D"]);
  assert.deepEqual(ends, [true]);
  assert.equal(stt.endedCleanly, true);
  assert.deepEqual(s.frames.at(-1), { binary: false, text: "" });
  assert.equal(s.frames.filter(isEnd).length, 1);
  await sleep(20);
  assert.equal(log.includes("C") || log.includes("E"), false, "正常な停止を切断として通知している");
});

test("停止しても finished が来なければ打ち切る。未確定は本文にせず、件数だけ残す", async (t) => {
  const warn = mock.method(console, "warn", () => {});
  t.after(() => warn.mock.restore());
  const s = await server(t, (f, s) => {
    if (isPing(f)) s.send({ type: "pong", id: 1 });
  });
  const { stt, log } = client(t, s, { stop: 40 });
  await stt.start({ keywords: [] });
  s.send({ tokens: [fin("確定"), { text: "みてい", is_final: false }] });
  await until(() => log.length > 0, "途中表示");
  await stt.stop();
  assert.equal(log.includes("F:確定"), true);
  assert.equal(log.some((l) => l.startsWith("F:") && l.includes("みてい")), false);
  const logged = JSON.stringify(warn.mock.calls.map((c) => c.arguments));
  assert.match(logged, /"unconfirmedChars":3/);
  assert.doesNotMatch(logged, /みてい|確定/);
});

test("停止待ちの間の切断・エラー応答でも、溜めた分を出して正常に終わる", async (t) => {
  for (const end of ["close", "error"] as const) {
    const s = await server(t, (f, s) => {
      if (isPing(f)) s.send({ type: "pong", id: 1 });
      if (!isEnd(f)) return;
      if (end === "error") s.send({ tokens: [], error_code: 503 });
      s.peer().close();
    });
    const { stt, log } = client(t, s);
    await stt.start({ keywords: [] });
    s.send({ tokens: [fin("末尾")] });
    await until(() => log.length > 0, "途中表示");
    await stt.stop();
    assert.deepEqual(log, ["I:末尾", "F:末尾", "D"], end);
    assert.equal(stt.endedCleanly, false, end);
  }
});

test("接続中に停止したら、開始を失敗させてすぐ終わる", async (t) => {
  const s = await server(t, () => {});
  const { stt, log } = client(t, s);
  const started = assert.rejects(stt.start({ keywords: [] }), { code: "stopped" });
  await stt.stop();
  await started;
  await sleep(20);
  assert.deepEqual(log, []);
  // 開始していない・終わった後の停止も安全
  await new SonioxSttAdapter({ apiKey: KEY, model: "m", url: s.url }).stop();
  await stt.stop();
});

test("切断・エラーでは、溜めた分を先に出してから1回だけ通知する", async (t) => {
  for (const [end, expected] of [
    ["close", "C"],
    ["finished", "C"],
    ["error", "E"],
  ] as const) {
    const s = await server(t);
    const { stt, log, errors, ends } = client(t, s);
    await stt.start({ keywords: [] });
    s.send({ tokens: [fin("とちゅう")] });
    if (end === "error") s.send({ tokens: [], error_code: 402, error_message: "secret" });
    if (end === "finished") s.send({ tokens: [], finished: true });
    // 終わった後に届いた結果は、次の会議に混ざるので無視する
    if (end !== "close") s.send({ tokens: [fin("おくれ。")] });
    s.peer().close();
    await until(() => log.includes(expected), end);
    await sleep(20);
    assert.deepEqual(log, ["I:とちゅう", "F:とちゅう", "D", expected], end);
    // 発話の終わりにすると、結果を受け取る相手がいないまま有料の用語抽出が走る
    assert.deepEqual(ends, [false], end);
    if (end === "error") assert.deepEqual([errors[0].permanent, errors[0].code], [true, "http_402"]);
  }
});

test("停止した後に届いた結果・エラーは無視する", async (t) => {
  const s = await server(t);
  const { stt, log } = client(t, s);
  await stt.start({ keywords: [] });
  await stt.stop();
  // 実際の接続は閉じているので、遅れて処理される受信を内部の入口で再現する
  const inner = stt as unknown as { onMessage: (d: Buffer) => void };
  inner.onMessage(Buffer.from(JSON.stringify({ tokens: [fin("おくれ。")] })));
  inner.onMessage(Buffer.from(JSON.stringify({ error_code: 401 })));
  assert.deepEqual(log, []);
});

test("定期的に JSON の ping を送り、何も届かなくなったら切断とみなす", async (t) => {
  let answer = true;
  const s = await server(t, (f, s) => {
    if (isPing(f) && answer) s.send({ type: "pong", id: 1 });
  });
  const { stt, log, errors } = client(t, s, { ping: 15, silence: 60 });
  await stt.start({ keywords: [] });
  await sleep(120);
  assert.deepEqual(log, [], "応答があるのに切断とみなした");
  const ids = s.frames.filter(isPing).map((f) => JSON.parse(f.text).id);
  assert.ok(ids.length >= 3 && ids.every(Number.isInteger), "id は整数でないと 400 になる");
  answer = false;
  await until(() => errors.length > 0, "応答の途絶");
  assert.deepEqual([errors[0].permanent, errors[0].code], [false, "silence"]);
});

test("JSON でない・想定外の形の応答では落ちない", async (t) => {
  const s = await server(t);
  const { stt, log } = client(t, s);
  await stt.start({ keywords: [] });
  s.peer().send("not json");
  for (const m of [null, 1, [], {}, { tokens: "x" }, { tokens: [], error_code: null }, { tokens: [null, 1, {}] }]) s.send(m);
  s.send({ tokens: [fin("はい。")] });
  await until(() => log.includes("F:はい。"), "壊れた応答の後の認識結果");
});
