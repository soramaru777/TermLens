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
 * Deepgram への接続エラーを分類する。ハンドシェイクが拒否されると `ws` は
 * `Unexpected server response: <status>` を投げるので、状態コードはそこからしか取れない。
 */
export function toDeepgramError(err: unknown): SttError {
  const message = err instanceof Error ? err.message : "";
  const status = Number(/^Unexpected server response: (\d{3})$/.exec(message)?.[1]);
  if (!status) {
    return new SttError("Deepgram との通信で問題が発生しました。", false, systemCode(err));
  }
  const permanent = DEEPGRAM_PERMANENT[status];
  return new SttError(
    permanent ?? "Deepgram に接続できませんでした。",
    permanent !== undefined,
    `http_${status}`,
  );
}
