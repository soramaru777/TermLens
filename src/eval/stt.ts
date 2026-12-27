// TermLens の ZIP から展開した「文字起こし.md」用。一般の Markdown は対象外。
const label = /^\*\*(?:話者[A-Z]|話者不明|発言)\*\* \x60(?:\d+:)?\d{2}:\d{2}\x60$/;
const reconnect = "*再接続しました。以降の話者ラベルは振り直しです。*";

export function transcriptBody(markdown: string): string {
  const lines = markdown.replace(/^\uFEFF/, "").split(/\r?\n/);
  const divider = lines.indexOf("---");
  if (!lines[0].startsWith("# 文字起こし ") || divider < 0) {
    throw new Error("TermLens の文字起こし Markdown を指定してください");
  }
  const body: string[] = [];
  let inSpeech = false;
  for (const line of lines.slice(divider + 1)) {
    if (!line.trim()) continue;
    if (label.test(line)) {
      inSpeech = true;
    } else if (line === "---" || line === reconnect) {
      inSpeech = false;
    } else if (!inSpeech) {
      throw new Error("文字起こしの形式を確認してください");
    } else {
      // public/terms-markdown.js の escMd が付けたエスケープだけを戻す。
      body.push(line.replace(/\\([\\\x60*_[\]<>#])/g, "$1"));
    }
  }
  if (!body.length && !lines.includes("- 発言数: 0")) {
    throw new Error("文字起こしの本文がありません");
  }
  return body.join("\n");
}

export function normalizeText(text: string): string {
  // 句読点の表記揺れを除く。数値の小数点や時刻、C++、長音は残す。
  return text.normalize("NFKC").toLowerCase()
    .replace(/\s+/gu, "")
    .replace(/(?<!\p{N})[.,]|[.,](?!\p{N})|[、。!?「」『』]/gu, "");
}

// 1 行分だけ保持する Levenshtein 距離。最小コストが同じなら対角、削除、挿入の順。
// 置換数も同じ経路で持ち回り、残り 2 種は長さの差と総コストから求める。
export function scoreTranscript(reference: string, hypothesis: string) {
  const a = Array.from(normalizeText(reference));
  const b = Array.from(normalizeText(hypothesis));
  if (!a.length) throw new Error("正解文が空です");
  const cost = new Uint32Array(b.length + 1);
  const substitutions = new Uint32Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) cost[j] = j;
  for (let i = 1; i <= a.length; i++) {
    let diagonal = cost[0];
    let diagonalSubs = 0;
    cost[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = cost[j];
      const aboveSubs = substitutions[j];
      const diff = a[i - 1] === b[j - 1] ? 0 : 1;
      const best = Math.min(diagonal + diff, above + 1, cost[j - 1] + 1);
      substitutions[j] = best === diagonal + diff ? diagonalSubs + diff
        : best === above + 1 ? aboveSubs : substitutions[j - 1];
      cost[j] = best;
      diagonal = above;
      diagonalSubs = aboveSubs;
    }
  }
  const errors = cost[b.length];
  const replaced = substitutions[b.length];
  const deleted = (errors - replaced + a.length - b.length) / 2;
  return {
    referenceChars: a.length, recognizedChars: b.length,
    substitutions: replaced, deletions: deleted, insertions: errors - replaced - deleted,
    errors, cer: errors / a.length,
  };
}

export function compareTranscripts(reference: string, before: string, after: string) {
  const baseline = scoreTranscript(reference, before);
  const candidate = scoreTranscript(reference, after);
  return {
    baseline, candidate,
    // 差はパーセントポイント。負なら改善。丸める前の誤り数から計算する。
    deltaCerPoints: (candidate.errors - baseline.errors) * 100 / baseline.referenceChars,
  };
}
