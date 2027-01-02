import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { toSonioxTerms } from "../../stt/soniox.js";
import { normalizeText } from "../stt.js";
import { referenceText, type RefSegment } from "./metrics.js";

/** 画面に出してよい文言だけを持つエラー。音源・正解文・用語は含めない */
export class EvalInputError extends Error {}

export const SAMPLE_RATE = 16_000;
const BYTES_PER_SEC = SAMPLE_RATE * 2;
/** 対応付けをビットで持つための上限。Soniox の話者数の上限と同じ */
const MAX_SPEAKERS = 15;
/** Deepgram の keyterm の上限。別に合計 500 トークンの上限もあるが、数え方は公開されていない */
const MAX_KEYWORDS = 100;

export const ENGINES = ["deepgram", "soniox"] as const;
export type Engine = (typeof ENGINES)[number];

const seconds = z.number().nonnegative();
const usd = z.number().nonnegative();
/** 1時間あたりの単価（米ドル）。料金に含まれない項目は省く */
const pricingSchema = z.strictObject({
  /** 0 は書き換え忘れとみなす */
  audio: z.number().positive(),
  diarization: usd.optional(),
  terms: usd.optional(),
  /** 出力文字のトークン課金。1時間分に換算した額 */
  outputTokens: usd.optional(),
  /** 公式の料金ページで確認した日 */
  checkedOn: z.iso.date(),
});
export type Pricing = z.infer<typeof pricingSchema>;

const manifestSchema = z.strictObject({
  pcm: z.string().min(1),
  range: z.strictObject({ startSec: seconds, endSec: seconds }).optional(),
  keywords: z.array(z.string()).default([]),
  segments: z
    .array(
      z.strictObject({
        speaker: z.string().min(1),
        startSec: seconds,
        endSec: seconds,
        text: z.string(),
        backchannel: z.boolean().optional(),
      }),
    )
    .min(1),
  targetTerms: z.array(z.array(z.string().min(1)).min(1)).default([]),
  pricing: z.strictObject({ deepgram: pricingSchema.optional(), soniox: pricingSchema.optional() }),
});

export interface EvalInput {
  pcm: Buffer;
  durationSec: number;
  rangeStartSec: number;
  keywords: string[];
  /** 時刻は再生区間の先頭からの秒に直してある */
  segments: RefSegment[];
  targetTerms: string[][];
  pricing: Partial<Record<Engine, Pricing>>;
}

const REPO_ROOT = realpathSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.."),
);

/**
 * git の作業ツリーの中なら止める。音源や正解文を誤ってコミットしないため。
 * リンクをたどった先で判定し、まだ無いパスは実在する親まで遡る。
 */
export function assertOutsideRepo(target: string, label: string): void {
  let dir = path.resolve(target);
  while (!existsSync(dir)) dir = path.dirname(dir);
  dir = realpathSync(dir);
  for (;;) {
    if (dir === REPO_ROOT || existsSync(path.join(dir, ".git"))) {
      throw new EvalInputError(`${label}は git リポジトリの外に置いてください。`);
    }
    const parent = path.dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}

/** ミリ秒に丸める。引き算の誤差で、接する発話が重なったことになるのを防ぐ */
const toMs = (sec: number) => Math.round(sec * 1000) / 1000;

const invalid = (where: string) =>
  new EvalInputError(`マニフェストの項目を確認してください: ${where}`);

export function loadManifest(target: string): EvalInput {
  // 判定と読み込みで同じパスを使う。`リンク/..` は文字の上とファイルシステムとで指す先が違う
  const manifestPath = path.resolve(target);
  assertOutsideRepo(manifestPath, "マニフェスト");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    // JSON の構文エラーは本文の一部を含むので、そのまま出さない
    throw new EvalInputError("マニフェストを JSON として読めません。");
  }
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) {
    // 値は正解文や用語でありうるので、場所だけを出す
    const where = parsed.error.issues.map((i) => i.path.join(".") || "(全体)");
    throw invalid([...new Set(where)].join(", "));
  }
  const m = parsed.data;
  const pcmPath = path.resolve(path.dirname(manifestPath), m.pcm);
  assertOutsideRepo(pcmPath, "音源");
  let file: Buffer;
  try {
    file = readFileSync(pcmPath);
  } catch {
    throw new EvalInputError("音源を読めません。pcm のパスを確認してください。");
  }
  if (file.subarray(0, 4).toString("latin1") === "RIFF") {
    throw new EvalInputError(
      "WAV は使えません。ヘッダーの無い PCM（16kHz・モノラル・16bit LE）にしてください。",
    );
  }
  if (file.length === 0 || file.length % 2 !== 0) {
    throw new EvalInputError("音源が 16bit PCM ではありません。");
  }

  const fileSec = file.length / BYTES_PER_SEC;
  const range = m.range ?? { startSec: 0, endSec: fileSec };
  if (range.endSec <= range.startSec || range.endSec > fileSec) {
    throw new EvalInputError("range が音源の長さに収まっていません。");
  }
  const byteAt = (sec: number) => Math.round(sec * SAMPLE_RATE) * 2;
  const pcm = file.subarray(byteAt(range.startSec), byteAt(range.endSec));

  const segments: RefSegment[] = [];
  m.segments.forEach((s, i) => {
    if (s.endSec <= s.startSec || s.endSec > fileSec) throw invalid(`segments.${i} の時刻`);
    if (s.endSec <= range.startSec || s.startSec >= range.endSec) return;
    // 途中で切れた発話は、正解文と音声が合わない
    if (s.startSec < range.startSec || s.endSec > range.endSec) {
      throw new EvalInputError(`range が segments.${i} の途中で切れています。`);
    }
    segments.push({
      ...s,
      startSec: toMs(s.startSec - range.startSec),
      endSec: toMs(s.endSec - range.startSec),
    });
  });
  if (normalizeText(referenceText(segments)) === "") {
    throw new EvalInputError("区間内に正解文がありません。");
  }
  if (new Set(segments.map((s) => s.speaker)).size > MAX_SPEAKERS) {
    throw new EvalInputError(`話者は ${MAX_SPEAKERS} 人までです。`);
  }
  // 片方だけ用語が省かれると、用語集の差が認識の差に見える
  const { terms: keywords, dropped } = toSonioxTerms(m.keywords);
  if (dropped > 0) throw new EvalInputError("keywords が Soniox の上限を超えています。減らしてください。");
  if (keywords.length > MAX_KEYWORDS) {
    throw new EvalInputError(`keywords は ${MAX_KEYWORDS} 語までです（Deepgram の上限）。`);
  }
  return {
    pcm,
    durationSec: pcm.length / BYTES_PER_SEC,
    rangeStartSec: range.startSec,
    keywords,
    segments,
    targetTerms: m.targetTerms,
    pricing: m.pricing,
  };
}

/** 費用の見積もり。**実際の請求額ではない** */
export function estimateCost(pricing: Pricing, durationSec: number) {
  const { checkedOn, ...items } = pricing;
  const usdPerHour = Object.values(items).reduce((sum, v) => sum + v, 0);
  return { usdPerHour, usdForThisRun: (usdPerHour * durationSec) / 3600, items, checkedOn };
}
