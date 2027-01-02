/**
 * 1つの final を分割したときに、その場で分かる計測値（#52）。`split.ts` が返す。
 *
 * **並走する計測関数を作らずに戻り値へ足したのが要点。** `split.ts` の冒頭にあるとおり
 * 同じ規則を2か所に書くと片方だけ直したときに静かに食い違う。`measureFinalSplit()` の
 * ような関数を別に置くと、切り出しの規則が2実装になり「計測器のほうが古い」状態を作れる。
 *
 * **型をここに置くのは、`split.ts` の import を `./types.js` の型だけに保つため。**
 * `split.ts` 側で定義すると types が split を import し返し、`split.ts` 冒頭の規律
 * （types が下位レイヤ）が崩れる。
 *
 * 会話本文は1文字も持たない。件数・文字数・boolean だけ。
 */
export interface SplitDiag {
  /** 分割前の transcript */
  rawChars: number;
  rawVisible: number;
  /** 分割後に発行したイベントの合計 */
  splitChars: number;
  splitVisible: number;
  /** `splitBySpeaker()` が返したセグメント数（1以下なら素通し、0 は words なし） */
  segments: number;
  /** 発行したイベント数。`segments` より少なければ空で捨てられている */
  events: number;
  /** `sliceFromTranscript()` が undefined を返し連結へ落ちた */
  fallback: boolean;
  /** 先頭セグメントが空で捨てられた（＝発話の頭が丸ごと消えた） */
  headDropped: boolean;
}

/** 単語単位の認識結果。話者分割・誤認識補正の材料として使う。 */
export interface TranscriptWord {
  /** 認識された素の表記 */
  word: string;
  /** smart_format による句読点つき表記。無効時は来ないので optional */
  punctuatedWord?: string;
  /** 発話開始・終了（秒。ストリーム先頭からの相対） */
  start: number;
  end: number;
  /** 0.0〜1.0。低いほど誤認識の疑いが強い */
  confidence: number;
  /** diarization 有効時の話者番号 */
  speaker?: number;
}

export interface TranscriptEvent {
  text: string;
  isFinal: boolean;
  /** 話者番号(diarization有効時。不明なら undefined) */
  speaker?: number;
  /**
   * 単語単位の情報。アダプタが提供しない場合は undefined。
   *
   * **optional は意図的**。必須にすると `SttAdapter` を実装している既存コードが
   * 即座に型エラーになる。words を出せないアダプタを将来足せる余地も残す。
   *
   * サーバー内部で使うためのもので、`ServerMessage.transcript` には載せない
   * （WS ペイロードが見積もりで約13倍になり、クライアントの localStorage 復元が劣化するため。
   * 詳細は docs/wiki/termlens-stt-pipeline.md）。
   */
  words?: TranscriptWord[];
  /**
   * 1つの Results を話者で分割したときの通し番号（0 起点）。
   *
   * **分割の事実だけを載せ、採番はしない。** `buildFinalEvents()` は純関数なので
   * グローバルカウンタを持たせるとテストの決定性が壊れる。`src/session.ts` が
   * `segIndex === 0`（または undefined）を「新しい Results の先頭」と読んでカウンタを進め、
   * その値を `ServerMessage.finalSeq` としてクライアントへ送る。
   * クライアントはそれを使って話者ラベルの揺れを再結合する（#36）。
   *
   * 分割されなかった final も `segIndex: 0` を通るので、必ず1つ採番される。
   * interim には付かない（分割しないため）。
   *
   * **分割数は載せない。** 採番に要るのは「先頭かどうか」だけで、件数を持たせても
   * 読み手がいない。`words` / `speechFinal` と同じくサーバー内部用で、
   * `ServerMessage.transcript` には `segIndex` 自体を載せない（載せるのは採番結果の
   * `finalSeq` だけ）。
   */
  segIndex?: number;
  /**
   * Deepgram の `speech_final`。無音検出（`endpointing`）による発話終端。
   *
   * interim では立たない。1つの Results を話者で複数に分割した場合、
   * **立つのは最後のセグメントだけ**（発話終端は「その Results の終わり」であって
   * 「各セグメントの終わり」ではないため）。
   *
   * `words` と同じくサーバー内部で使うもので、`ServerMessage.transcript` には載せない。
   */
  speechFinal?: boolean;
  /**
   * 発話の開始・終了(秒。ストリーム先頭からの相対、#71)。`words` を出さないアダプタが
   * 時刻だけを伝えるためのもの。サーバー内部用で、クライアントには送らない。
   */
  startSec?: number;
  endSec?: number;
  /** 文字のあるトークンごとの時刻（秒）。比較評価（`src/eval/stt-live/`）だけが使う */
  spans?: { start: number; end: number }[];
}

/**
 * STT 側のモデル情報(#46)。話者分離の診断で「どの diarizer がどのモデルで動いていたか」を
 * 記録するために使う。
 *
 * **アダプタが取れた項目だけを持つ optional の集合**にしてある。Deepgram は
 * `diarize_info` を diarizer が動いたときだけ返し、metadata 自体が来ないメッセージもある。
 * 必須にすると「取れなかった」を表すためのダミー値が要る。
 *
 * **セッションを一意に指す値(`request_id` など)はここに入れない。** 診断ファイルは
 * 実機比較の結果として共有されうるため、`src/protocol.ts` の `stt_info` と同じく
 * 採用リストの発想で必要なものだけを通す。
 */
export interface SttInfo {
  model?: { name?: string; version?: string; arch?: string };
  /** diarizer が動いたときだけ入る */
  diarizer?: { arch?: string; modelUuid?: string };
}

export interface SttAdapter {
  start(opts: { keywords: string[] }): Promise<void>;
  /** 16kHz mono PCM16 LE の音声チャンク */
  sendAudio(chunk: Buffer): void;
  stop(): Promise<void>;
  /**
   * 停止したとき、残りの処理が終わった知らせを受け取れたか。時間切れ・切断なら false。
   * 会議の動作には影響しない。比較評価（`src/eval/stt-live/`）が欠けた結果を見分けるために使う。
   */
  readonly endedCleanly?: boolean;
  onTranscript(cb: (e: TranscriptEvent) => void): void;
  /**
   * 発話終端の補助シグナル（Deepgram の `UtteranceEnd`）。
   *
   * **テキストを持たない**ため `onTranscript` とは別経路にしてある。
   * `TranscriptEvent` で表そうとすると `text: ""` を流すことになり、
   * 「空の final は送らない」という既存の不変条件と衝突する。
   * （途中表示だけは、消すために空を1回送ることがある。Soniox が使う）
   *
   * 相当する仕組みを持たないアダプタは空実装でよい（mock がそうしている）。
   */
  onUtteranceEnd(cb: () => void): void;
  /**
   * STT のモデル情報が分かった/変わったときに呼ばれる(#46)。
   *
   * **毎メッセージではなく変化時だけ**呼ぶ契約。Deepgram は Results ごとに同じ
   * metadata を返すので、素通しするとクライアントへ同じ内容を数百回送ることになる。
   *
   * 相当する情報を持たないアダプタは空実装でよい(mock がそうしている)。
   */
  onSttInfo(cb: (info: SttInfo) => void): void;
  /**
   * final を1つ組み立てるたびに、その場で分かるテキスト完全性の計測を渡す(#52)。
   *
   * **`onTranscript` とは別経路にしてある。** 計測は「1つの Results 全体」に対する量で、
   * 分割後のイベント1件ずつに割り当てられる値ではない。`TranscriptEvent` に載せると
   * 分割された final で同じ計測が件数ぶん重複し、受け側が「先頭の1件だけ数える」という
   * 暗黙の規律を持つことになる。
   *
   * **transcript が空の Results では呼ばない。** テキストが無い以上テキスト完全性に
   * 言うことは無く、呼ぶと `finals` が無音の Results を数える器になる。
   *
   * 相当する情報を持たないアダプタは空実装でよい(mock がそうしている)。
   */
  onSplitDiag(cb: (diag: SplitDiag) => void): void;
  onError(cb: (err: Error) => void): void;
  onClose(cb: () => void): void;
}
