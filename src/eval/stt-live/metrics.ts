import type { TranscriptEvent } from "../../stt/types.js";
import { normalizeText, scoreTranscript } from "../stt.js";

/**
 * 同一音源での比較評価（#71）の指標。純関数だけを置く。
 *
 * **戻り値は数値だけ。** 話者名・対象語・本文を入れると、集計結果を共有したときに漏れる。
 */

/** 人が確認した正解の1発話。時刻は再生区間の先頭からの秒 */
export interface RefSegment {
  speaker: string;
  startSec: number;
  endSec: number;
  text: string;
  /** 短い相槌 */
  backchannel?: boolean;
}

/** アダプタから届いた1件。`atSec` は再生開始からの受信時刻 */
export interface Arrival {
  event: TranscriptEvent;
  atSec: number;
  /** 停止操作の後に届いた。自然に確定した時刻ではないので、遅延には使わない */
  afterStop: boolean;
}

/** 話者の判定に使うフレームの長さ */
const FRAME_SEC = 0.01;
/** 終わりの時刻のずれをこの長さまで許して「発話の終わりまで含む」とみなす（暫定） */
const END_TOLERANCE_SEC = 0.2;
/** 前の発話の結果が境目をわずかに越えただけで「表示された」と数えないための重なり（暫定） */
const MIN_OVERLAP_SEC = 0.1;

interface Span {
  start: number;
  end: number;
}

/** これ以下の間は、同じ発話の続きとみなしてつなぐ（暫定） */
const JOIN_GAP_SEC = 0.3;
/** 時刻の引き算で出る誤差 */
const EPSILON = 1e-6;

/** 語・トークンの時刻。final の開始〜終了は、途中の無音や相手の相槌まで覆うので使わない */
const unitsOf = (e: TranscriptEvent): Span[] =>
  (e.words ?? e.spans ?? [])
    .map(({ start, end }) => ({ start, end }))
    .filter((s) => s.end >= s.start);

/**
 * 話者ごとの範囲。同じ話者が続く短い間をつなぐ。
 *
 * **final の境目をまたいでつなぐ。** final ごとにつなぐと、細かく区切るエンジンだけ
 * 文の間が「未検出」になり、同じ時刻・同じ話者でも正解率が下がる。
 */
function speakerSpans(finals: Arrival[]): { span: Span; speaker: number | undefined }[] {
  const units = finals
    .flatMap(({ event }) => unitsOf(event).map((span) => ({ span, speaker: event.speaker })))
    .sort((a, b) => a.span.start - b.span.start);
  const joined: typeof units = [];
  for (const u of units) {
    const last = joined.at(-1);
    if (last?.speaker === u.speaker && last && u.span.start - last.span.end <= JOIN_GAP_SEC + EPSILON) {
      last.span.end = Math.max(last.span.end, u.span.end);
    } else {
      joined.push(u);
    }
  }
  return joined;
}

const overlap = (a: Span, b: Span) => Math.min(a.end, b.end) - Math.max(a.start, b.start);
const totalOverlap = (spans: Span[], ref: Span) =>
  spans.reduce((sum, s) => sum + Math.max(0, overlap(s, ref)), 0);
/** 「その発話の結果」とみなすのに必要な重なり。短い発話では半分 */
const neededOverlap = (ref: Span) => Math.min(MIN_OVERLAP_SEC, (ref.end - ref.start) / 2) - EPSILON;
const refSpan = (s: RefSegment): Span => ({ start: s.startSec, end: s.endSec });
const finalsOf = (arrivals: Arrival[]) => arrivals.filter((a) => a.event.isFinal);

export const hypothesisText = (arrivals: Arrival[]) =>
  finalsOf(arrivals)
    .map((a) => a.event.text)
    .join("\n");

export const referenceText = (segments: RefSegment[]) =>
  [...segments]
    .sort((a, b) => a.startSec - b.startSec)
    .map((s) => s.text)
    .join("\n");

/**
 * 語ごとの出現数。全語の表記をまとめて長いものから当て、同じ文字を二重に数えない
 * （`AWS Lambda` を `AWS` としても数えない）。
 */
function countTerms(normalizedText: string, terms: string[][]): number[] {
  const owner = new Map<string, number>();
  terms.forEach((variants, i) => {
    for (const v of variants.map(normalizeText)) if (v !== "" && !owner.has(v)) owner.set(v, i);
  });
  const counts = terms.map(() => 0);
  if (owner.size === 0) return counts;
  const pattern = [...owner.keys()]
    .sort((a, b) => b.length - a.length)
    .map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  for (const [hit] of normalizedText.matchAll(new RegExp(pattern, "gu"))) counts[owner.get(hit)!]++;
  return counts;
}

/** `terms` は語ごとの表記の一覧。出現数だけを見るので、**誤った位置に出た語も正解に数える** */
export function scoreTerms(reference: string, hypothesis: string, terms: string[][]) {
  const ref = countTerms(normalizeText(reference), terms);
  const hyp = countTerms(normalizeText(hypothesis), terms);
  const sum = (f: (r: number, h: number) => number) =>
    ref.reduce((total, r, i) => total + f(r, hyp[i]), 0);
  const referenceCount = sum((r) => r);
  const correct = sum(Math.min);
  return {
    terms: terms.length,
    absentInReference: ref.filter((r) => r === 0).length,
    referenceCount,
    correct,
    /** 正解文より多く出た数。用語集による誤挿入はここに出る */
    extra: sum((r, h) => Math.max(0, h - r)),
    accuracy: referenceCount === 0 ? null : correct / referenceCount,
  };
}

/**
 * 正解話者と認識側の番号を、重なった時間の合計が最大になるよう1対1で対応付ける。
 * `weights[認識側][正解側]` を受け取り、認識側ごとの正解側の番号（無ければ -1）を返す。
 */
export function assignSpeakers(weights: number[][], refCount: number): number[] {
  interface Best {
    total: number;
    picks: number[];
  }
  // キーは「割り当て済みの正解話者」をビットで表したもの
  let best = new Map<number, Best>([[0, { total: 0, picks: [] }]]);
  for (const row of weights) {
    const next = new Map<number, Best>();
    const offer = (mask: number, total: number, picks: number[]) => {
      if (total > (next.get(mask)?.total ?? -1)) next.set(mask, { total, picks });
    };
    for (const [mask, { total, picks }] of best) {
      offer(mask, total, [...picks, -1]);
      for (let r = 0; r < refCount; r++) {
        if (!(mask & (1 << r)) && row[r] > 0) offer(mask | (1 << r), total + row[r], [...picks, r]);
      }
    }
    best = next;
  }
  return [...best.values()].reduce((a, b) => (b.total > a.total ? b : a)).picks;
}

interface Verdicts {
  correct: number;
  wrong: number;
  unknown: number;
  missed: number;
}
type Verdict = keyof Verdicts;
const emptyVerdicts = (): Verdicts => ({ correct: 0, wrong: 0, unknown: 0, missed: 0 });

/** 区間に中央が入るフレームの範囲 [from, to)。端の丸めで1フレームずれるのを防ぐ */
const frameRange = (s: Span): [number, number] => [
  Math.max(0, Math.ceil(s.start / FRAME_SEC - 0.5 - 1e-6)),
  Math.ceil(s.end / FRAME_SEC - 0.5 - 1e-6),
];

/**
 * 話者分離。正解の発話がある時間だけを 10ms ごとに見る。**アプリに表示される話者**での評価で、
 * 認識サービスが返した話者そのものではない（Deepgram の話者不明の語は隣に吸収される）。
 */
export function scoreSpeakers(segments: RefSegment[], arrivals: Arrival[]) {
  const refIds = [...new Set(segments.map((s) => s.speaker))];
  const finals = finalsOf(arrivals);
  const hyps = speakerSpans(finals);
  const hypIds = [...new Set(hyps.flatMap((h) => (h.speaker === undefined ? [] : [h.speaker])))];

  const length = Math.max(0, ...segments.map((s) => frameRange(refSpan(s))[1]));
  const refAt = Array.from({ length }, () => new Set<number>());
  for (const s of segments) {
    const [from, to] = frameRange(refSpan(s));
    for (let f = from; f < to; f++) refAt[f].add(refIds.indexOf(s.speaker));
  }
  const hypAt = Array.from({ length }, () => new Set<number | undefined>());
  for (const h of hyps) {
    const [from, to] = frameRange(h.span);
    for (let f = from; f < Math.min(to, length); f++) {
      hypAt[f].add(h.speaker === undefined ? undefined : hypIds.indexOf(h.speaker));
    }
  }

  // 対応付けは1人だけが話している時間で決める。重なりを入れると、同じ時間が両者に加わる
  const weights = hypIds.map(() => refIds.map(() => 0));
  refAt.forEach((refs, f) => {
    if (refs.size !== 1) return;
    const [r] = refs;
    for (const h of hypAt[f]) if (h !== undefined) weights[h][r]++;
  });
  const mapping = assignSpeakers(weights, refIds.length);

  const single = emptyVerdicts();
  const overlapped = emptyVerdicts();
  refAt.forEach((refs, f) => {
    if (refs.size === 0) return;
    const labels = [...hypAt[f]];
    const known = labels.filter((h) => h !== undefined);
    let verdict: Verdict = "wrong";
    if (labels.length === 0) verdict = "missed";
    else if (known.length === 0) verdict = "unknown";
    else if (known.some((h) => refs.has(mapping[h]))) verdict = "correct";
    (refs.size === 1 ? single : overlapped)[verdict]++;
  });

  const short = segments.filter((s) => s.backchannel);
  const backchannels = emptyVerdicts();
  for (const s of short) {
    const totals = new Map<number | undefined, number>();
    for (const h of hyps) {
      const d = overlap(h.span, refSpan(s));
      if (d > 0) totals.set(h.speaker, (totals.get(h.speaker) ?? 0) + d);
    }
    const needed = neededOverlap(refSpan(s));
    const top = [...totals].filter(([, sec]) => sec >= needed).sort((a, b) => b[1] - a[1]).at(0);
    let verdict: Verdict = "wrong";
    if (top === undefined) verdict = "missed";
    else if (top[0] === undefined) verdict = "unknown";
    else if (mapping[hypIds.indexOf(top[0])] === refIds.indexOf(s.speaker)) verdict = "correct";
    backchannels[verdict]++;
  }

  return {
    referenceSpeakers: refIds.length,
    detectedSpeakers: hypIds.length,
    /** 1人だけが話している時間 */
    single: toSeconds(single),
    /** 2人以上が同時に話している時間。1人でも合っていれば correct */
    overlapped: toSeconds(overlapped),
    backchannels: { total: short.length, ...backchannels },
    /** 時刻が無く、話者の集計に入れられなかった final */
    untimedFinals: finals.filter(({ event }) => unitsOf(event).length === 0).length,
    /** 話者不明だったが、アダプタが隣の話者に含めた語。Soniox は含めないので 0 */
    absorbedUnknownWords: finals.reduce(
      (sum, { event: e }) =>
        sum +
        (e.speaker === undefined ? 0 : (e.words ?? []).filter((w) => w.speaker === undefined).length),
      0,
    ),
  };
}

function toSeconds(v: Verdicts) {
  const frames = v.correct + v.wrong + v.unknown + v.missed;
  const sec = (n: number) => Math.round(n * FRAME_SEC * 100) / 100;
  return {
    totalSec: sec(frames),
    correctSec: sec(v.correct),
    wrongSec: sec(v.wrong),
    unknownSec: sec(v.unknown),
    missedSec: sec(v.missed),
    correctRate: frames === 0 ? null : v.correct / frames,
  };
}

/** 中央値は中央2つの平均、90パーセンタイルは nearest-rank */
export function summarize(values: number[]) {
  if (values.length === 0) return { measured: 0, medianMs: null, p90Ms: null };
  const v = [...values].sort((a, b) => a - b);
  const mid = v.length >> 1;
  const median = v.length % 2 === 1 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
  return {
    measured: v.length,
    medianMs: Math.round(median),
    p90Ms: Math.round(v[Math.ceil((v.length * 9) / 10) - 1]),
  };
}

/** 1発話の遅延（ミリ秒）。測れなければ理由 */
type Latency = number | "overlapped" | "missing" | "afterStop";
export interface SegmentLatency {
  firstDisplay: Latency;
  finalized: Latency;
}
const LATENCY_KEYS = ["firstDisplay", "finalized"] as const;
const measuredOnly = (values: Latency[]) => values.filter((v) => typeof v === "number");

/**
 * 発話ごとの遅延。アプリと同じ区切り方を通すので、**認識サービス単体の速さではない**。
 * 他の発話と重なる発話は、どちらの結果が届いたのか区別できないので測らない。
 */
export function measureLatency(segments: RefSegment[], arrivals: Arrival[]): SegmentLatency[] {
  const timed = arrivals
    .filter((a) => a.event.text.trim() !== "")
    .map((a) => ({ ...a, spans: unitsOf(a.event) }));
  const since = (hit: Arrival | undefined, baseSec: number): Latency => {
    if (!hit) return "missing";
    return hit.afterStop ? "afterStop" : (hit.atSec - baseSec) * 1000;
  };
  return segments.map((s) => {
    const ref = refSpan(s);
    if (segments.some((o) => o !== s && overlap(refSpan(o), ref) > EPSILON)) {
      return { firstDisplay: "overlapped", finalized: "overlapped" };
    }
    const needed = neededOverlap(ref);
    const tolerance = Math.min(END_TOLERANCE_SEC, (ref.end - ref.start) / 2) + EPSILON;
    const shown = timed.find((a) => totalOverlap(a.spans, ref) >= needed);
    const confirmed = timed.find(
      (a) =>
        a.event.isFinal &&
        totalOverlap(a.spans, ref) >= needed &&
        a.spans.some((h) => h.end >= ref.end - tolerance),
    );
    return { firstDisplay: since(shown, ref.start), finalized: since(confirmed, ref.end) };
  });
}

/** **測れなかった発話は数値に混ぜず、理由ごとの件数にする。** */
export function summarizeLatency(rows: SegmentLatency[]) {
  const of = (key: keyof SegmentLatency) => {
    const values = rows.map((r) => r[key]);
    const count = (reason: Latency) => values.filter((v) => v === reason).length;
    return {
      ...summarize(measuredOnly(values)),
      overlapped: count("overlapped"),
      missing: count("missing"),
      afterStop: count("afterStop"),
    };
  };
  return { segments: rows.length, firstDisplay: of("firstDisplay"), finalized: of("finalized") };
}

/**
 * 全エンジンで測れた発話だけの遅延。**比較にはこちらを使う。** 各社の値をそのまま比べると、
 * 遅い発話を聞き漏らしたエンジンのほうが速く見える。
 */
export function comparePairedLatency<K extends string>(rows: Record<K, SegmentLatency[]>) {
  const engines = Object.keys(rows) as K[];
  const of = (key: keyof SegmentLatency) => {
    const common = rows[engines[0]]
      .map((_, i) => i)
      .filter((i) => engines.every((e) => typeof rows[e][i][key] === "number"));
    return Object.fromEntries(
      engines.map((e) => [e, summarize(measuredOnly(common.map((i) => rows[e][i][key])))]),
    ) as Record<K, ReturnType<typeof summarize>>;
  };
  return Object.fromEntries(LATENCY_KEYS.map((k) => [k, of(k)]));
}

export function scoreAll(segments: RefSegment[], terms: string[][], arrivals: Arrival[]) {
  const reference = referenceText(segments);
  const hypothesis = hypothesisText(arrivals);
  return {
    transcript: scoreTranscript(reference, hypothesis),
    terms: scoreTerms(reference, hypothesis, terms),
    speakers: scoreSpeakers(segments, arrivals),
    latency: summarizeLatency(measureLatency(segments, arrivals)),
  };
}
