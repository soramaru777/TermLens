import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { WebSocketServer } from "ws";
import { EvalInputError, estimateCost, loadManifest } from "../src/eval/stt-live/manifest.js";
import { CHUNK_BYTES, replay } from "../src/eval/stt-live/replay.js";
import { SttError } from "../src/stt/errors.js";
import type { SttAdapter, TranscriptEvent } from "../src/stt/types.js";

/**
 * 比較評価コマンド（#71）。**有料の API には繋がない。** コマンドは `loopback-only.ts` を
 * 読み込んだ別プロセスで動かし、外へ出ようとしたら終了コード 97 で止まる。
 */

const ROOT = path.resolve(import.meta.dirname, "..");
/** 出力に現れてはいけない文字列 */
const SECRET = /山田|佐藤|極秘|予定|はい/;

const price = { audio: 0.36, diarization: 0.12, checkedOn: "2027-01-02" };
const manifest = () => ({
  pcm: "a.pcm",
  keywords: ["極秘計画"],
  segments: [
    { speaker: "山田", startSec: 0, endSec: 0.5, text: "予定です。" },
    { speaker: "佐藤", startSec: 0.5, endSec: 0.75, text: "はい。", backchannel: true },
  ],
  targetTerms: [["予定"]],
  pricing: { deepgram: price, soniox: price } as Record<string, unknown>,
});

/** 0.75 秒の無音とマニフェストを一時フォルダに置く */
function workspace(t: TestContext, change: object = {}, pcm = Buffer.alloc(CHUNK_BYTES * 3)) {
  const dir = mkdtempSync(path.join(tmpdir(), "stt-live-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "a.pcm"), pcm);
  const file = path.join(dir, "m.json");
  writeFileSync(file, JSON.stringify({ ...manifest(), ...change }));
  return { dir, file, out: path.join(dir, "out") };
}

const rejects = (fn: () => unknown, message: RegExp) =>
  assert.throws(fn, (e: Error) => {
    assert.ok(e instanceof EvalInputError, String(e));
    assert.match(e.message, message);
    assert.doesNotMatch(e.message, SECRET);
    return true;
  });

test("マニフェスト: 区間を切り出し、時刻を区間の先頭からに直す", (t) => {
  const pcm = Buffer.alloc(32_000 * 3);
  pcm.writeInt16LE(7, 32_000);
  const { file } = workspace(
    t,
    {
      range: { startSec: 1, endSec: 2 },
      segments: [
        { speaker: "a", startSec: 0, endSec: 1, text: "前" },
        { speaker: "b", startSec: 1.25, endSec: 2, text: "中" },
        { speaker: "a", startSec: 2, endSec: 3, text: "後" },
      ],
    },
    pcm,
  );
  const input = loadManifest(file);
  // 1.1 - 0.1 のような引き算の誤差で、接する発話が重なったことにならないようにする
  const cut = { range: { startSec: 0.1, endSec: 2 }, segments: [{ speaker: "a", startSec: 1.2, endSec: 1.9, text: "中" }] };
  assert.equal(loadManifest(workspace(t, cut, pcm).file).segments[0].startSec, 1.1);
  assert.deepEqual([input.durationSec, input.pcm.length, input.pcm.readInt16LE(0)], [1, 32_000, 7]);
  assert.deepEqual(input.segments, [{ speaker: "b", startSec: 0.25, endSec: 1, text: "中" }]);
});

test("マニフェスト: 誤りは場所だけを示し、内容を出さない", (t) => {
  const seg = { speaker: "山田", startSec: 0, endSec: 0.5, text: "予定" };
  const cases: [object, RegExp][] = [
    [{ segments: [] }, /segments/],
    [{ segments: [{ ...seg, startSec: "予定" }] }, /segments\.0\.startSec/],
    [{ segments: [{ ...seg, endSec: 0 }] }, /segments\.0 の時刻/],
    [{ segments: [{ ...seg, endSec: 9 }] }, /segments\.0 の時刻/],
    [{ segments: [{ ...seg, text: "。" }] }, /正解文がありません/],
    [{ segments: [seg], range: { startSec: 0.1, endSec: 0.7 } }, /segments\.0 の途中/],
    [{ range: { startSec: 0, endSec: 9 } }, /音源の長さ/],
    [{ 極秘: 1 }, /\(全体\)/],
    [{ keywords: ["極秘".repeat(2001)] }, /keywords が/],
    [{ keywords: Array.from({ length: 101 }, (_, i) => `語${i}`) }, /100 語/],
    [{ pricing: { soniox: { ...price, audio: 0 } } }, /pricing\.soniox\.audio/],
    [{ pcm: "極秘.pcm" }, /音源を読めません/],
    [{ pricing: { soniox: { ...price, checkedOn: "きのう" } } }, /pricing\.soniox\.checkedOn/],
  ];
  for (const [change, message] of cases) rejects(() => loadManifest(workspace(t, change).file), message);
  const broken = workspace(t);
  writeFileSync(broken.file, '{"text": 極秘');
  rejects(() => loadManifest(broken.file), /JSON として読めません/);
});

test("音源: WAV と奇数バイトは、雑音として流さずに止める", (t) => {
  rejects(() => loadManifest(workspace(t, {}, Buffer.from("RIFF....")).file), /WAV/);
  rejects(() => loadManifest(workspace(t, {}, Buffer.alloc(24_001)).file), /16bit/);
});

test("費用は項目の合計から、1時間あたりと今回の長さで見積もる", () => {
  const c = estimateCost(price, 900);
  assert.ok(Math.abs(c.usdPerHour - 0.48) < 1e-9 && Math.abs(c.usdForThisRun - 0.12) < 1e-9);
  assert.equal(c.checkedOn, "2027-01-02");
});

/** 通信しないアダプタ。`onAudio` は音声が届くたびに呼ばれる */
class StubAdapter implements SttAdapter {
  sent: { bytes: number; at: number }[] = [];
  stopped = 0;
  emit: (e: TranscriptEvent) => void = () => {};
  error: (e: Error) => void = () => {};
  close: () => void = () => {};
  constructor(
    private readonly onAudio: (stub: StubAdapter) => void = () => {},
    private readonly startError?: Error,
  ) {}
  async start() {
    if (this.startError) throw this.startError;
  }
  sendAudio(chunk: Buffer) {
    this.sent.push({ bytes: chunk.length, at: performance.now() });
    this.onAudio(this);
  }
  async stop() {
    this.stopped++;
    this.emit({ text: "末尾", isFinal: true });
    this.close();
  }
  onTranscript(cb: (e: TranscriptEvent) => void) {
    this.emit = cb;
  }
  onError(cb: (e: Error) => void) {
    this.error = cb;
  }
  onClose(cb: () => void) {
    this.close = cb;
  }
  onUtteranceEnd() {}
  onSttInfo() {}
  onSplitDiag() {}
}

test("再生: 250ms ごとに実時間で流し、末尾の無音も送り、停止後の結果に印を付ける", async () => {
  const stub = new StubAdapter((s) => {
    if (s.sent.length === 1) s.emit({ text: "あ", isFinal: false });
  });
  const began = performance.now();
  const r = await replay(stub, Buffer.alloc(CHUNK_BYTES * 2), 100 / 32_000, []);
  assert.deepEqual(
    stub.sent.map((s) => s.bytes),
    [CHUNK_BYTES, CHUNK_BYTES, 100],
  );
  // 早く送らないことだけを見る。遅れは実行環境しだいなので、値として記録する
  stub.sent.forEach((s, i) => assert.ok(s.at - began >= (i + 1) * 250 - 2, `${i}: ${s.at - began}`));
  assert.ok(r.arrivals[0].atSec >= 0.248, "先頭の 250ms が遅延に含まれていない");
  assert.deepEqual(
    r.arrivals.map((a) => a.afterStop),
    [false, true],
  );
  // 停止に伴う切断は失敗ではない
  assert.deepEqual([r.failure, stub.stopped], [null, 1]);
});

test("再生: 途中の失敗で送信を止め、コードだけを残す", async () => {
  const pcm = Buffer.alloc(CHUNK_BYTES * 20);
  const stub = new StubAdapter((s) => {
    s.error(new SttError("極秘", false, "http_503"));
    s.close();
  });
  const r = await replay(stub, pcm, 0, []);
  assert.deepEqual([r.failure, stub.sent.length, stub.stopped], ["http_503", 1, 1]);
  const closed = await replay(new StubAdapter((s) => s.close()), pcm, 0, []);
  assert.equal(closed.failure, "closed");
  const refused = new StubAdapter(undefined, new SttError("極秘", true, "http_401"));
  assert.equal((await replay(refused, pcm, 0, [])).failure, "http_401");
  assert.equal(refused.sent.length, 0);
});

test("再生: 結果が1件も無い・開始の応答が無い・停止が完了しない場合は、失敗として残す", async () => {
  const pcm = Buffer.alloc(CHUNK_BYTES);
  const silent = new StubAdapter();
  silent.stop = async () => {};
  assert.equal((await replay(silent, pcm, 0, [])).failure, "no_results");
  const hung = new StubAdapter();
  hung.start = () => new Promise(() => {});
  assert.equal((await replay(hung, pcm, 0, [], 20)).failure, "start_timeout");
  assert.equal(hung.stopped, 1, "接続を閉じていない");
  const cut = Object.assign(new StubAdapter(), { endedCleanly: false });
  const incomplete = await replay(cut, pcm, 0, []);
  assert.deepEqual([incomplete.failure, incomplete.endedCleanly], [null, false]);
});

interface Run {
  code: number | null;
  output: string;
}
function run(args: string[], env: NodeJS.ProcessEnv = {}): Promise<Run> {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--import", "./tests/helpers/loopback-only.ts", "src/eval/stt-live/run.ts", ...args],
    { cwd: ROOT, env: { ...process.env, CI: "", DEEPGRAM_API_KEY: "", SONIOX_API_KEY: "", ...env } },
  );
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, output })));
}

/** 両社の応答をまねる。正解どおりの2発話を、1件は途中、1件は停止時に返す */
async function fakeServer(t: TestContext, failSoniox = false, onEnd?: (engine: string) => void, notice = true) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  const connections: string[] = [];
  const audio: Record<string, number> = { deepgram: 0, soniox: 0 };
  wss.on("connection", (ws, req) => {
    const engine = req.url?.includes("model=") ? "deepgram" : "soniox";
    connections.push(`${engine} ${req.headers.authorization}`);
    const say = (text: string, speaker: number, start: number, end: number) =>
      ws.send(
        JSON.stringify(
          engine === "deepgram"
            ? {
                type: "Results",
                is_final: true,
                channel: { alternatives: [{ transcript: text, words: [{ word: text, punctuated_word: text, start, end, confidence: 1, speaker }] }] },
              }
            : { tokens: [{ text, is_final: true, speaker: String(speaker + 1), start_ms: start * 1000, end_ms: end * 1000 }] },
        ),
      );
    ws.on("message", (data, binary) => {
      if (binary) {
        if (engine === "soniox" && failSoniox) {
          ws.send(JSON.stringify({ tokens: [], error_code: 402, error_message: "極秘" }));
        } else if ((audio[engine] += (data as Buffer).length) === CHUNK_BYTES * 2) {
          say("予定です。", 0, 0, 0.5);
        }
        return;
      }
      const text = data.toString();
      if (text.includes('"ping"')) ws.send(JSON.stringify({ type: "pong" }));
      if (text === "" || text.includes("CloseStream")) {
        say("はい。", 1, 0.5, 0.75);
        onEnd?.(engine);
        if (notice) ws.send(JSON.stringify(engine === "soniox" ? { tokens: [], finished: true } : { type: "Metadata" }));
        ws.close();
      }
    });
  });
  t.after(() => {
    for (const c of wss.clients) c.terminate();
    wss.close();
  });
  return { url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, connections, audio };
}

test("遮断の仕組みが、実際の API への接続を止める", async (t) => {
  // これが効いていないと、以下のテストの「接続していない」が確かめられない
  const { file, out } = workspace(t);
  const r = await run(["--manifest", file, "--out", out, "--confirm-paid", "--engines", "soniox"], {
    SONIOX_API_KEY: "dummy",
  });
  assert.equal(r.code, 97, r.output);
  assert.match(r.output, /BLOCKED: stt-rt\.soniox\.com/);
});

test("--confirm-paid が無ければ、キーがあっても接続せず、見積もりだけを出す", async (t) => {
  const { file, out } = workspace(t);
  const r = await run(["--manifest", file, "--out", out], {
    DEEPGRAM_API_KEY: "dummy",
    SONIOX_API_KEY: "dummy",
  });
  assert.equal(r.code, 0, r.output);
  assert.match(r.output, /0\.8 秒 \+ 無音 5 秒、正解 2 発話、用語 1 件/);
  assert.match(r.output, /見積もり: soniox \$0\.0008（1時間 \$0\.4800/);
  assert.match(r.output, /接続していません/);
  assert.equal(existsSync(out), false, "何もしないのに出力先を作っている");
  assert.doesNotMatch(r.output, SECRET);
});

test("接続する前に止めるべき指定では、止まって理由を示す", async (t) => {
  const { dir, file, out } = workspace(t);
  const noPrice = workspace(t, { pricing: { soniox: price } });
  const link = path.join(dir, "link");
  symlinkSync(path.join(ROOT, "docs"), link);
  const other = path.join(dir, "other-repo");
  mkdirSync(other);
  execFileSync("git", ["init", "-q", other]);
  const paid = ["--manifest", file, "--out", out, "--confirm-paid"];
  const dummy = { DEEPGRAM_API_KEY: "dummy", SONIOX_API_KEY: "dummy" };
  const cases: [string[], NodeJS.ProcessEnv, RegExp][] = [
    [paid, { ...dummy, CI: "true" }, /CI では/],
    [paid, {}, /DEEPGRAM_API_KEY が設定されていません/],
    [[...paid, "--local-url", "ws://127.0.0.1:9"], dummy, /同時に指定できません/],
    [["--manifest", file, "--out", out, "--local-url", "ws://localhost:9"], dummy, /127\.0\.0\.1/],
    [["--manifest", file, "--out", out, "--local-url", "ws://127.0.0.1.example.com"], dummy, /127\.0\.0\.1/],
    [["--manifest", file, "--out", path.join(ROOT, "new", "out"), "--confirm-paid"], dummy, /出力先は git/],
    [["--manifest", file, "--out", path.join(link, "out"), "--confirm-paid"], dummy, /出力先は git/],
    [["--manifest", file, "--out", path.join(other, "out"), "--confirm-paid"], dummy, /出力先は git/],
    [["--manifest", noPrice.file, "--out", out, "--confirm-paid"], dummy, /pricing\.deepgram/],
    [[...paid, "--engines", "deepgram,mock"], dummy, /--engines/],
    [[...paid, "--unknown"], dummy, /--manifest <path>/],
  ];
  const results = await Promise.all(cases.map(([args, env]) => run(args, env)));
  results.forEach((r, i) => {
    assert.equal(r.code, 1, `${i}: ${r.output}`);
    assert.match(r.output, cases[i][2]);
    assert.doesNotMatch(r.output, SECRET);
  });
  assert.equal(existsSync(path.join(ROOT, "new")), false);
});

test("偽サーバーで両社を順に再生し、本文を含まない集計を保存する", async (t) => {
  const { file, out } = workspace(t);
  const server = await fakeServer(t);
  const r = await run(["--manifest", file, "--out", out, "--local-url", server.url], {
    DEEPGRAM_API_KEY: "real-key",
    SONIOX_API_KEY: "real-key",
  });
  assert.equal(r.code, 0, r.output);
  assert.deepEqual(server.connections, ["deepgram Token local", "soniox Bearer local"], "偽サーバーに本物のキーを渡した");
  assert.deepEqual(server.audio, { deepgram: CHUNK_BYTES * 5, soniox: CHUNK_BYTES * 5 });
  const files = readdirSync(out);
  assert.equal(files.length, 1, "認識文を頼んでいないのに保存した");
  const saved = readFileSync(path.join(out, files[0]), "utf8");
  assert.doesNotMatch(saved + r.output, SECRET);
  const report = JSON.parse(saved);
  assert.deepEqual([report.target, report.order], ["local", ["deepgram", "soniox"]]);
  assert.match(report.git.commit, /^[0-9a-f]{40}$/);
  assert.deepEqual(report.audio, { durationSec: 0.75, rangeStartSec: 0, tailSilenceSec: 0.5, sampleRate: 16000, chunkMs: 250, chunkBytes: 8000 });
  for (const e of ["deepgram", "soniox"]) {
    const { status, model, finalization, terms, cost, scores } = report.engines[e];
    assert.equal(status, "completed");
    assert.ok(model && Object.keys(finalization).length > 0);
    assert.equal(terms, 1);
    assert.equal(report.pairedLatency.finalized[e].measured, 1);
    assert.equal(cost.actualUsd, null, "見積もりを実測として出している");
    assert.deepEqual([scores.transcript.cer, scores.terms.accuracy], [0, 1], e);
    assert.equal(scores.speakers.single.correctRate, 1, e);
    assert.deepEqual(scores.speakers.backchannels, { total: 1, correct: 1, wrong: 0, unknown: 0, missed: 0 });
    assert.deepEqual([scores.latency.finalized.measured, scores.latency.finalized.afterStop], [1, 1], e);
  }
});

test("2社目が失敗しても1社目の結果を残し、失敗した側は採点しない", async (t) => {
  const { file, out } = workspace(t);
  const server = await fakeServer(t, true);
  const r = await run(["--manifest", file, "--out", out, "--local-url", server.url, "--save-transcripts"]);
  assert.equal(r.code, 1, r.output);
  const files = readdirSync(out).sort();
  const report = JSON.parse(readFileSync(path.join(out, files.find((f) => f.endsWith(".json"))!), "utf8"));
  assert.equal(report.engines.deepgram.scores.transcript.cer, 0);
  const { status, failure, scores } = report.engines.soniox;
  assert.deepEqual([status, failure, scores], ["failed", "http_402", null]);
  const text = files.find((f) => f.endsWith("deepgram.txt"));
  assert.equal(readFileSync(path.join(out, text!), "utf8"), "予定です。\nはい。\n");
  assert.doesNotMatch(r.output, SECRET);
});

test("停止の完了を確認できなければ、採点は残して未完了と示し、次へ進まない", async (t) => {
  const { file, out } = workspace(t);
  const server = await fakeServer(t, false, undefined, false);
  const r = await run(["--manifest", file, "--out", out, "--local-url", server.url]);
  assert.equal(r.code, 1, r.output);
  assert.equal(server.connections.length, 1);
  const report = JSON.parse(readFileSync(path.join(out, readdirSync(out)[0]), "utf8"));
  const { status, scores } = report.engines.deepgram;
  assert.deepEqual([status, scores.transcript.cer, report.pairedLatency], ["incomplete", 0, null]);
});

test("保存できなくなっても、課金済みの集計を画面に出す", async (t) => {
  const { file, out } = workspace(t);
  const server = await fakeServer(t, false, () => rmSync(out, { recursive: true, force: true }));
  const r = await run(["--manifest", file, "--out", out, "--local-url", server.url]);
  assert.equal(r.code, 1, r.output);
  assert.match(r.output, /保存できませんでした/);
  assert.match(r.output, /"deepgram": \{\s*"status": "completed"[\s\S]*"cer": 0/);
  assert.doesNotMatch(r.output, SECRET);
});

test("リンクと .. を組み合わせても、git リポジトリの中を使わせない", async (t) => {
  const { dir, file } = workspace(t);
  const repo = path.join(dir, "repo");
  mkdirSync(path.join(repo, "inner"), { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  symlinkSync(path.join(repo, "inner"), path.join(dir, "link"));
  const r = await run(["--manifest", file, "--out", `${dir}/link/../out`, "--confirm-paid"]);
  assert.equal(r.code, 1, r.output);
  assert.equal(existsSync(path.join(repo, "out")), false);
  writeFileSync(path.join(repo, "inside.json"), JSON.stringify(manifest()));
  rejects(() => loadManifest(`${dir}/link/../inside.json`), /読めません/);
});
