import WebSocket, { type RawData } from "ws";
import type { SplitDiag, SttAdapter, SttInfo, TranscriptEvent } from "./types.js";
import { SttError, toSonioxError, toSonioxResponseError } from "./errors.js";
import {
  SonioxTokenAssembler,
  type AssemblerOutput,
  type SonioxToken,
} from "./soniox-tokens.js";

const ENDPOINT = "wss://stt-rt.soniox.com/transcribe-websocket";

/** 待ち時間（ミリ秒）。根拠のあるもの以外は暫定値で、実接続で測ってから見直す。 */
export const TIMINGS = {
  /** 接続してから最初の応答まで */
  start: 10_000,
  /** 無通信 20 秒で切断される。公式の推奨はその 1/4 ごと */
  ping: 5_000,
  /** 何も届かないまま過ぎたら切断とみなす */
  silence: 15_000,
  /** 確定が増えないまま過ぎたら、溜めている分を1発話として出す */
  settle: 1_500,
  /** 停止時に残りの結果を待つ上限。Deepgram と同じ */
  stop: 3_000,
};

/** 用語集の合計文字数の上限（暫定）。公式の上限は context 全体で 8,000 トークン */
const MAX_TERMS_CHARS = 4_000;

/**
 * 用語集を `context.terms` に整える。上限を超えた分は後ろから省く。
 * 超えたまま送ると 400 になり、会議そのものが始まらない。
 */
export function toSonioxTerms(keywords: string[]): { terms: string[]; dropped: number } {
  const unique = [...new Set(keywords.map((k) => k.trim()).filter(Boolean))];
  let chars = 0;
  const end = unique.findIndex((t) => (chars += t.length) > MAX_TERMS_CHARS);
  const terms = end < 0 ? unique : unique.slice(0, end);
  return { terms, dropped: unique.length - terms.length };
}

interface SonioxMessage {
  type?: string;
  tokens?: SonioxToken[];
  finished?: boolean;
  error_code?: number | null;
}

/**
 * Soniox のリアルタイム STT アダプタ（#71）。16kHz mono PCM16 を WebSocket に流す。
 *
 * 設定は引数で受け取り、`config.ts` を import しない（テストがキー無しで動くように）。
 */
export class SonioxSttAdapter implements SttAdapter {
  private ws: WebSocket | null = null;
  private readonly assembler = new SonioxTokenAssembler();
  private readonly timings: typeof TIMINGS;
  private state: "connecting" | "ready" | "stopping" | "ended" = "connecting";
  private settleStart: { resolve: () => void; reject: (err: Error) => void } | null = null;
  /** 停止時に「もう結果は来ない」を知らせる */
  private drained: (() => void) | null = null;
  private stopPromise: Promise<void> | null = null;
  endedCleanly = false;
  private startTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private settleTimer: NodeJS.Timeout | null = null;
  private lastMessageAt = 0;
  private pingId = 0;

  private transcriptCb: ((e: TranscriptEvent) => void) | null = null;
  private splitDiagCb: ((diag: SplitDiag) => void) | null = null;
  private errorCb: ((err: Error) => void) | null = null;
  private closeCb: (() => void) | null = null;

  constructor(
    private readonly opts: {
      apiKey: string;
      model: string;
      url?: string;
      timings?: Partial<typeof TIMINGS>;
    },
  ) {
    this.timings = { ...TIMINGS, ...opts.timings };
  }

  start({ keywords }: { keywords: string[] }): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.settleStart = { resolve, reject };
      // キーは接続時のヘッダーで送る。設定メッセージの `api_key` は 2027-01-15 に廃止される
      let ws: WebSocket;
      try {
        ws = new WebSocket(this.opts.url ?? ENDPOINT, {
          headers: { Authorization: `Bearer ${this.opts.apiKey}` },
        });
      } catch {
        // 改行などヘッダーに使えない文字がキーにある。繋ぎ直しても直らない
        this.fail(
          new SttError("Soniox の API キーの形式が正しくありません。サーバーの設定を確認してください。", true, "invalid_key"),
        );
        return;
      }
      this.ws = ws;
      this.startTimer = setTimeout(
        () => this.fail(new SttError("Soniox から応答がありませんでした。", false, "start_timeout")),
        this.timings.start,
      );
      ws.on("open", () => {
        if (this.state !== "connecting") return;
        ws.send(JSON.stringify(this.startMessage(keywords)));
        // **open だけでは開始成功にしない。** 認証エラーは接続が開いた後に届く。
        // ping への応答か認識結果が来て、初めて使えると分かる
        this.sendPing();
      });
      ws.on("message", (data, isBinary) => {
        if (!isBinary) this.onMessage(data);
      });
      ws.on("error", (err) => this.fail(toSonioxError(err)));
      ws.on("close", () => this.onSocketClose());
    });
  }

  private startMessage(keywords: string[]): Record<string, unknown> {
    const { terms, dropped } = toSonioxTerms(keywords);
    if (dropped > 0) console.warn("[soniox] glossary truncated:", { dropped });
    return {
      model: this.opts.model,
      audio_format: "pcm_s16le",
      sample_rate: 16_000,
      num_channels: 1,
      language_hints: ["ja"],
      enable_speaker_diarization: true,
      // 有効にすると話者分離の精度が下がると公式に書かれている
      enable_endpoint_detection: false,
      ...(terms.length > 0 ? { context: { terms } } : {}),
    };
  }

  private onMessage(data: RawData): void {
    if (this.state === "ended") return;
    let msg: SonioxMessage | null;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return; // JSON 以外のフレームは無視
    }
    if (msg === null || typeof msg !== "object") return;
    this.lastMessageAt = Date.now();
    if (msg.error_code != null) {
      this.fail(toSonioxResponseError(msg.error_code));
      return;
    }
    if (msg.type !== "pong" && !Array.isArray(msg.tokens)) return;
    if (this.state === "connecting") this.onReady();
    if (Array.isArray(msg.tokens)) this.onTokens(msg.tokens);
    if (msg.finished === true) this.onFinished();
  }

  private onReady(): void {
    this.state = "ready";
    if (this.startTimer) clearTimeout(this.startTimer);
    this.pingTimer = setInterval(() => {
      if (Date.now() - this.lastMessageAt >= this.timings.silence) {
        this.fail(new SttError("Soniox からの応答が途絶えました。", false, "silence"));
      } else {
        this.sendPing();
      }
    }, this.timings.ping);
    this.settleStart?.resolve();
    this.settleStart = null;
  }

  private onTokens(tokens: SonioxToken[]): void {
    this.deliver(this.assembler.push(tokens));
    if (!this.assembler.hasPending) {
      this.clearSettleTimer();
    } else if (tokens.some((t) => t?.is_final)) {
      // 未確定だけの更新では延ばさない。延ばすと、話し続けている間は確定分が出ない
      this.clearSettleTimer();
      this.settleTimer = setTimeout(() => this.deliver(this.assembler.flush(true)), this.timings.settle);
    }
  }

  /** **final を先に送る。** クライアントは final で途中表示を消すので、逆だと残りが消える */
  private deliver({ finals, interim, interimSpans }: AssemblerOutput): void {
    for (const { event, diag } of finals) {
      this.transcriptCb?.(event);
      this.splitDiagCb?.(diag);
    }
    if (interim !== undefined) {
      const spans = interimSpans ? { spans: interimSpans } : {};
      this.transcriptCb?.({ text: interim, isFinal: false, ...spans });
    }
  }

  private sendPing(): void {
    // WebSocket 標準の ping では無通信タイムアウトが延びない
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "ping", id: ++this.pingId }));
    }
  }

  sendAudio(chunk: Buffer): void {
    // 空のフレームは送らない。終了の合図（空のテキスト）と紛らわしい
    if (chunk.length > 0 && this.state === "ready" && this.ws?.readyState === WebSocket.OPEN) this.ws.send(chunk);
  }

  private onFinished(): void {
    if (this.drained) {
      this.endedCleanly = true;
      this.drained();
    }
    // 頼んでいないのに終わった。以降の音声は認識されないので切断として扱う
    else this.onSocketClose();
  }

  private onSocketClose(): void {
    if (this.state === "connecting") {
      this.fail(new SttError("Soniox に接続できませんでした。", false, "closed"));
    } else if (this.state === "stopping") {
      this.drained?.();
    } else if (this.state === "ready") {
      this.end(false);
      this.closeCb?.();
    }
  }

  private fail(err: SttError): void {
    if (this.state === "ended") return;
    if (this.state === "stopping") {
      // 停止は正常に終わらせる。届いた分は stop() が出す
      this.drained?.();
      return;
    }
    const start = this.settleStart;
    this.end(false);
    if (start) start.reject(err);
    else this.errorCb?.(err);
  }

  /**
   * 終わらせる。溜めている確定分を**先に**出すので、error / close の通知より前に呼ぶこと。
   * 以降のイベントはすべて無視する。
   *
   * `endsUtterance` は停止のときだけ true。切断・エラーで発話を閉じると、結果を受け取る
   * 相手がいないまま有料の用語抽出が走りやすい（話者の交代で前の発話が閉じ、走ることは残る）。
   * 本文の表示には影響しない。
   */
  private end(endsUtterance: boolean): void {
    if (this.state === "ended") return;
    this.deliver(this.assembler.flush(endsUtterance));
    this.state = "ended";
    this.settleStart = null;
    if (this.startTimer) clearTimeout(this.startTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.clearSettleTimer();
    this.ws?.terminate();
  }

  private clearSettleTimer(): void {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = null;
  }

  stop(): Promise<void> {
    this.stopPromise ??= this.drainAndClose();
    return this.stopPromise;
  }

  private async drainAndClose(): Promise<void> {
    if (this.state === "connecting") {
      this.fail(new SttError("停止しました。", false, "stopped"));
      return;
    }
    if (this.state !== "ready") return;
    this.state = "stopping";
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        // 確定しなかった文字は本文にしない。会話の内容は書かず、件数だけを残す
        console.warn("[soniox] stop timed out:", { unconfirmedChars: this.assembler.unconfirmedChars });
        resolve();
      }, this.timings.stop);
      this.drained = () => {
        clearTimeout(timeout);
        resolve();
      };
      // 終了の合図は空の**テキスト**フレーム。空のバイナリは「空の音声」で、終了にならない
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.send("");
      else this.drained();
    });
    this.end(true);
  }

  onTranscript(cb: (e: TranscriptEvent) => void): void {
    this.transcriptCb = cb;
  }
  /** 終端は `speechFinal` で伝えるので、別の合図は無い */
  onUtteranceEnd(_cb: () => void): void {
    // 何もしない
  }
  /** Soniox は応答にモデル情報を載せない。使ったモデルは `ready.stt` の設定値で分かる */
  onSttInfo(_cb: (info: SttInfo) => void): void {
    // 何もしない
  }
  onSplitDiag(cb: (diag: SplitDiag) => void): void {
    this.splitDiagCb = cb;
  }
  onError(cb: (err: Error) => void): void {
    this.errorCb = cb;
  }
  onClose(cb: () => void): void {
    this.closeCb = cb;
  }
}
