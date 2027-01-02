import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import type { SttAdapter } from "../../stt/types.js";
import {
  ENGINES,
  EvalInputError,
  SAMPLE_RATE,
  assertOutsideRepo,
  estimateCost,
  loadManifest,
  type Engine,
  type EvalInput,
} from "./manifest.js";
import {
  comparePairedLatency,
  hypothesisText,
  measureLatency,
  scoreAll,
  type SegmentLatency,
} from "./metrics.js";
import { CHUNK_BYTES, CHUNK_MS, TAIL_SILENCE_SEC, replay } from "./replay.js";

/**
 * 同一音源での Deepgram / Soniox の比較評価（#71）。手順は docs/wiki/termlens-testing.md。
 *
 * **`--confirm-paid` か `--local-url` が無ければ、どこにも接続しない。**
 * アダプタの読み込みもその後に行う。
 */
const USAGE = `npm run eval:stt:live -- --manifest <path> --out <dir> [オプション]
  --confirm-paid       実際の API に接続する（課金されます）。無ければ見積もりを表示して終わる
  --engines <list>     deepgram,soniox（既定は両方。書いた順に流す）
  --save-transcripts   認識文も保存する（会議の内容が残ります）
  --local-url <url>    このPC内の偽サーバーに接続する（動作確認用。ws://127.0.0.1:<ポート>）`;

interface Options {
  manifest: string;
  out: string;
  engines: Engine[];
  confirmPaid: boolean;
  saveTranscripts: boolean;
  localUrl?: string;
}

function parseArguments(args: string[]) {
  try {
    return parseArgs({
      args,
      options: {
        manifest: { type: "string" },
        out: { type: "string" },
        engines: { type: "string", default: ENGINES.join(",") },
        "confirm-paid": { type: "boolean", default: false },
        "save-transcripts": { type: "boolean", default: false },
        "local-url": { type: "string" },
      },
    }).values;
  } catch {
    throw new EvalInputError(USAGE);
  }
}

function parseOptions(args: string[]): Options {
  const values = parseArguments(args);
  const names = values.engines.split(",").map((e) => e.trim());
  const engines = ENGINES.filter((e) => names.includes(e)).sort(
    (a, b) => names.indexOf(a) - names.indexOf(b),
  );
  // 知らない名前や重複があれば数が合わない
  if (!values.manifest || !values.out || engines.length !== names.length) {
    throw new EvalInputError(USAGE);
  }
  const localUrl = values["local-url"];
  if (localUrl !== undefined && values["confirm-paid"]) {
    throw new EvalInputError("--confirm-paid と --local-url は同時に指定できません。");
  }
  if (localUrl !== undefined && !isLoopback(localUrl)) {
    throw new EvalInputError("--local-url には ws://127.0.0.1:<ポート> を指定してください。");
  }
  return {
    manifest: values.manifest,
    // 判定と書き込みで同じパスを使う（`リンク/..` の対策）
    out: path.resolve(values.out),
    engines,
    confirmPaid: values["confirm-paid"],
    saveTranscripts: values["save-transcripts"],
    localUrl,
  };
}

/** 名前は受け付けない。`localhost` は hosts の設定しだいで外を指しうる */
function isLoopback(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === "ws:" && (hostname === "127.0.0.1" || hostname === "[::1]");
  } catch {
    return false;
  }
}

function gitState(): { commit: string; dirty: boolean } | null {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: import.meta.dirname,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  try {
    return { commit: git("rev-parse", "HEAD"), dirty: git("status", "--porcelain") !== "" };
  } catch {
    return null;
  }
}

function costOf(input: EvalInput, engine: Engine, tailSec: number) {
  const pricing = input.pricing[engine];
  if (!pricing) {
    throw new EvalInputError(`マニフェストの pricing.${engine} に単価と確認日を入れてください。`);
  }
  return estimateCost(pricing, input.durationSec + tailSec);
}

interface EngineSetup {
  create: () => SttAdapter;
  model: string;
  endpoint: string;
  finalization: Record<string, unknown>;
}

/** アプリと同じアダプタを用意する。ここで初めて `config.ts`（`.env`）を読む */
async function setupEngines({
  engines,
  localUrl,
}: Options): Promise<Record<Engine, EngineSetup>> {
  // アプリの STT 設定（既定のエンジンと選択肢）に左右されないようにする
  process.env.STT_PROVIDER = "mock";
  process.env.STT_PROVIDERS = "";
  if (localUrl) {
    // 偽サーバーに本物のキーを渡さない
    process.env.DEEPGRAM_API_KEY = "local";
    process.env.SONIOX_API_KEY = "local";
  }
  const { config } = await import("../../config.js");
  const dg = await import("../../stt/deepgram.js");
  const sx = await import("../../stt/soniox.js");
  const { MAX_PENDING_CHARS } = await import("../../stt/soniox-tokens.js");
  const { deepgramApiKey, sonioxApiKey: apiKey } = config;
  const keys = { deepgram: deepgramApiKey, soniox: apiKey };
  for (const e of engines) {
    if (!keys[e]) throw new EvalInputError(`${e.toUpperCase()}_API_KEY が設定されていません。`);
  }
  return {
    deepgram: {
      create: () => new dg.DeepgramSttAdapter(localUrl),
      model: config.deepgramModel,
      endpoint: localUrl ?? "wss://api.deepgram.com",
      finalization: { ...dg.DEEPGRAM_ENDPOINTING },
    },
    soniox: {
      create: () => new sx.SonioxSttAdapter({ apiKey, model: config.sonioxModel, url: localUrl }),
      model: config.sonioxModel,
      endpoint: localUrl ?? "wss://stt-rt.soniox.com",
      finalization: {
        enable_endpoint_detection: false,
        settleMs: sx.TIMINGS.settle,
        maxPendingChars: MAX_PENDING_CHARS,
      },
    },
  };
}

async function main(args: string[]): Promise<number> {
  const options = parseOptions(args);
  assertOutsideRepo(options.out, "出力先");
  const input = loadManifest(options.manifest);
  // 偽サーバーでは確定を待つ必要が無い
  const tailSec = options.localUrl ? 0.5 : TAIL_SILENCE_SEC;
  const plan = options.engines.map((engine) => ({ engine, cost: costOf(input, engine, tailSec) }));

  console.log(`対象: ${options.engines.join(" → ")}（順番に実時間で再生）`);
  console.log(
    `音源: ${input.durationSec.toFixed(1)} 秒 + 無音 ${tailSec} 秒、正解 ${input.segments.length} 発話、用語 ${input.keywords.length} 件`,
  );
  for (const { engine, cost } of plan) {
    console.log(
      `見積もり: ${engine} $${cost.usdForThisRun.toFixed(4)}（1時間 $${cost.usdPerHour.toFixed(4)}、単価の確認日 ${cost.checkedOn}）`,
    );
  }
  if (!options.confirmPaid && !options.localUrl) {
    console.log(
      "接続していません。実際の API で評価するには --confirm-paid を付けてください（課金されます）。",
    );
    return 0;
  }
  if (!options.localUrl && process.env.CI) {
    throw new EvalInputError("CI では実際の API に接続しません。");
  }

  const setups = await setupEngines(options);
  const measuredAt = new Date().toISOString();
  const baseName = `stt-live-${measuredAt.replace(/[:.]/g, "-")}`;
  const save = (name: string, body: string) =>
    writeFileSync(path.join(options.out, name), body, { mode: 0o600 });
  // 先に書いてみる。課金した後で保存できないと分かるのを避ける
  mkdirSync(options.out, { recursive: true });
  save(`${baseName}.json`, "{}\n");

  const engines: Partial<Record<Engine, unknown>> = {};
  const report = {
    /** local は偽サーバーの結果で、精度の根拠にならない */
    target: options.localUrl ? "local" : "live",
    measuredAt,
    git: gitState(),
    audio: {
      durationSec: input.durationSec,
      rangeStartSec: input.rangeStartSec,
      tailSilenceSec: tailSec,
      sampleRate: SAMPLE_RATE,
      chunkMs: CHUNK_MS,
      chunkBytes: CHUNK_BYTES,
    },
    order: options.engines,
    engines,
    /** 全エンジンで測れた発話だけの遅延。比較にはこちらを使う */
    pairedLatency: null as ReturnType<typeof comparePairedLatency> | null,
  };
  let saveFailed = false;
  /** 課金した後は、保存できなくても止めない。集計は最後に画面へ出す */
  const trySave = (name: string, body: string) => {
    try {
      save(name, body);
    } catch {
      saveFailed = true;
    }
  };
  const latencies: Partial<Record<Engine, SegmentLatency[]>> = {};
  let failed = false;
  for (const { engine, cost } of plan) {
    const { create, model, endpoint, finalization } = setups[engine];
    console.log(`接続: ${engine}（${endpoint}）`);
    const { arrivals, sttInfo, maxSendLagMs, failure, endedCleanly } = await replay(
      create(),
      input.pcm,
      tailSec,
      input.keywords,
    );
    // 未完了でも課金はされているので、採点は残す。ただし比較には使わない
    failed = failure !== null || !endedCleanly;
    // 採点より先に残す。採点で問題が起きても、課金した結果を失わない
    if (options.saveTranscripts) {
      trySave(`${baseName}-${engine}.txt`, `${hypothesisText(arrivals)}\n`);
    }
    engines[engine] = {
      status: failure !== null ? "failed" : endedCleanly ? "completed" : "incomplete",
      failure,
      model,
      reportedModel: sttInfo,
      finalization,
      terms: input.keywords.length,
      maxSendLagMs,
      // 実額は管理画面で確認し、あとから書き足す
      cost: { estimate: cost, actualUsd: null },
      // 途中で切れた結果を採点すると、切断が「認識の誤り」に見える
      scores: failure !== null ? null : scoreAll(input.segments, input.targetTerms, arrivals),
    };
    if (!failed) latencies[engine] = measureLatency(input.segments, arrivals);
    if (latencies.deepgram && latencies.soniox) {
      report.pairedLatency = comparePairedLatency({
        deepgram: latencies.deepgram,
        soniox: latencies.soniox,
      });
    }
    // 2社目で失敗しても、課金済みの1社目の結果を残す
    trySave(`${baseName}.json`, `${JSON.stringify(report, null, 2)}\n`);
    if (failed || saveFailed) break; // 比較にならない・残せないので、残りに課金しない
  }
  console.log(JSON.stringify(report, null, 2));
  if (saveFailed) console.error("結果を保存できませんでした。上の集計を控えてください。");
  else console.log(`保存しました: ${path.join(options.out, `${baseName}.json`)}`);
  if (failed) console.error("途中で失敗したため、比較は完了していません。");
  return failed || saveFailed ? 1 : 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  // 想定外のエラー文には、本文やパスが含まれうる
  console.error(err instanceof EvalInputError ? err.message : "評価を実行できませんでした。");
  process.exitCode = 1;
}
