// 音声認識エンジンの選択と表示名(#71)。
//
// **依存ゼロ・副作用ゼロで置く**(`capture-mode.js` と同じ理由)。`app.js` は Node の
// テストから import できないので、「無い選択肢を送らない」「壊れた保存値を診断に出さない」
// という判断はここに置いて決定的テストで固定する。

/**
 * 既知のエンジンの表示名。**復元データの検証にも使う** — 保存データは信頼境界の外なので、
 * 名前は保存値ではなくここから引く。
 */
const LABELS = {
  mock: "モック",
  deepgram: "Deepgram",
  soniox: "Soniox",
};

/** モデル名として表示してよい形。Markdown の表や見出しを壊す文字を通さない */
const MODEL_RE = /^[\w.:/-]{1,100}$/;

/**
 * エンジン情報を `{ id, label, model }` に整える。既知の `id` でなければ null。
 * サーバーの `ready.stt` と、`localStorage` から復元した値の両方がここを通る。
 * `model` は読めなければ null(「取れていない」を空文字で偽らない)。
 */
export function normalizeSttEngine(value) {
  const id = value?.id;
  if (typeof id !== "string" || !Object.hasOwn(LABELS, id)) return null;
  const model = typeof value.model === "string" && MODEL_RE.test(value.model) ? value.model : null;
  return { id, label: LABELS[id], model };
}

/** `/api/info` の応答から選択肢を取り出す。1つも無ければ空配列(＝開始できない) */
export function sttProviderOptions(info) {
  if (!Array.isArray(info?.sttProviders)) return [];
  return info.sttProviders.map(normalizeSttEngine).filter((p) => p !== null);
}

/**
 * 保存された選択を、サーバーが今出している選択肢に合わせる。無ければサーバーの既定。
 * 選択肢が空なら null。
 */
export function resolveSttProvider(saved, info) {
  const options = sttProviderOptions(info);
  return (
    options.find((p) => p.id === saved) ??
    options.find((p) => p.id === info.sttProvider) ??
    options[0] ??
    null
  );
}

/**
 * サーバーが実際に使っているエンジンが、この会議で選んだものか。
 *
 * **分からないとき(`ready.stt` が無い・読めない)も false。** サーバーが選択を知らない
 * 古い版に戻ると、選択を無視して既定のエンジンで始まる。確かめられないまま音声を送ると、
 * 選んでいない会社へ会議の音声が渡りうる。
 */
export function isSelectedEngine(engine, selectedId) {
  return engine !== null && engine.id === selectedId;
}

/** 設定画面の説明文。**会議の音声がどこへ送られるか**を開始前に読めるようにする */
export function sttProviderHint(provider) {
  if (!provider) return "";
  if (provider.id === "mock") {
    return "動作確認用です。マイクは使わず、用意された会議を再生します。";
  }
  return `会議の音声と用語集を ${provider.label} に送信します。`;
}
