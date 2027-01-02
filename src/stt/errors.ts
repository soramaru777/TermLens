/**
 * 音声認識エンジンの失敗（#71）。
 *
 * **外部サービスのエラー文は持たない。** リクエスト内容を引用して返すサービスがあり、
 * 用語集（人名・社名）が混ざりうる。画面に出すのは自分で書いた `userMessage`、
 * ログに出すのは `code` と `permanent` だけにする。元のエラーを `cause` に入れないのも同じ理由。
 */
export class SttError extends Error {
  constructor(
    readonly userMessage: string,
    /** 再試行しても直らない（キー・残高・設定の問題）。クライアントは再接続せずに止まる */
    readonly permanent: boolean,
    readonly code?: string,
  ) {
    super(userMessage);
    this.name = "SttError";
  }
}

/** 分類していないエラーを包む。文面は外部由来かもしれないので捨てる */
export function toSttError(err: unknown): SttError {
  if (err instanceof SttError) return err;
  return new SttError("音声認識サービスとの通信で問題が発生しました。", false, systemCode(err));
}

/** `ECONNRESET` のような Node の定数だけを通す */
function systemCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : undefined;
}

const DEEPGRAM_PERMANENT: Record<number, string> = {
  400: "Deepgram が設定を受け付けませんでした。用語集の語数とサーバーのモデル設定を確認してください。",
  401: "Deepgram の認証に失敗しました。サーバーの API キーを確認してください。",
  402: "Deepgram の残高が不足しています。Deepgram の契約状況を確認してください。",
  403: "Deepgram の利用が許可されていません。サーバーの API キーの権限を確認してください。",
};

/**
 * 接続を拒否されたときの状態コード。`ws` は `Unexpected server response: <status>` を
 * 投げるので、ここからしか取れない。
 */
function handshakeStatus(err: unknown): number | undefined {
  const message = err instanceof Error ? err.message : "";
  const status = /^Unexpected server response: (\d{3})$/.exec(message)?.[1];
  return status === undefined ? undefined : Number(status);
}

/** 状態コードから分類する。表に無いものは一時的として再接続に任せる */
function fromStatus(status: number, permanent: Record<number, string>, fallback: string): SttError {
  const message = Object.hasOwn(permanent, status) ? permanent[status] : undefined;
  return new SttError(message ?? fallback, message !== undefined, `http_${status}`);
}

/** Deepgram への接続エラーを分類する */
export function toDeepgramError(err: unknown): SttError {
  const status = handshakeStatus(err);
  return status === undefined
    ? new SttError("Deepgram との通信で問題が発生しました。", false, systemCode(err))
    : fromStatus(status, DEEPGRAM_PERMANENT, "Deepgram に接続できませんでした。");
}

const SONIOX_PERMANENT: Record<number, string> = {
  400: "Soniox が設定を受け付けませんでした。用語集とサーバーのモデル設定を確認してください。",
  401: "Soniox の認証に失敗しました。サーバーの API キーを確認してください。",
  402: "Soniox の残高または予算の上限に達しました。Soniox の契約状況を確認してください。",
  403: "Soniox の利用が許可されていません。サーバーの API キーの権限を確認してください。",
};

/** Soniox への接続エラーを分類する */
export function toSonioxError(err: unknown): SttError {
  const status = handshakeStatus(err);
  return status === undefined
    ? new SttError("Soniox との通信で問題が発生しました。", false, systemCode(err))
    : toSonioxResponseError(status);
}

/**
 * Soniox が接続後に返すエラー応答を分類する。**受け取るのは `error_code` だけ** —
 * `error_message` を渡せない形にしておけば、画面やログへ流す経路を作れない。
 */
export function toSonioxResponseError(code: unknown): SttError {
  return typeof code === "number" && Number.isInteger(code)
    ? fromStatus(code, SONIOX_PERMANENT, "Soniox で一時的な問題が発生しました。")
    : new SttError("Soniox との通信で問題が発生しました。", false);
}
