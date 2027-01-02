/**
 * 選択できる音声認識エンジンの定義と、環境変数からの決定（#71）。
 *
 * **`config.ts` を import しないこと。** `config.ts` はモジュール評価時に throw しうるので、
 * ここから引くとテストが環境変数の組み合わせを1プロセスで確かめられなくなる。
 */

export type SttProviderId = "mock" | "deepgram" | "soniox";

export interface SttProviderInfo {
  id: SttProviderId;
  /** 画面と診断に出す名前 */
  label: string;
  /** 設定上のモデル名。実際に応答したモデルは `stt_info` が別に運ぶ */
  model: string;
}

export const STT_PROVIDER_LABELS: Record<SttProviderId, string> = {
  mock: "モック",
  deepgram: "Deepgram",
  soniox: "Soniox",
};

/**
 * 今の版で有効にできるエンジンと、必要なキーの変数名。
 * **ここに無い名前は未知として起動時に落とす**（アダプタが無いものを選択肢に出さない）。
 */
const REQUIRED_KEY: Partial<Record<SttProviderId, string | null>> = {
  mock: null,
  deepgram: "DEEPGRAM_API_KEY",
};

function toProviderId(name: string, variable: string): SttProviderId {
  if (!Object.hasOwn(REQUIRED_KEY, name)) {
    const known = Object.keys(REQUIRED_KEY).join(" / ");
    throw new Error(`${variable} must be one of ${known}, got: ${name}`);
  }
  return name as SttProviderId;
}

/**
 * 既定のエンジンと、会議ごとに選べるエンジンを決める。
 *
 * - `STT_PROVIDERS` が未設定・空なら、選べるのは `STT_PROVIDER`（既定 `mock`）の1つだけ
 * - **キーがあるだけでは選択肢に出さない。** 会議の音声をどこへ送るかは明示させる
 * - 逆に、有効にしていないエンジンのキーが無くても落とさない
 */
export function parseSttProviders(env: Record<string, string | undefined>): {
  defaultId: SttProviderId;
  enabled: SttProviderId[];
} {
  const defaultId = toProviderId(env.STT_PROVIDER ?? "mock", "STT_PROVIDER");
  const listed = (env.STT_PROVIDERS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((name) => toProviderId(name, "STT_PROVIDERS"));
  const enabled = listed.length > 0 ? [...new Set(listed)] : [defaultId];

  if (!enabled.includes(defaultId)) {
    throw new Error(`STT_PROVIDER (${defaultId}) must be included in STT_PROVIDERS`);
  }
  // mock はマイクを使わずダミーの会議を再生する。実エンジンと並べると、
  // 本物の会議で選んでしまったときに何も記録されない
  if (enabled.includes("mock") && enabled.length > 1) {
    throw new Error("STT_PROVIDERS cannot mix mock with real providers");
  }
  for (const id of enabled) {
    const key = REQUIRED_KEY[id];
    if (key && !env[key]) throw new Error(`STT provider "${id}" requires ${key}`);
  }
  return { defaultId, enabled };
}
