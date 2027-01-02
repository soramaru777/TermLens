import assert from "node:assert/strict";
import test from "node:test";
import {
  assignSpeakers,
  hypothesisText,
  referenceText,
  scoreAll,
  comparePairedLatency,
  measureLatency,
  summarizeLatency,
  scoreSpeakers,
  scoreTerms,
  summarize,
  type Arrival,
  type RefSegment,
} from "../src/eval/stt-live/metrics.js";

/** 比較評価の指標（#71）。期待値はすべて手計算。 */

const ref = (speaker: string, startSec: number, endSec: number, text = "あ"): RefSegment => ({
  speaker,
  startSec,
  endSec,
  text,
});
const back = (speaker: string, startSec: number, endSec: number): RefSegment => ({
  ...ref(speaker, startSec, endSec),
  backchannel: true,
});
const scoreLatency = (segments: RefSegment[], arrivals: Arrival[]) =>
  summarizeLatency(measureLatency(segments, arrivals));
/** 時刻が start〜end の final。`atSec` に届く */
const fin = (
  speaker: number | undefined,
  startSec: number,
  endSec: number,
  atSec = endSec,
  text = "あ",
): Arrival => ({ event: { text, isFinal: true, speaker, spans: [{ start: startSec, end: endSec }] }, atSec, afterStop: false });
const interim = (startSec: number, endSec: number, atSec: number): Arrival => ({
  event: { text: "あ", isFinal: false, spans: [{ start: startSec, end: endSec }] },
  atSec,
  afterStop: false,
});

test("本文は final だけを届いた順に、正解は時刻の順につなぐ", () => {
  assert.equal(
    hypothesisText([fin(0, 0, 1, 1, "い"), interim(1, 2, 1.5), fin(0, 1, 2, 2, "ろ")]),
    "い\nろ",
  );
  assert.equal(referenceText([ref("a", 1, 2, "ろ"), ref("b", 0, 1, "い")]), "い\nろ");
});

test("固有名詞は語ごとに、正解文の出現数を上限として数える", () => {
  // K8s: 正解2・認識1 → 1。東京: 正解1・認識3 → 正解1、余分2
  assert.deepEqual(
    scoreTerms("Kubernetesとk8sで東京", "ＫＵＢＥＲＮＥＴＥＳ 東京 東京 東京", [
      ["Kubernetes", "K8s"],
      ["東京"],
    ]),
    { terms: 2, absentInReference: 0, referenceCount: 3, correct: 2, extra: 2, accuracy: 2 / 3 },
  );
});

test("固有名詞: 長い表記を先に当てて二重に数えず、記号は文字として扱う", () => {
  const r = scoreTerms("東京都とC++", "東京都とC", [["東京", "東京都"], ["C++"]]);
  assert.deepEqual([r.referenceCount, r.correct], [2, 1]);
});

test("固有名詞: 別の語に含まれる語を、二重に数えない", () => {
  const r = scoreTerms("AWS Lambda", "AWS", [["AWS"], ["AWS Lambda"]]);
  assert.deepEqual([r.referenceCount, r.correct, r.extra], [1, 0, 1]);
});

test("正解文に出てこない語は件数を出し、正解率の分母に入れない", () => {
  const r = scoreTerms("会議", "大阪", [["大阪"]]);
  assert.deepEqual([r.absentInReference, r.extra, r.accuracy], [1, 1, null]);
});

test("話者の対応付けは、先着ではなく全体の合計が最大になる組を選ぶ", () => {
  // 先着で大きい方を取ると 0→0(6) + 1→なし(1) = 7。最適は 0→1(5) + 1→0(5) = 10
  assert.deepEqual(
    assignSpeakers(
      [
        [6, 5],
        [5, 1],
      ],
      2,
    ),
    [1, 0],
  );
  // 認識側が多ければ余りは対応なし。重なりが無ければ対応させない
  assert.deepEqual(assignSpeakers([[1], [3]], 1), [-1, 0]);
  assert.deepEqual(assignSpeakers([[0, 0]], 2), [-1]);
  assert.deepEqual(assignSpeakers([], 2), []);
});

test("話者: 番号の付き方によらず対応付け、誤帰属・不明・未検出を時間で出す", () => {
  // a: 0〜4秒、b: 4〜6秒。認識は 5→a、2→b
  const r = scoreSpeakers(
    [ref("a", 0, 4), ref("b", 4, 6)],
    [fin(5, 0, 2), fin(undefined, 2, 3), fin(5, 3.5, 4.5), fin(2, 4.5, 6)],
  );
  assert.deepEqual(r.single, {
    totalSec: 6,
    correctSec: 4, // 0〜2、3.5〜4、4.5〜6
    wrongSec: 0.5, // 4〜4.5
    unknownSec: 1, // 2〜3
    missedSec: 0.5, // 3〜3.5
    correctRate: 400 / 600,
  });
  assert.deepEqual([r.referenceSpeakers, r.detectedSpeakers, r.untimedFinals], [2, 2, 0]);
});

test("話者: 1人を2つの番号に分けたら、短い方は誤帰属になる", () => {
  const r = scoreSpeakers([ref("a", 0, 3)], [fin(0, 0, 2), fin(1, 2, 3)]);
  assert.deepEqual([r.single.correctSec, r.single.wrongSec], [2, 1]);
});

test("話者: 発話の重なりは分けて集計し、対応付けにも使わない", () => {
  // 1〜2秒が重なり。そこだけを根拠に b と対応付けない
  const r = scoreSpeakers([ref("a", 0, 2), ref("b", 1, 3)], [fin(0, 0, 2), fin(1, 2, 3)]);
  assert.deepEqual([r.single.totalSec, r.single.correctSec], [2, 2]);
  assert.deepEqual([r.overlapped.totalSec, r.overlapped.correctSec], [1, 1]);
  assert.equal(scoreSpeakers([ref("a", 0, 1)], []).overlapped.correctRate, null, "0件を 0% にしない");
});

test("話者: 両社とも、語の間が 300ms までなら同じ発話としてつなぐ", () => {
  const units = [
    { start: 0, end: 0.2 },
    { start: 0.5, end: 1 }, // 300ms 空き → つなぐ
    { start: 1.5, end: 2 }, // 500ms 空き → 未検出
  ];
  const words = units.map((u) => ({ ...u, word: "あ", confidence: 1, speaker: 0 }));
  for (const timing of [{ words }, { spans: units }]) {
    const event = { text: "あああ", isFinal: true, speaker: 0, ...timing };
    const r = scoreSpeakers([ref("a", 0, 2)], [{ event, atSec: 1, afterStop: false }]);
    assert.deepEqual([r.single.correctSec, r.single.missedSec], [1.5, 0.5]);
  }
});

test("話者: 同じ時刻の結果なら、final の分け方が違っても同じ集計になる", () => {
  const units = [
    { start: 0, end: 0.4 },
    { start: 0.65, end: 1 }, // 250ms 空き
  ];
  const final = (spans: typeof units, speaker = 0): Arrival => ({
    event: { text: "あ", isFinal: true, speaker, spans },
    atSec: 1,
    afterStop: false,
  });
  const one = scoreSpeakers([ref("a", 0, 1)], [final(units)]);
  const two = scoreSpeakers([ref("a", 0, 1)], units.map((u) => final([u])));
  assert.deepEqual(two, one);
  assert.equal(two.single.correctSec, 1);
  // 間に別の話者が入っていれば、つながない
  const b = { start: 0.45, end: 0.5 };
  const split = scoreSpeakers([ref("a", 0, 1)], [final([units[0]]), final([b], 1), final([units[1]])]);
  assert.equal(split.single.missedSec, 0.2);
});

test("直前の発話の結果がわずかに触れただけで、相槌を確定・誤帰属と数えない", () => {
  const segments = [ref("a", 0, 1), back("b", 1, 1.2)];
  const touching = [fin(0, 0, 1.01, 1.5)];
  assert.deepEqual(measureLatency(segments, touching)[1], { firstDisplay: "missing", finalized: "missing" });
  assert.equal(scoreSpeakers(segments, touching).backchannels.missed, 1);
});

test("短い語や、細かく分かれた final でも、発話の中にあれば数える", () => {
  const final = (...spans: [number, number][]): Arrival => ({
    event: { text: "はい", isFinal: true, speaker: 0, spans: spans.map(([start, end]) => ({ start, end })) },
    atSec: 3.2,
    afterStop: false,
  });
  const b = [back("b", 2.5, 2.9)];
  // 長い語1つでも、短い語1つでも、短い語2つでも同じ結果になる
  for (const f of [final([2.55, 2.85]), final([2.74, 2.8]), final([2.6, 2.64], [2.7, 2.74])]) {
    assert.equal(scoreSpeakers(b, [f]).backchannels.correct, 1);
    const [r] = measureLatency(b, [f]);
    assert.ok(Math.abs(Number(r.firstDisplay) - 700) < 1 && Math.abs(Number(r.finalized) - 300) < 1);
  }
  // 発話の末尾だけが別の final に分かれても、確定を測れる
  const tail = { ...final([2.92, 3]), atSec: 3.5 };
  const [r] = measureLatency([ref("a", 0, 3)], [final([0, 2.7]), tail]);
  assert.equal(r.finalized, 500);
});

test("話者: 隣の話者に含められた話者不明の語を数える", () => {
  const word = (start: number, speaker?: number) => ({ word: "あ", start, end: start + 1, confidence: 1, speaker });
  const event = { text: "ああ", isFinal: true, speaker: 0, words: [word(0, 0), word(1)] };
  const r = scoreSpeakers([ref("a", 0, 2)], [{ event, atSec: 2, afterStop: false }]);
  assert.deepEqual([r.absorbedUnknownWords, r.single.unknownSec], [1, 0]);
});

test("話者: 時刻の無い final は件数だけを出す", () => {
  const r = scoreSpeakers(
    [ref("a", 0, 1)],
    [{ event: { text: "あ", isFinal: true, speaker: 0 }, atSec: 1, afterStop: false }],
  );
  assert.deepEqual([r.untimedFinals, r.single.missedSec], [1, 1]);
});

test("相槌は、最も長く重なる話者で正・誤・不明・未検出に分ける", () => {
  const segments = [
    ref("a", 0, 10),
    ref("b", 10, 20),
    back("b", 21, 22), // 正しい
    back("b", 23, 24), // a に 0.6秒、b に 0.4秒 → 誤
    back("b", 25, 26), // 不明
    back("b", 27, 28), // 何も無い
  ];
  const r = scoreSpeakers(segments, [
    fin(0, 0, 10),
    fin(1, 10, 20),
    fin(1, 21, 22),
    fin(0, 22.5, 23.6),
    fin(1, 23.6, 24),
    fin(undefined, 25, 26),
  ]);
  assert.deepEqual(r.backchannels, { total: 4, correct: 1, wrong: 1, unknown: 1, missed: 1 });
});

test("中央値は中央2つの平均、90パーセンタイルは順位で取り、0件は null", () => {
  assert.deepEqual(summarize([]), { measured: 0, medianMs: null, p90Ms: null });
  assert.deepEqual(summarize([7]), { measured: 1, medianMs: 7, p90Ms: 7 });
  // 並べ替えは数値として行う（文字列だと 100 < 20 になる）
  assert.deepEqual(summarize([100, 20, 3, 10]), { measured: 4, medianMs: 15, p90Ms: 100 });
  const ten = Array.from({ length: 10 }, (_, i) => i + 1);
  assert.deepEqual(summarize(ten), { measured: 10, medianMs: 6, p90Ms: 9 });
});

test("遅延: 表示は発話の開始から、確定は発話の終了から数える", () => {
  const r = scoreLatency(
    [ref("a", 1, 3), ref("b", 3, 5)],
    [
      interim(1, 1.5, 1.8), // a の初回表示: 800ms
      interim(1, 2.5, 2.8),
      fin(0, 1, 2, 2.9), // a の途中までの確定。まだ終わりを含まない
      fin(0, 2, 2.85, 3.5), // 終わりの 200ms 以内まで含む → a の確定: 500ms
      fin(1, 3, 5, 5.9), // b の表示: 2900ms、確定: 900ms
    ],
  );
  assert.deepEqual(r.firstDisplay, { measured: 2, medianMs: 1850, p90Ms: 2900, overlapped: 0, missing: 0, afterStop: 0 });
  assert.deepEqual(r.finalized, { measured: 2, medianMs: 700, p90Ms: 900, overlapped: 0, missing: 0, afterStop: 0 });
});

test("遅延: 前の発話の結果が境目を少し越えても、次の発話の表示と数えない", () => {
  const segments = [ref("a", 0, 1), ref("b", 1, 2)];
  const r = scoreLatency(segments, [fin(0, 0, 1.05, 1.2), interim(1, 1.5, 1.7)]);
  assert.deepEqual([r.firstDisplay.measured, r.firstDisplay.medianMs], [2, 950]); // (1200 + 700) / 2
  // 短い相槌（0.1秒）は半分の重なりでよい
  const short = scoreLatency([back("a", 1, 1.1)], [interim(1, 1.06, 1.3)]);
  assert.equal(short.firstDisplay.medianMs, 300);
});

test("遅延: 測れなかった発話を 0 にせず、理由ごとに数える", () => {
  const segments = [
    ref("a", 0, 1), // 重なり
    back("b", 0.5, 0.8), // 重なり
    ref("a", 2, 3), // 何も届かない
    ref("b", 4, 5), // 停止した後に届いた
  ];
  const r = scoreLatency(segments, [fin(0, 0, 1), { ...fin(1, 4, 5, 5.1), afterStop: true }]);
  const none = { measured: 0, medianMs: null, p90Ms: null, overlapped: 2, missing: 1, afterStop: 1 };
  assert.deepEqual([r.firstDisplay, r.finalized], [none, none]);
});

test("遅延: 範囲が覆うだけで語が無い発話を、表示・確定したことにしない", () => {
  // a の1件が b の相槌をまたいでいる。b の語は認識されていない
  const event = { text: "ああ", isFinal: true, spans: [{ start: 0, end: 1 }, { start: 2, end: 3 }] };
  const r = measureLatency([back("b", 1.3, 1.7)], [{ event, atSec: 3, afterStop: false }]);
  assert.deepEqual(r, [{ firstDisplay: "missing", finalized: "missing" }]);
});

test("遅延の比較は、全エンジンで測れた発話だけで行う", () => {
  const rows = (...v: (number | "missing")[]) => v.map((x) => ({ firstDisplay: x, finalized: x }));
  // x は遅い3件目を聞き漏らしている。そのままだと 150 対 300 で、差が大きく見える
  const r = comparePairedLatency({ x: rows(100, 200, "missing"), y: rows(200, 300, 900) });
  assert.deepEqual(r.finalized, {
    x: { measured: 2, medianMs: 150, p90Ms: 200 },
    y: { measured: 2, medianMs: 250, p90Ms: 300 },
  });
});

test("集計結果に、話者名・対象語・本文を入れない", () => {
  const out = JSON.stringify(
    scoreAll([ref("山田", 0, 1, "極秘の予定")], [["極秘"]], [fin(0, 0, 1, 1, "極秘の夜廷")]),
  );
  assert.doesNotMatch(out, /山田|極秘|予定|夜廷/);
  assert.equal(JSON.parse(out).transcript.substitutions, 2);
});
