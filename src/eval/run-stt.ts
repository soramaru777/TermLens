import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { compareTranscripts, scoreTranscript, transcriptBody } from "./stt.js";

function readText(path: string) {
  const extension = extname(path).toLowerCase();
  if (extension !== ".txt" && extension !== ".md") throw new Error();
  const input = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
  return extension === ".md" ? transcriptBody(input) : input;
}

const files = process.argv.slice(2);
if (files.length !== 2 && files.length !== 3) {
  console.error("npm run eval:stt -- 正解.txt 現行.md [修正後.md]");
  process.exitCode = 1;
} else {
  try {
    const [reference, before, after] = files.map(readText);
    const result = after === undefined
      ? scoreTranscript(reference, before)
      : compareTranscripts(reference, before, after);
    console.log(JSON.stringify(result, null, 2));
  } catch {
    // ファイル名や会話内容をエラー出力にも含めない。
    console.error("入力を確認してください。UTF-8 の .txt または TermLens の文字起こし .md が必要です。正解文は空にできません。");
    process.exitCode = 1;
  }
}
