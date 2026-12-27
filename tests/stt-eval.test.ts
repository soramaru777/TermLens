import assert from "node:assert/strict";
import test from "node:test";
import { compareTranscripts, normalizeText, scoreTranscript, transcriptBody } from "../src/eval/stt.js";

test("全半角・空白・句読点・英字の大小は揃え、数値や技術用語の記号は保持", () => {
  assert.equal(normalizeText("「ＡＩ、 ﾃｽﾄです！」。"), "aiテストです");
  assert.equal(normalizeText("Ｃ＋＋、１．５、3:00、サーバー。"), "c++1.53:00サーバー");
  assert.equal(scoreTranscript("1.5", "15").deletions, 1);
});

test("日本語の文字数をコードポイントで数え、置換・削除・挿入を区別", () => {
  assert.deepEqual(scoreTranscript("𠮷田さん", "吉田さん"), {
    referenceChars: 4, recognizedChars: 4, substitutions: 1,
    deletions: 0, insertions: 0, errors: 1, cer: 0.25,
  });
  assert.equal(scoreTranscript("朝の会議", "会議").deletions, 2);
  assert.equal(scoreTranscript("会議", "会会議").insertions, 1);
  const shifted = scoreTranscript("あいうえ", "いうえお");
  assert.deepEqual([shifted.substitutions, shifted.deletions, shifted.insertions], [0, 1, 1]);
});

test("無出力は全削除、過剰出力は100%超も可、空の正解は拒否", () => {
  assert.equal(scoreTranscript("予定", "").cer, 1);
  assert.equal(scoreTranscript("予定", "").deletions, 2);
  assert.equal(scoreTranscript("あ", "あいう").cer, 2);
  assert.throws(() => scoreTranscript(" 。 ", "あ"));
});

test("Markdown のメタ情報、再接続、話者ラベルは数えず記号のエスケープを戻す", () => {
  const md = [
    "\uFEFF# 文字起こし 2026-12-01 09:00", "- 発言数: 3", "> 注記", "---", "",
    "**話者A** `00:01`", "", "C\\# と \\_ を", "", "---", "",
    "*再接続しました。以降の話者ラベルは振り直しです。*", "",
    "**話者不明** `1:01:01`", "", "読みます。", "**発言** `1:01:02`", "", "はい。",
  ].join("\r\n");
  assert.equal(transcriptBody(md), "C# と _ を\n読みます。\nはい。");
  assert.equal(transcriptBody("# 文字起こし 日時\n- 発言数: 0\n---\n"), "");
  assert.throws(() => transcriptBody("# 用語カード 日時\n---\n"));
  assert.throws(() => transcriptBody("# 文字起こし 日時\n---\n未知の形式"));
});

test("同じ正解に対し修正後−現行のポイント差を返し会話を出さない", () => {
  const result = compareTranscripts("会議開始", "会議開示", "会議開始。");
  assert.equal(result.deltaCerPoints, -25);
  assert.equal(compareTranscripts("会議開始", "会議開始", "").deltaCerPoints, 100);
  assert.equal(JSON.stringify(result).includes("会議"), false);
});
