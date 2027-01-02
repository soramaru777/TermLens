---
title: TermLens STT パイプライン
type: concept
project: termlens
scope: shared
sources:
  - README.md
  - public/capture-mode.js
  - public/audio-processor.js
  - tests/audio-resampling.test.ts
  - public/diagnostics.js
  - public/utterances.js
  - https://developers.deepgram.com/docs/diarization
  - https://developers.deepgram.com/reference/speech-to-text/listen-streaming
  - docs/local/status-2026-08-13.md
  - docs/raw/session-2026-08-13-fly-deploy.md
  - src/stt/
  - public/speaker-stats.js
  - public/app.js
  - tests/utterances.test.ts
related: [[termlens-architecture]], [[termlens-term-extraction]], [[termlens-open-issues]], [[termlens-deployment]], [[termlens-testing]]
confidence: high
updated: 2027-01-02
---

# TermLens STT パイプライン

マイク音声を Deepgram に流し、文字起こしを UI と用語抽出の両方に配る部分。汎用的な知見は `~/wiki/knowledge/deepgram-streaming-ja.md` に切り出してある。

## 入力

ブラウザの AudioWorklet で 16kHz PCM16 に変換し、WebSocket のバイナリフレームで送る。サーバーはそのまま Deepgram の streaming API に中継する。

### 間引く前に必ずローパスを掛ける

> 2026-08-20 修正: **当初の実装は線形補間だけで間引いており、アンチエイリアスのローパスが
> 無かった。** その結果、8kHz を超える成分が**そのままの大きさで**音声帯域に折り返していた
> （実測: 9kHz→7kHz、12kHz→4kHz、14kHz→2kHz がいずれも 0dB）。日本語の子音（サ行・
> シャ行・ツ・ハ行・破裂音）は 8〜16kHz に強いエネルギーを持つため、音声認識が最も頼る
> 手がかりが壊れていた。誤変換・欠落の主因と考えられる。
>
> 63タップの sinc + Blackman 窓 FIR を間引く前に掛けるよう修正した。実測で通過域は
> 4kHz まで 0.0dB・6kHz で -0.8dB、折り返しは 9kHz で -65dB、12kHz 以上は検出限界以下。
> 係数は端末ごとに入力レートが違うため実行時に設計する。ブロック境界で FIR が途切れると
> 周期ノイズになるので、直前ブロックの末尾を持ち越している。

> 2026-08-25 訂正・追記: 係数設計（`designLowpass`）を `public/lowpass.js` に切り出し、
> `tests/lowpass.test.ts` が DFT で振幅応答を毎回検証するようにした（[[termlens-testing]]）。
> **その実測で、阻止域の最悪値は 48kHz 入力で -64.6dB（帯域端の 9kHz）** と分かった。
> 上の「9kHz で -65dB」はわずかに楽観的だったので訂正する。44.1kHz 入力は入力ナイキストが
> 低いぶん阻止域が 9.8kHz 付近まで押し下がり **-75.3dB** と 10dB 以上の余裕がある。
> 実用上の差は無いが、テストの閾値は -64.0dB を採用している。上の記述と
> `audio-processor.js` のコメントは実測値に書き換え済み（コメントは定数と一緒に
> `lowpass.js` へ移動した）。
>
> **96kHz 入力ではローパスの阻止域が -21.9dB まで劣化する（実測、2026-08-25）。**
> 通過域も -2.46dB まで落ちる。63タップ固定で遮断周波数だけ実行時に決める設計のため、
> 入力レートが上がるほど遷移域が相対的に広がるのが原因。48kHz / 44.1kHz では問題ないが、
> 96kHz でマイクが開く端末では折り返し抑圧が実質2桁ぶん弱い。既存挙動として記録するに留め、
> テストは追加していない（Issue #18 の範囲外）。
>
> `lowpass.js` は AudioWorklet から static import されるため、**副作用（`registerProcessor` など
> worklet 固有の API）を置いてはいけない**。Node のテストから読めなくなる。
> 設計パラメータ（`FIR_TAPS` / `CUTOFF_MARGIN` / `TARGET_SAMPLE_RATE`）も `lowpass.js` が
> 唯一の定義箇所で、`audio-processor.js` / `app.js` / テストはすべてそこから import する。
> **未検証: AudioWorklet 内の static import はブラウザ差があり、iPad Safari での実機確認は未実施。**

### ブロック境界で読み取り位置を引き継ぐ

48 kHz の入力を 16 kHz に変換するとき、128 サンプルのブロックでは最後に位置 126 を読み、
次は 129 を読む。次ブロックの位置 1 に相当する。従来は 129 サンプルを消費済みとみなし、
毎回 0 から再開していた。1 秒の入力で 16,125 サンプルが生成される原因だった。

入力 1 サンプルを `targetRate` 単位として、出力ごとに `inputRate` ずつ進める。
実際に取り除いた入力の長さだけを位相から引く。44.1 kHz でも端数を整数で保持できる。
`tests/audio-resampling.test.ts` は 44.1 / 48 / 96 kHz で一括・128 固定・可変長に分けた
結果を、未送信の端数を含めて PCM 単位で照合する。実声での精度は [[termlens-testing]] を参照。

## Deepgram の設定

`nova-3` / `language=ja` / `diarize` / `keyterm` を有効化。`DEEPGRAM_MODEL` で `nova-2` に切り替えられるが、**語彙ブーストのパラメータ名が nova-3=keyterm / nova-2=keywords と異なる**ためアダプタ側で吸収している。

## 用語集ブースト

会議前に入力した用語集（参加者名・社名・専門用語）を keyterm prompting に渡す。
Nova-3 の keyterm は**日本語を含む多言語に対応済み**（2026-08 時点で確認）。**LLM による後段補正の前に、STT の段階で認識精度が上がる**のが利点。

実測: 「クバネテス」→ Kubernetes の修正を確認済み。

## 話者分離

話者が変わると段落を分け、色付きの話者チップ（話者A/B/…）を表示する。

> 2026-08-26 更新（Issue #20）: **多数決（`dominantSpeaker()`）をやめ、word の `speaker` が
> 切り替わる位置で発話を分割するようにした。** それまでは 1 セグメント全体を 1 話者に潰していたため、
> 1 セグメント内に入った短い相槌や話者交代が多数派話者に吸収されて消えていた。
> `dominantSpeaker()` は削除済み。

### Deepgram 側のパラメータは `diarize=true` のまま（Issue #46 で確認）

`src/stt/deepgram.ts` は `diarize=true` を送っている。**`diarize` は deprecated だが、
今日の挙動は `diarize_model` と変わらない。**

- streaming の `diarize_model` は **`v1` と `latest` のみ**（`v2` は streaming 非対応）
- その `latest` は**現状 v1 に解決される**。deprecated な `diarize=true` も v1 に行く
  ＝ どちらを送っても同じ diarizer が動く
- **`diarize` と `diarize_model` の同時指定は 400 で拒否される。** つまり切り替えるなら
  「足す」ではなく**入れ替え**になり、失敗したときに diarization ごと落ちる

> 出典は Deepgram の公式ドキュメント（下の `sources`）。**実機で 400 を確認したわけではない**
> ため、切り替える PR では mock ではなく実接続で 1 回確かめること。

以上から #46 では触っていない。切り替えるなら単独の PR にする。どの diarizer が実際に
動いていたかは `diarize_info`（後述の診断）で観測できるようになった。

`splitBySpeaker()`（`src/stt/split.ts`）の規則は2つだけ。

1. セグメントの `speaker` は、そのセグメント内で**最初に現れた**定義済み speaker
2. 定義済みの speaker が現セグメントの speaker と異なったら、そこで新セグメントを開始する

`speaker` が `undefined` の word は**境界を作らず直前のセグメントに吸収**する。diarize 有効時に
speaker が欠けるのは例外的で、独立させると 1 語だけの発話が量産されるため。先頭が `undefined` 続きの
場合は、そのセグメントで最初に現れた定義済み speaker を後から採用する。全語で不明ならセグメントの
`speaker` も `undefined` になる（`app.js` は `speaker != null` でチップ表示を分岐しており対応済み）。

分割された発話は `transcriptCb` を複数回呼ぶことで流す。`onTranscript` は 1 メッセージに
つき何回でも呼べる契約であり、`app.js` の `groupUtterances()` が連続する同一話者をまとめ直すため、
分割された発話が届いても表示は自然にまとまる。

> 2026-08-26 まで: 「**`SttAdapter` / `TranscriptEvent` / `protocol.ts` / `session.ts` /
> `public/app.js` はいずれも無変更**」（2026-08-29 更新）。Issue #36 で
> `TranscriptEvent` に `segIndex`、`ServerMessage.transcript` に `finalSeq` が
> 増え、`session.ts` が採番するようになった。`groupUtterances()` は `public/utterances.js` へ
> 移してある。分割規則そのもの（`splitBySpeaker()`）は変わっていない。

分割ロジックは **`src/stt/split.ts` に依存ゼロで置いてある**（import は `types.ts` の型のみ）。
`deepgram.ts` に置くと、使いたいだけの `mock.ts` とそのテストが `ws` と `config.ts` を連れ込み、
`STT_PROVIDER=deepgram` でキー未設定の環境では **mock のテストが import 時に throw する**
（実際に踏んだ）。`src/extract/normalize.ts` を切り出したのと同じ理由（[[termlens-testing]]）。

### 最小語数の閾値は入れていない

**「短い相槌を別話者として残す」ことと「1 語だけの話者番号の揺れを無視する」ことは同じ現象の裏表**。
相槌は 1〜2 語なので、閾値（例: 2 語未満は前後に吸収）を入れると相槌そのものが消える。

その代償として、Deepgram の speaker がノイズで揺れた `[0,1,0,1]` のような列は**そのまま 4 分割として
露出する**。多数決はこの揺れを吸収していたので、ここは退行しうる点。どの程度細切れになるかは
実機データがないと測れないため、[[termlens-testing]] の評価基盤で話者誤分類率を測ってから
閾値の要否を判断する（それまで根拠のない定数は入れない）。

> 2026-08-29 更新（Issue #36）: **実機データが取れたので、表示側の後処理として補正を入れた。**
> Android 実機の約 49 分・複数話者セッションで、補正なしの `groupUtterances()` は 642 グループを
> 作り、うち 3 文字以下が 255 件（約 39.7%）。さらにその約 78% が「同一秒内に複数の speaker が
> 切り替わる」箇所に含まれていた。**`splitBySpeaker()` の判断（閾値を入れない）は据え置き**で、
> 補正は下記のとおり表示・エクスポートの直前にだけ効く。

### 話者ラベルの揺れは表示側で補正する（Issue #36）

**サーバー側の分割規則は変えず、`public/utterances.js` が表示・エクスポート用のコピーの上で
`speaker` ラベルだけを直す。** raw の `finalLines` は無変更のまま `localStorage` に保存される。

中心にある判断は **「何も削除しない」**。補正するのは `speaker` ラベルだけで、テキストも行数も
減らない。jitter と判定された行は前後と同じ話者になり、結果として同じ段落へ入る。これで
「短い相槌を無条件に消さない」を**閾値の当たり外れではなく構造として**満たす — 閾値を外しても
起きるのは「短い発話が隣の段落に混ざる」ことであって、発言の消失ではない。

判定は `finalLines[i]` について次を**すべて**満たすとき。

1. `prev` / `next` が存在し、どちらも再接続の区切り印ではない（境界を越えない）
2. `prev.speaker === next.speaker` かつ `line.speaker` と異なる。**補正先は必ず確定した話者**
   （前後が不明なら、確定していたラベルを不明で上書きすることになるので補正しない）
3. `line.text.length <= JITTER_CHAR_LIMIT`
4. `prev.seq === line.seq === next.seq`（3 件とも同じ final 由来）。1 つでも `seq` を欠く場合だけ
   受信時刻の窓（`JITTER_WINDOW_MS`）へフォールバックする

**4 が「本物の相槌を消さない」の本体。** 別の final として届いた「はい」は `seq` が違うので、
どれだけ短くても吸収されない。長さの閾値が効くのは「1 つの final が話者ラベルの揺れで割れた」
場合だけに絞られる。

走査は左から順で、補正済みの結果を次の判定に使うため `A → B(短) → A → C(短) → A` は 1 パスで
畳める。**再走査のループは持たない** — 補正は `out[i].speaker = out[i-1].speaker` なので、i を
直したことで i-1 の判定が新たに成立することはあり得ない（成立には「前後が同じ話者で真ん中だけ
違う」が要るが、補正後の i は i-1 と同じ話者になる）。後ろ向きの波及は同じパスの中で処理される。

> 2026-08-29 更新: 当初は `JITTER_MAX_PASSES`（既定 4）で再走査していたが、**1 に落としても
> 結果が変わらない**ことがレビューで判明した（20 万件のランダム入力で差分 0）。「人がチューニング
> する定数」として並べたうちの 1 つが動かしても何も起きない状態は、調整担当を誤らせるので削除した。

閾値は `public/utterances.js` の先頭に 2 つだけ置いてある。**実機データを見てチューニングする
のはそこだけ**という形にしてある。

| 定数 | 暫定値 | 根拠 |
|---|---|---|
| `JITTER_CHAR_LIMIT` | 4 | 実機の分布は 3 文字以下 39.7% / 5 文字以下 53.4%。5 文字まで広げないのは「そうですね」のような**本物の短い発話**がそこに集中するため。3 文字＋余白 1 文字 |
| `JITTER_WINDOW_MS` | 500 | `seq` を欠く行（#36 以前に保存されたセッション）専用のフォールバック。同じ final 由来のイベントは同じ tick で送られ受信時刻差は実質 0ms なので、意図的に狭い |

**未検証**: 実機での前後比較はまだ人が行っていない（[[termlens-open-issues]]）。

#### 同じ final 由来かを `finalSeq` で判定する

`ServerMessage.transcript` に **`finalSeq`（final 1 件ごとの連番）を追加した**。1 つの Results を
話者で分割したイベントには同じ番号が付く。クライアントへ増えたフィールドはこれ 1 つだけで、
`words` / `speechFinal` と同じく `segIndex` はサーバー内部に留めている。

採番は `src/session.ts` が持つ。`buildFinalEvents()` は**純関数なので自分では採番しない** —
グローバルカウンタを持たせるとテストの決定性が壊れる。分割の事実（`segIndex`）だけをイベントに
載せ、`session.ts` が `segIndex === 0`（または `undefined`）でカウンタを進める。分割数は載せない
（採番に要るのは「先頭かどうか」だけで、件数には読み手がいない）。

- 分割されなかった final も `segIndex: 0` を通るので必ず 1 つ採番される
- `segIndex` は**空の text を捨てた後に**振る。捨てる前に振ると先頭が落ちたときに
  `segIndex === 0` が 1 件も出ず、採番が進まないまま前の final と同じ番号になる
- mock アダプタも `buildFinalEvents()` を通るので同じ規則が効く
- **配る番号は 1 から。** サーバー側カウンタ（`Session.lastFinalSeq`）の 0 は「まだ 1 件も
  配っていない」ことを表す初期値で、クライアントに 0 は届かない
- カウンタは WS 1 本の生存期間を通じて持ち、**同じ接続で stop → start しても 0 に戻さない**
  （戻すと停止前後の final に同じ番号が付き、別発話が結合されうる）。再接続で WS ごと張り直された
  場合は 1 から振り直しになるが、クライアントは再接続の境界で必ずグループを切るので衝突しない

用語抽出（`UtteranceBuilder`）は `session.ts` が final を直接渡す別経路のままで、この補正の
影響を受けない。**画面と Markdown エクスポートは同じ `groupUtterances()` を通る**（片方が
自前でまとめ直すと補正結果が割れる。`tests/app-wiring.test.ts` が呼び出しを固定している）。

#### 診断統計はクライアント側で raw から集計する（Issue #46）

想定話者数と**実検出話者数**の差を測るための統計を、`public/speaker-stats.js` の
`collectSpeakerStats()` が **`public/app.js` の raw な `finalLines`** から集計する
（サーバーは word 数と diarizer の metadata だけを足す）。

**なぜクライアント集計で raw と等価になるか。** `splitBySpeaker()` は **word の speaker が
切り替わる位置でしかセグメントを切らない**ので、クライアントが受け取る final イベント列は
「raw word の同一話者ラン」の列そのものになる。

```
Deepgram words:  [w0:sp0][w1:sp0][w2:sp1][w3:sp1][w4:sp0]
                          └─ seg(sp0) ─┴─ seg(sp1) ─┴─ seg(sp0)
```

- **検出話者数** … ラン集合の speaker 種類数 ＝ word レベルと一致
- **遷移** … 隣接ランの `(from,to)` ＝ word レベルと一致。`0→0` はそもそもランにならないので
  「同一話者の継続を数えない」が構造で満たされる
- **word 数** … ランごとの `words.length` を `ServerMessage.transcript.wordCount`（**整数1つ**）
  として送れば一致する。`words` 配列そのものは #19 の判断どおり載せない

**集計元は必ず `finalLines`（`groupUtterances()` の結果ではない）。** 上の jitter 補正は
コピーの上で `speaker` を書き換えるので、補正後から集計すると**補正の効き具合を測るための
統計が補正後の値になる**。この配線は純関数のテストでは守れないので、
`tests/app-wiring.test.ts` が `collectSpeakerStats(finalLines)` という呼び出しを固定している。

**`w` を持つ行が1件も無ければ割合の分母は文字数へ落ちる**（旧サーバー・#46 以前に保存された
セッションの復元経路）。落ちること自体より **どちらで計算したかを返す**ことが要点で、
`ratioBasis` として返し Markdown にも書く — 分母が黙って入れ替わると、別々のセッションから
取った数値どうしを比較できなくなる。

診断に出るのは speaker 番号・word/segment 数・割合・遷移数・**セッション開始からの相対時間**・
diarizer の metadata だけ。**会話本文・音声・絶対時刻・`request_id` は出さない**
（`request_id` はセッションを一意に指す値で、診断ファイルは共有されうる。
`public/diagnostics.js` の `TRACK_KEYS` と同じ採用リストの発想で、`DeepgramMetadata` の型に
そもそも持たせていない）。

**この Issue では speaker の強制統合などの補正は行っていない。** 警告文も
「偽 speaker の可能性」「潰れている可能性」と断定しない形にしてある。閾値
（`MINOR_SPEAKER_RATIO` = 0.05 / `DOMINANT_SPEAKER_RATIO` = 0.90）は暫定値で、
実データを集めてから判断する（[[termlens-open-issues]]）。

#### 想定話者数を超えた少数 speaker の島を寄せる（Issue #48）

**表示側の補正は 6 段**（#50 で③、#55 で⓪、#61 で③b、#63 で③a が加わり、グループ化まで含めて 7 段）。どの段も
raw の `finalLines` は書き換えず、表示・エクスポート用コピーだけを直す。テキストも行数も
変えない。

> 2026-09-05 まで: 3 段（①②③。グループ化まで含めて 4 段）。#55 で⓪が先頭に加わった。
> 2026-09-07 まで: 4 段（⓪①②③。グループ化まで含めて 5 段）。#61 で③の後ろに③b が加わった
> （⓪①②③④ の番号はコード・テストのコメントに広く使われているので振り直していない）。
> 2026-09-08 まで: 5 段（⓪①②③③b。グループ化まで含めて 6 段）。#63 で③と③b の間に③a が加わった。

```
finalLines（raw / localStorage に保存されるのもこれ）
  │
  ├─ collectSpeakerStats(finalLines) ──▶ #46 の診断統計（raw）
  │                                          │
  │                          主要 speaker の選定・③b の遷移(E3)に使う
  │                                          ▼
  └─ ⓪ smoothSpeakerBoundaries() ─▶ ① smoothSpeakerJitter() ─▶ ② planMinorIslandMerges() ─▶ ③ planUnresolvedMinors() ─▶ ③a planUnknownReattribution() ─▶ ③b planLongMinorRuns() ─▶ ④ mergeSameSpeaker()
     #55 同一 final の断片           #36 局所 jitter              + applyMerges                + applyNeutralize             + applyMerges（印も落とす）      + applyMerges/Neutralize    + runs（連結子）
                                                                  #48 minor island             #50 中立化                    #63 話者不明の再帰属             #61 長い minor run          #55
                                                                                               ├ 印を立てた run ──────────▶ ┘                                │
                                                                                               └ tooLong の run ───────────────────────────────────────────▶ ┘
```

順序は `correctSpeakers()` の中に閉じてあり、呼び出し側の規律にはしていない。

きっかけは実機の 1 サンプル（2 人の会話で 4 speaker 検出、
`0: 646 word (78.7%) / 1: 11 (1.3%) / 2: 160 (19.5%) / 3: 4 (0.5%)`）。
`0 → 1 → 0` のような島が複数回出る一方、`2 → 3 → 0` のように前後の主要 speaker が
異なるケースもあった（[[termlens-open-issues]]）。

##### ゲート（どれか 1 つでも当たれば 1 件も補正しない）

| 条件 | `disabledBy` | 理由 |
|---|---|---|
| 想定話者数が「自動」 | `auto` | 人数の申告が無いので減らす根拠が無い |
| 想定話者数が「N 人以上」 | `atLeast` | 上限が定まらない。**`count === 4` のハードコードにしない**（「4 人ちょうど」を将来足したときに黙って壊れる） |
| 検出話者数 ≦ 想定話者数 | `detectedNotOver` | 検出が想定以下なら減らす理由が無い |
| 総 word 数（または総文字数）< `MIN_TOTAL_WORDS_FOR_ISLANDS` | `tooFewWords` | 序盤は主要 speaker の順位が信用できない |

**「効いていない」と「効いた結果 0 件」は別の事実**なので、ゲートで空にした理由は
`disabledBy` として返し、診断に 1 行出す。

##### 判定

主要 speaker は統計の値の降順 → speaker 番号の昇順で上位 N 名のうち `ratio >= MINOR_ISLAND_MAX_RATIO`
のもの。**tie-break を明示するのは純関数の決定性のため**で、同数が上位 N の境界にまたがると順位が
不定になる。

minor は「主要でない」かつ、次の **2 経路のどちらか**に当たる speaker（#59）。両方に当たれば
`absolute` に 1 回だけ数える（1 speaker 1 種別。古くて強い規則を優先する）。

| 種別 | 条件 | 意図 |
|---|---|---|
| `absolute` | `ratio < MINOR_ISLAND_MAX_RATIO`（3%） | #48 からの絶対判定。据え置き |
| `relative` | `ratio / 最小の主要 speaker の ratio <= MINOR_ISLAND_RELATIVE_MAX_RATIO`（0.10）かつ `ratio < MINOR_ISLAND_RELATIVE_CAP_RATIO`（5%） | 固定 3% を僅かに超える偽 speaker を、**主要 speaker との差が十分大きい**ことで拾う |
| `none` | どちらでもない | `others`（対象外）。run を作らない |

> 2026-09-06 まで: minor は「主要でない」かつ `ratio < MINOR_ISLAND_MAX_RATIO` の 1 経路だった
> （2026-09-07 更新）。実機 2 サンプル目（想定 2 人で `56.6% / 40.0% / 3.4%`）の 3.4% が固定 3% を
> 0.4pt 超えて `others` に落ち、②にも③にも掛からず 3 人目として残ったのがきっかけ。

相対判定の基準は**統合先になれる主要 speaker の最小 ratio**（上位 N 位でも絶対閾値未満で主要から
落ちた speaker は基準にしない）。主要 speaker が空なら基準が無いので相対判定は行わない。
**主要 speaker 側も小さい崩れた分布（`90% / 4% / 3.4%`）では 3.4 / 4 = 0.85 で minor にならない** —
そういう分布では minor と主要を区別できないので意図どおり。想定 2 人の実分布では最小の主要 speaker が
50% を超えることは無いため、現行値（0.10 / 5%）では絶対上限が単独で効く分布は作れない。上限は
相対閾値を広げたときの歯止め。

発話行を 1 パスで走査し、**同一 minor speaker が連続する run** を切り出す。run は別の
speaker（主要でも別の minor でも）・話者不明・再接続の印で切れる。run 全体を寄せるのは
次を全部満たすときだけで、満たさなかった run は理由別に数える（`skipped`）。

1. run の前後に**確定 speaker つきの発話行**がある … 無ければ `edge`
2. run と前後の間に再接続の印が無い … あれば `boundary`
3. 前後の speaker が一致し、かつそれが主要 speaker … 違えば `mismatch`
4. run の合計 word 数 ≦ `MINOR_ISLAND_MAX_WORDS` … 超えれば `tooLong`

**run として切り出すことが要点。** 1 行ずつ判定すると `A → X → X → A` は
「1 つ目の X の次が X、2 つ目の X の前が X」で**一度も発火しない**が、実データはこの形で出る。
逆に **異なる minor が隣接したら run を切る** — `A → X → Y → A` の `X → Y` という遷移
**そのものが観測された話者交代**であり、またいで両方を A へ寄せると観測事実を消してしまう。

##### ①→② の順序が結果を変える

```
A → [jitter B] → minorX → A

  ② を先にすると … prev が B なので「前後が同じ主要 speaker」に当たらず補正されない
  ① を先にすると … B が A に直り、A → minorX → A が見えるので補正できる
```

どちらの段も自分の条件は緩めないまま、**後段が見える範囲だけが広がる**。順序は
`groupUtterances()` の中に閉じてあり、呼び出し側の規律にはしていない
（`tests/utterances.test.ts` に「順序を入れ替えたら落ちるテスト」がある）。

##### 主要 speaker は raw の統計から選ぶ

②に渡す統計は `collectSpeakerStats(finalLines)`、つまり**①を通す前の raw** から取る。
`tests/app-wiring.test.ts` が「`collectSpeakerStats` は `finalLines` に対して呼ぶ」を
固定しており（#46）、①通過後のコピーから取るとその不変条件が壊れる。実害の面でも、
①が動かすのは 4 文字以下の行だけなので word 数の順位は動かない。

##### 閾値（`public/utterances.js`。#48 の 3 つは 1 サンプル、#59 の 2 つは 2 サンプル目、#61 の 5 つは 3 サンプル目由来の暫定値）

| 定数 | 暫定値 | 役割 |
|---|---|---|
| `MINOR_ISLAND_MAX_RATIO` | 0.03 | **機械が黙って統合してよい**線（絶対判定） |
| `MINOR_ISLAND_RELATIVE_MAX_RATIO` | 0.10 | 最小の主要 speaker に対する比がこれ以下なら相対判定で minor（#59）。実機値 0.085 が通る側 |
| `MINOR_ISLAND_RELATIVE_CAP_RATIO` | 0.05 | 相対判定で minor にしてよい絶対割合の上限（未満）。`MINOR_SPEAKER_RATIO` と同じ値（#59） |
| `MINOR_ISLAND_MAX_WORDS` | 20 | 1 つの島として吸収してよい最大 word 数。**③b の「長い run」の下限でもある** |
| `MIN_TOTAL_WORDS_FOR_ISLANDS` | 200 | これ未満では主要 speaker の順位を信用しない |
| `LONG_MINOR_NEUTRALIZE_MAX_RATIO` | 0.03 | ③b が長い run を中立化してよい minor 比率の上限（未満）。`MINOR_ISLAND_MAX_RATIO` 以下であることをテストで固定（#61） |
| `LONG_MINOR_MAX_RUNS` | 1 | 同じ speaker の長い run がこれを超えたら③b は中立化しない（#61） |
| `LONG_MINOR_MAX_WORDS` | 60 | ③b の 1 run の word 上限。**再帰属と中立化の両方**に掛ける（#61） |
| `LONG_MINOR_MIN_MERGE_SEGMENTS` | 2 | ③b の再帰属の根拠 E1 に要る safe merge の segment 数（#61） |
| `LONG_MINOR_TRANSITION_BIAS` | 0.75 | ③b の根拠 E3 で「遷移が片方の major に偏っている」とみなす割合。遷移総数 2 以上のとき（#61） |

**分母が文字数へ落ちるセッション（旧サーバー・#46 以前の保存データ）では補正しない**
（`charsBasis` ゲート）。閾値は word 数で決めた値で、文字数に当てると意味が変わり、しかも
**逆方向にずれる** — 日本語のおよそ 1 word ≒ 2 文字で見ると `MINOR_ISLAND_MAX_WORDS` は
厳しくなって取りこぼし、`MIN_TOTAL_WORDS_FOR_ISLANDS` は**緩くなって危険側に外れる**。
旧セッションのために補正精度を賭けない。

**`speaker-stats.js` の `MINOR_SPEAKER_RATIO`（5%）とは別物。** あちらは「**人が見て疑うべき**」
線で、診断の警告文（「偽 speaker の可能性」）にしか使わない。こちらは機械が自動で
ラベルを書き換える線なので、当然もっと厳しくなる。役割が違うので**名前とファイルの両方で
離してある** — 片方を実機データで動かしたときに、もう片方を触ったつもりにならないため。

相対判定の絶対上限 `MINOR_ISLAND_RELATIVE_CAP_RATIO` は `MINOR_SPEAKER_RATIO` と**同じ値だが別定数**
（#59）。値を揃えてあるのは「**診断が疑わない割合の speaker を、機械が相対判定で寄せることはない**」
という関係を保つため。値の一致はテストで固定してあり、片方だけ動かすのは意図的な判断になる。

##### 診断への出方

「話者分離の診断」に、raw の**検出話者数**と別ラベルで**表示上の通常話者数**（補正後の行から
`collectSpeakerStats()` で数える。#50 で中立化したぶんは除く）が並び、`### 表示補正（minor island）` として補正の
`from → to` 表・主要/minor/対象外の顔ぶれ・**見送りの理由別件数**が出る。#46 の「診断は raw から」は
崩していない（raw が主で、補正後は従の併記）。

#59 で **minor 判定の内訳**（`絶対 / 相対 / 対象外` の件数）、**minor 判定の閾値**（絶対 / 相対 / 上限）、
**相対判定の基準**（最小の主要 speaker の割合）、extra speaker ごとの **判定行**（割合・相対比・各閾値への適合/超過）が加わった。
実機で「相対」が増えるかどうかが `MINOR_ISLAND_RELATIVE_MAX_RATIO` を動かすべきかの唯一の材料。
閾値の値は計画（`thresholds`）に載せて診断へ渡す — `diagnostics.js` は AudioWorklet から static import
されるため `utterances.js` を import できない（⓪の見送り理由のキーと同じ流儀）。

**診断は必ず `planDisplayCorrection()` を通す。`planMinorIslandMerges()` を raw の
`finalLines` に直接当ててはいけない。** 表示に効くのは①jitter を通した後の行に対する計画なので、
raw から立てた計画とは**両方向にずれる**:

- jitter が先に島を潰していれば、raw の計画は #48 の手柄を過大に数える
- jitter が島を作っていれば、raw の計画は 0 件なのに表示では補正が効く
  （「表示補正 0 seg」と「表示上の話者数が減っている」が同じ節に並ぶ）

どちらも `skipped` の理由別内訳を事実と違う値にする。その内訳は閾値を決めるための唯一の
材料なので、ずれた数字は測定器の目盛りが狂っているのと同じ。**「統計を raw から取る」
（#46 の不変条件。こちらは正しい）と「走査する行の配列」は別の話**で、揃えるのは後者。

**見送りの内訳を出すのが要点。** 「`run が長い` が多い ⇒ `MINOR_ISLAND_MAX_WORDS` が狭すぎる」
と実データから読める。これが無いと人が閾値を決められない。会話本文は 1 文字も出ず、
出るのは speaker 番号・件数・word 数だけ。

#### 統合先を決められなかった minor speaker を中立化する（Issue #50）

#48 が安全に統合できたのは `A → X → A`（前後が同じ主要 speaker）だけで、残った
`B → X → A`（前後の主要 speaker が異なる ＝ `skipped.mismatch`）は見送っていた。
見送ったぶんは**表示上 minor X が「話者C」として残る**ため、2 人だと申告した会話に
第三者が発言したように見える。

**取る手は「A/B のどちらかへ推測で寄せる」ではなく「通常の追加話者として表示しない」。**
前後が違う以上どちらへ寄せても根拠が無く、寄せた側の発言として本文が残るほうが、
「誰の発言か決められなかった」と示すより誤解を生む。中立ラベルは **`話者不明`**
（`public/speaker-stats.js` の `UNRESOLVED_SPEAKER_LABEL` が唯一の定義箇所。画面・
Markdown・診断が同じ文言を引く）。

##### 対象は `mismatch` だけ

| 見送り理由 | 中立化 | なぜ |
|---|---|---|
| `mismatch` かつ run が上限以下 | する | 「統合先を安全に決められない」そのもの。2026-09-09 から: ③は据え置きのまま、**③a（#63）が同一 final で major へ戻せるものは戻す** |
| `mismatch` かつ run が上限超え | しない | 下の `tooLong` と同じ理由。**③で長さを当て直す** |
| `tooLong` | しない | 誤割り当てされた**本物の発話**でありうる（隠すと発言者が消えたように見える）。2026-09-08 から: ③は触らず、**③b（#61）がより厳しい条件で引き取る** |
| `edge` / `boundary` / `unknown` | しない | そもそも隣を見られなかっただけで、島かどうかの判断が付いていない |

**③が長さ（`MINOR_ISLAND_MAX_WORDS`）を当て直すのが要点。** ②の判定順は
`mismatch → tooLong` なので、`B → X(長い) → A` は `mismatch` が先に立ち `tooLong` に
到達しない。③で当て直さないと「長い run は隠さない」という安全弁が**この段だけ効かず**、
上限なしで隠すことになる。落とした run は `tooLong` へ付け替えて返すので、診断の
「中立化の対象外」は②の「表示補正の見送り」とその差ぶんだけ違う数字になる。

`edge` / `unknown` を将来含めるかどうかは実機の件数を見てから決める
（[[termlens-open-issues]]）。判断できるよう、診断は**対象外の理由別件数**を必ず出す。

##### `speaker` を `null` に潰さない

③が立てるのは `unresolved: true` という印だけで、**raw の speaker 番号は表示用コピーにも
残す**。潰すと 2 つ壊れる。

1. `mergeSameSpeaker()` は `last.speaker === line.speaker` で結合するので、隣接した
   **異なる** minor が `null === null` で 1 段落に溶ける。`X → Y` という遷移そのものが
   観測された話者交代であり、②が run を切ってまで守った不変条件をここで崩す
2. 診断で追えなくなる。raw で speaker が付かなかった行（#46 の「話者不明のセグメント」）と
   「番号は付いたが統合先を決められなかった行」は別の事実で、閾値の材料になるのは後者だけ

したがって `mergeSameSpeaker()` は `unresolved` の行を**通常の発話とは絶対に結合しない**。
ただし**同じ raw speaker の中立行が続くときは 1 段落にまとめる** — run は「同一 minor の
連続」を別 speaker・話者不明・再接続で切って作ってあるので、隣接する中立行の speaker が
同じなら同じ run ＝ 1 つの発話のかたまりであり、ここで割ると #36 が正面から潰した
「1 発話が細切れに表示される」をこの段が作り直すことになる。`X → Y` は speaker が違うので
割れる。**`speaker` を残しているからこの 2 つを区別できる**。

##### 復元データ由来の `unresolved` は信じない

`finalLines` は `localStorage` から**検証なしで**復元されるので、`unresolved` にも任意の値が
入りうる。素通りさせると、想定話者数が既定の `auto`（＝この段が無効）でも画面には中立チップが
出て、診断は「無効（想定話者数が自動）」と言う — **画面と診断が違う事実を語る**。
復元データ由来の印は `correctSpeakers()` の入口の `stripRestoredMarks()` で 1 回だけ落とす
（`definedSpeaker()` / `num()` / `normalizeExpectedSpeakers()` と同じ、消費側で丸める規律）。

> 2026-09-08 まで: `applyNeutralize()` が最初に印を落としてから計画を当てていた。③の後で同じ印を
> 立てる段（③b、#61）が呼び直せないため、剥がす責務を入口へ移した（2026-09-08 更新）。

##### ②に `skippedRuns` を足した

③が「どの行を中立化するか」を知るには run の `indexes` が要る。②が見送り理由の**件数だけ**を
返す形のままだと③が run を切り直すことになり、「同一 minor の連続を、別 speaker・話者不明・
再接続で切る」という規則が 2 箇所に実装される。片方だけ直したときに②の見送り件数と③の
中立化件数が静かに食い違うので、②の戻りに
`skippedRuns: [{ reason, speaker, words, indexes }]` を足した。`skipped` の件数は互換のため
据え置きで、両者は同じ 1 つの関数を通るため構造上ずれない
（`tests/utterances.test.ts` が一致を固定している）。

##### ゲートは②と同一

②が `disabledBy` を持つならそのまま返して空の計画にする。**独自のゲートは足さない** —
「想定話者数を超えて検出された」という前提が無いところで minor を隠す根拠は無く、
ゲートを 2 組持つと「②は効いているのに③だけ無効」という説明のつかない状態が作れてしまう。

##### 表示上の話者数の定義が変わった

`planDisplayCorrection()` の `displayDetected` は「**表示上の通常話者数**」になった。
中立化した speaker は画面にも Markdown にも「話者C」として出ないので、数え続けると
「話者Cは表示されないのに表示上の話者数は 3」という読めない値になる。

**`collectSpeakerStats()` には手を入れない**（#46 の raw 統計の定義箇所）。数えるためだけの
ローカルなコピーで `unresolved` を speaker 不明へ落とす。**このコピーは表示に使わない** —
表示側は raw speaker を保持したままの配列を見る。

##### 診断への出方

`### 表示補正（minor island）` の中に続けて出る。会話本文は 1 文字も出ない。

```
- 表示上の通常話者数: 2
- 表示中立化: 1 seg / 2 word
- 表示中立化 2 → 話者不明: 1 seg / 2 word
- 中立化の対象外: run が長い 1 / 端 0 / 再接続境界 0 / 隣が話者不明 0
```

見出しを「表示中立化」にしたのは、**既存の「話者不明のセグメント」（#46。raw で speaker が
付かなかった行）と紛れないため**。表示上はどちらも「話者不明」と出るが、原因も対策も別
（前者は diarization そのものの問題、後者は #48 の統合条件の問題）で、同じ見出しに並ぶと
実データを見た人がどちらの数字を見ているのか分からなくなる。②と同じく「効いていない」
（ゲートで無効）と「効いた結果 0 件」も区別する。

#### 話者不明にした minor 発話を同一 final で major へ戻す（Issue #63）

#61 マージ後の実機（想定 2 人、raw 4 speaker）では表示上の通常話者数は 2 に収束したが、#50 が
`話者不明` にした minor 発話が 8 seg 残った。その一部は `A(seq=10) → X(seq=10) → B(seq=11)` の形で、
X は A と**同じ Deepgram final** に入っている — A の発話の途中で speaker が誤分離された可能性が高く、
⓪（#55/#57）が同じ根拠で寄せている断片の、長さだけが⓪の上限（3〜5 文字）を超えたもの。③の判定は
据え置いたまま、③と③b の間に **③a `planUnknownReattribution()`** を足し、「同一 final」という根拠を
**minor と判定済みで③が印を立てた run に限って** `MINOR_ISLAND_MAX_WORDS`（20）まで広げた。

##### 位置と入力

- 入力は **③の戻り `neutralizedRuns`**（新設。run 単位・走査順 `{ speaker, words, indexes }`）だけ。
  既存の `neutralized`（speaker 単位に集約）では run の境目が消えていて前後の `seq` を見られない。
  ②が `skippedRuns` を足した #50 と同じ理由で③に足し、**③a で run を切り直さない**（「同一 minor の連続を
  別 speaker・話者不明・再接続で切る」規則は②の 1 か所のまま）。`neutralized` / `skippedRuns` は不変
- 独自に minor 判定はしない。②のゲート・#59 の minor 判定・③の `mismatch` と 20 word 上限を通った run
  だけが候補になる。Issue の「反対側 major が存在しない」形（`A(seq=N) → X(seq=N)` で会話が終わる）は
  ③が `edge` で中立化しないので候補に入らない（含めるなら「③の対象に `edge` を足す」という #50 で
  見送った別の判断）
- **ゲートは②と同一**。②が `disabledBy` なら③a も同じ理由で無効、計画が無ければ `noPlan`、候補 0 件は
  「有効・0 run」（③b と同じ）
- 走査する行は⓪①通過後の配列（③b と同じ）。②③の適用は行数も並びも変えないので添字はそのまま
  合成後の配列に当たる
- **③b の候補（`tooLong`）とは互いに素**なので、③a を③b の前に置いても③b の結果は変わらない。
  ③b の E1（safe merge）は②の `merges` だけを数え、**③a の再帰属は E1 に数えない**（根拠の連鎖を
  作らない。③a が 2 本戻した minor の長い run が E1 + E2 で再帰属しないことを fixture で固定）

##### 判定（run 1 本に結論は 1 つ。根拠は同一 final だけで、新しい閾値定数は無い）

1. run の全行が数値の `seq` を持たなければ `noSeq`、持つが値が割れていれば `mixedFinal`（時間窓へは
   落とさない。⓪と同じで、挟まれていない分①より弱い証拠で動くので緩い判定に落とすと寄せる側へ倒れる）
2. 両隣（`indexes` の直前・直後の行そのもの）が run と同じ final なら `sameFinalBoth`（Issue の
   「両側同一 seq」。A と B の境目に挟まった断片の形で、どちらへ戻すかを決められない）、どちらとも
   別 final なら `differentFinal`（Issue の「全て別 final」）。隣が再接続の印・範囲外なら「別 final」扱い
3. 片側だけ同じ final なら、その隣を anchor にする。anchor が major でなければ `anchorNotMajor`、
   major なら **X → anchor へ再帰属**（`evidence: [{ kind: "seq", major }]`）

**反対側の隣が major かどうかは見ない。** `Y(minor, seq 9) → X(seq 10) → A(seq 10)` は A へ戻す
（X→Y の境目は跨がない。Y は別 final なので影響しない）。`Y(seq 10) → X(seq 10) → A(seq 11)` は
`anchorNotMajor` で維持（`X → Y` の遷移は観測された話者交代）。長さの上限は足さない — 候補は③で
20 word 以下に絞られている。`seq` の無い旧セッションは全件 `noSeq` で今までどおり。

維持理由キーは `utterances.js` の `UNKNOWN_KEEP_REASONS`（`noSeq → mixedFinal → sameFinalBoth →
differentFinal → anchorNotMajor` の順。判定の優先順位もこの順）。

##### 適用

- ②③b と同じく `applyMerges()` に `{ merges: attributed }` を渡す。③a 専用の適用関数は持たない
- **`applyMerges()` が speaker を書いた行から `unresolved` の印を落とす**ように 1 行足した。「帰属先が
  決まった行に印は残らない」を適用側の不変条件にしたもので、②③b が当たる行にはそもそも印が無い
  （②は③より前、③b の候補は③が印を立てない `tooLong`）ので挙動が変わるのは③a だけ。印が残ると
  `mergeSameSpeaker()` が通常の発話と結合しないので、再帰属した X が major の段落に入ること自体が
  印の落ちたことの観測になる（テストで固定）
- 適用順は **② → ③ → ③a → ③b → ④**。`planDisplayCorrection()` の戻りに `unknownPlan` を足し、
  `displayDetected` は `corrected` から数える既存の仕組みのままで再帰属した行は major として数えられる

##### 診断への出方

`### 表示補正（minor island）` の中で③の行（`表示中立化` / `中立化の対象外`）の直後、③b の行の前に
出る（画面パネルと Markdown は同じ配列から）。会話本文は 1 文字も出ない。

```
- 話者不明の再帰属の候補: 6 run
- 話者不明の再帰属: 4 run / 4 seg / 11 word
- 話者不明の再帰属 2 → 0: 3 run / 3 seg / 8 word（根拠: 同一 final）
- 話者不明の再帰属 2 → 1: 1 run / 1 seg / 3 word（根拠: 同一 final）
- 話者不明の維持: 2 run / 2 seg / 5 word
- 話者不明の維持の理由: final 情報なし 0 / run 内で final が割れる 0 / 両側が同一 final 1 / どちらとも別 final 1 / 同一 final の隣が major でない 0
```

- ③の `表示中立化 N seg` は据え置き（③の判定は変えない）。再帰属した分は「話者不明の再帰属」の行で読む
- 表示名は `diagnostics.js` の `UNKNOWN_KEEP_LABELS`（キーは `utterances.js`。順序一致をテストで固定。
  #59/#61 と同じ流儀）。根拠の表示名は③b の `LONG_MINOR_EVIDENCE_LABELS` の `seq`（`同一 final`）を
  `labelOf()` で引き、表を増やしていない。`from → to` の集約は③b の `tally()` を流用（`segments` を足した）
- 無効時は `話者不明の再帰属: 無効（…）` の 1 行、計画を渡されていなければ行ごと出さない（②③③b と同じ）

**読み方**: `どちらとも別 final` が多ければ同一 final という根拠そのものが実機で成立しにくい、
`両側が同一 final` は境目に挟まった断片の形、`同一 final の隣が major でない` は minor どうしの隣接。
再帰属が実機で 1 件でも出たら、`from → to` を手掛かりに本文と突き合わせて誤帰属でないかを人が確かめる。

##### 調査コメントからの調整点

1. **維持理由を 4 つから 5 つにした。** 調査時は `sameFinalBoth / differentFinal / noSeq / mixedFinal` の
   4 つで、「同一 final の隣が major でない」を `differentFinal` に混ぜる形だった。混ぜると内訳から
   「反対側が別 final なのに寄らなかった」件数が読めなくなる（veto を足すかどうかの材料は「同一 final が
   片側だけ成立したのに戻せなかった」数でなければならない）ので `anchorNotMajor` を分けた
2. **句読点・文字種・時間差の veto は入れなかった**（調査の案2）。⓪の `BOUNDARY_PUNCTUATION` は読点
   `、` を含むので「この機能は、」→「自動で動きます」のような自然な連続まで止めてしまい、句点だけに
   絞るにも本 Issue 専用の定数と閾値判断が要る。その判断材料（境目が句読点で閉じていた候補が実機で何件か）
   は今は無い。維持理由の内訳が溜まってから `UNKNOWN_KEEP_REASONS` にキーを足す形で検討する
   （#48〜#61 の「閾値は実機の内訳を見て人が動かす」の流儀）

##### リスクと歯止め

誤帰属（B のターンの先頭が A の final の中で始まっていた場合）は中立化より害が大きい（相手の発言が
major の名前で本文に残る。#61 の E1 と同じ判断）。Deepgram の final は時間で区切られるので、
`A → X → B` の X が「B の発話の先頭が誤分離されたもの」でも A と同じ final に入りうる。歯止めは
(1) X が minor 判定済み、(2) 20 word 以下、(3) 反対側が別 final、(4) 診断で `from → to` を追えること。
観測サンプル（中立化 8 seg）のうち何件が再帰属に進むかは未検証（[[termlens-open-issues]]）。

#### 長い minor run の再帰属と中立化（Issue #61）

#59 マージ後の実機 3 サンプル目（想定 2 人、word 比 `79.4 / 18.0 / 2.6`）では minor は正しく
`absolute` と判定されたが、その minor cluster が **`B → X(長) → A` の 1 本の長い run** で、②は
`mismatch`、③は `run が長い` で見送り、表示上の通常話者数が 3 のまま残った。②③が長い run を
触らないのは「誤割り当てされた本物の発話でありうる」ためで、その安全弁は据え置いたまま、
③の後ろに **③b `planLongMinorRuns()`** を足した。

##### 位置と入力

- 入力は **③の戻り `unresolvedPlan.skippedRuns` のうち `reason === "tooLong"`** だけ。②が
  `A → X(長) → A` に付けた `tooLong` も、③が `B → X(長) → A` を `mismatch` から付け替えた `tooLong` も
  ③は素通しで返すので両方ここへ来る
- **run は切り直さない**（③と同じ規律）。`boundary` / `unknown` / `edge` の run は②の時点で `tooLong` に
  なれないので、③b には来ない。「再接続境界を跨がない」はこれで担保される
- **ゲートは②と同一**。②が `disabledBy` なら③b も同じ理由で無効（③と同じ）。計画が無ければ `noPlan`
- 走査する行は⓪①通過後の配列（前後の行の `seq` / `text`）、遷移の統計は raw の
  `collectSpeakerStats().transitions`。②③の適用は行数も並びも変えないので、③b の添字はそのまま
  合成後の配列に当たる
- 適用は②③と同じ 2 つの操作の再利用（`applyMerges()` に `{ merges: attributed }` を、`applyNeutralize()` に
  ③b の計画を渡す）。③b 専用の適用関数は持たない。**復元データ由来の `unresolved` を剥がすのは
  `correctSpeakers()` の入口の `stripRestoredMarks()` 1 回だけ**で、`applyNeutralize()` は印を立てるだけの
  純粋な適用にしてある（③の適用に剥がす責務を同居させると、③の後で同じ印を立てる段が呼び直せない）。
  どの適用も**計画が空なら入力をそのまま返す**（`groupUtterances()` は final ごとに呼ばれ、適用は
  ②③③a③b で 5 回あるので、何も変えない段まで全行コピーを繰り返さない）

##### 根拠（run 1 本ごとに `{ kind, major }` の列。向きは「major M の発話が誤割り当てされた」）

| kind | 何を見るか | 出どころ |
|---|---|---|
| `merge`（E1） | 同じ minor X の別 run が②で safe merge されている。帰属先が **1 つの major だけ**で `segments >= LONG_MINOR_MIN_MERGE_SEGMENTS` | `plan.merges` の `from === X` |
| `seq`（E2） | run の先頭行が直前の major 行と同じ `seq`、または末尾行が直後の major 行と同じ `seq`（前後それぞれ独立。隣が major でなければ根拠にしない） | ⓪①通過後の行の `seq` |
| `continuity`（E4） | 境目の文字種の連続性が `medium` 以上、かつ手前側の行が句読点で閉じていない（前後それぞれ独立） | 既存の `continuity()` / `isPunctuated()`（#57 と同じ規則） |
| `transition`（E3） | X を含む raw 遷移のうち片方の major が `LONG_MINOR_TRANSITION_BIAS` 以上を占める。分母は X を含む全遷移。総数 2 未満なら根拠にしない。**再帰属の裏付けには数えない**（下の注記） | `stats.transitions` |

「境界の時間差」は行に無いので使わない（サーバーから分割点の gap ms を送るなら別 Issue で `kind` を足す）。
同じ種別・同じ major は 1 つに畳む（`A → X → A` で前後の両方が当たる形）。

##### 判定（1 run に結論は 1 つ）

1. E1 が **2 つ以上の major に割れていれば** `kept: conflictingEvidence`（再帰属も中立化もしない）
2. **再帰属**（すべて満たす）: E1 が一意 ∧ **E2 / E4 のどちらか**が同じ major を指す ∧ 他の major を指す
   根拠（E3 を含む）が 1 つも無い ∧ `words <= LONG_MINOR_MAX_WORDS`。
   **E3 を裏付けに数えないのは E1 と独立でないため。** E3 は raw の遷移を数えるので、E1 の根拠になった
   safe merge 済みの島 `A → X → A` がそのまま `A` 側に 2 遷移ずつ積まれる。島が 3 本あれば run の両隣が
   別の major でも 6/8 = 0.75 に届き、E1 + E3 だけで「複数の独立した根拠」に見えてしまう。裏付けは
   run そのものの境目を見る E2 / E4 に限り、E3 は反対根拠と診断の「根拠:」にだけ使う（テストで固定）
3. **中立化**（再帰属できず、すべて満たす）: `minorJudgements` の種別が `absolute` ∧
   `ratio < LONG_MINOR_NEUTRALIZE_MAX_RATIO` ∧ その speaker の長い run（③b の候補）が
   `LONG_MINOR_MAX_RUNS` 本以下 ∧ `words <= LONG_MINOR_MAX_WORDS`
4. **維持**: 上のどれかで落ちた run。理由の優先順位は
   `conflictingEvidence → notAbsolute → ratioTooHigh → manyRuns → runTooLong`

観測サンプルは E1 が無いので再帰属に進めず、`absolute` / 2.6% / 1 本 / 26 word で**中立化**に落ちる。
再帰属は E1 が実データで 0 件なので、**実データでは眠ったままになる**設計（誤帰属は相手の発言が
major の名前で本文に残るので中立化より害が大きい。入口を「合成 fixture でしか通らない」状態にしてある）。

##### 調査コメントからの調整点

1. **中立化を止める「反対根拠」は E1 の割れ（`conflictingEvidence`）だけ。** E2〜E4 が major を指すのは
   「X はその major の発話が誤割り当てされたもの」という向きの根拠で、**第三者らしさの根拠ではない**。
   `B → X → A` の X が両隣と同じ final にあるのは「A と B の境目に挟まった断片」の形そのもので、
   これで中立化を止めると観測サンプルの形が条件次第で `kept` に落ちる。第三者らしさは比率・run の
   本数・run の長さで測り、E2〜E4 は再帰属の可否だけに効かせる
2. **`LONG_MINOR_MAX_WORDS` は再帰属にも掛ける。** Issue の再帰属条件には長さの上限が無いが、
   誤帰属は中立化より害が大きいので、中立化より緩い条件にしない
3. `LONG_MINOR_NEUTRALIZE_MAX_RATIO`（3%）は `MINOR_ISLAND_MAX_RATIO` と同じ値なので、現行値では
   `absolute` 種別のゲートと同じ意味になり **`ratioTooHigh` は単独で効かない**。後から 2% に締めたくなった
   ときのために種別ゲートと比率定数は分けてある（判定順はテストで固定）

##### 既存テストへの影響

③の「`tooLong` の run は中立化しない」を `groupUtterances()` 経由で断言していたテスト 2 本は、
③b が同じ run を引き取って中立化するため（絶対 minor・run 1 本・上限以下）、**③の計画では中立化
していないこと**と**③b が引き取っていること**を断言する形に書き換えた。③の判定そのものは変えていない。

##### 診断への出方

`### 表示補正（minor island）` の中で③の行の直後に出る（画面パネルと Markdown は同じ配列から）。
会話本文は 1 文字も出ない。

```
- 長い minor run: 1 run
- 長い minor run の再帰属: 0 run / 0 word
- 長い minor run の再帰属の根拠: safe merge 0 / 同一 final 0 / 文字種 0 / 遷移の偏り 0
- 長い minor run の中立化: 1 run / 26 word
- 長い minor run の中立化 2 → 話者不明: 1 run / 26 word
- 長い minor run の維持: 根拠が割れている 0 / 絶対判定でない 0 / 比率が高い 0 / run が複数 0 / run が長い 0
- 長い minor run の閾値: 比率 3.0% / run 1 本 / 60 word / safe merge 2 seg / 遷移偏り 75.0%
- speaker 2 (長い run): 絶対 2.6% / 1 本 / 中立化 / 根拠: 文字種→1, 文字種→0
```

再帰属があれば `長い minor run の再帰属 2 → 0: 1 run / 30 word（根拠: safe merge, 同一 final）` の行が
from→to ごとに出る。speaker 別の行の「根拠」は結論にかかわらず集めた全部（維持でも「何が見えていたか」
が読める）。表示名は `LONG_MINOR_KEEP_LABELS` / `LONG_MINOR_EVIDENCE_LABELS`（`diagnostics.js`。
キーは `utterances.js` で、順序一致をテストで固定。#59 の `MINOR_KIND_LABELS` と同じ流儀）。
無効時は `長い minor run: 無効（…）` の 1 行、計画を渡されていなければ行ごと出さない（②③と同じ）。

**読み方**: `絶対判定でない` が多ければ相対 minor を対象に含めるか、`run が複数` / `run が長い` が
多ければ `LONG_MINOR_MAX_RUNS` / `LONG_MINOR_MAX_WORDS` を、`根拠が割れている` は本物の第三者の疑い。
再帰属が実機で 1 件でも出たら、`根拠` の内訳と本文を突き合わせて誤帰属でないかを人が確かめる。

#### 同じ final の中で語の途中に入った speaker 境界を平滑化する（Issue #55）

**表示側の補正は⓪が先頭に加わって 4 段になった**（グループ化まで含めて 5 段）。順序は
`⓪ smoothSpeakerBoundaries() → ① jitter → ② minor island → ③ 中立化 → ④ mergeSameSpeaker()` で、
引き続き `correctSpeakers()` の中に閉じてある。

> 2026-09-07 まで: 上の 4 段。#61 で③の後ろに③b（長い minor run）が加わり 5 段（グループ化まで
> 含めて 6 段）になった（2026-09-08 更新）。#63 で③と③b の間に③a（話者不明の再帰属）が加わり
> 6 段（グループ化まで含めて 7 段）になった（2026-09-09 更新。段数の正は #48 の節の冒頭）。

きっかけは #52 の結論。「発話の冒頭が数文字欠けて見える」は文字の欠落ではなく、**word 単位の
話者分割が語や短い句の途中に境界を入れていた**（`A: テキ | B: ストを確認します`）。この形は
2 行で完結して後ろに元の話者が戻ってこないため、「前後が同じ話者に挟まれた島」だけを直す①には
構造的に当たらない。

##### 判定は「同じ final」という証拠だけで動く

クライアントの行が持つのは `text` / `speaker` / `t`（受信時刻）/ `seq`（`finalSeq`）/ `w` だけで、
**word 単位のタイムスタンプは無い**（#19 の判断で捨てている）。「前後のタイムスタンプが極めて
近い」は `seq` の一致で置き換える — 同じ final 由来なら受信時刻は実質 0ms 差、別 final なら
数百 ms 以上なので、`t` を見ても `seq` と同じ判定になる。**別 final は絶対に跨がない**ので、
endpointing の無音を挟んで別 final として届いた本物の相槌は①と同じ理由で吸収されない。

##### 判定の単位は「同じ final の中で連続する短い行の run（chain）」で、2 段（Issue #57）

> 2026-09-06 まで（#55）: 判定の単位は 1 行。3 文字以下の断片を、同じ `seq` の「断片より長い隣」へ
> 寄せていた。句読点で閉じた断片は絶対に寄せず、隣も断片なら `shortNeighbor` で見送り、4 文字以上は
> 判定の対象外だった。実機の 2 名ポッドキャストで「語途中で切れて後半に句読点が付く」「4〜5 文字の
> 明らかな続き」「短断片が交互に続く chain」の 3 パターンが取りこぼされていたため、#57 で拡張した。

行を長さで 3 段（tier）に分ける: **tier 0** = 6 文字以上（`BOUNDARY_EXTENDED_CHAR_LIMIT` 超）/ 空 /
再接続の印、**tier 1** = 通常断片（`BOUNDARY_FRAGMENT_CHAR_LIMIT` = 3 文字以下）、**tier 2** = 拡張断片
（4〜5 文字）。同じ `seq` の中で tier 1・2 の行が連続する極大 run を **chain** とし、chain ごとに判定する
（`public/utterances.js` の `smoothSpeakerBoundaries()`）。

**(a) 長い anchor による chain 判定**（`resolveByAnchors()`）。chain の両隣の同じ `seq` の行は tier 0 なので、
あれば必ず anchor の長さ。

1. anchor が片側だけ、または両側が同じ speaker → その speaker が寄せ先。両側とも無ければ (b) へ
2. 両側の anchor が別 speaker でも、chain が**先頭から左の speaker・途中から右の speaker と単調に
   並んでいれば「既に割れている」**（#55 の「同じ話者の本体に接している断片は対象外」の一般化）。
   何もせず見送りにも数えない。それ以外（`A長 | X短 | B長`、交差）は (b) へ落ちる（`ambiguous` に
   数えるのは (b) で境界に立つ tier 1 の行だけ。tier 2 の X は数えない）
3. 寄せる行（寄せ先と speaker が異なる行）の総文字数が `BOUNDARY_CHAIN_MAX_CHARS`（8）を超える →
   候補になった tier 2 の行を `chainTooLong` に数えて (b) へ落とす（tier 1 の行は (b) で数える）。
   「短い語の応酬」を丸ごと吸う事故を止める総量ゲート
4. 内容ゲート（`contentGate()`。判定順は 語彙 → 句読点 → 文字種）
   - 末尾の句読点を**剥がして** `BACKCHANNEL_WORDS` に当たる → `backchannel`（`はい。` を
     「句読点で閉じている」ではなく「相槌語彙」に数える。語彙は 5 文字まで載せられる）
   - 句読点で閉じた行: **直前の行との文字種の連続性**が「中」以上で、直前の行が句読点で閉じていなければ
     前の語の続きとして通る。満たさなければ `punctuated`（意味を「語尾の証拠が無い」に変えた）。
     次の行との境目は見ない — 句読点で閉じた行の後ろに続く語は無い
   - tier 2 の行: 前後どちらかの境目の連続性が「中」以上なら通る。そうでなければ `weakContinuity`
   - tier 1 で句読点の無い行: 文字種は見ない（#55 の挙動を変えない）
   - **全部か無しか**。1 行でも落ちたら chain 全体を寄せない（部分的に寄せると chain の途中で
     speaker が入れ替わり、観測より複雑な形を作る）
5. 通れば寄せる行すべてを寄せ先の speaker にし、`applied` に `kind` を付ける

**(b) #55 互換の run 判定**（`resolveByRuns()` / `resolveRun()`）。(a) で決まらなかった chain に対し、
**4 文字以上（tier 0 と tier 2）を本体、tier 1 だけを断片**として #55 の規則（`classifyNeighbor()`）を
tier 1 の run に当てる。本体に接している側からはその speaker の行を順に「本体の一部」として外し、
残った run の両隣から寄せ先を取る。1 行の run に対しては #55 と同じ結果で、2 行以上の run
（`A:テ | A:キ | B:ストです`）は #55 が `キ` だけを寄せていた形をまとめて寄せる（パターン 3 の修正）。
総量と内容ゲートは (a) と同じ。

**(b) を残すのは、4〜5 文字の行を一律に断片にすると #55 で本体だった行が断片になるため。**
`今日は | 晴れですね` のような「短い断片 + 4〜5 文字の本体」は (b) で従来どおり寄る。テストの fixture
（⓪の `BODY` = 4 文字、①の `SHORT` = 4 / `LONG` = 5 文字）がすべて 5 文字以下なのは偶然ではなく、
この経路が #55 と #36 の既存テストを構造的に守っている。(a) と (b) が食い違う形
（`A長 | B:4〜5文字 | A:短`）は、(a) が「6 文字以上の本体が同じ final にある」という #55 より強い証拠を
要求しているので **(a) を優先**する。(a) が内容ゲートで落ちれば (b) に落ちる。

文字種の連続性（`continuity()`。辞書は使わない。日本語前提で、英数は 1 クラス）:

| 前の末尾 → 後の先頭 | 強さ |
|---|---|
| カタカナ → カタカナ（長音「ー」を含む）/ 漢字 → 漢字（「々」を含む）/ 英数 → 英数（全角を含む） | 強 |
| 漢字 → ひらがな（送り仮名・助詞）/ ひらがな → ひらがな | 中 |
| ひらがな → 漢字（助詞 → 名詞の典型的な語境界）など上記以外 | 弱 |
| どちらかが句読点・空白・空 | 無 |

**理由の判定順は「構造（seq・隣）→ 総量 → 内容（語彙・句読点・文字種）」。** 逆にすると別 final の「はい」が
`backchannel` に数えられ、語彙リストを調整するための件数が構造上どのみち寄らないケースで
水増しされる。内容ゲートの件数は「それが無ければ寄っていた」数だけになっている。

**見送りの計上は 1 行 1 理由。** (a) で数えた行を (b) で数え直さない（`decided`）。**tier 2 の行を
数えるのは (a) の候補になったときだけ**（`weakContinuity` / `punctuated` / `backchannel` / `chainTooLong`）。
(b) では本体側なので数えない — 数えると「4〜5 文字の行の大半が見送り」になって内訳が読めなくなる。
**tier 0 の行は数えない**（#55 と同じ。内訳に出るのは「短いのに寄せなかった行」だけ）。run の中で
全行が同じ speaker で両隣も境界でなければ判定の対象外で何も数えない。

`A長 | A:あ | A:い | B長` は #55 が 1 行の窓で `い` を B へ寄せていたが、#57 では両方とも A の本体の一部と
見て何もしない（raw が A と言っている連続を割る根拠は無い）。

**①への影響**: ⓪(a) が 4〜5 文字の行を寄せられるようになったので、同じ final の中で 6 文字以上の同じ
speaker に挟まれた 4 文字の島は ⓪ が先に寄せ（`kind: extended`）、①（`JITTER_CHAR_LIMIT` = 4）の出番が
減る。結果の speaker は同じで矛盾しない。①は計画を出さないので診断上の二重計上もない。逆に、
①は語彙を見ずに「同じ final で同じ話者に挟まれた 4 文字以下」を寄せるので、`A: 進めます。 | B: はい。 |
A: 次です。` の `はい。` は⓪では `backchannel` で見送られても①で A に入る（#36 以来の挙動。⓪のテストは
⓪単体の出力で断言している）。

##### speaker を揃えるだけでは表示が自然にならない（連結子の出し分け）

同じ段落に入った行は画面（`renderLine()`）でも Markdown（`join(" ")`）でも半角スペースで
連ねられていたので、⓪が speaker を揃えても `テキ ストを確認します` と語の途中にスペースが残る。
`mergeSameSpeaker()` がグループを作るときに **`runs`（同じ `seq` が続く行は区切りなし、
別 `seq` は別 run にまとめた文字列の列）** を `texts` と並べて持たせる。画面は run ごとに
`renderLine()`、Markdown は run を `join(" ")` する。**連結子の規則はグループを作る場所で決め、
消費側は `runs` を描くだけ**にしてあり、両方が `runs` を描く（`texts` を直接連結しない）ことを
`tests/app-wiring.test.ts` が固定している（片方が `texts` を直接連結すると割れる）。

- `texts` の形は変えていない。ハイライトも診断の④（#52）も従来どおり `texts` を数える
- 隣どうしの `seq` が**両方とも数値で一致**するときだけ連結する。`seq` の無い旧セッションは
  `undefined === undefined` で繋がず、従来どおりスペース連結。復元データで `text` が欠けた行は
  空文字として連結する（`"a" + undefined` を本文に出さない）
- 副次効果として、同じ final 由来の断片がまたがる語（「テキスト」）にもハイライトが当たる

##### 診断への出方

「話者分離の診断」に `### 表示補正（speaker boundary）` が**②の手前**に出る。⓪は想定話者数の
ゲートを持たないので「無効」の行は無く、**②が無効（想定話者数が自動）でも⓪の節は出る**
（②の有無で⓪を判定しない）。計画を渡さなければ節ごと出ない（②と同じ規律）。

```
- 表示補正（speaker boundary）: 6 seg / 15 文字（通常 3 / 4〜5文字 1 / 句読点付き 1 / chain 1）
- 境界補正の見送り: 曖昧 2 / chain 未解決 3 / chain が長い 0 / 連続性が弱い 1 / 句読点で閉じている 1 / 相槌語彙 4 / 隣が別 final 12 / 再接続境界 0 / 話者不明 0 / seq なし 0
```

> 2026-09-06 まで: 1 行目は `3 seg / 7 文字` だけ（種別の内訳なし）。見送りの内訳に `隣も断片`
> （`shortNeighbor`）があり、`chain 未解決` / `chain が長い` / `連続性が弱い` は無かった。

単位は常に文字数（行に `w` があっても断片の一部を word 数では表せない）。会話本文も speaker
番号の明細も出さない。1 行目の括弧は `applied[].kind` の内訳（#57）で、**どの規則が寄せたか**を見る
ためのもの。`kind` は 1 行 1 種類で、リスクの高い規則から優先して付ける: 句読点で閉じていた行 →
`句読点付き`、4〜5 文字の行 → `4〜5文字`、2 行以上をまとめて寄せた run の行 → `chain`、それ以外
（#55 相当）→ `通常`（`utterances.js` の `appliedKind()`、表示名は `diagnostics.js` の `BOUNDARY_KIND_LABELS`）。

**見送りの内訳が閾値と語彙を決める唯一の材料** — `連続性が弱い` が多ければ文字種の表、`chain が長い` が
多ければ総量の上限、`曖昧` が多ければ両隣が別話者の長い行に挟まれた形、`chain 未解決` が多ければ
anchor の無い final が多い、`相槌語彙` が多ければ語彙リストが効いている、と読む。
理由キーの定義箇所は `public/utterances.js` の `BOUNDARY_SKIP_REASONS`（②の `emptySkipped()` と
同じ流儀）で、表示名は `public/diagnostics.js` の `BOUNDARY_SKIP_LABELS`（②の `ISLAND_SKIP_LABELS`
と同じ `[key, label]` の列）。両者が順序まで一致することを `tests/diagnostics.test.ts` が
`smoothSpeakerBoundaries([]).plan.skipped` のキー列と突き合わせて固定する。②③⓪の内訳の整形は
`skipBreakdown()` 1 か所（種別の内訳も同じ関数）。**既存のキーは改名しない** — 過去セッションの診断
Markdown と件数を比べられなくなる（#57 で Issue が挙げていた `punctuationStandalone` などへの改名は
見送った）。

##### 閾値・語彙（すべて暫定値。実機の診断を見て調整する）

| 定数 | 値 | 場所 |
|---|---|---|
| `BOUNDARY_FRAGMENT_CHAR_LIMIT` | 3 | `public/utterances.js`。通常断片（tier 1） |
| `BOUNDARY_EXTENDED_CHAR_LIMIT` | 5 | `public/utterances.js`。拡張断片（tier 2）の上限。これより長い行が (a) の anchor（#57） |
| `BOUNDARY_CHAIN_MAX_CHARS` | 8 | `public/utterances.js`。1 つの chain / run で寄せる行の総文字数の上限（#57） |
| `BOUNDARY_CONTINUITY_MIN` | `medium` | `public/utterances.js`。文字種の連続性を「語の途中」と認める最低の強さ（#57）。`4〜5文字` の適用が不自然に多ければ、語彙より先に `strong` へ上げることを検討する |
| `BOUNDARY_PUNCTUATION` | `。、？！?!` | `public/utterances.js`。#57 から絶対条件ではなく「直前との連続性を要求する印」 |
| `BACKCHANNEL_WORDS` | はい / ええ / うん / そう / へえ / あー / えー / ん / はー / ほう / ふむ + なるほど / そうです / そうですね / はいはい / 了解です / ですよね / わかった / ありがとう / お疲れ様 + ひらがなだけの頻出相槌（うんうん / そうそう / たしかに / ちょっと / えっと / えーと / あのー。「ひらがな → ひらがな」が「中」なので語彙で止める） | `public/utterances.js`（5 文字以下の語だけ。長い語は長さのゲートで先に落ちる。句読点を剥がして完全一致。4〜5 文字の語は #57 の暫定リスト。⓪の調整つまみは 6 つともこのファイルの同じ節にある） |
| 文字種の連続性の表 | 上記 | `public/utterances.js` の `continuity()`（`tests/utterances.test.ts` が表をそのままテストにしている） |

**残るリスク**: 重なって話して endpointing の無音が入らず、相手の相槌が同じ final に混ざった
ケースは、語彙・句読点で弾けなければ隣の話者へ寄る。**テキストは消えず帰属だけが変わる**。
#57 で 4〜5 文字と句読点付きの行まで対象になったので誤統合の面積は #55 より広い（語彙に無く連続性が
「中」以上の 4〜5 文字の返事は寄る）。頻度は診断の `4〜5文字` / `句読点付き` / `chain` の件数で追う。
文字種の表は日本語前提で、英語の語境界は判定できない。chain の「全部か無しか」は取りこぼしを生む
（1 行だけ語彙に当たる chain は丸ごと見送る）が、安全側の倒し方として意図的にそうしている。

#### 段落内の連結は半角スペース（#55 で解消）

> 2026-09-05 まで: 同じ段落に入った行は、画面（`renderLine()`）でも Markdown（`texts.join(" ")`）
> でも**半角スペースで連ねられる**。両者は一致しているので「表示とエクスポートで同じ結果」は
> 満たすが、#36 は「1 つの final の 1 文が割れたもの」を意図的に同じ段落へ入れる機能なので、
> **日本語の文の途中にスペースが入るケースが増える**。直すなら、グループに `seq` の境界を持たせて
> 連結子を出し分ける（同じ final 由来なら区切りなし）。情報は手元にあるが、`mergeSameSpeaker()` が
> グループを作る時点で `seq` を捨てている。（2026-09-05 更新: #55 で上記のとおり
> `mergeSameSpeaker()` が `runs` を持たせて解消。別 final どうしは従来どおりスペース連結）

下の「用語抽出バッファに空白が入る」は**表示側とは別の経路**で、こちらは #55 でも変えていない。

### interim は分割しない

`public/app.js` の interim 表示ハンドラは `interimText.textContent = msg.text` の**上書き**なので、
interim を 2 件に分けて送ると前半の話者ぶんが後半に消される。したがって interim は
`alt.transcript` を丸ごと 1 件で送る。**interim の `speaker` はクライアントで読まれていない**ため
`undefined` にしてよく、これで多数決を interim のために残す必要もなくなった。

### text は組み立て直さず transcript から切り出す

話者が変わらないセグメントでは **Deepgram の `transcript` にまったく手を触れない**。組み直すと
句読点・数値表記などで元と 1 文字でも違ったときに、既存の表示と用語抽出が静かに変わるため。

分割が必要なときも、**word の表記を `transcript` 上で順に探して境界の位置で `slice` する**。
`punctuatedWord ?? word` の単純な連結にしないのは、**日本語の transcript でもラテン文字列の語間には
空白が入る**（`AWS Lambda`）ため。空白なしで連結すると `AWSLambda` になり、表示だけでなく
`normalizeTerm()` のキーやハイライトの照合まで巻き込んで壊れる。切り出しなら分割後の text も
Deepgram が組み立てた文字列の実体そのままになる。1 語でも `transcript` 上に見つからないときだけ
連結にフォールバックし、text が空になるイベントは送らない。

同じ規則は `buildFinalEvents()`（`src/stt/split.ts`）にあり、mock も final ではこの経路を通る
（mock は 1 行 1 話者なので常に 1 セグメント＝素通し。単一話者ケースの退行を mock 経由でも検出するため）。

### 分割の代償は表示の外にも及ぶ

`session.ts` は無変更で動くが、**発行されるイベント数が増えること自体に副作用がある**。
いずれもクラッシュではなく静かな品質劣化なので、実機で測る前に閾値で塞がないこと。

> 2026-08-29 追記（Issue #36）: **表示の細切れだけが解消し、下記 3 つはそのまま残っている。**
> jitter 補正は表示・エクスポート用のコピーにしか効かず、raw の `finalLines` も抽出経路も
> 無変更のため。

- **用語抽出バッファに空白が入る。** `scheduler.appendToBuffer()` は final を `" "` 区切りで
  連結するので、1 つの Deepgram セグメントが N 分割されると日本語の文中に N-1 個の空白が入る
- **LLM 抽出が断片に対して走りうる。** `maybeRun()` は「120 文字以上」または
  「前回から 20 秒経過」で発火する。後者の経路では、分割された 1 件目（相槌なら 1〜2 語）だけで
  `run()` が走り、同じセグメントの残りは次のチャンクに回る。**「LLM 呼び出し回数は変わらない」
  という Issue #20 の設計時の見立ては、この経路について正しくない**
- **`localStorage` の履歴が早く痩せる。** `public/app.js` は final 1 件につき 1 エントリを
  `finalLines` に積み、`SESSION_MAX_CHARS` 超過時に古い順で捨てる。件数が増えるぶん本文以外の
  オーバーヘッドが増え、同じ会話時間で復元できる履歴が短くなる（Issue #19 で words を
  クライアントに送らないと決めたのと同じ性質の劣化）

**開始直後は分離が効かない。** Deepgram のストリーミング diarization は音声を蓄積して声を
クラスタリングするため、判別材料が溜まるまで全員を話者0に寄せる。仕様上の挙動であり実装のバグではない。
「会話開始から数分しないと機能しない」という観察はこれで説明できる。

**合成音声（macOS `say`）では全発言が話者0になり分離しない。** テストには実声が必要。

## テキスト完全性の計測（Issue #52）

> 2026-09-05 追加: 実機で「発話の冒頭が数文字欠けて見える」ケースが複数観測された。
> **本当に文字が落ちているのか、話者分割の位置の問題なのかを推測せずに切り分けるため**、
> 段階ごとの文字数を測る計測だけを入れた。**この Issue では症状を直していない。**

```
Deepgram Results
  │  channel.alternatives[0].transcript                 ← ① raw
  ▼
buildTranscriptEvents()        [deepgram.ts]
  └─ buildFinalEvents()        [split.ts]  → { events, diag }  ← ② 分割後
  ▼
SplitIntegrity.add(diag)       [stt/integrity.ts]  セッション累計
  ▼  ServerMessage: text_integrity（final ごと）
──────────────────────────── WS ────────────────────────────
  ▼
app.js: finalLines へ push                                     ← ③ 受信
  ▼
groupUtterances()（⓪①jitter → ②island → ③中立化 → ③b → ④結合）  ← ④ 表示
  ▼
diagnostics.js: 「STTテキスト完全性」節（①②③④を1つの表に）
```

### 文字数は「空白を除いた文字数」で測る

**これが設計の要。** `sliceFromTranscript()` は切り出しに `.trim()` を掛けるので、
**正常に動いていても素の `length` は減る**。素の文字数で段階を比べると「正常な空白の消失」と
「本物の欠落」が混ざって読めない。

空白を除いた文字数（`visibleChars`、正規表現は `/\s/g`）は**切り出しに成功しているかぎり**
保存される。**保存されていれば分割、減っていれば欠落**。この判定基準は診断 Markdown の節にも
書いてある（表だけ残すと、別の日に読んだ人が素の文字数の差を欠落と読み違える）。

#### フォールバックした final は例外

**空白を除いた文字数も保存されない。** フォールバックは `sliceFromTranscript()` が失敗した
とき、すなわち `transcript` と `words[]` が**食い違う文字列だった**ときにだけ起きる。
`join("")` で組み直した ② は words 側の文字列なので ① とは別物で、増減の両方向が起きる。

| transcript | words | ①→② |
|---|---|---|
| `10時` | `["10", "時です"]` | 3 → 5（増える） |
| `10時です` | `["10", "じ"]` | 5 → 3（減る） |

診断は `fallbacks > 0` のとき①→②の差を**別扱いの判定文**にする
（`public/diagnostics.js` の `INTEGRITY_FALLBACK_VERDICT`）。ここを普通の増減として
読ませると、切り出しも破棄も起きていないのに「話者分割で欠落している」あるいは
「同じ Results を二重計上している」と断定し、存在しないバグを追わせることになる。

定義は言語境界をまたぐので実装が2つある（`src/stt/split.ts` と `public/diagnostics.js`）。
`tests/integrity.test.ts` が全角空白・タブ・改行まで含めて両者の一致を突き合わせている。

### 計測は `buildFinalEvents()` の戻り値に足す

**並走する計測関数を作らない。** `split.ts` の冒頭にあるとおり同じ規則を2か所に書くと片方だけ
直したときに静かに食い違う。`measureFinalSplit()` のような関数を別に置くと切り出しの規則が
2実装になり、「計測器のほうが古い」状態を作れる。`buildFinalEvents()` は
**依存ゼロ・純関数のまま**で、戻り値が `{ events, diag }` になっただけ。カウンタは持たない
（セッション累計は `src/stt/integrity.ts` の `SplitIntegrity` が積む。`session.ts` に置くと
`config.ts` を連れ込むテストになるので、`split.ts` / `utterance.ts` と同じくファイルを分けた）。

`SplitDiag` が持つのは `rawChars` / `rawVisible` / `splitChars` / `splitVisible` /
`segments` / `events` / `fallback` / `headDropped` の8つ。

**`headDropped` を独立した boolean にしてある。** #52 の調査で「発話の冒頭が丸ごと消える」を
構造的に説明できた唯一の経路が「フォールバック後に先頭セグメントの全 word が空表記で、
`.filter(text.length > 0)` に落ちる」だったため。件数（`segments - events`）に埋めると
「何件落ちたか」は分かっても「頭が落ちたか」が読めない。

### `diag` を配るのはテキストのある final だけ

interim と空 transcript の Results には付けない。interim は同じ発話を何度も出すので積むと
文字数が数倍に膨らみ、空 transcript を数えると `finals` が「沈黙の回数」になる。

### 診断に出るのは数字だけ（hash も入れない）

Issue は「必要なら本文を復元できない hash」としているが、**入れていない**。短い発話は総当たりで
復元されうるので、まず入れずに済ませる。出るのは件数・文字数・差分・timing・boolean だけ。

`ServerMessage.text_integrity` は**キーを明示して並べる**（`session.ts`）。`{ ...snapshot }` に
するとオブジェクトリテラルへの excess property check が効かず、`IntegritySnapshot` に
フィールドが1つ増えただけで型エラーゼロのままクライアントへ出ていく（#46 のレビューで
`stt_info` について潰したのと同じ形）。クライアント側も `app.js` でキーを挙げて持つ。

送信は **final ごとで、スロットルは入れていない**。数値10個ほどのペイロードで、載せないと判断した
`words` 配列（#19 で約13倍）とは桁が違う。間引くと「いつの時点の累計か」を持つ状態が増えるだけ。

**累計は `localStorage` に保存しない。** 復元した値はセッションをまたいだ集計になり、同じ表に
並ぶ③④（今の画面の行から数える）と対応しなくなる。

### ③④はクライアントで数える

③は raw の `finalLines`、④は `groupUtterances()` の出力。**④は表示・エクスポートと同じ引数で
呼ぶこと** — 別の引数で呼ぶと、画面に出ていない補正結果の文字数を診断が報告する。
`tests/app-wiring.test.ts` が呼び出し文字列を固定している（#48 と同じ規律）。

③を `groupUtterances()` から数えると②→③ の差が常に 0 になり、④を `finalLines` から数えると
③→④ の差が常に 0 になる。**どちらも例外は出ず表は埋まったまま**なので、数字を読んだ人は
「一致している」と結論する — 測定器が壊れていても壊れたと分からない形になる。

#### ③④は最後の再接続以降だけを数える

①②を持つサーバー側の `SplitIntegrity` は **WS 1本ごと**に作り直されるのに、クライアントは
再接続しても `finalLines` を保持する。境界で切らないと③④だけが前のセッションぶんを含んだまま
比較され、**②→③ に実在しない増加**が出る。再接続はアプリが正規にサポートする経路
（指数バックオフで最大5回）なので、この計測が答えるべきまさにその場面で表が読めなくなる。

境界の印は #36 が入れた `{ type: "reconnect" }` をそのまま使う（`finalSeq` が同じ問題を
持たないのも、この印が番号の振り直しをそこで吸収しているから）。**範囲を切るのはグループに
してから** — #48 の統合は全体の語数比で決まるので、切った行から組み直すと画面に出ているのと
違うグループを数えることになる。

**同じ分岐で累計そのものも捨てる。** ③④を切るだけでは逆向きの誤診断が残る — サーバー側は
新しい WS で 0 から数え直すのに、クライアントが前のセッションの `text_integrity` を持ち続けると、
新しい final が1件届くまで「①②＝前セッション分 / ③④＝0」の表になり、判定文が
「クライアントが取りこぼしている」と言う（**何も落ちていない**）。無音が続けばこの状態は
いくらでも長引く。`textIntegrity = null` に戻せば、次の1件が届くまで節ごと出ない。

### `vad_events` / SpeechStarted は入れなかった（方針4の見送り）

Issue の方針4は「`SpeechStarted` を受けて『VAD が発話開始と判断した時刻』と『直後の final の
先頭 word の `start`』の差を測る」というもので、一度実装したうえで**外した**。理由は2つ。

**1. 差が欠落の証拠にならない。** 公式ドキュメントが「SpeechStarted の timestamp は次の
transcript の最初の語の開始時刻と必ずしも一致しない（転写と語のタイミングは独立に動く）」と
明記している。つまり gap が大きくても「冒頭を拾えていない」とは言えず、この計測が答えるべき
問いには届かない。

**2. 通らなかったときの壊れ方が重い。** `vad_events` が現行の設定（日本語 + `diarize=true`）で
通るかは実接続で確認できていない。ハンドシェイクで拒否されると `start()` が reject して
**STT が一度も開始しない** — #46 の `diarize` / `diarize_model` 同時指定が 400 になる件が
まさにこれで、「イベントが来ないだけ」では済まない。未検証のパラメータのために全セッションの
起動を賭けるのは、補助的な観測と釣り合わない。

必要になったら、パラメータを外して再接続するフォールバックとセットで入れること。

### 分類 C（UtteranceEnd の順序）はこの Issue に含めていない

Issue の方針3（`UtteranceEnd.last_word_end` と final の順序）は実装していない。
`session.ts` の配線は2本に分かれており、**画面の文字起こしは `transcript` イベントの `text` を
そのまま積んだもの**で `UtteranceBuilder` を通らない。`UtteranceEnd` が対応する final より早く
届いて発話が一足早く閉じても、**用語抽出に渡る文脈の切れ目が変わるだけ**で表示される文字は
1文字も変わらない。したがって表示上の冒頭欠落の切り分けには効かない。

「推測で直さない」のと同じく、**推測で測らない**。順序の観測が要るのは抽出品質の話で、別 Issue。

### この計測で何が分かるか

| 実機の観測 | 結論 |
|---|---|
| 全段で空白除く文字数が一致 | 文字は失われていない。症状は `splitBySpeaker()` の分割位置（word 単位で助詞1語だけ話者が変わる）による見え。分割粒度は独立した設計判断（上の「最小語数の閾値は入れていない」）として別 Issue へ |
| ①→②で減 | 話者分割で落ちている。`fallbacks` / `headDrops` / `droppedEvents` がそのまま原因を指す |
| ①→②で増減（`fallbacks > 0`） | フォールバック由来。②は①と別の文字列なので、この差は欠落ではない |
| ②→③で減 | サーバーが送った final をクライアントが取りこぼしている |
| ③→④で減 | 表示側の回帰。#36 / #48 / #50 はラベルしか変えない設計なので、減っていれば不具合 |
| ①の時点で体感と合わない | Deepgram 以前（収音条件・`endpointing`・モデル設定）へ絞れる |

**未検証**: 実機データはまだ取っていない（[[termlens-open-issues]]）。

## word 単位の情報

> 2026-08-25 追記（Issue #19）: **Deepgram の `alternatives[0].words[]` を捨てずに
> `TranscriptEvent.words` に載せるようにした。** それまでは `dominantSpeaker()` の多数決に
> 潰したあと破棄していて、`start` / `end` / `confidence` / `speaker` を後段で使えなかった。

`toTranscriptWords()`（`src/stt/deepgram.ts`、export 済み）が `punctuated_word` →
`punctuatedWord` のキャメルケース化だけ行って通す。**words が無ければ空配列ではなく
`undefined` を返す**（「来なかった」と「0個だった」を区別する必要がないため）。

`TranscriptEvent.words` は **optional**。必須にすると `SttAdapter` を実装している側が
即座に型エラーになるため、既存アダプタを壊さない形で入れている。

### クライアントには送っていない

**`src/protocol.ts` / `src/session.ts` / `public/app.js` は変更していない。** words は
`session.ts` の `stt.onTranscript((e) => …)` までは届くが、`ServerMessage.transcript` には
載せない（案A）。理由:

- WS ペイロードが**見積もりで約13倍**（110B → 1.4KB／発話）になる。**実測ではない**：
  1 word の JSON が `word` / `punctuated_word` / `start` / `end` / `confidence` / `speaker` で
  約 100B、1 発話 14 words という試算（`confidence: low` の数値）。interim は1発話につき何度も飛ぶ
- `public/app.js` はセッションを `localStorage` に保存し、`SESSION_MAX_CHARS` を超えると
  古い `finalLines` から捨てる。words を `finalLines` に入れると**保存できる発話数が桁違いに減り、
  リロード復元が静かに劣化する**（上の試算どおりなら 1/13 程度）
- words を使うのは word 単位話者分割・confidence 補正で、どちらもサーバー側の処理。
  クライアントに送らなくても用途を満たせる

必要になったら `protocol.ts` に足すだけで拡張できる（現状は後から足せる部分集合）。
その際も「interim には載せない」「`localStorage` には保存しない」は守ること。

**interim の words は確定前**。`is_final` 前の word 境界・confidence・speaker は後から変わるため、
interim の words を信頼して処理を書くと確定時に矛盾する。

words を実際に使うのは Issue #20 の話者分割（上の「話者分離」節）。

2026-08-13 に iPad 実機で話者チップの表示までは確認したが、**話者が 1 人だったため分離精度は未検証**。
加えて当時は Fly のトライアル制限でセッションが 5 分で切れており、分離が効き始める時間帯に
ほぼ到達できていなかった（[[termlens-deployment]]、[[termlens-open-issues]] の未検証1）。

## 発話単位の構築

> 2026-08-26 追加（Issue #21）: **`is_final` をそのまま用語抽出へ渡すのをやめ、
> `UtteranceBuilder`（`src/stt/utterance.ts`）で発話にまとめてから渡すようにした。**
> `is_final` は認識区間の確定であって人の意味的な発話完了ではないため、
> 文の途中で抽出が走り、文脈不足のまま LLM に渡っていた。

`split.ts` と同じく**依存ゼロ**で置いてある（import は `types.ts` の型のみ）。

### 表示と抽出で単位を分ける

```
STT の final ──┬─→ 表示用: そのまま send   ← 遅延ゼロ（従来と同じ）
               └─→ 抽出用: UtteranceBuilder → 発話が完成したら scheduler へ
```

**表示まで発話単位にすると確定テキストが数秒遅れる**ので分岐させている。
`protocol.ts` と `public/app.js` は無変更。

### 確定の契機は4つ

優先順位ではなく、どれか1つでも成立したら発話を閉じる。

| # | 契機 | 由来 |
|---|---|---|
| 1 | `speechFinal` が立った final を足した直後 | Deepgram の**無音**検出（`endpointing=300`） |
| 2 | `UtteranceEnd` を受信（バッファが空なら何もしない） | Deepgram の **word ギャップ**検出（`utterance_end_ms=1000`） |
| 3 | 最後の final から `UTTERANCE_TIMEOUT_MS`（3秒）経過 | どのシグナルも来ない場合の保険 |
| 4 | バッファが `MAX_UTTERANCE_CHARS`（500字）超過 | 病的ケースの保険 |

加えて、**話者が変わったら足す前に閉じる**（相槌や話者交代をまたいで結合しない）。

**`speech_final` と `UtteranceEnd` の両方を使うのは省略できない。** 公式ドキュメントは
「**背景ノイズがあると VAD が反応し続け、無音と判定されず `speech_final` が来ない**」ことを
明記しており、会議室のエアコン音・キーボード音がある本アプリの用途はまさにこれに当たる。
`UtteranceEnd` は音声を見ず word の時間ギャップだけで判定するのでこの失敗モードを迂回できる。

> **未検証**: 実機の Deepgram が日本語で `speech_final` / `UtteranceEnd` をどれだけ出すかは
> 確かめていない。どちらも来なければ発話は 3 秒のタイムアウト頼りで閉じることになり、
> 切れ目が会話の内容と無関係に決まる（[[termlens-open-issues]] の未検証1）。
>
> **`UtteranceEnd` は対応する final より先に届きうる**（そのために Deepgram は
> `last_word_end` を提供している）。先に届いた場合は発話が一足早く閉じ、直後の final が
> 短い発話になる。頻度が測れるまで `last_word_end` による並べ替えは入れていない。

`speech_final` が **transcript 空の Results に立つ**ことがある。イベントは発行できない
（空 transcript は送らない）が、終端シグナルまで捨てると確定契機が1つ黙って消えるので、
`UtteranceEnd` と同じ「境界だけ」の通知として `UtteranceBuilder` に伝えている。

### 話者不明の扱いは splitBySpeaker と同じ

`speaker` が `undefined` のイベントは**境界を作らず現在の発話に吸収**し、発話の speaker は
「その中で最初に現れた定義済み speaker」とする。`split.ts` とまったく同じ規則。
同じ「話者不明」に対して隣接する2層が逆の規則を持つと、diarize が一時的に speaker を
返さない final が1件挟まるだけで同一話者の発話が3つに割れる。

### speechFinal は分割後の最後の1件にだけ立てる

1つの Results が話者で N 分割された場合、`speechFinal` を立てるのは**最後のセグメントだけ**。
発話終端は「その Results の終わり」であって「各セグメントの終わり」ではないため、
全件に立てるとセグメントごとに発話が閉じ、分割（#20）と結合（#21）が噛み合わなくなる。

### 発話内の連結は区切り文字なし

`UtteranceBuilder` が担うのは「1つの発話を組み立てる」ことなので間に何も挟まない。
別々の発話をつなぐ `ExtractionScheduler` 側が `" "` 区切りなのとは役割が違う
（[[termlens-term-extraction]]）。副作用として、語の途中で final が割れると
`AWS` と `Lambda` が `AWSLambda` になりうる。#20 の切り出しと違い、ここには照合すべき
元の完全な文字列が存在しない（別々の Results なので）ため対処できない。
final は無音 300ms で切れるので語の途中で割れるのは稀、という前提に乗っている。

## 停止・切断・開始失敗（Issue #71）

`src/session.ts` は、STT から届いたものを2つの判定で受け分ける。

| 判定 | 真になる間 | 使う場所 |
|---|---|---|
| `isActive()` | 現行の STT である | ready / error / close |
| `acceptsResults()` | 現行、または**停止の完了待ち** | transcript / utteranceEnd / splitDiag / sttInfo |

> 2027-01-02 まで: 判定は1つだけで、停止時に先に偽になっていた。Deepgram は `CloseStream` の後に
> 残りの final を返すので、**停止直前の発話が表示にも抽出にも渡らず消えていた**。

- 停止待ちの間に次の `start` が来ると世代が進み、古い結果は受け付けなくなる
- 抽出の実行中に停止した場合は、`ExtractionScheduler.flush()` がその終了を待ってから残りを抽出する。
  以前は待たずに捨てていた。クライアントの猶予は 8 秒なので、間に合わないカードは届かない

### STT だけが切れたとき

error・close・開始失敗はすべて `failStt()` に集まり、`stt_closed` を1回だけ、必ず最後に送る。
クライアントはこれを受けて WS を閉じ、既存の自動再接続（最大5回）に乗る。

> 2027-01-02 まで: 画面に「STT切断」と出るだけでブラウザとの WS は開いたままになり、
> **以降の音声が認識されなかった**。

- **別のエンジンへは切り替えない。** 利用者が選んでいない会社へ音声を送らないため
- キー・残高・設定の問題（`permanent`）では再接続しない。開始前ならホームへ戻して理由を出し、
  開始後ならそれまでの内容を保存できる終端状態にする
- 切断中の音声は失われ、話者番号は振り直しになる。未抽出の発話と処理中のカードも届かない
  （表示済みの文字起こしは残る）。ブラウザ側の切断と同じ制約
- 切断時に残りを抽出しないのは、クライアントが直後に WS を閉じて結果が届かず、
  LLM の費用だけが掛かるため
- 外部サービスのエラー文は画面にもログにも出さない（`src/stt/errors.ts`）。用語集を引用して返しうる。
  ログに残るのは `code` と `permanent` だけ

### エンジンは会議の開始時に固定する

選択は `localStorage` の `termlens.sttProvider` に持ち、開始時に1回だけ読む。再接続でも同じ値を送る。
接続のたびに読み直すと、別タブで設定を変えただけで会議の途中から送信先の会社が変わる。

サーバーが実際に使うエンジンは `ready.stt` で届く。**選んだものと違うとき、または届かないときは、
音声を送らずに終える**（`isSelectedEngine()`）。サーバーが選択を知らない古い版に戻ると、
選択を無視して既定のエンジンで始まるため。用語集は `start` で先に渡るので、これでは防げない。

## Soniox（Issue #71）

**実際の API では未検証。** 仕様は 2027-01-02 時点の公式ドキュメントで確認し、テストは合成した応答で行った。

### Deepgram との違い

| | Deepgram | Soniox |
|---|---|---|
| 認証の結果 | 接続時に分かる | **接続が開いた後に届く**。ping への応答か認識結果を受けて開始成功とする |
| 確定の単位 | 発話ごとの Results | 少しずつ届くトークン。こちらで発話に組み立てる |
| 話者 | word ごとの数値 | トークンごとの文字列。初めて現れた順に 0, 1, 2… とする |
| 話者不明 | 直前の話者に吸収 | **独立した発話にする**。句読点・空白だけは、付いている話者にかかわらず直前に付ける |
| 終わり方 | `CloseStream` | 空の**テキスト**フレーム。空のバイナリでは終わらない |
| 死活監視 | `KeepAlive` | JSON の `ping`。WebSocket 標準の ping では無通信タイムアウト（20秒）が延びない |

キーは接続時の `Authorization` ヘッダーで送る。設定メッセージの `api_key` は 2027-01-15 に廃止される。

### 発話の区切り（`src/stt/soniox-tokens.ts`）

発話終端検出（`enable_endpoint_detection`）は使わない。有効にすると話者分離の精度が下がると
公式に書かれていて、話者の取り違えを減らすという目的に反する。代わりに次のどれかで区切る。

| 条件 | 発話の終わりとするか |
|---|---|
| 話者が変わった | 直前が文末ならする |
| `。` `？` `！` `?` `!`（`.` は `3.5` や `Node.js` に現れるので含めない。半角の `!` `?` は、すぐ文字が続くなら区切らない） | する |
| 200 文字に達した（暫定） | 文末ならする |
| 確定が 1.5 秒増えない（暫定） | する |
| 停止 | する |
| 切断・エラー | しない |

- **確定トークンは重複を除去しない。** 一度しか届かないと公式に書かれていて、文字列で見比べると
  「はい、はい」の片方が消える
- 切断・エラーで発話を閉じないのは、結果を受け取る相手がいないまま有料の用語抽出が走りやすいため
  （直前に話者が変わると前の発話が閉じ、1回走ることは残る）。
  本文は画面に残るが、**切断の直前の発話からは用語カードが出ない**
- 文の途中で区切れた箇所（200 文字・1.5 秒）は、画面と Markdown で間に空白が入る
- 途中表示は「確定待ち + 未確定」。**final の後に送る** — クライアントは final で途中表示を消す
- 停止が 3 秒で終わらなければ打ち切る。確定しなかった文字は本文にせず、件数だけをログに残す
- `wordCount` は送らない。トークンは Deepgram の word と単位が違い、語数で調整した表示補正に流すと
  誤って働く。**そのため Soniox では話者の表示補正が働かず、返ってきた話者がそのまま出る**
- テキスト完全性の①は確定トークンの受信時、②は発話を出すときに別々に数える
- 用語集は合計 4,000 文字（暫定）を超えた分を後ろから省く。画面には出ず、省いた件数だけがログに残る

## interim / final

interim（未確定）を薄く表示し、final（確定）で置き換える2段階表示。final のテキストが用語抽出の入力になる。

> 2026-08-20 対応: **final が文の途中で切れる**問題（弱点6）に対し、`endpointing=300` を
> 指定した。既定値は 10ms で、わずかな間でも確定してしまう。300ms にすると自然な文単位で
> まとまり、`smart_format` の句読点も付きやすくなる。
>
> 長くすると 1 セグメントに複数話者が入りやすくなる。Issue #20 以降は word の `speaker` で
> 分割するので**多数派に潰されることはなくなった**が、代わりに話者番号の揺れが細切れとして
> 出るため、壊れ方が変わっただけで**トレードオフは残っている**（上の「最小語数の閾値は
> 入れていない」節）。セグメントが長いほど 1 件の final 到着が遅れる点も変わらない。

## mock モード

> 2026-08-26 変更（Issue #21）: mock は 1 行を `MOCK_WORDS_PER_FINAL`（4）語ごとの
> **複数の final に割って**出すようになった。1 行 = 1 final のままだと、
> 「複数 final を1発話に統合する」という `UtteranceBuilder` の中身が mock 上で
> **一度も発生せず**、通しても素通しになってテストが何も守らなかったため。
> 最後の final にだけ `speechFinal` を立てる。`UtteranceEnd` 相当は mock では発火させない
> （`onUtteranceEnd` は登録するだけ）。`mock-script.ts` は変更していない。
>
> 副作用として、mock では `public/app.js` の `finalLines` が行あたり数倍に増え、
> `SESSION_MAX_CHARS` の `localStorage` トリムが早く効く。**mock だけの話**で、
> 実 Deepgram の final の数は変わらない。

`STT_PROVIDER=mock` で、誤認識入りのダミー会議（3話者）が自動再生される。**API キーもマイクも不要**で、文字起こし → カード生成 → web 検索清書 → ハイライトまで全パイプラインを通せる。

開発とリグレッション確認の主力。既定値も `mock` になっている。

### mock の word 分割は手書きで、実物とは別物

> 2026-08-25 追記（Issue #19）: mock も `TranscriptEvent.words` を出すようにした。

**日本語は分かち書きしないため、Deepgram の word 区切りを機械的に再現できない。**
`src/stt/mock-script.ts` の `MockLine.words` は、Deepgram の区切りに近づけて**人が書いた**もの
（`「先週」「から」「クバネテス」「の」「ポッド」…`）。実物とは「形が同じだけの別物」で、
**mock で word 単位ロジックのテストが通っても実機で挙動が違いうる**
（[[termlens-testing]] の「合成データでは Deepgram 自身の挙動は測れない」と同じ構図）。

**とはいえ「実物と同じセマンティクス」だけは守る。** 形が違うのは仕方がないが、
word 数の数え方や時刻の基準がズレていると、mock で調整した閾値が実機で外れるため。

- **句読点は独立 word にしない。** `MockWord` は `{ word, punctuated? }` の組で、
  `word` が素の表記、`punctuated` が句読点つき表記（`{ word: "います", punctuated: "います。" }`）。
  実 Deepgram も句読点を独立 word にせず `punctuated_word` に付随させる。
  独立 word にすると 1 行あたりの word 数が1割ほど水増しされ、「話者分割の粒度」
  「低 confidence word の割合」のような word 数ベースの処理が mock と実機で系統的にズレる
  （`。` が 0.125 秒の発話長を持つのも物理的に無意味だった）
- 不変条件: **`words.map(w => w.punctuated ?? w.word).join("") === text`**。
  `tests/mock-words.test.ts` が全行で固定している
- `punctuatedWord` には `punctuated ?? word` が入る。句読点が付く語だけ `word` と異なる
- `start` / `end` は手書きせず、**8 文字/秒**（`MOCK_CHARS_PER_SECOND`）から累積文字数で算出。
  文字数は**句読点を含む長さ**で数える（そうしないと総和が `text.length` と合わない）
- **`start` / `end` はストリーム先頭からの相対**（`TranscriptWord` の契約どおり）。
  `MockSttAdapter` が `streamOffsetSec` を行をまたいで持ち越し、1行の発話ぶん
  （`text.length / 8` 秒）＋行間ギャップ `MOCK_LINE_GAP_SEC`（1.5 秒＝final 後に実際に待つ時間）
  を足していく。行ごとに 0 に戻すと行境界で時間が巻き戻り、「前の word との時間ギャップが
  N 秒以上なら話者境界」のような時間ベース判定が実機と逆に振る舞う。
  `start()` / `stop()` でリセットする
- `confidence` は既定 0.95、**誤認識を模した語だけ 0.55**（`MOCK_MISHEARD_WORDS`）。
  対象は `tests/fixtures/term-cases.json` の `expectCorrection` のキーと一致させてある
  （クバネテス / グラファナ / ラグ / ピネコーネ / クドラント / オーオース / ピーケーシーイー /
  エヌディーエー / ジラ）。テストが**集合一致**（`expectCorrection` のキー ∩ MOCK_SCRIPT の word）
  で固定しているので、term-cases に誤認識ケースを足したのに漏らす drift は検出される。
  `エンベディング` のような通常のカタカナ語や、`スロットリング`（用語ではあるが誤認識ではない）
  は含めない。後続 Issue の「confidence が低い語を優先的に補正する」ロジックを mock だけで検証できる
- interim は**境界に跨る word を含めない**。あわせて `text` も word 境界で切っている
  （`text.slice(0, len)` をそのまま出すと上記の不変条件が interim で崩れるため）。
  切り出した結果が空になったら**その interim は送らない**（`deepgram.ts` の
  `if (text.length > 0)` と同じ扱い。空 transcript を送ると `app.js` が表示中の interim を消す）

## マイクの取得設定

> 2026-08-27 変更（Issue #26）: **constraints を `public/app.js` から
> `public/capture-mode.js` へ移し、収音モードで切り替えられるようにした。** 既定の
> 「対面会議」は #26 以前の値と1バイトも変わっていない（`tests/capture-mode.test.ts` が
> **期待値をリテラルで持って**固定している。定義元から import すると、定義を変えたときに
> 一緒に動いて何も守らない）。

`getUserMedia` の constraints は **`public/capture-mode.js` の `CAPTURE_MODES` が唯一の
定義箇所**。`app.js` は `audioConstraints(mode)` を呼ぶだけで、値を持たない。両方に書くと
片方だけ変えてもテストが緑のまま通る。

| モード | echoCancellation | noiseSuppression | autoGainControl | channelCount |
|---|---|---|---|---|
| `meeting`（既定・対面会議） | false | false | true | 1 |
| `speaker`（スピーカー収音） | **true** | **true** | true | 1 |

対面会議でエコーキャンセルとノイズ抑制を切っているのは、どちらもブラウザ側で
「近くの1人の声」を残す方向に働き、会議室の離れた席の声を環境音として削ってしまうため。
距離差による音量差は自動ゲインで均す。

> **スピーカー収音の constraints は未検証。** 端末のマイクが自分のスピーカーの音を拾うと
> 同じ音が二重に入るので、それを消すエコーキャンセルは効くはず——という**仮説**で
> `true` にしてある。ただしブラウザのエコーキャンセルは「**自端末の**スピーカー出力を
> 参照して打ち消す」実装なので、**別の端末**のスピーカーを拾う場合は参照信号が無く
> 効かない可能性がある。実機で効かないようなら `false` に倒す
> （[[termlens-open-issues]]）。

モードは `localStorage`（`termlens.captureMode`）に保存する。**保存する以上、前回
スピーカー収音で使った設定のまま対面会議を始める事故が起きうる**ので、ホーム画面に
現在のモードを常時表示している（設定画面を開かないと分からない状態にしない）。
保存値は信頼境界の外なので `normalizeCaptureMode()` で必ず既知の名前に丸める
（素の `CAPTURE_MODES[mode]` だと `"constructor"` が truthy になり、`constraints` が
`undefined` のまま `getUserMedia` へ渡る）。

オンライン会議で端末のスピーカーから相手の声を出す使い方をする場合、`speaker` モードでも
足りなければタブ音声を直接取る方が精度は上。

## 収音の診断情報

> 2026-08-27 追加（Issue #26・案B）: 収音モードの差を**主観ではなく数値で**比べられるよう、
> 実際に適用された設定と入力統計を出せるようにした。

```
getUserMedia ─→ MediaStreamTrack.getSettings() ─→ pickTrackSettings() ─┐
AudioContext.sampleRate ───────────────────────────────────────────────┼→ 診断パネル
AudioWorklet（生入力の統計）─→ postMessage ─→ mergeAudioStats() ───────┘   収音診断.md
```

### getSettings() は採用リストで拾う

`getSettings()` は **`deviceId` / `groupId` を含む**。会話本文でも音声でもないが、
これは端末ごとに安定した識別子で、エクスポートすると**端末を特定できる値が外に出る**。
AC「診断情報に会話本文・音声を含めない」はプライバシーの要件なので、除外リストではなく
**採用リスト（`diagnostics.js` の `TRACK_KEYS`）**で書く。ブラウザが将来 `getSettings()` に
新しいキーを足しても、こちらが明示的に足さない限り診断には出ない。

`app.js` は**採用リストを通した後の値しか変数に持たない**。生の `getSettings()` を握った
変数を作らなければ、そこから表示・保存する経路もそもそも作れない。整形側
（`trackSettingRows()`）でももう一度通すので、呼び出し側が忘れても外へは出ない。

### 入力統計はローパス**前**の生入力から取る

`audio-processor.js` が生入力から集計し、約1秒ぶんまとめて `postMessage` する。
累積は `app.js` 側（`mergeAudioStats()`）。

- **生入力で取る。** 見たいのは「マイクが実際にどう入っているか」で、こちらで加工した
  後の波形ではない。`tests/audio-stats.test.ts` は**阻止域の 12kHz を入れて RMS が
  落ちない**ことで、ローパス後から取っていないことを判定している（順番を目で確かめる
  だけだと、後から `filter()` の後ろへ動かされて静かに壊れる）
- **FIR とダウンサンプルの経路には触っていない。** 加算と比較だけなので音声スレッドの
  負荷もほぼ増えない（実測 252ns/ブロック = リアルタイム予算の 0.0094%）

#### 閾値ではなく分布を出す

> 2026-08-28 変更（#26 のレビュー指摘）: 当初は `CLIP_THRESHOLD` (0.99) と
> `SILENCE_THRESHOLD` (0.01) の2つの閾値で数えた**比率だけ**を出していたが、
> **閾値を決めるために要る分布を、その閾値自身が壊していた**。無音率が 100% と出ても、
> 実際のノイズ底が -30dBFS なのか -60dBFS なのかは分からない。人タスク「実機の数値を見て
> 閾値を決める」が、その数値が出ていないので実行不能だった（#25 の `MAX_WEB_SEARCHES` と
> 同じ形）。
>
> **機構が足りていない印は差分の中に既にあった。** レビュー対応で足した `peak` の理由が
> 「クリップ率が 0% のとき、ピークが分からないと閾値の妥当性を判定できない」で、
> つまりコード自身が「このスカラーは背後の分布なしでは読めない」と書いていた。
>
> 今は worklet が**窓ごとの RMS を dBFS のビン（-80〜0dBFS を 5dB 幅で 16本）に積む**。
> 無音の水準（`SILENCE_DBFS = -40`）は**表示するときに当てる読み値**で、集計には効かない。
> 同じエクスポートを別の水準で読み直せるし、「この端末の底は -45dBFS」という端末ごとの
> 事実がそのまま数字になる（定数1本では代表できない量だった）。
>
> **クリップ側は分布にしていない。** 無音の水準は環境ノイズ次第で端末ごとに変わるが、
> クリップは「フルスケールに張り付いたか」で端末に依らない。しかも 0dBFS 直下の話なので、
> 5dB 幅のビンでは解像度が足りず分布にする利点がない（-5〜0dBFS が1本に潰れる）。
> 率が 0% のときの妥当性は `peak` で読める。

#### 無音判定の窓は時間で定義する

> 2026-08-28 変更（同上）: 当初は render quantum（128サンプル ≒ 2.7ms）を1単位として
> 無音を数えていたが、これは**分母が「`process()` が呼ばれた回数」**であって時間の割合では
> ない。ブラウザの実装粒度に依存するうえ、語間や破裂音の直前の谷まで無音に数える。
>
> 閾値は定数で変えられるのに窓長だけホストのブロック長に溶接されている、という非対称は
> 層として逆（可変にすべきなのは窓のほう）。`SILENCE_WINDOW_SEC = 0.1` をサンプル数に
> 換算して累積する形にしたので、分母が時間に揃い、「無音率(ブロック)」「クリップ率(サンプル)」
> という単位の注記も要らなくなった。

### 診断はエクスポート ZIP 内の独立したファイル

診断は、名前を付けた ZIP の中の `<名前>/収音診断.md` として、文字起こし・用語カードとは
別ファイルで出る（#65。出せるときだけ入る）。ファイルの単位では本文と分かれているが、
**ZIP ごと渡すと会話本文も一緒に渡る**。診断だけを共有するなら、展開して `収音診断.md` だけを渡す。

> 2026-09-23 まで: 診断は `⬇ 収音診断.md` ボタンで単独の `termlens-diagnostics-*.md` として保存でき、
> **会話本文を含むファイルを渡さずに済む**形になっていた。#65 でユーザー判断により個別ボタンを
> 撤去し ZIP 1 つにまとめたため、この経路は無くなった（[[termlens-open-issues]]）。

**未保存警告（「戻る」の破棄警告）の対象にはしていない。** 診断は会話本文ではないので、
対象にすると診断を見ていない大多数のセッションでも毎回警告が出て、本当に守りたい
文字起こし・用語カードの警告まで無視されるようになる。

### 使ったエンジンを必ず書く（Issue #71）

「音声認識エンジン」と「モデル（設定値）」は発話が0件でも出す。認識が全く動かなかった会議でこそ要る。
エンジン情報はセッションの保存データにも入れ、復元時は既知の `id` だけを通す（表示名は `id` から引き直す）。
分からないとき（#71 以前の保存データ）は会社名を名乗らず、①は「STT final」とする。

### 統計は音声と同じ port を通る

メッセージは **`{ type: "audio" | "stats", ... }` の封筒**で送り、受け側は
`switch (e.data?.type)` で分岐して**扱わない種類は `default` で捨てる**。
判別しないと統計オブジェクトが音声ストリームに混ざってそのまま Deepgram へ送られる。
`tests/app-wiring.test.ts` が「`ws.send` が audio の枝の中だけにあること」を固定している
（純関数が正しくても配線が抜ければ壊れる、という #22 で踏んだ形そのもの）。

> 2026-08-28 変更（#26 のレビュー指摘）: 当初は `e.data instanceof ArrayBuffer` の**型**で
> 判別していたが、これは「ArrayBuffer 以外は全部統計」という分岐で、**判別の空間に3つ目の
> 席が無い**。worklet が3種類目（案C の confidence 集計、エラー通知など）を送ると、例外に
> ならず統計として畳み込まれる — しかも `num()` が未知の値を 0 に潰すので静かに壊れる。
> 名前で分ければ「明示的に扱わない種類は無視される」が既定になる。
> 音声は封筒に入れても transfer list はそのまま効く（コピーは発生しない）。

### word confidence は診断に入れていない

Issue #26 の元案には「平均 word confidence / 低 confidence 語率」があったが、
**`protocol.ts` の変更を伴う**ので入れていない（案C として先送り）。上の「クライアントには
送っていない」節のとおり、words そのものではなく集計値を送る形になる。まず案B で
「音がどう入っているか」を測り、それでも切り分けられない場合に足す順序。
