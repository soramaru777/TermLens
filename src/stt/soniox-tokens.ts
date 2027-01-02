import type { SplitDiag, TranscriptEvent } from "./types.js";
import { visibleChars } from "./split.js";

/**
 * Soniox のトークン列から `TranscriptEvent` を組み立てる（#71）。
 * **通信もタイマーも持たない。** 時間で区切る判断は `soniox.ts` が `flush()` を呼んで行う。
 *
 * Deepgram の Results と違い、Soniox は「1発話ぶんのまとまり」を返さない。確定トークンが
 * 少しずつ届くだけなので、ここで溜めて話者の交代・文末・文字数で区切る。
 * 発話終端検出（`enable_endpoint_detection`）に任せないのは、有効にすると話者分離の
 * 精度が下がると公式に書かれているため。
 */

/** 応答の `tokens[]` の要素。使うぶんだけ。 */
export interface SonioxToken {
  text?: string;
  start_ms?: number;
  end_ms?: number;
  is_final?: boolean;
  speaker?: string;
}

export interface AssemblerOutput {
  finals: { event: TranscriptEvent; diag: SplitDiag }[];
  /** 途中表示の全文。**finals より後に送ること。** 変化が無ければ undefined、消すときは空文字 */
  interim?: string;
  /** 途中表示のトークンの時刻。時刻の付いたトークンがあるときだけ */
  interimSpans?: Spans;
}

/** 文末が来ないまま話し続けたときに区切る文字数（暫定） */
export const MAX_PENDING_CHARS = 200;

/** 本文ではない制御トークン。今の設定では届かない想定だが、届いても表示しない */
const CONTROL_TOKENS = new Set(["<end>", "<fin>"]);
/** 文末。`.` は小数や製品名（`3.5`、`Node.js`）に現れるので含めない */
const SENTENCE_END = /[。？！?!][」』）)】\]"'”’\s]*$/;
/** 後ろに文字が続くときの文末。半角の `!` `?` は名前の一部（`Yahoo!ニュース`）なら区切らない */
const SENTENCE_BREAK = /(?:[。？！][」』）)】\]"'”’\s]*|[?!][」』）)】\]"'”’]*\s+)$/;
/** 直前の発話に付く記号・空白。**開き括弧は含めない**（次の文の頭なので） */
const TRAILING_ONLY = /^[\s。、，．,.！!？?…」』）)】\]"'”’]+$/;
const PUNCTUATION_ONLY = /^[\s\p{P}]+$/u;

type Spans = NonNullable<TranscriptEvent["spans"]>;

interface Pending {
  spans: Spans;
  text: string;
  speaker: number | undefined;
  startMs?: number;
  endMs?: number;
}

/** 句読点・空白の時刻は発話の範囲を表さないので使わない */
function spanOf({ start_ms: start, end_ms: end }: SonioxToken, text: string): Spans {
  return start === undefined || end === undefined || PUNCTUATION_ONLY.test(text)
    ? []
    : [{ start: start / 1000, end: end / 1000 }];
}

export class SonioxTokenAssembler {
  private pending: Pending | null = null;
  private nonFinal = "";
  private nonFinalSpans: Spans = [];
  /** クライアントに今出ている途中表示。同じ内容を送り直さないために持つ */
  private shown = "";
  /** Soniox の話者 ID → 0 からの番号。接続ごとに作り直す */
  private speakers = new Map<string, number>();
  /** 直前に出した発話の話者。まだ出していなければ null（話者不明の undefined と区別する） */
  private last: { speaker: number | undefined } | null = null;
  /**
   * 前回の発行から受信した確定文字数。**`pending` の長さから計算しない** —
   * 溜める・出すの処理に欠落があったとき、同じ値を写すだけでは検出できない。
   */
  private receivedChars = 0;
  private receivedVisible = 0;

  /** 発話にできる確定分が残っているか（空白と記号だけなら false） */
  get hasPending(): boolean {
    return this.pending !== null && !PUNCTUATION_ONLY.test(this.pending.text);
  }

  /** まだ確定していない文字数。停止が時間切れになったときのログ用 */
  get unconfirmedChars(): number {
    return this.nonFinal.length;
  }

  /**
   * 1応答ぶんを処理する。
   *
   * **確定トークンは重複を除去しない。** 一度しか送られないと公式に書かれていて、
   * 文字列で見比べると「はい、はい」の片方を消してしまう。
   * 未確定のトークンは応答ごとに全部置き換わる。
   */
  push(tokens: SonioxToken[]): AssemblerOutput {
    const finals: AssemblerOutput["finals"] = [];
    let nonFinal = "";
    const nonFinalSpans: Spans = [];
    for (const token of tokens) {
      // 外部から来る値なので、要素が null でも落とさない（落ちるとサーバーごと止まる）
      const text = token?.text;
      if (typeof text !== "string" || text === "" || CONTROL_TOKENS.has(text)) continue;
      if (token.is_final) this.append(token, text, finals);
      else {
        nonFinal += text;
        nonFinalSpans.push(...spanOf(token, text));
      }
    }
    this.nonFinal = nonFinal;
    this.nonFinalSpans = nonFinalSpans;
    // 文末の判定はここでも行う。「？」の直後に「！」や閉じ括弧が同じ応答で届くことがあり、
    // 文末を見た瞬間に出すと、記号だけの発話が残る
    // 続きの文字が未確定で見えているなら、後ろに文字がある場合の規則で見る
    const boundary = /^\S/.test(nonFinal) ? SENTENCE_BREAK : SENTENCE_END;
    if (this.pending && this.hasPending && boundary.test(this.pending.text)) this.emit(true, finals);
    return this.output(finals);
  }

  /** 溜めている分を出す。無更新・停止・切断のときに呼ぶ */
  flush(endsUtterance: boolean): AssemblerOutput {
    const finals: AssemblerOutput["finals"] = [];
    this.emit(endsUtterance, finals);
    return this.output(finals);
  }

  private append(token: SonioxToken, text: string, finals: AssemblerOutput["finals"]): void {
    // 句読点・空白は、付いている話者にかかわらず直前の発話の一部とみなす。
    // 番号も割り当てない（記号だけの話者が1人増えてしまう）
    const trailing = TRAILING_ONLY.test(text);
    const speaker = trailing ? undefined : this.speakerNumber(token.speaker);
    if (this.pending && !trailing) {
      if (!this.hasPending) {
        // 記号だけが溜まっている。閉じる側の記号は直前の発話の続きなので、話者が変わるなら
        // 直前の話者で出す。それ以外（空白・開き括弧）は次の発話の頭に付ける
        const belongsToLast =
          this.last !== null && this.last.speaker !== speaker && TRAILING_ONLY.test(this.pending.text);
        if (belongsToLast) this.emit(SENTENCE_END.test(this.pending.text), finals);
        if (this.pending) this.pending.speaker = speaker;
      }
      else if (speaker !== this.pending.speaker) this.emit(SENTENCE_END.test(this.pending.text), finals);
      else if (SENTENCE_BREAK.test(this.pending.text)) this.emit(true, finals);
    }
    this.receivedChars += text.length;
    this.receivedVisible += visibleChars(text);
    this.pending ??= { text: "", spans: [], speaker: trailing ? this.last?.speaker : speaker };
    this.pending.text += text;
    this.pending.spans.push(...spanOf(token, text));
    this.pending.startMs ??= token.start_ms;
    this.pending.endMs = token.end_ms ?? this.pending.endMs;
    if (this.pending.text.length >= MAX_PENDING_CHARS) {
      this.emit(SENTENCE_END.test(this.pending.text), finals);
    }
  }

  /** 空白だけなら出さずに残す。語間の空白を落とさないよう、前後の空白も削らない */
  private emit(speechFinal: boolean, finals: AssemblerOutput["finals"]): void {
    if (!this.pending || this.pending.text.trim() === "") return;
    const { text, speaker, startMs, endMs, spans } = this.pending;
    this.pending = null;
    this.last = { speaker };
    finals.push({
      // `words` と `segIndex` は付けない。トークンは Deepgram の word と単位が違い、
      // 語数で調整した表示補正に流すと誤って働く。話者は Soniox が返したまま出す
      event: {
        text,
        isFinal: true,
        speaker,
        ...(speechFinal ? { speechFinal } : {}),
        ...(startMs !== undefined ? { startSec: startMs / 1000 } : {}),
        ...(endMs !== undefined ? { endSec: endMs / 1000 } : {}),
        ...(spans.length > 0 ? { spans } : {}),
      },
      diag: {
        rawChars: this.receivedChars,
        rawVisible: this.receivedVisible,
        splitChars: text.length,
        splitVisible: visibleChars(text),
        segments: 1,
        events: 1,
        fallback: false,
        headDropped: false,
      },
    });
    this.receivedChars = 0;
    this.receivedVisible = 0;
  }

  private output(finals: AssemblerOutput["finals"]): AssemblerOutput {
    // クライアントは final を受けると途中表示を消す
    if (finals.length > 0) this.shown = "";
    const text = (this.pending?.text ?? "") + this.nonFinal;
    const interim = text.trim() === "" ? "" : text;
    if (interim === this.shown) return { finals };
    this.shown = interim;
    const spans = [...(this.pending?.spans ?? []), ...this.nonFinalSpans];
    return { finals, interim, ...(interim && spans.length > 0 ? { interimSpans: spans } : {}) };
  }

  private speakerNumber(id: string | undefined): number | undefined {
    if (typeof id !== "string" || id === "") return undefined;
    let n = this.speakers.get(id);
    if (n === undefined) {
      n = this.speakers.size;
      this.speakers.set(id, n);
    }
    return n;
  }
}
