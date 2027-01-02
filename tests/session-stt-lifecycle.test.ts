import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { Session } from "../src/session.js";
import { ExtractionScheduler } from "../src/extract/scheduler.js";
import { MockSttAdapter } from "../src/stt/mock.js";
import { SttError } from "../src/stt/errors.js";
import type { ServerMessage } from "../src/protocol.js";
import type { SplitDiag, SttInfo, TranscriptEvent } from "../src/stt/types.js";

/**
 * STT の停止・切断・開始失敗での `Session` の振る舞い（#71）。
 *
 * 固定したい不具合は2つで、どちらも Deepgram でも起きていた。
 *
 * 1. `stop()` を待っている間に届いた final が、表示にも用語抽出にも渡らない
 * 2. STT だけが切断されると `Session` が死んだアダプタを抱えたままになり、復帰しない
 *
 * 直し方を誤ると「停止 → 即再開で古い結果が混ざる」が復活するので、その保護も一緒に見る。
 */

type Handler = (...args: unknown[]) => void;

class FakeWs {
  readonly OPEN = 1;
  readyState = 1;
  sent: ServerMessage[] = [];
  private handlers = new Map<string, Handler[]>();

  on(event: string, cb: Handler): this {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), cb]);
    return this;
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as ServerMessage);
  }
  emit(event: string, ...args: unknown[]): void {
    for (const cb of this.handlers.get(event) ?? []) cb(...args);
  }
  clientSend(msg: unknown): void {
    this.emit("message", Buffer.from(JSON.stringify(msg)), false);
  }
}

const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
};

/** `start()` で作られた STT アダプタ1つぶん。コールバックと完了時期をテストから動かす。 */
interface FakeStt {
  transcript: (e: TranscriptEvent) => void;
  utteranceEnd: () => void;
  sttInfo: (info: SttInfo) => void;
  splitDiag: (diag: SplitDiag) => void;
  error: (err: Error) => void;
  close: () => void;
  resolveStart: () => void;
  rejectStart: (err: Error) => void;
  resolveStop: () => void;
  stops: number;
}

interface Harness {
  ws: FakeWs;
  session: Session;
  stts: FakeStt[];
  utterances: string[];
  flushes: () => number;
  schedulerStops: () => number;
  start: (msg?: Record<string, unknown>) => Promise<void>;
  logs: string[];
  restore: () => Promise<void>;
}

/** `autoStart` が false なら `start()` の完了をテストが握る。`stop()` は常にテストが握る。 */
function harness({ autoStart = true } = {}): Harness {
  const stts = new Map<MockSttAdapter, FakeStt>();
  const list: FakeStt[] = [];
  const utterances: string[] = [];
  const logs: string[] = [];
  let flushes = 0;
  let schedulerStops = 0;
  const of = (self: MockSttAdapter): FakeStt => {
    let f = stts.get(self);
    if (!f) {
      f = { stops: 0, resolveStop: () => {} } as unknown as FakeStt;
      stts.set(self, f);
      list.push(f);
    }
    return f;
  };
  const proto = MockSttAdapter.prototype;
  const capture = (method: keyof MockSttAdapter, key: keyof FakeStt) =>
    mock.method(proto, method as "onClose", function (this: MockSttAdapter, cb: () => void) {
      (of(this) as unknown as Record<string, unknown>)[key] = cb;
    });
  const { flush, stop } = ExtractionScheduler.prototype;
  const spies: Array<{ mock: { restore: () => void } }> = [
    capture("onTranscript", "transcript"),
    capture("onUtteranceEnd", "utteranceEnd"),
    capture("onSttInfo", "sttInfo"),
    capture("onSplitDiag", "splitDiag"),
    capture("onError", "error"),
    capture("onClose", "close"),
    mock.method(proto, "start", function (this: MockSttAdapter) {
      const f = of(this);
      return new Promise<void>((resolve, reject) => {
        f.resolveStart = resolve;
        f.rejectStart = reject;
        if (autoStart) resolve();
      });
    }),
    mock.method(proto, "stop", function (this: MockSttAdapter) {
      const f = of(this);
      f.stops++;
      return new Promise<void>((resolve) => {
        f.resolveStop = resolve;
      });
    }),
    mock.method(ExtractionScheduler.prototype, "addUtterance", (text: string) => {
      utterances.push(text);
    }),
    mock.method(ExtractionScheduler.prototype, "flush", function (this: ExtractionScheduler) {
      flushes++;
      return flush.call(this);
    }),
    mock.method(ExtractionScheduler.prototype, "stop", function (this: ExtractionScheduler) {
      schedulerStops++;
      stop.call(this);
    }),
    mock.method(console, "error", (...args: unknown[]) => {
      logs.push(args.map((a) => (a instanceof Error ? String(a.stack) : JSON.stringify(a))).join(" "));
    }),
  ];
  const ws = new FakeWs();
  const session = new Session(ws as never);
  return {
    ws,
    session,
    stts: list,
    utterances,
    flushes: () => flushes,
    schedulerStops: () => schedulerStops,
    logs,
    start: async (msg = {}) => {
      ws.clientSend({ type: "start", glossary: [], ...msg });
      await settle();
    },
    restore: async () => {
      ws.emit("close");
      for (const f of list) f.resolveStop();
      await settle();
      for (const s of spies) s.mock.restore();
    },
  };
}

const fin = (text: string, speechFinal = false): TranscriptEvent => ({
  text,
  isFinal: true,
  speaker: 0,
  speechFinal,
});
const diag: SplitDiag = {
  rawChars: 3,
  rawVisible: 3,
  splitChars: 3,
  splitVisible: 3,
  segments: 1,
  events: 1,
  fallback: false,
  headDropped: false,
};

const finals = (ws: FakeWs) =>
  ws.sent.flatMap((m) => (m.type === "transcript" && m.isFinal ? [m.text] : []));
const count = (ws: FakeWs, type: ServerMessage["type"]) =>
  ws.sent.filter((m) => m.type === type).length;
const closedCount = (ws: FakeWs) =>
  ws.sent.filter((m) => m.type === "status" && m.state === "stt_closed").length;
const errors = (ws: FakeWs) =>
  ws.sent.flatMap((m) => (m.type === "error" ? [m] : []));

// ---- 停止時の末尾 ----

test("停止待ちの間に届いた final は、表示と抽出に1回ずつ渡る", async () => {
  const h = harness();
  try {
    await h.start();
    h.stts[0].transcript(fin("まえ"));
    h.ws.clientSend({ type: "stop" });
    await settle();
    // Deepgram は CloseStream を受けてから残りの final を返す
    h.stts[0].transcript(fin("すえ"));
    h.stts[0].splitDiag(diag);
    h.stts[0].resolveStop();
    await settle();

    assert.deepEqual(finals(h.ws), ["まえ", "すえ"], "停止中の final が表示に渡っていない");
    assert.deepEqual(h.utterances, ["まえすえ"], "停止中の final が抽出に渡っていない");
    assert.equal(count(h.ws, "text_integrity"), 1, "停止中の final が完全性の集計から漏れる");
    assert.equal(closedCount(h.ws), 1);
    assert.equal(h.ws.sent.at(-1)?.type === "transcript", false, "stt_closed より後に final が届く");
  } finally {
    await h.restore();
  }
});

test("停止が完了した後に届いた結果は受け付けない", async () => {
  const h = harness();
  try {
    await h.start();
    h.ws.clientSend({ type: "stop" });
    await settle();
    h.stts[0].resolveStop();
    await settle();
    h.stts[0].transcript(fin("おそすぎ", true));
    h.stts[0].splitDiag(diag);
    assert.deepEqual(finals(h.ws), []);
    assert.deepEqual(h.utterances, []);
    assert.equal(count(h.ws, "text_integrity"), 0);
  } finally {
    await h.restore();
  }
});

test("停止待ちの間の error / close は通知しない（stt_closed は停止完了の1回だけ）", async () => {
  const h = harness();
  try {
    await h.start();
    h.ws.clientSend({ type: "stop" });
    await settle();
    h.stts[0].error(new Error("x"));
    h.stts[0].close();
    assert.equal(closedCount(h.ws), 0);
    h.stts[0].resolveStop();
    await settle();
    assert.equal(closedCount(h.ws), 1);
    assert.equal(errors(h.ws).length, 0);
  } finally {
    await h.restore();
  }
});

test("停止待ちの間に再開すると、古い STT のイベントは何も混ざらない", async () => {
  const h = harness();
  try {
    await h.start();
    h.stts[0].transcript(fin("きゅう"));
    h.ws.clientSend({ type: "stop" });
    await settle();
    await h.start();
    assert.equal(h.stts.length, 2, "新しい STT が始まっていない");
    const before = h.ws.sent.length;

    h.stts[0].transcript(fin("おくれ", true));
    h.stts[0].utteranceEnd();
    h.stts[0].splitDiag(diag);
    h.stts[0].sttInfo({ model: { name: "old" } });
    h.stts[0].error(new Error("old"));
    h.stts[0].close();
    assert.deepEqual(h.ws.sent.slice(before), [], "古い STT のイベントが新しい会議へ混ざった");
    assert.ok(!h.utterances.some((u) => u.includes("おくれ")), "古い final が抽出へ渡った");

    h.stts[0].resolveStop();
    await settle();
    assert.equal(closedCount(h.ws), 0, "古い停止の完了が新しい会議を閉じた");
    h.stts[1].transcript(fin("しん", true));
    assert.equal(finals(h.ws).at(-1), "しん", "新しい STT まで止めてしまった");
  } finally {
    await h.restore();
  }
});

test("停止待ちの間に WS が閉じたら、遅れた final を受け付けない", async () => {
  const h = harness();
  try {
    await h.start();
    h.ws.clientSend({ type: "stop" });
    await settle();
    h.ws.emit("close");
    h.stts[0].transcript(fin("おくれ", true));
    assert.deepEqual(finals(h.ws), []);
    assert.deepEqual(h.utterances, []);
  } finally {
    await h.restore();
  }
});

test("再開した会議をまた停止しても、先の停止完了が後の停止の末尾を捨てない", async () => {
  const h = harness();
  try {
    await h.start();
    h.ws.clientSend({ type: "stop" });
    await settle();
    await h.start();
    h.ws.clientSend({ type: "stop" });
    await settle();
    h.stts[0].resolveStop();
    await settle();
    h.stts[1].transcript(fin("すえ"));
    h.stts[1].resolveStop();
    await settle();
    assert.deepEqual(finals(h.ws), ["すえ"]);
    assert.deepEqual(h.utterances, ["すえ"]);
    assert.equal(closedCount(h.ws), 1);
  } finally {
    await h.restore();
  }
});

test("停止待ちの間に stop がもう一度届いても、末尾を捨てない", async () => {
  const h = harness();
  try {
    await h.start();
    h.ws.clientSend({ type: "stop" });
    await settle();
    h.ws.clientSend({ type: "stop" });
    await settle();
    h.stts[0].transcript(fin("すえ"));
    h.stts[0].resolveStop();
    await settle();
    assert.deepEqual(finals(h.ws), ["すえ"]);
    assert.deepEqual(h.utterances, ["すえ"]);
  } finally {
    await h.restore();
  }
});

test("停止待ちの間に WS が閉じたら、有料の抽出を始めない", async () => {
  const h = harness();
  try {
    await h.start();
    h.stts[0].transcript(fin("とちゅう"));
    h.ws.clientSend({ type: "stop" });
    await settle();
    h.ws.emit("close");
    h.stts[0].resolveStop();
    await settle();
    assert.equal(h.flushes(), 0);
    assert.deepEqual(h.utterances, []);
    assert.equal(h.schedulerStops(), 1, "タイマーが残る");
  } finally {
    await h.restore();
  }
});

// ---- STT だけの切断 ----

test("STT が切断されたら、接続と scheduler を片付けて stt_closed を1回送る", async () => {
  const h = harness();
  try {
    await h.start();
    h.stts[0].transcript(fin("とちゅう"));
    h.stts[0].close();
    await settle();
    assert.equal(closedCount(h.ws), 1);
    assert.equal(h.stts[0].stops, 1, "切れた接続を片付けていない");
    assert.equal(h.schedulerStops(), 1, "scheduler を閉じていない（タイマーが残る）");
    // クライアントは WS を閉じるので結果は届かない。費用だけ掛かる抽出を回さない
    assert.equal(h.flushes(), 0);
    assert.deepEqual(h.utterances, []);
  } finally {
    await h.restore();
  }
});

test("切断の後は同じ WS で start し直せる（死んだアダプタを抱えない）", async () => {
  const h = harness();
  try {
    await h.start();
    h.stts[0].close();
    await settle();
    await h.start();
    assert.equal(h.stts.length, 2);
    assert.equal(count(h.ws, "ready"), 2);
    assert.equal(errors(h.ws).length, 0, "already started で弾かれている");
  } finally {
    await h.restore();
  }
});

test("error と close が続けて来ても1回だけ処理し、stt_closed は最後に送る", async () => {
  const h = harness();
  try {
    await h.start();
    h.stts[0].error(new Error("boom"));
    h.stts[0].close();
    h.stts[0].close();
    await settle();
    assert.equal(errors(h.ws).length, 1);
    assert.equal(closedCount(h.ws), 1);
    const last = h.ws.sent.at(-1);
    assert.ok(last?.type === "status" && last.state === "stt_closed", "stt_closed が最後でない");
    assert.equal(h.stts[0].stops, 1);
    assert.equal(h.schedulerStops(), 1);
  } finally {
    await h.restore();
  }
});

test("切断後に届いた結果は混ぜない", async () => {
  const h = harness();
  try {
    await h.start();
    h.stts[0].close();
    await settle();
    const before = h.ws.sent.length;
    h.stts[0].transcript(fin("おくれ", true));
    h.stts[0].splitDiag(diag);
    assert.equal(h.ws.sent.length, before);
    assert.deepEqual(h.utterances, []);
  } finally {
    await h.restore();
  }
});

test("開始に失敗したら ready を送らず、error → stt_closed の順で終わる", async () => {
  const h = harness({ autoStart: false });
  try {
    await h.start();
    h.stts[0].rejectStart(new Error("nope"));
    await settle();
    assert.equal(count(h.ws, "ready"), 0);
    assert.equal(errors(h.ws).length, 1);
    assert.equal(closedCount(h.ws), 1);
    assert.equal(h.schedulerStops(), 1, "開始失敗で scheduler のタイマーが残る");
  } finally {
    await h.restore();
  }
});

test("開始前に onError と reject の両方が来ても1回だけ処理する", async () => {
  const h = harness({ autoStart: false });
  try {
    await h.start();
    // Deepgram アダプタは ws の error でコールバックと reject を両方行い、続けて close が来る
    h.stts[0].error(new Error("nope"));
    h.stts[0].rejectStart(new Error("nope"));
    h.stts[0].close();
    await settle();
    assert.equal(errors(h.ws).length, 1);
    assert.equal(closedCount(h.ws), 1);
  } finally {
    await h.restore();
  }
});

test("接続中に停止し、その後に開始が失敗してもエラーを出さない", async () => {
  const h = harness({ autoStart: false });
  try {
    await h.start();
    h.ws.clientSend({ type: "stop" });
    await settle();
    h.stts[0].rejectStart(new Error("closed before established"));
    h.stts[0].resolveStop();
    await settle();
    assert.equal(errors(h.ws).length, 0);
    assert.equal(closedCount(h.ws), 1);
  } finally {
    await h.restore();
  }
});

// ---- エンジンの選択とエラーの文面 ----

test("ready は実際に使うエンジンを伝える（選択の省略は既定＝旧クライアント互換）", async () => {
  for (const msg of [{}, { sttProvider: "mock" }]) {
    const h = harness();
    try {
      await h.start(msg);
      const ready = h.ws.sent.find((m) => m.type === "ready");
      assert.deepEqual(ready, {
        type: "ready",
        stt: { id: "mock", label: "モック", model: "mock" },
      });
    } finally {
      await h.restore();
    }
  }
});

test("無効なエンジンは恒久エラーにし、アダプタを作らず既定へも読み替えない", async () => {
  for (const sttProvider of ["deepgram", "soniox", "", null, 1, ["mock"], { id: "mock" }]) {
    const h = harness();
    try {
      await h.start({ sttProvider });
      assert.equal(h.stts.length, 0, JSON.stringify(sttProvider));
      assert.equal(count(h.ws, "ready"), 0);
      const [e] = errors(h.ws);
      assert.equal(e?.code, "bad_request");
      assert.equal(e?.permanent, true);
    } finally {
      await h.restore();
    }
  }
});

test("開始の途中で想定外の例外が起きたら、恒久エラーとして伝える", async () => {
  const h = harness();
  const spy = mock.method(MockSttAdapter.prototype, "onSplitDiag", () => {
    throw new Error("unexpected");
  });
  try {
    await h.start();
    const [e] = errors(h.ws);
    assert.equal(e?.code, "bad_request");
    // 付いていないと、クライアントはマイクを掴んだまま待ち続ける
    assert.equal(e?.permanent, true);
  } finally {
    spy.mock.restore();
    await h.restore();
  }
});

test("外部サービスのエラー文は画面にもログにも出さない", async () => {
  for (const path of ["error", "reject"] as const) {
    const h = harness({ autoStart: path === "error" });
    try {
      await h.start();
      const secret = new Error("invalid keyterm: 山田太郎");
      if (path === "error") h.stts[0].error(secret);
      else h.stts[0].rejectStart(secret);
      await settle();
      assert.equal(JSON.stringify(h.ws.sent).includes("山田太郎"), false);
      assert.equal(h.logs.length, 1);
      assert.equal(h.logs[0].includes("山田太郎"), false);
    } finally {
      await h.restore();
    }
  }
});

test("恒久エラーは permanent を付けて伝え、一時エラーには付けない", async () => {
  for (const permanent of [true, false]) {
    const h = harness({ autoStart: false });
    try {
      await h.start();
      h.stts[0].rejectStart(new SttError("キーを確認", permanent, "http_401"));
      await settle();
      const [e] = errors(h.ws);
      assert.equal(e.message, "キーを確認");
      assert.equal(e.permanent, permanent ? true : undefined);
    } finally {
      await h.restore();
    }
  }
});
