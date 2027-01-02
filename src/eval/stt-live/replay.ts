import { SttError, toSttError } from "../../stt/errors.js";
import type { SttAdapter, SttInfo } from "../../stt/types.js";
import { SAMPLE_RATE } from "./manifest.js";
import type { Arrival } from "./metrics.js";

/** アプリと同じ 250ms（16kHz・16bit で 8,000 バイト）。`public/audio-processor.js` と揃える */
export const CHUNK_MS = 250;
export const CHUNK_BYTES = 8_000;

/**
 * 最後の発話が自然に確定するのを待つための無音（暫定）。無いと最後の発話は停止操作で確定し、
 * 確定の遅いエンジンほど遅い値が集計から抜けて、速く見える。
 */
export const TAIL_SILENCE_SEC = 5;

/** 接続の応答を待つ上限。Deepgram のアダプタには上限が無い */
const START_TIMEOUT_MS = 15_000;

export interface ReplayResult {
  arrivals: Arrival[];
  sttInfo: SttInfo | null;
  /** 予定からの送信の遅れの最大。大きければ、この端末の負荷で遅延の数値が信用できない */
  maxSendLagMs: number;
  /** 途中で失敗した理由。`SttError` のコードだけで、外部サービスの文言は含まない */
  failure: string | null;
  /** 停止の完了を確認できたか。false なら末尾が欠けているかもしれない */
  endedCleanly: boolean;
}

async function withTimeout(started: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SttError("応答がありません。", false, "start_timeout")), ms);
  });
  try {
    await Promise.race([started, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * PCM と末尾の無音を実時間で流し、届いた結果を受信時刻とともに集める。
 *
 * チャンク i は開始から (i+1)×250ms に送る。マイク入力では 250ms 溜まってから送るので、
 * 先頭のチャンクを 0 秒に送ると遅延が実際より 250ms 短く出る。
 * 予定時刻は毎回開始時刻から計算し、タイマーのずれを溜めない。
 */
export async function replay(
  stt: SttAdapter,
  speech: Buffer,
  tailSec: number,
  keywords: string[],
  startTimeoutMs = START_TIMEOUT_MS,
): Promise<ReplayResult> {
  const pcm = Buffer.concat([speech, Buffer.alloc(Math.round(tailSec * SAMPLE_RATE) * 2)]);
  const arrivals: Arrival[] = [];
  let sttInfo: SttInfo | null = null;
  let failure: string | null = null;
  let stopping = false;
  let startedAt = performance.now();
  let maxSendLagMs = 0;
  let wake = () => {};
  const fail = (reason: string) => {
    if (stopping) return;
    failure ??= reason;
    wake();
  };
  const codeOf = (err: unknown) => toSttError(err).code ?? "stt_error";

  stt.onTranscript((event) =>
    arrivals.push({ event, atSec: (performance.now() - startedAt) / 1000, afterStop: stopping }),
  );
  stt.onSttInfo((info) => (sttInfo = info));
  stt.onUtteranceEnd(() => {});
  stt.onSplitDiag(() => {});
  stt.onError((err) => fail(codeOf(err)));
  stt.onClose(() => fail("closed"));

  const sleepUntil = (at: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, at - performance.now()));
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  try {
    await withTimeout(stt.start({ keywords }), startTimeoutMs);
    startedAt = performance.now();
    for (let i = 0; i * CHUNK_BYTES < pcm.length; i++) {
      const due = startedAt + (i + 1) * CHUNK_MS;
      if (failure === null) await sleepUntil(due);
      if (failure !== null) break;
      maxSendLagMs = Math.max(maxSendLagMs, performance.now() - due);
      stt.sendAudio(pcm.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES));
    }
  } catch (err) {
    failure ??= codeOf(err);
  }
  stopping = true;
  await stt.stop();
  // 正解文は必ずあるので、0 件は異常
  if (failure === null && !arrivals.some((a) => a.event.isFinal)) failure = "no_results";
  return { arrivals, sttInfo, maxSendLagMs: Math.round(maxSendLagMs), failure, endedCleanly: stt.endedCleanly !== false };
}
