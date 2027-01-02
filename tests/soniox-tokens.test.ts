import assert from "node:assert/strict";
import test from "node:test";
import { groupUtterances } from "../public/utterances.js";
import { SplitIntegrity } from "../src/stt/integrity.js";
import {
  MAX_PENDING_CHARS,
  SonioxTokenAssembler,
  type AssemblerOutput,
  type SonioxToken,
} from "../src/stt/soniox-tokens.js";

/** Soniox のトークン列から発話を組み立てる規則（#71）。トークンはすべて合成。 */

/** 確定トークン。話者は既定で "1"、null なら付けない */
const F = (text: string, speaker: string | null = "1", ms?: [number, number]): SonioxToken => ({
  text,
  is_final: true,
  ...(speaker === null ? {} : { speaker }),
  ...(ms ? { start_ms: ms[0], end_ms: ms[1] } : {}),
});
/** 未確定トークン */
const N = (text: string, speaker = "1"): SonioxToken => ({ text, is_final: false, speaker });

const texts = (o: AssemblerOutput) => o.finals.map((f) => f.event.text);
const brief = (o: AssemblerOutput) =>
  o.finals.map(({ event: e }) => [e.text, e.speaker, e.speechFinal ?? false]);

test("未確定は応答ごとに全部置き換わり、無くなれば1回だけ消す", () => {
  const a = new SonioxTokenAssembler();
  assert.deepEqual(a.push([N("きょ"), N("う")]), { finals: [], interim: "きょう" });
  assert.deepEqual(a.push([N("今日は")]), { finals: [], interim: "今日は" });
  assert.deepEqual(a.push([N("今日は")]), { finals: [] }, "同じ表示は送り直さない");
  assert.deepEqual(a.push([]), { finals: [], interim: "" });
  assert.deepEqual(a.push([]), { finals: [] });
  assert.equal(a.hasPending, false, "未確定が本文に残っている");
});

test("確定と未確定が混ざった応答では、確定待ちと未確定をつないで途中表示にする", () => {
  const a = new SonioxTokenAssembler();
  assert.deepEqual(a.push([F("今日"), N("わ")]), { finals: [], interim: "今日わ" });
  assert.deepEqual(a.push([F("は"), N("会議")]), { finals: [], interim: "今日は会議" });
  const o = a.push([F("会議です。"), N("次")]);
  assert.deepEqual(brief(o), [["今日は会議です。", 0, true]], "複数の応答にまたがる確定をつなぐ");
  assert.equal(o.interim, "次", "final の後に残りの途中表示が要る");
});

test("final を出したのに表示が前と同じ文字でも、途中表示を送り直す", () => {
  const a = new SonioxTokenAssembler();
  a.push([N("はい")]);
  // クライアントは final で途中表示を消すので、同じ文字でも省略してはいけない
  const o = a.push([F("はい。"), N("はい")]);
  assert.deepEqual(texts(o), ["はい。"]);
  assert.equal(o.interim, "はい");
});

test("同じ文字の確定トークンが続いても消さない", () => {
  const a = new SonioxTokenAssembler();
  a.push([F("はい"), F("、")]);
  a.push([F("はい")]);
  a.push([F("はい")]);
  assert.deepEqual(texts(a.flush(true)), ["はい、はいはい"]);
});

test("話者が変わったら区切る。発話の終わりとはしない", () => {
  const a = new SonioxTokenAssembler();
  const o = a.push([F("それで"), F("うん", "2"), F("続きが")]);
  assert.deepEqual(brief(o), [
    ["それで", 0, false],
    ["うん", 1, false],
  ]);
  assert.equal(o.interim, "続きが");
});

test("話者の番号は初めて現れた順で、数値とみなさない", () => {
  const a = new SonioxTokenAssembler();
  const o = a.push([F("あ。", "7"), F("い。", "S2"), F("う。", "7"), F("え。", "")]);
  assert.deepEqual(
    o.finals.map((f) => f.event.speaker),
    [0, 1, 0, undefined],
  );
  assert.equal(new SonioxTokenAssembler().push([F("い。", "S2")]).finals[0].event.speaker, 0);
});

test("話者不明は独立した発話にし、隣の話者に吸収しない", () => {
  const a = new SonioxTokenAssembler();
  a.push([F("それで"), F("えっと", null), F("続き")]);
  const o = a.push([F("です。")]);
  assert.deepEqual(brief(o), [["続きです。", 0, true]]);
  const b = new SonioxTokenAssembler();
  assert.deepEqual(brief(b.push([F("それで"), F("えっと", null), F("続き。")])), [
    ["それで", 0, false],
    ["えっと", undefined, false],
    ["続き。", 0, true],
  ]);
});

test("話者の付かない句読点・空白は直前に付ける", () => {
  const a = new SonioxTokenAssembler();
  assert.deepEqual(brief(a.push([F("はい"), F("。", null), F(" ", null), F("次。", "2")])), [
    ["はい。 ", 0, true],
    ["次。", 1, true],
  ]);
});

test("直前が無い記号・空白は、単独の発話にせず次の頭に付ける", () => {
  const a = new SonioxTokenAssembler();
  assert.deepEqual(a.push([F(" ", "2")]), { finals: [] });
  assert.deepEqual(brief(a.push([F("はい。")])), [[" はい。", 0, true]]);
  assert.deepEqual(brief(a.push([F("「", null), F("次", "2"), F("」。", null)])), [
    ["「次」。", 1, true],
  ]);
});

test("文末の句読点で区切り、続く記号は同じ発話に含める", () => {
  const a = new SonioxTokenAssembler();
  assert.deepEqual(brief(a.push([F("本当"), F("？"), F("！"), F("」"), F("「"), F("はい。")])), [
    ["本当？！」", 0, true],
    ["「はい。", 0, true],
  ]);
});

test("半角の ! ? は、すぐ文字が続くなら区切らない", () => {
  const a = new SonioxTokenAssembler();
  assert.deepEqual(texts(a.push([F("Yahoo"), F("!"), F("ニュースは"), F("OK"), F("?"), F(" "), F("Yes")])), [
    "Yahoo!ニュースはOK? ",
  ]);
  assert.deepEqual(brief(a.push([F("!")])), [["Yes!", 0, true]], "応答の最後なら区切る");
});

test("半角の ! の続きが未確定で見えているなら、次の応答を待つ", () => {
  const a = new SonioxTokenAssembler();
  assert.deepEqual(a.push([F("Yahoo"), F("!"), N("ニュース")]).finals, []);
  assert.deepEqual(texts(a.push([F("ニュースを見た。")])), ["Yahoo!ニュースを見た。"]);
  assert.deepEqual(texts(a.push([F("本当？"), N("はい")])), ["本当？"], "全角は待たない");
});

test("別の話者が付いた句読点でも直前に付け、話者の番号を使わない", () => {
  const a = new SonioxTokenAssembler();
  assert.deepEqual(brief(a.push([F("はい"), F("。", "9"), F("次。", "2")])), [
    ["はい。", 0, true],
    ["次。", 1, true],
  ]);
});

test("文を出した後に遅れて届いた記号だけで、発話を作らない", () => {
  const a = new SonioxTokenAssembler();
  a.push([F("本当？")]);
  assert.deepEqual(a.push([F("」", null)]).finals, []);
  assert.deepEqual(a.push([F("。")]).finals, []);
  assert.equal(a.hasPending, false, "時間による区切りで記号だけが出る");
  // 次が別の話者なら、その人の発話に混ぜず、直前の話者のものとして出す
  assert.deepEqual(brief(a.push([F("次。", "2")])), [
    ["」。", 0, true],
    ["次。", 1, true],
  ]);
  // 続きが無いまま終わったら、失わないよう直前の話者で出す
  a.push([F("！", null)]);
  assert.deepEqual(brief(a.flush(true)), [["！", 1, true]]);
});

test("小数や製品名の . では区切らない", () => {
  const a = new SonioxTokenAssembler();
  assert.deepEqual(texts(a.push([F("3"), F("."), F("5"), F("と"), F("Node"), F("."), F("js")])), []);
  assert.deepEqual(texts(a.flush(true)), ["3.5とNode.js"]);
});

test("文末が来なければ文字数で区切る。発話の終わりとはしない", () => {
  const a = new SonioxTokenAssembler();
  const half = "あ".repeat(MAX_PENDING_CHARS / 2);
  assert.deepEqual(texts(a.push([F(half)])), []);
  const o = a.push([F(half), F("い")]);
  assert.deepEqual(brief(o), [[half + half, 0, false]]);
  assert.equal(o.interim, "い");
});

test("空白だけでは発話を出さず、語間の空白は残す", () => {
  const a = new SonioxTokenAssembler();
  a.push([F(" ")]);
  assert.equal(a.hasPending, false);
  assert.deepEqual(a.flush(true).finals, []);
  a.push([F("Visual"), F(" "), F("Studio")]);
  assert.deepEqual(texts(a.flush(true)), [" Visual Studio"]);
});

test("制御トークンと壊れたトークンは表示しない", () => {
  const a = new SonioxTokenAssembler();
  const o = a.push([F("はい。"), F("<end>", null), F("<fin>"), N("<end>"), {}, F("")]);
  assert.deepEqual(o, { finals: o.finals });
  assert.deepEqual(texts(o), ["はい。"]);
});

test("時刻はミリ秒から秒に直し、無ければ付けない", () => {
  const a = new SonioxTokenAssembler();
  const [x] = a.push([F("今日", "1", [1200, 1500]), F("は。", "1", [1500, 1840])]).finals;
  assert.deepEqual([x.event.startSec, x.event.endSec], [1.2, 1.84]);
  const [y] = a.push([F("次。")]).finals;
  assert.equal("startSec" in y.event || "endSec" in y.event, false);
});

test("文字のあるトークンの時刻を、final と途中表示に付ける", () => {
  const a = new SonioxTokenAssembler();
  const late = { ...N("会議"), start_ms: 1500, end_ms: 1900 };
  assert.deepEqual(a.push([F("今日", "1", [1200, 1500]), late]).interimSpans, [
    { start: 1.2, end: 1.5 },
    { start: 1.5, end: 1.9 },
  ]);
  // 未確定が取り消されたら、その時刻も残さない
  assert.deepEqual(a.push([]).interimSpans, [{ start: 1.2, end: 1.5 }]);
  // 句読点の時刻は発話の範囲に入れない
  const o = a.push([F("。", "1", [1500, 2600]), late]);
  assert.deepEqual(o.finals[0].event.spans, [{ start: 1.2, end: 1.5 }]);
  assert.deepEqual(o.interimSpans, [{ start: 1.5, end: 1.9 }]);
});

test("words と segIndex は付けない（語数前提の補正に流さない）", () => {
  const [f] = new SonioxTokenAssembler().push([F("はい。")]).finals;
  assert.equal("words" in f.event || "segIndex" in f.event, false);
});

/** **重複・欠落が無いこと。** 切れ目をどこに置いても、出した本文の連結は確定分と一致する。 */
test("確定トークンの連結と、出した final の連結が必ず一致する", () => {
  const vocabulary = ["はい", "、", "。", " ", "？", "「", "」", "Node", ".", "js", "長い".repeat(40)];
  const speakers = ["1", "2", null];
  // 再現できるよう、乱数は固定の種から作る
  let seed = 71;
  const pick = <T>(xs: T[]): T => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return xs[Math.floor((seed / 2147483648) * xs.length)];
  };
  for (let round = 0; round < 300; round++) {
    const a = new SonioxTokenAssembler();
    const integrity = new SplitIntegrity();
    let sent = "";
    let got = "";
    const take = (o: AssemblerOutput) => {
      for (const f of o.finals) {
        got += f.event.text;
        integrity.add(f.diag);
      }
    };
    for (let i = 0; i < 12; i++) {
      const batch = Array.from({ length: pick([0, 1, 2, 5]) }, () => F(pick(vocabulary), pick(speakers)));
      sent += batch.map((t) => t.text).join("");
      take(a.push([...batch, N("未確定")]));
      if (pick([true, false, false])) take(a.flush(true));
    }
    take(a.flush(true));
    // 最後に空白だけが残った場合は出さない。それ以外は1文字も増減しない
    assert.equal(got.trimEnd(), sent.trimEnd(), `round ${round}`);
    const s = integrity.snapshot();
    assert.equal(s.rawVisible, s.splitVisible, "①と②が合わない");
  }
});

test("短い相槌と話者不明は、画面の補正でも隣の話者に寄らない", () => {
  const a = new SonioxTokenAssembler();
  const o = a.push([F("それで予算の話ですが"), F("はい", "2"), F("来月までに"), F("えっ", null), F("決めます。")]);
  const lines = o.finals.map(({ event }, i) => ({
    text: event.text,
    speaker: event.speaker ?? null,
    t: 1000 + i,
    seq: i + 1,
    w: undefined,
  }));
  const groups = groupUtterances(lines, { expectedSpeakers: "2" }) as unknown as Array<{
    speaker: number | null;
  }>;
  assert.deepEqual(
    groups.map((g) => g.speaker),
    [0, 1, 0, null, 0],
  );
});
