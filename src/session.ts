import type { WebSocket, RawData } from "ws";
import type { SttAdapter, TranscriptEvent } from "./stt/types.js";
import { MockSttAdapter } from "./stt/mock.js";
import { DeepgramSttAdapter } from "./stt/deepgram.js";
import { SonioxSttAdapter } from "./stt/soniox.js";
import { ExtractionScheduler } from "./extract/scheduler.js";
import { UtteranceBuilder } from "./stt/utterance.js";
import { SplitIntegrity } from "./stt/integrity.js";
import type { ClientMessage, ServerMessage } from "./protocol.js";
import { toSttError } from "./stt/errors.js";
import type { SttProviderInfo } from "./stt/providers.js";
import { config } from "./config.js";

/**
 * クライアントから届いた値を文字列配列に正規化する。
 * 配列でなければ空配列、要素は文字列だけを残す(長さの上限は呼び出し先で掛ける)。
 */
function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string");
}

function createSttAdapter({ id, model }: SttProviderInfo): SttAdapter {
  switch (id) {
    case "mock":
      return new MockSttAdapter();
    case "deepgram":
      return new DeepgramSttAdapter();
    case "soniox": {
      const { sonioxApiKey: apiKey } = config;
      return new SonioxSttAdapter({ apiKey, model });
    }
  }
}

/**
 * 会議で使うエンジンを決める(#71)。省略時だけ既定を使い、**無効な値は undefined を返す**。
 * 既定へ読み替えると、利用者が選んだのと違う会社へ音声を送ることになる。
 */
function resolveSttProvider(requested: unknown): SttProviderInfo | undefined {
  const id = requested === undefined ? config.sttProvider : requested;
  return config.sttProviders.find((p) => p.id === id);
}

/**
 * クライアントWS 1本 = Session 1個。
 * STTアダプタ・抽出スケジューラ・クライアントWSを配線する。
 */
export class Session {
  private stt: SttAdapter | null = null;
  /**
   * 停止の完了を待っている STT(#71)。**この間に届く最後の final を受け取るためだけに持つ。**
   * `this.stt` を残したまま待つと、停止直後の `start` が「already started」で弾かれる。
   */
  private drainingStt: SttAdapter | null = null;
  /** stop 待機中に新しい STT が始まったかを見分けるための世代番号。 */
  private sttGeneration = 0;
  private scheduler: ExtractionScheduler | null = null;
  private builder: UtteranceBuilder | null = null;
  private closed = false;
  /**
   * 最後に配った `finalSeq`(#36)。**配る番号は 1 から**で、0 は「まだ1件も配っていない」
   * ことを表す初期値でしかない(クライアントに 0 は届かない)。1つの Deepgram Results を
   * 話者で分割したイベントには同じ番号を配り、クライアントの jitter 補正がそれを
   * 手掛かりに再結合する。
   *
   * このフィールドは WS 1本の生存期間を通じて持ち、**同じ接続で stop → start しても
   * 0 に戻さない**(戻すと停止前後の final に同じ番号が付き、別発話が結合されうる)。
   * 再接続で WS ごと張り直された場合は 1 から振り直しになるが、クライアントは
   * 再接続の境界で必ずグループを切るので衝突しない。
   */
  private lastFinalSeq = 0;
  /**
   * STT テキスト完全性の累計(#52)。
   *
   * **`lastFinalSeq` と同じく WS 1本の生存期間を通じて持ち、stop → start で作り直さない。**
   * クライアントは届いた累計で上書きするだけなので、作り直すと画面の数字が途中で
   * 巻き戻り、「どこで文字が減ったか」を読むための表が同じセッション内で2本混ざる。
   */
  private readonly integrity = new SplitIntegrity();

  constructor(private ws: WebSocket) {
    ws.on("message", (data, isBinary) => this.onMessage(data, isBinary));
    ws.on("close", () => void this.teardown());
    ws.on("error", () => void this.teardown());
  }

  private send(msg: ServerMessage): void {
    if (this.ws.readyState === this.ws.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private onMessage(data: RawData, isBinary: boolean): void {
    if (isBinary) {
      this.stt?.sendAudio(data as Buffer);
      return;
    }
    let msg: ClientMessage;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      this.send({ type: "error", code: "bad_request", message: "invalid JSON" });
      return;
    }
    if (msg.type === "start") {
      // WS 越しの入力なので実行時の型は保証されない。配列であることだけでなく
      // 要素が文字列であることまで見る。文字列以外が混ざると normalizeTerm の
      // term.normalize() で例外になり、プロセスごと落ちて他のセッションも巻き込む
      void this.start(
        toStringArray(msg.glossary),
        toStringArray(msg.shownTerms),
        msg.sttProvider,
      ).catch((err) => {
        // 1 セッションの失敗でサーバー全体を落とさない
        console.error("[session] start failed:", err);
        // permanent: クライアントに WS を閉じさせる(作りかけの資源は teardown が片付ける)。
        // 付けないと、マイクを掴んだまま始まらない会議で止まる(#71)
        this.send({
          type: "error",
          code: "bad_request",
          message: "セッションを開始できませんでした。",
          permanent: true,
        });
      });
    } else if (msg.type === "stop") {
      void this.stopSession().catch((err) => {
        console.error("[session] stop failed:", err);
      });
    }
  }

  private async start(
    glossary: string[],
    shownTerms: string[],
    requestedProvider: unknown,
  ): Promise<void> {
    if (this.stt) {
      this.send({ type: "error", code: "bad_request", message: "already started" });
      return;
    }
    const provider = resolveSttProvider(requestedProvider);
    if (!provider) {
      this.send({
        type: "error",
        code: "bad_request",
        message:
          "選択した音声認識エンジンは利用できません。ページを再読み込みして、設定で選び直してください。",
        permanent: true,
      });
      return;
    }
    const scheduler = new ExtractionScheduler(
      glossary,
      {
        onCards: (cards) => this.send({ type: "cards", cards }),
        // status は #24 で追加。検証の結果(confirmed / unresolved)をそのまま通す。
        // 突き合わせは #38 から cardId(scheduler が採番した通番)をそのまま中継する。
        //
        // rename は #40 の再評価だけが渡す。**無いときはキーごと落とす** —
        // `rename: undefined` を書いても JSON.stringify が消すので線上は同じだが、
        // 送信メッセージにキーが在ることを前提にした受け手を将来作らせないため、
        // 「付かない経路では存在しない」を送り側で明示しておく
        onCardUpdate: (cardId, status, description, links, rename) =>
          this.send({
            type: "card_update",
            cardId,
            status,
            description,
            links,
            ...(rename ? { rename } : {}),
          }),
        onExtracting: () => this.send({ type: "status", state: "extracting" }),
        // permanent: 恒久エラーで抽出を打ち切ったときだけ scheduler から真が渡ってくる(#10)
        onError: (message, permanent) => this.send({ type: "error", code: "llm_error", message, permanent }),
      },
      shownTerms,
    );
    this.scheduler = scheduler;

    // 表示と抽出で扱う単位を分ける。表示は STT が確定した瞬間に出し（遅延ゼロ）、
    // 抽出だけが発話の完成を待つ。両方を発話単位にすると確定テキストの表示が数秒遅れる。
    //
    // コールバックが `this.scheduler` ではなく**ローカルの scheduler を掴む**のが重要。
    // stopSession() はフィールドを null にしてから flush() するので、`this.scheduler?.`
    // だと最後の発話が握り潰されて抽出に届かない。停止後の受け入れ可否は
    // scheduler 側の stopped/disabled フラグが judge する。
    const builder = new UtteranceBuilder((u) => scheduler.addUtterance(u.text));
    this.builder = builder;

    const stt = createSttAdapter(provider);
    const generation = ++this.sttGeneration;
    this.stt = stt;
    // stop -> start が短時間に続くと、停止済みアダプタの start() 完了や
    // キュー済みイベントが新しいセッション開始後に届くことがある。
    // 世代が一致する間だけクライアントへ中継する。
    //
    // **判定は2つに分ける(#71)。** 停止を待つ間も、エンジンは残りの final を返してくる。
    // 認識結果まで isActive で見ると停止直前の発話が丸ごと消え、逆に error / close まで
    // 受け付けると正常な停止が切断として扱われる。
    const isActive = () => this.stt === stt && this.sttGeneration === generation;
    const acceptsResults = () =>
      !this.closed &&
      this.sttGeneration === generation &&
      (this.stt === stt || this.drainingStt === stt);
    stt.onTranscript((e) => {
      if (!acceptsResults()) return;
      this.send({
        type: "transcript",
        text: e.text,
        isFinal: e.isFinal,
        speaker: e.speaker ?? null,
        // 分割された final に同じ番号を配るのがここの仕事(#36)。採番を
        // buildFinalEvents() 側に持たせるとグローバルカウンタになり、純関数として
        // テストできなくなる
        finalSeq: e.isFinal ? this.assignFinalSeq(e) : undefined,
        // word 数だけを整数1つで載せる(#46)。words 配列そのものは #19 の判断どおり
        // 載せない(ペイロードが約13倍になる)。interim には付けない —
        // 話者統計は final だけを数えるので、付けても読み手がいない
        wordCount: e.isFinal ? e.words?.length : undefined,
      });
      if (e.isFinal) builder.addFinal(e);
    });
    stt.onUtteranceEnd(() => {
      if (acceptsResults()) builder.utteranceEnd();
    });
    // final ごとに累計へ足して、そのまま送る(#52)。
    //
    // **スプレッド(`...snapshot`)にしないこと。** `stt_info` とまったく同じ理由で、
    // オブジェクトリテラルへのスプレッドには TypeScript の excess property check が
    // 効かないため、`IntegritySnapshot` にフィールドが1つ増えると `ServerMessage` の型に
    // 書かなくても**型エラーゼロのままクライアントへ出ていく**。「診断に出るのは件数と
    // 文字数だけ」という主張は、型に書き・ここにも書くまで進まないと外へ出ないという
    // 2層で守る
    stt.onSplitDiag((diag) => {
      if (!acceptsResults()) return;
      this.integrity.add(diag);
      const s = this.integrity.snapshot();
      this.send({
        type: "text_integrity",
        finals: s.finals,
        splitFinals: s.splitFinals,
        rawChars: s.rawChars,
        rawVisible: s.rawVisible,
        splitChars: s.splitChars,
        splitVisible: s.splitVisible,
        fallbacks: s.fallbacks,
        droppedEvents: s.droppedEvents,
        headDrops: s.headDrops,
      });
    });
    // モデル情報はアダプタが「変わったときだけ」呼ぶ契約なので、ここは素通しでよい(#46)。
    //
    // **スプレッド(`...info`)にしないこと。** オブジェクトリテラルへのスプレッドには
    // TypeScript の excess property check が効かないので、将来 `SttInfo` に
    // `requestId` のようなフィールドが1つ増えると、`ServerMessage` の型に書かなくても
    // **型エラーゼロのままクライアントへ出ていく**。フィールドを明示して並べておけば、
    // 「型に書き、ここにも書く」まで進まないと外へ出ない
    // (`toSttInfo()` の採用リストと合わせて2層。`diagnostics.js` の `TRACK_KEYS` が
    // `pickTrackSettings()` と `trackSettingRows()` の2層で守っているのと同じ密度にする)
    stt.onSttInfo((info) => {
      if (acceptsResults()) {
        this.send({ type: "stt_info", model: info.model, diarizer: info.diarizer });
      }
    });
    stt.onError((err) => {
      if (isActive()) this.failStt(err);
    });
    stt.onClose(() => {
      if (isActive()) this.failStt();
    });

    this.send({ type: "status", state: "stt_connecting" });
    try {
      await stt.start({ keywords: glossary });
      // start 待機中に stopSession() がこのアダプタを外していたら、旧セッションの
      // stt_open / ready を送らない。送ると新セッションが準備前に音声送信を始める。
      if (!isActive()) return;
      this.send({ type: "status", state: "stt_open" });
      this.send({ type: "ready", stt: provider });
    } catch (err) {
      // 停止済みの start が遅れて失敗しても、新しいセッションへエラーを混ぜない。
      // onError で処理済みの失敗が reject でも届いたときも、ここで止まる。
      if (isActive()) this.failStt(err);
    }
  }

  /**
   * 動いている STT が使えなくなったときの後始末(#71)。error・close・開始失敗のすべてがここを通る。
   * **呼ぶ前に `isActive()` を確かめること。** フィールドを先に外すので、続けて届く
   * close は現行扱いにならず、二重には処理されない。
   *
   * 別のエンジンへは切り替えない。`stt_closed` を受けたクライアントが WS ごと張り直し、
   * 同じエンジンで `start` を送り直す(恒久エラーなら張り直さずに終わる)。
   */
  private failStt(err?: unknown): void {
    const { stt, scheduler, builder } = this;
    this.stt = null;
    this.scheduler = null;
    this.builder = null;
    // teardown() と同じく flush しない。クライアントは直後に WS を閉じるので、
    // ここで抽出を回しても結果は届かず、LLM の費用だけが再接続のたびに掛かる
    builder?.stop();
    scheduler?.stop();
    if (err !== undefined) {
      const { userMessage, permanent, code } = toSttError(err);
      console.error("[session] STT failed:", { code, permanent });
      this.send({
        type: "error",
        code: "stt_error",
        message: userMessage,
        ...(permanent ? { permanent } : {}),
      });
    }
    // 必ず最後。クライアントはこれを合図に WS を閉じる
    this.send({ type: "status", state: "stt_closed" });
    void stt?.stop().catch(() => {});
  }

  /**
   * この final に配る `finalSeq` を決めて返す(進めた後の現在値)。
   *
   * **カウンタを進めるのは Results の先頭(`segIndex === 0`)だけ。** 話者で分割された
   * 2件目以降は先頭と同じ番号を受け取る。`segIndex` を持たないアダプタ(将来の実装)は
   * undefined で来るので、その場合は1件ごとに進める＝分割なしと同じ扱いになる。
   */
  private assignFinalSeq(e: TranscriptEvent): number {
    if (e.segIndex === undefined || e.segIndex === 0) this.lastFinalSeq++;
    return this.lastFinalSeq;
  }

  private async stopSession(): Promise<void> {
    const stt = this.stt;
    const generation = this.sttGeneration;
    const scheduler = this.scheduler;
    const builder = this.builder;
    // 停止待ちの間に stop がもう一度届いても、待っている STT を null で上書きしない
    if (stt) this.drainingStt = stt;
    this.stt = null;
    this.scheduler = null;
    this.builder = null;
    if (stt) {
      await stt.stop().catch(() => {});
      // 待っている間に次の停止が始まっていたら、そちらの分は外さない
      if (this.drainingStt === stt) this.drainingStt = null;
      // onClose は停止前に this.stt を外すため旧イベント扱いで抑止される。
      // 代わりに、この stop の待機中に次世代 STT が始まっていない場合だけ正常終了を通知する。
      if (this.stt === null && this.sttGeneration === generation) {
        this.send({ type: "status", state: "stt_closed" });
      }
    }
    // 待っている間に WS が閉じた。結果の送り先が無いので、有料の抽出を始めない
    if (this.closed) {
      builder?.stop();
      scheduler?.stop();
      return;
    }
    // builder → scheduler の順。逆にすると、未確定の発話がスケジューラに届く前に
    // バッファが処理されて最後の発話を取りこぼす
    builder?.flush();
    // flush 済みなので、以降に遅れて届く final でタイマーを張り直させない
    builder?.stop();
    if (scheduler) await scheduler.flush(() => !this.closed).catch(() => {});
  }

  private async teardown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const stt = this.stt;
    this.stt = null;
    // 異常終了なので発話は捨てる（stopSession と違い flush しない）。
    // タイマーだけ確実に止める
    this.builder?.stop();
    this.builder = null;
    this.scheduler?.stop();
    this.scheduler = null;
    if (stt) await stt.stop().catch(() => {});
  }
}