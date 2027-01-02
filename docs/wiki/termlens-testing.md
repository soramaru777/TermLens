---
title: TermLens のテストと評価
type: howto
project: termlens
scope: shared
sources:
  - package.json
  - tsconfig.test.json
  - tests/
  - src/eval/
  - .github/workflows/test.yml
related: [[termlens-stt-pipeline]], [[termlens-term-extraction]], [[termlens-open-issues]], [[termlens-architecture]]
confidence: high
updated: 2027-01-02
---

# TermLens のテストと評価

品質を測る仕組みは **2層** に分かれている。上の層は決定的で CI が常時回す。下の層は実 API を
叩くのでオプトインでしか動かない。この分離が設計の中心で、崩すと CI が課金と非決定性を抱える。

| 層 | 対象 | 実行 | 決定的か |
|---|---|---|---|
| 決定的テスト | 純関数（正規化・エラー分類・引用除去・話者分割・FIR 設計・収音モード・診断） | `npm test` / CI 常時 | はい |
| LLM 評価 | 用語抽出そのものの精度 | `RUN_LLM_EVAL=1 npm test` / `npm run eval:llm` | いいえ（3回平均） |

## コマンド

```
npm test        # 決定的テストのみ。LLM は呼ばない。数百ms で終わる
                # (tsx --test --import ./tests/helpers/openai-env.ts で先にダミーキーを入れる)
npm run typecheck   # tsc --noEmit -p tsconfig.test.json
npm run build       # 本番ビルド。dist/server.js を生成する
npm run eval:llm    # LLM 評価を手で回す(課金あり)
```

### tsconfig を分けている理由

**`tsconfig.json` に `tests/` を足してはいけない。** 現行は `rootDir: "src"` なので、
include に `tests/**/*` を加えると rootDir がリポジトリ直下へ繰り上がり、出力が
`dist/server.js` から **`dist/src/server.js` にずれて `npm start` と Dockerfile の
`CMD ["node", "dist/server.js"]` が壊れる**。

そのため型チェック専用の `tsconfig.test.json`（`noEmit` + `rootDir: "."` + `allowJs`）を
別に置き、テストの実行は型チェックを伴わない `tsx --test` に寄せている。
`allowJs` は `tests/lowpass.test.ts` が `public/lowpass.js`（ビルドレスな素の JS）を
import するために要る。

`tsconfig.json` の `exclude` には **`src/eval` を入れてある**。評価ハーネスは tsx で
ソースのまま実行するもので、include に残すと `dist/eval/*.js` が出力され、Dockerfile の
`COPY --from=build /app/dist ./dist` で本番イメージに評価コード一式が入ってしまう。
`rootDir` は `src` のままなので `dist/server.js` の出力構造は変わらない。
`exclude` は `extends` でマージされず継承されるため、**`tsconfig.test.json` 側で
`"exclude": []` に戻して** `src/eval` も型チェックの対象に含めている。

### 新しい依存は入れていない

`node:test` は Node 組み込み、`tsx` は既存の devDependency。vitest 等のテストランナーは
導入していない。フロント（`public/`）はビルドレスのままで、バンドラも入れていない。

## 決定的テスト（`tests/`）

| ファイル | 対象 | 固定していること |
|---|---|---|
| `split-by-speaker.test.ts` | `splitBySpeaker()` / `buildFinalEvents()`（`src/stt/split.ts`） | 話者の切り替わりで分割されること、**1語の相槌も独立して残ること**（閾値を入れていない担保）、`speaker` 不明の word が境界を作らず吸収されること、word を落とさず順序も変えないこと、**単一話者では `transcript` が1文字も変わらず素通しされること**、分割時の text が `transcript` からの**切り出し**であること（語間の空白が落ちないこと）、各イベントに自分のセグメントの `words` だけが載ること、空の text を送らないこと、**`segIndex` が空の text を捨てた後に 0 起点で振られること**（#36。捨てる前に振ると先頭が落ちたときに `segIndex === 0` が1件も出ず、`session.ts` の採番が進まないまま前の final と同じ番号になる） |
| `session-wiring.test.ts` | `Session` の配線（`src/session.ts`） | **表示は即時・抽出は発話単位**の分岐、`UtteranceEnd` の配線、**stop 時に未確定の発話が抽出まで届くこと**（回帰テスト）。mock の再生には頼らず、アダプタが登録したコールバックを掴んで直接叩く。#36 で **`finalSeq` の採番規則**を追加 — 分割された final に同じ番号が付くこと、別の final では進むこと、`segIndex` を持たないイベントは1件ごとに進むこと、**interim には付けず採番も進めない**こと（ずれても例外は出ず、表示の話者だけが静かに変わる）。#38 で **`card_update` の中継**を追加 — scheduler へ渡した `onCardUpdate` を直接叩き、`cardId` がそのまま WS へ載り **`term` が載らない**ことを見る（Session はこの1行を中継するだけの層で、term を送る形に戻るとクライアントは写像を引けず更新を黙って捨てる）。#40 で **`rename` の透過**を追加 — 既存の3経路には `rename` が載らないこと、再評価の経路では入れ子ごとそのまま WS に載ること（ここで落とすとクライアントは `rename` 無しの更新として受け取り、#24 のガードが正しく効いて**カードが直らないだけ**になる）、`rename` に `cardId` を持ち込まないこと |
| `utterance.test.ts` | `UtteranceBuilder`（`src/stt/utterance.ts`） | 4つの確定契機（`speechFinal` / `UtteranceEnd` / **タイムアウト** / 文字数上限）、**定義済み話者**の交代で結合しないこと、`undefined` は境界を作らず吸収されること（`splitBySpeaker` と同じ規則）、1語の相槌が独立して残ること、空バッファで何も発行しないこと、`flush()` / `stop()`。タイムアウトは偽タイマーで検証 |
| `transcript-events.test.ts` | `buildTranscriptEvents()`（`src/stt/deepgram.ts`） | **interim は分割せず `speaker` が `undefined`** であること、`text` が空なら何も返さないこと、全語 speaker 不明でも1件のままであること、**`speechFinal` が分割後の最後の1件にだけ立つこと** |
| `transcript-words.test.ts` | `toTranscriptWords()`（`src/stt/deepgram.ts`） | `punctuated_word` → `punctuatedWord` の変換、欠落フィールドが `undefined` のまま通ること、空配列・undefined は `undefined` |
| `mock-words.test.ts` | `MOCK_SCRIPT` / `buildMockWords()` / `sliceMockWords()` / `MockSttAdapter` | 手書き word 分割の不変条件 `words.map(w => w.punctuated ?? w.word).join("") === text`、句読点を独立 word にしないこと、`start` が**スクリプト一周を通して**単調増加すること、誤認識語だけ低 confidence（`term-cases.json` の `expectCorrection` と**集合一致**）、interim で境界に跨る word を出さず空 transcript も送らないこと、スクリプトを一周すること（所要時間は `MOCK_SCRIPT.length` から算出）、**1 行が複数 final に割れること**と**`UtteranceBuilder` で組み直すと元の行に1文字も違わず戻ること**（この2つはセット。割れていなければ統合を何も検証しないテストになる） |
| `context-window.test.ts` | `ContextWindow`（`src/extract/context.ts`） | 上限で**古いチャンクから丸ごと捨てる**こと（`" "` の区切りも長さに数える）、1チャンク単独で超えるときだけ `slice(-maxChars)` で頭を削ること、空文字を無視すること、`clear()` |
| `surface-forms.test.ts` | `filterSurfaceForms()`（`src/extract/extractor.ts`） | `newTranscript` に**実在する表記だけ**が残ること、**空になってもカードは落とさない**こと、他フィールドと入力配列を変えないこと、空文字列（`includes("")` が常に true になる穴） |
| `normalize-status.test.ts` | `normalizeStatus()`（`src/extract/extractor.ts`） | `unresolved` の `description` が**定型文（`UNRESOLVED_DESCRIPTION`）に差し替わる**こと（空文字で返ってきた場合も埋める）、`confirmed` / `probable` は**オブジェクトごと素通し**すること（`assert.equal(out[0], input[0])` で参照ごと固定）、他フィールドと入力配列を変えないこと、**`extract()` が実際に通していること**（配線。`parse` だけ差し替えて実 API は叩かない） |
| `card-status.test.ts` | `cardStatus()` / `cardHeading()`（`public/card-status.js`） | **後方互換** — `status` が無い旧カードを `confidence` から導出すること（`low` → `probable`、それ以外 `confirmed`）、`status` を `confidence` より優先すること（降格したカードが復元で戻らない）、どちらも無ければ `confirmed` に倒すこと。**`unresolved` の見出し**が `surfaceForms[0]` → `correctedFrom` → `term` の順に落ちること、`confirmed` / `probable` は `term` のままであること。#38 で **`mergeCardUpdate()` が `cardId` を書き換えない**ことを追加（更新のペイロードに `cardId` が紛れても素通しにしない。動くと2度目以降の更新が迷子になり、例外は出ないまま「確認中」が回り続ける）。据え置き（`unresolved`）の経路でも保たれること。#40 で **`rename` を伴う `card_update` だけが `unresolved` から戻せる**ことを追加 — 素の `card_update` では従来どおり据え置くこと（**#24 の回帰テスト**。昇格の穴を開けるついでにガードごと外しても、画面には「もっともらしいカード」が出るだけで例外は起きない）、`rename` があれば term / reading / 解説 / リンクが差し替わり `cardId` は動かないこと、**`shouldApplyResend()` は #40 でも不変**であること（速報の再送に `rename` は無いので #24 のガードがそのまま正しい） |
| `merge-duplicate.test.ts` | `mergeDuplicateCards()`（`public/card-status.js`） | **改名で同じ用語になった2枚の統合ルール**（#40）。Issue 本文が「実装前に決め、テストで固定する」と名指ししていた箇所。残す `cardId`（呼び出し側が渡す「登場順が早いほう」）が動かないこと、`surfaceForms` が 残す側 → 消す側 の順で連結され重複除去されること（消える側の表記を落とすと、その表記でハイライトされていた過去の行がどのカードも指さなくなる）、`links` が残す側優先で `MAX_LINKS`(3) まで補われること（**空配列で上書きして情報を失わない**）、残す側に無いフィールドだけが消す側から埋まること、引数を書き換えないこと |
| `terms-markdown.test.ts` | `buildTermsMarkdown()`（`public/terms-markdown.js`） | AC「Markdown エクスポートにも状態が残る」（#24）。`probable` の `※要確認`、`unresolved` の見出しが元の表記になり注記が付くこと、読みを出さないこと、Markdown 記法のエスケープ、http/https 以外のリンクを落とすこと。#38 で **`cardId` が Markdown に現れない**ことを追加（内部の識別子で読む人には意味が無く、セッションごとの通番なので載せると別の会議の Markdown と衝突する。出しても例外は出ないので固定しないと気づけない）。#40 で **改名後の内容が Markdown に出る**ことを追加（画面には直ったカードが出ているのにエクスポートだけ「特定できませんでした」のまま、という割れ方を防ぐ）と、**裏付けが取れなかったカードは unresolved の表記のまま出る**こと |
| `zip.test.ts` | `crc32()` / `buildZip()` / `sanitizeExportName()` / `toDosDateTime()`（`public/zip.js`） | 自前の store 方式 ZIP（#65）。**壊れても例外は出ず、展開側で初めて失敗する**（CRC 不一致・日本語名の文字化け・オフセットずれ）ので、テスト内の最小パーサ（EOCD → セントラルディレクトリ → ローカルヘッダ）で読み戻して固定する。`crc32()` が `node:zlib` の `crc32()` と一致（空 / ASCII / 日本語 / 1MB）、シグネチャ・method 0・**flag bit 11（UTF-8 名）がローカルとセントラルの両方**に立つこと、サイズ 2 か所と CRC、3 エントリでのオフセット / セントラルの位置とサイズ、`/` 入りの名前（フォルダ用エントリは作らない）、DOS 日時（2 秒刻み、1980 年未満は 1980-01-01）、空 entries で throw、`sanitizeExportName` の禁止文字・制御文字・先頭/末尾ドット・80 コードポイント（絵文字を割らない）・fallback、同じ入力で同じバイト列 |
| `utterances.test.ts` | `groupUtterances()` / `smoothSpeakerJitter()` / `mergeSameSpeaker()`（`public/utterances.js`） | **話者ラベルの揺れの補正**（#36）。話者・長さ・`seq` の組み合わせは `tests/fixtures/speaker-jitter.json` に集約し、集合一致で固定する。**片側だけの `seq` 一致（`[7,7,8]` / `[7,8,8]`）で吸収しないこと**（片側比較へ退行すると final の境界を越えて別発話が結合され、テキストは消えないので気づけない）と、**補正済みの結果を次の判定に使うこと**（`[0,1,0,1]` が全部短いとき、補正前の speaker を根拠にすると 2 つ目まで巻き込む）をfixture ケースで識別している。fixture で表せない再接続の境界と、`seq` を欠く行の時間窓（**3 つとも揃っていて食い違うなら時間窓へは落とさない**）はテスト側に個別に置く。加えて **補正の前後でテキストが1文字も欠けず行数も減らないこと**（AC「短い相槌を無条件に削除しない」の直接の検証）と、**入力の配列も要素も書き換えないこと**（raw の `finalLines` が localStorage と用語抽出へそのまま流れる前提）。文字列は長さと話者だけが意味を持つ合成データで、実会議の断片は使わない |
| `session-stt-lifecycle.test.ts` | `Session` の停止・切断・開始失敗（#71） | 停止待ちに届いた final が1回ずつ渡る、再開後に古い結果が混ざらない、`stt_closed` が1回だけ最後に届く、外部のエラー文が漏れない |
| `stt-providers.test.ts` / `stt-errors.test.ts` / `stt-provider-client.test.ts` | エンジンの決定・失敗の分類・クライアント側の選択（#71） | 分類は、ローカルサーバーに接続を拒否させて **`ws` が実際に投げる文言**で確かめる |
| `deepgram-connection.test.ts` / `server-info.test.ts` | Deepgram アダプタの接続拒否と停止、`/api/info` の形（#71） | ローカルサーバーだけに繋ぐ。`/api/info` から選択肢が消えると**開始ボタンが全員で押せなくなるが `/healthz` は通る**ため、実際にサーバーを起動して見る |
| `soniox-tokens.test.ts` / `soniox-connection.test.ts` | Soniox のトークンの組み立てと通信（#71） | 実 API は呼ばず、合成した応答とローカルサーバーで見る。**確定トークンの連結と出した final の連結が一致する**ことは、固定の種から作った 300 通りで確かめる |
| `stt-live-metrics.test.ts` / `stt-live-run.test.ts` | エンジンの比較（#71） | 指標は手計算の例で固定する。コマンドは、このPCの外への接続を遮断した別プロセスで動かす |
| `app-wiring.test.ts` | `public/app.js` が `card-status.js` のガードを**実際に呼んでいる**こと | **ソース文字列を読む不格好なテスト**。純関数の中身は押さえてあっても「app.js がそれを使っている」ことは1本も守られておらず、**#24 のレビューで2度指摘された不具合そのものを書き戻しても全テストが緑のまま**だった（変異で確認）。`app.js` はモジュール評価時に `document` を触るので Node から import できず、jsdom はビルドレスの方針に対して重い。壊れやすいが**壊れたときに直すべきなのは呼び出し側**なので誤検知にならない。「本文を畳み込み後のカードから描く」は該当行が2箇所あるため**悪い形の不在**で判定する。#26 で収音モードと診断の配線も追加した — constraints が `capture-mode.js` 由来であること（**app.js に `echoCancellation:` 等がベタ書きされていないこと**を悪い形の不在で見る。ベタ書きが戻ると `capture-mode.test.ts` が見ていない値で実際のマイクが開く）、**`e.data instanceof ArrayBuffer` で音声と統計を判別し、`ws.send` がその分岐の中にあること**（判別が抜けると統計オブジェクトがそのまま Deepgram へ送られる）、`getSettings()` が採用リストを通ること（かつ **app.js が `deviceId` という文字列に触れていないこと**）、ホーム画面にモードが常時出ること、選択肢が `CAPTURE_MODES` から組み立てられること（HTML に `<option>` を書き写すと定義が2箇所になる）、保存値が `normalizeCaptureMode()` を通ること。#36 で発話グループの配線も追加した — **画面（`renderTranscript`）と Markdown エクスポート（`buildTranscriptMarkdown`）が同じ `groupUtterances(finalLines)` を通ること**（片方が自前でまとめ直すと、補正の効いた画面と効かないエクスポートに割れる。純関数のテストは全部緑のまま落ちない）、app.js 側に定義が残っていないこと、受信した final に `seq: msg.finalSeq` を積むこと（積まないと補正が黙って時間窓のフォールバックへ落ちる）。#38 で **カードの識別子の配線**を追加 — 3本の Map（`cardData` / `termToCardId` / `incomingCardId`）が揃っていること、デデュープが **term ベースのまま**であること（#8 の冪等化を壊さない）、**再送でも受信 cardId の写像を貼り替える**こと（貼り替えを `shouldApplyResend()` の分岐の中へ入れるのがいちばんありがちな壊し方なので、**分岐より前**にあることまで見る。再接続でサーバーの採番が `c1` から振り直されるため、ここが抜けると後続の `card_update` が既存カードに当たらない）、**`shownTerms` が cardId ではなく term を送る**こと（ID を送るとサーバーの `normalizeTerm()` を通って`shownSet` に `k1` などが積まれ、**デデュープが丸ごと無効化される** ＝ #8 の回帰。`cardData` のキーを ID にした以上、最も起きやすい壊し方）、`updateCard` が `incomingCardId` から引き当て **term を見ない**こと（同じ term のカードを取り違えない）、`dataset.term` が全廃され DOM 検索が **`findCardEl()` 1箇所**に集約されていること、ハイライトの持ち主が `addCard()` の戻り値（ローカル ID）であること（受信と復元の2箇所そろって）、保存データの `k\d+` をそのまま採用し**採番カウンタを追い越させる**こと（追い越さないと復元後の新カードがID を衝突させる）と cardId の無い旧データに採番すること、セッション初期化で **3本ともクリア**し `nextLocalCardId` を 0 に戻すこと。**レビューで4つの穴が見つかり後から足した** — (a) 受信 cardId の写像が**新規・再送の2回そろっている**こと（新規側を消しても全件緑だった。検証に回った全カードの `card_update` が届かなくなるのに、画面は『確認中』が回り続けるだけで例外もテスト失敗も出ない。写像の登録を `registerIncoming()` に括り出したのは、この**呼び出し回数を数えるため**）、(b) `findCardEl()` に**渡す値**がローカル ID であること（集約しただけでは `findCardEl(card.term)` を防げず、再送で `cardData` だけ更新されて DOM が古いまま残る ＝ 画面とMarkdown エクスポートが割れる）、(c) `adoptLocalCardId()` が**すでに使われている ID を採用しない**こと（壊れたスナップショットでカードが1枚黙って消える）、(d) 再送分岐が**既存のローカル ID を返す**こと。#40 で **改名と統合の配線**を追加 — `termToCardId` の delete と set が**両方**あること（delete を忘れると古い表記でカードが引かれ続け、set を忘れると改名後のカードがデデュープから外れて2枚目が生える）、統合が `reassignIncomingCardId()` / `reassignHighlightOwner()` を呼び**どちらも全件走査**であること（同じカードを指す serverCardId は再接続のたびに増えるので、1件だけ直しても例外は出ず更新が迷子になる）、`activeCardId` が消える側を指していたら残す側へ移すこと（直さないと縦積みで**カードが1枚も表示されない画面**になる）、統合の中身を `mergeDuplicateCards()` に委譲していること、**古いハイライトを消す経路（`highlightOwner.delete`）が存在しない**こと、**カードの更新経路が `finalLines` に触っていない**こと（AC「raw transcript を変更しない」を*悪い形の不在*で固定する。触れても例外は出ず、文字起こしが静かに書き換わるだけ）。#65 で **ZIP 保存の配線**を追加 — HTML に `#export-name` / `#dl-zip` があり**個別ボタン 3 つ（`dl-transcript` / `dl-terms` / `dl-diagnostics`）と `saveMarkdown(` が無い**こと（2026-09-23 撤去）、`zip.js` からの import、`buildExportZip()` が `sanitizeExportName(` → `buildZip(` → `application/zip` の File を組み、画面用と同じ `build*()` を呼ぶこと、保存成功で入れた分の `savedTranscript` / `savedTerms` を立てること（未保存警告の解除経路はここだけ）、ZIP ボタンの活性と診断を入れる条件が `canExport*()` の同じ式であること（#46 の「収音か発話のどちらか」の式は `canExportDiagnostics()` へ移した）、保存名を localStorage に書かず `clearSessionContent()` で空に戻すこと |
| `candidates.test.ts` | `normalizeCandidates()`（`src/extract/extractor.ts`） | 上限（`MAX_CANDIDATES` = 3）で切ること、**先頭を差し込んだ後に切る**こと（先に切ると `term` 自身が枠から溢れる）、`term` を先頭へ移すこと、候補が空なら `term` 1件を補うこと、**先頭の表記を `card.term` に揃える**こと（不変条件 `candidates[0].term === term` を表記ゆれで条件付きにしない）、正規化キーが同じ候補を畳むこと、空・空白だけの候補を落とすこと、他フィールドと入力配列を変えないこと |
| `verify-parse.test.ts` | `parseVerifyOutput()` / `isVerified()` / `buildVerifyInput()` / `verifyAndEnrich()` の配線（`src/extract/enrich.ts`） | **候補に無い用語を採らない**こと（採れると検証段が新しい誤補正を作れてしまう）、`chosen` が null/空文字なら棄却、`chosen` の表記ゆれを候補側の表記に揃えること、コードフェンス・前置き越しでも JSON を拾うこと、`description` の引用記法除去と120字クランプ、**解釈できない出力を例外にする**こと（握り潰すと検証が効いていないことに気づけない）、`isVerified()` が候補#2 の採用を裏付け無しとすること、**`verification.exists` か `fitsContext` が false なら `chosen` を null に倒す**こと（#25。素通しにすると「実在が確認できていない用語」が `confirmed` で表示される）、整合が取れていれば `normalizeVerification()` が**オブジェクトごと素通し**すること、`verification` を欠いた応答を例外にすること（既定値で埋めると内訳が常に `exists: true` に化ける）、**用語集は関連語だけが入力に乗る**こと、`countWebSearches()` が web 検索の回数を数え**棄却でも返す**こと、**`max_tool_calls` がリクエストに乗り、soft cap より厳密に大きい**こと（AC5。落とすと上限が消え、同値だと API の打ち切りが soft cap より先に効く）、`searchLimit()` が上限なし（0 以下）で `max_tool_calls` を送らないこと（計測用の無検閲ベースライン）、**SYSTEM が「## 候補の検証」「## 解説の作成」の2節に分かれている**こと（AC4 の半分はプロンプトの見出しに載っているので、畳んでも型もテストも落ちない）、SYSTEM が soft cap と関連語の使い方を指示すること、**`tools`（web検索）と `text`（構造化出力）と `include`（検索結果の同梱）を同時に要求している**こと、**後ろに別のオブジェクトや `}` を含む後書きが続いても最初の1件だけを拾う**こと（末尾の `}` まで舐めると巻き込んでパースに失敗する）。`responses.create` だけ差し替えて実 API は叩かない |
| `scheduler-verify.test.ts` | `selectVerifyTargets()` と検証つき清書の分岐（`src/extract/scheduler.ts`） | 補正あり・`status !== "confirmed"` はレア度が最下位でも検証対象になること（**レア度上位の枠を埋めた状態で確かめる**。枠が空いていると従来条件だけで通ってしまい、追加した条件を消しても落ちないテストになる）、**`unresolved` も対象に入ること**（`status === "probable"` と書くと黙って漏れる）、検証に回るカード数が選定と一致すること、`willEnrich` が選定と一致すること、補正なし `confirmed` は対象外になりうること、**`candidates` がクライアント向けカードに含まれない**こと（スプレッドで漏れる）、棄却時に **`status: "unresolved"` が `card_update` で届く**こと（#24 の肝。ここが `confirmed` のままだと裏付けの取れなかったカードが通常カードとして残る）、**裏付けが取れたら `confirmed` が届く**こと、解説は速報のまま・リンクは空であること（送らないと「確認中」の表示が畳まれず回り続ける）、速報カードは消さないこと、`console.warn` が `term` と `reason` だけを出し**文字起こし本文を含まない**こと、候補#2 が選ばれた場合も改名せず `unresolved` に降格すること、**用語集の関連語だけが検証段へ届き参加者名は届かない**こと（#25 の配線。届かないと関連語が常に空になり、絞り込みのテストが空回りになる。関連語は候補と重なるので、**配線が抜けたことは節が `(なし)` に落ちることで判別する**）、**候補#2 の差し替えを棄却として記録しない**こと（ログの分岐は `!isVerified()` なので差し替えも通る。一律に棄却扱いすると `rejection` が null のまま `(理由なし)` と出る）、`console.warn` が**棄却の理由**（`RejectionKind` の定型見出し）を出し `evidence` は出さないこと、**検証を打ち切ったら `onError` で利用者へ通知する**こと（無言だと以降ずっと未検証のカードが出続けることを誰も知れない）とそのとき `permanent` を立てないこと（抽出は生きている）。#38 で **カード ID の採番**を追加 — 速報カードに `c1`, `c2`, … の一意な ID が付き**チャンクをまたいでも重複しない**こと（持ち越さないと2チャンク目が `c1` から振り直しになり前のチャンクのカードへ更新が当たる）、**`card_update` の cardId が検証したカードのものと一致する**こと（検証対象外のカードを先に並べて**採番がずれたら隣のカードへ滑る**配置にしてある。`toClientCard()` の中で採ると清書側へ同じ ID を渡せない）、**例外パスも同じ cardId を使う**こと（`onCardUpdate` の3経路のうち1つでも取り違えると、そのカードだけ「確認中」が残り続ける） |
| `rematch.test.ts` | `toKana()` / `similarity()` / `isRelated()` / `mergeCandidates()` / `isResolved()` / `pickCandidate()`（`src/extract/rematch.ts`） | 再評価の純関数（#40）。仮名種別・全角半角・大文字小文字を潰すこと、類似度が**長いほうの長さ**で割られること（短いほうで割ると部分文字列が常に 1.0 になり、短い語が何にでも当たる）、**閾値が実際に効いている**こと（0.7 で通り 0.8 で落ちる境界を直接置く）、**`minSimilarity <= 0` が素通し**であること（`REMATCH_MIN_SIMILARITY=0` で分布を測るという手順の前提。ここが落ちると閾値を決める計測そのものができなくなる）、語に割ってから突き合わせること、1文字の語を類似度で通さないこと（1文字どうしは 1.0 か 0.0 にしかならず閾値が意味を失う）、`mergeCandidates()` が保存済み候補を先頭に保ち `MAX_CANDIDATES` で切ること、**`isResolved()` が候補外を弾く**こと（#23 の安全思想を再評価経路でも維持する） |
| `scheduler-rematch.test.ts` | `ExtractionScheduler` の再評価経路（`src/extract/scheduler.ts`） | **後続の確定用語で `unresolved` を昇格させ、同じ `cardId` で改名する**こと（#40 の本題）、改名に古い `surfaceForms` と `correctedFrom` がそのまま載ること、昇格した用語が `shownTerms` に載ること（載せ直さないと後続チャンクで同じ用語のカードがもう1枚出る）、昇格後は待ち行列から外れること。裏付けが取れない側は **棄却 / 候補外 / 例外のいずれでも `card_update` を送らず `unresolved` を維持**すること。コスト上限は5つとも個別に固定する — 無関係な確定カードでは検証を投げないこと、**同じチャンクの確定カードでは回さない**こと（抽出段が両方見たうえで unresolved にしているので新しい材料が無い）、`MAX_REMATCH_ATTEMPTS` で止まること、cooldown 中は回さないこと、1 run あたりの上限、`MAX_PENDING_UNRESOLVED` を超えたら**古いほうから捨てる**こと、`verifyDisabled` で清書ごと止まること。#25 のプライバシー原則も本番の経路で見る（用語集は関連語だけ・参加者名は渡らない・会話全文を渡さない）。**時計を差し替えてある** — cooldown と試行回数は実時間に依存するので、待たずに跨げないと確かめられない。清書と同じ関数を通るので、再評価の呼び出しは入力の「音声認識が崩した元の表記」で見分ける |
| `glossary.test.ts` | `relatedGlossary()` / `buildGlossaryIndex()`（`src/extract/glossary.ts`） | **何が外部へ出るか**（#25）。候補と関係のない語（**参加者名・社名を模した合成データ**）が1件も返らないこと、**短い候補がローマ字の氏名に当たらない**こと（`Go` → `Kengo Yamada` / `AI` → `Aiko Tanaka` / `SAS` → `Ken Sasaki`。レビューで見つかった穴の回帰）、**4文字以上でも語の一部には当たらない**こと（文字数の閾値では塞げない）、**候補の `term` でも社名の一部に当たらない**こと（読みを外しただけでは塞がっていなかった）、**当たった語だけを返す**こと（`Qdrant 担当 山田太郎` → `Qdrant`。2語でも巻き込まない）、区切り記号の無い複合語をスクリプト遷移で割ること（`Zoom株式会社` / camelCase）、全角の括弧・空白・ハイフンも区切りになること、**候補の `reading` は使わない**こと、空文字を落とすこと、`MAX_GLOSSARY_HINTS` で切ること、正規化キーが同じ語を畳むこと。**期待値には絞られる側の実データ形（ローマ字氏名）を必ず入れること** — 合成データが日本語の氏名だけだったせいで、10本あっても部分一致の穴を1本も検出できなかった |
| `config-env.test.ts` | env ノブの検証（`src/config.ts`） | `MAX_WEB_SEARCHES` が整数でなければ**起動時に落ちる**こと（`2.5` が通ると `max_tool_calls: 4.5` になって API 側 400 → そのセッションの検証が丸ごと止まる）、空文字は未設定と同じ扱いになること、`0` が「上限なし」として通ること。#40 で再評価のノブを追加 — `REMATCH_MIN_SIMILARITY` が 0..1 の実数で**範囲外は起動時に落ちる**こと（`5` はどの語も通さない設定として黙って効き、**再評価が一度も発火しないまま静かに死ぬ**）、**`0` が「絞り込みなし」として通る**こと（これが閾値を決めるための計測手順の前提）、`MAX_REMATCH_ATTEMPTS` / `REMATCH_COOLDOWN_MS` が整数ノブであること。`config.ts` は import した瞬間に検証するので別プロセスで確かめる |
| `verify-tally.test.ts` | `VerifyTally` の集計と `formatTable`（`src/eval/run.ts`） | **人が判断するための数字**（#25）。棄却を `rejectedNotExist` / `rejectedOffContext` に**分けて**数えること（合算すると過剰 unresolved が諦めなのか正しい棄却なのか読めない）、web 検索回数を**棄却でも**合計すること（採用できたぶんだけ数えると分布が良い側へ偏る）、内訳と検索回数が `formatTable` に出ること。抽出の `chat.completions.parse` と検証の `responses.create` を両方差し替えて `runEval()` を本番と同じ経路で1周させる（実 API は叩かない） |
| `scheduler-context.test.ts` | `ExtractionScheduler` の文脈保持（`src/extract/scheduler.ts`） | 成功したチャンクだけが次回の `contextTranscript` になること、**一時エラーのチャンクは積まれない**こと（回帰テストの本体。戻ってきたチャンクが文脈と新規の両方に出ない）、恒久エラーで文脈も捨てること、**既出用語のデデュープが壊れていない**こと。private の `extract` を差し替えて LLM を呼ばずに回す |
| `normalize-term.test.ts` | `normalizeTerm()`（`src/extract/normalize.ts`） | NFKC・小文字化・空白除去で表記ゆれが同一キーに畳まれる／別語は衝突しない |
| `error-classify.test.ts` | `isPermanent()` / `isQuotaExhausted()` / `toUserMessage()` | 400/401/403/404/422/429(quota) は恒久、408/409/429(rate)/5xx/接続エラーは一時。利用者向け文言 |
| `strip-citations.test.ts` | `stripInlineCitations()` | 除去する記法と、触ってはいけない日本語の記号 |
| `lowpass.test.ts` | `designLowpass()` | 通過域・阻止域・直流ゲイン・線形位相 |
| `capture-mode.test.ts` | `CAPTURE_MODES` / `audioConstraints()`（`public/capture-mode.js`） | **既定モード（対面会議）の constraints が #26 以前と1バイトも違わないこと**（AC6。ここが動くとモードを一度も触っていない利用者の文字起こしまで変わる。**期待値はリテラルで書く** — 定義元からimport すると定義を変えたときに一緒に動いて何も守らない）、スピーカー収音が echoCancellation / noiseSuppression だけを反転させること（自動ゲインとチャンネル数まで動くと比較実験の変数が増える）、2モードが同じ値でないこと、未知のモード名が既定に倒れること、**`"constructor"` などの Object.prototype 由来のキーを受け付けないこと**（モード名は localStorage から来る。素の `CAPTURE_MODES[mode]` だと truthy になり `constraints` が undefined のまま getUserMedia へ渡る）、`audioConstraints()` が毎回新しいオブジェクトを返すこと |
| `diagnostics.test.ts` | `pickTrackSettings()` / `mergeAudioStats()` / `buildDiagnosticsMarkdown()`（`public/diagnostics.js`） | **何が診断に出るか**（#26）。`deviceId` / `groupId` が出ないこと、**除外リストではなく採用リストであること**（知らないキーを足しても通らない。ここが落ちないと「ブラウザが将来キーを足しても混ざらない」という性質を誰も守らない）、`getSettings()` が無い/空でも落ちないこと、統計の加算と **`peak` だけ最大値**であること、**分布のビン配列を要素ごとに足す**こと（長さの違う配列で分布が崩れないこと）、**無音の水準を後から変えられる**こと（集計時に畳むと閾値を決めるための分布が壊れる）、dBFS のビン分けが境界で取り違えないこと、壊れた統計で累積を NaN に落とさないこと、1サンプルも無ければ `null`（「測れていない」と「全部ゼロ」を区別する）、Markdown に**生の `getSettings()` を渡しても端末識別子が出ない**こと、会話本文を含まないと明記すること |
| `audio-stats.test.ts` | `public/audio-processor.js` の入力統計（#26） | **worklet を実際に走らせる**。`AudioWorkletProcessor` / `registerProcessor` をスタブすれば `process()` は素の JS なので決定的に叩ける。**統計がローパス前の生入力から取られていること**を、阻止域の 12kHz を入れて RMS が落ちないことで判定する（ソースを目で見て順番を確かめるだけだと、後から `filter()` の後ろへ動かされて静かに壊れる）。あわせて**音声の経路が無傷**（4000 サンプルの ArrayBuffer が従来どおり出る）、統計と音声が別の型で送られること、無音・飽和が比率に出ること、統計が約1秒ごとで**区間ごとに 0 に戻る**こと（累積を送っていると 2 件目以降が膨らむ） |
| `eval-metrics.test.ts` | `src/eval/metrics.ts` | 指標の計算そのもの（LLM 抜き）。**`probable` と `unresolved` を別々の列に数える**こと（#24。合算すると過剰 unresolved に気づけない）。#40 で再評価の2指標を追加 — `expectRematch` の `from` と `to` の**両方**が一致して初めて正解に数えること（`to` だけ見ると別の未解決語がたまたま期待した用語に着地した場合も加点され、誤補正率が過小に出る）、**再評価が一度も走らなかったランを「昇格率 100%」にしない**こと（分母 0 の向きが Recall 側と逆） |
| `llm-eval.test.ts` | 用語抽出（LLM） | 既定では **skip**。ケース JSON のスキーマ検証だけ常時実行 |

### fixture に会話内容を入れない

`tests/fixtures/deepgram-words.json`（Issue #19 で追加）は word の全フィールドを持つが、
**`word` も `punctuated_word` もすべて `w1` / `w2.` … のダミー文字列**で、テストが形式を
検証している。加えて**許可キーのホワイトリスト**（`word` / `punctuated_word` / `start` /
`end` / `confidence` / `speaker`）を検査し、`transcript` のような余計なキーが混ざれば失敗する。

`tests/fixtures/speaker-segments.json`（Issue #20 で追加）は **speaker 番号と id しか持たない**。
話者分割の検証に語句は不要なので、実会議の断片が混ざる経路をそもそも作らない。

`tests/fixtures/speaker-jitter.json`（Issue #36 で追加）も同じ規約に乗せてある。持つのは
`speakers` / `lengths` / `seqs` / `expect` だけで、**長さは実数ではなく `short` / `long` の 2 値**。
実長を書くと `JITTER_CHAR_LIMIT` を動かした瞬間にケースの意図がずれるため、閾値との相対で表す。

- `id` は**ケバブケース ASCII に限定**する。ケースの意図（日本語の説明）は fixture ではなく
  テストファイル側の定数に置く。**fixture に自由記述の欄を作らない** — 匿名化検査を当てられない
  穴になり、実会議の語をそこに書けてしまうため
- ホワイトリストは**入れ子にも当てる**。`expect` の要素は `speaker` / `count` だけを許す
- `speakers` / `expect` の数値は整数か `null` であることを検査する（文字列が入り得ない）

> **fixture のケースは集合一致で固定する。** `for (const c of cases) test(...)` だけだと、
> fixture からケースを消してもテストが静かに減るだけで通る。`speaker-segments.json` は
> テスト側に期待 id の一覧を持ち、集合が一致しなければ失敗する。
> `MOCK_MISHEARD_WORDS`（[[termlens-stt-pipeline]]）で同じ片方向 drift を踏んだ教訓。

> 2026-08-26: Issue #20 で `diarize-words.json` を削除した（`dominantSpeaker()` の廃止に伴い、
> それを検証していた `dominant-speaker.test.ts` ごと不要になったため）。**期待値のキー名を
> `expect` に揃える**という規約は残っている fixture でも継続している。

### OpenAI クライアントの読み込み対策

`src/extract/extractor.ts` と `enrich.ts` は **モジュール読み込み時に `new OpenAI()` を評価する**。
API キーが無いとその場で例外になる。対策は2つ。

1. **純粋な文字列関数を切り離す。** `normalizeTerm()` / `splitWords()` は依存ゼロの
   `src/extract/normalize.ts`、棄却理由の見出しは `src/extract/rejection.ts`、用語集の
   絞り込みは `src/extract/glossary.ts` に置く。`scheduler.ts`（OpenAI を抱える）と
   同居させていたせいで、正規化を使いたいだけの `normalize-term.test.ts` /
   `eval-metrics.test.ts` / `src/eval/metrics.ts` まで API キーを要求していた。
   **re-export はしない。** #25 で一度 `enrich.ts` が `REJECTION_LABEL` を re-export したが、
   これは「`new OpenAI()` を引き込まずに読める」という切り出しの目的を打ち消す**保証が逆の
   第2の輸入経路**になる（見出しだけ欲しいモジュールがそちらを真似ると、防いだはずの事故が
   起きる）。消費側は依存ゼロのモジュールから直接 import する。
2. **残りはランナーレベルで注入する。** `package.json` の test スクリプトが
   `tsx --test --import ./tests/helpers/openai-env.ts` でダミーキーを先回りさせる。
   ファイル先頭の import 順に依存しないので、将来 import ソート（Prettier organize-imports、
   eslint `import/order`）を入れても壊れない。

**テスト用のファクトリは `tests/helpers/` に集約する。** カードは `cards.ts` の `card()` /
`candidate()`、検証段の応答は `verify.ts` の `verifyOutput()` / `VERIFIED`。散らすと
スキーマに1フィールド足すたびに全部を機械的に直すことになり、しかも応答モックは
`JSON.stringify` を通るので**型検査が効かない** — 直し漏れると「モックだけ古いスキーマを
返し続け、テストは緑のまま実装とズレる」という一番気づきにくい形で出る（#25 で実際に
3ファイルを直す羽目になった）。

`extractor.ts` の `client` と `enrich.ts` の `client` は **どちらも export してある**。
`chat.completions.parse` / `responses.create` だけを差し替えれば、実 API を叩かずに
配線（文脈が user ターンに乗るか、検証結果で分岐しているか）を端から端まで通せる。
**`enrichCard` は `void` の投げっぱなし**なので、スケジューラのテストでここを潰さないと
ダミーキーのまま api.openai.com へ本当にリクエストが飛ぶ。

ヘルパは **キーの有無で分岐せず無条件に上書きする**。分岐させると `export OPENAI_API_KEY=sk-...`
しているシェルでは実キーがクライアントに入り、「決定的テストからは本物の API を叩けない」が
条件付きの主張になってしまう。

唯一の例外がオプトインの `RUN_LLM_EVAL=1`。`--import` は **全テストプロセスで走る**ので
（`node:test` はファイルごとに子プロセスを立てる）、ここでダミーを入れると
`RUN_LLM_EVAL=1 npm test` の実 API 呼び出しまで潰れてしまう。そのためヘルパは
`RUN_LLM_EVAL=1` のときだけ先に `.env` を読み、実キーがあればそれを残す。
実キーが無ければダミーを入れたうえで、`llm-eval.test.ts` が
`DUMMY_OPENAI_KEY` と突き合わせて「キー無し」と判定し skip する
（ダミーを実キーと誤認して API を叩きに行かないため）。

### ローパス FIR の実測値

`public/audio-processor.js` から `designLowpass` を **`public/lowpass.js` に切り出した**。
AudioWorklet から static import しつつ、Node のテストからも読めるようにするためで、
そのため `lowpass.js` には副作用（`registerProcessor` など worklet 固有の API）を置かない。

**設計パラメータ（`FIR_TAPS` / `CUTOFF_MARGIN` / `TARGET_SAMPLE_RATE`）も `lowpass.js` が
唯一の定義箇所。** `audio-processor.js`・`app.js`・`tests/lowpass.test.ts` はすべてここから
import する。テストが値をコピーしていると、本番側を変えてもテストが緑のまま通り、
守りたい当のパラメータを守れない。

> **未検証: AudioWorklet 内の static import はブラウザ差があるため、実機確認が別途必要。**
> `addModule()` は module script として読むので Chrome/Safari では動く想定だが、
> iPad Safari での確認は 2026-08-25 時点で未実施。ここは推測であり実測していない。

`tests/lowpass.test.ts` は係数から DFT で `|H(f)| = |Σ h[n]·e^(-j2πf·n/fs)|` を求める。
本番と同じ 63タップ・遮断 7000Hz（= 目標ナイキスト 8kHz の 87.5%）での実測値:

| 入力レート | 通過域 1k–6kHz の最悪 | 阻止域 9kHz–ナイキストの最悪 |
|---|---|---|
| 48000 Hz | **-0.726 dB** @ 6000 Hz | **-64.613 dB** @ 9000 Hz |
| 44100 Hz | **-0.557 dB** @ 6000 Hz | **-75.315 dB** @ 9845 Hz |

採用した閾値は **通過域 ≥ -1.0 dB / 阻止域 ≤ -64.0 dB**。

> 訂正済み（2026-08-25）: [[termlens-stt-pipeline]] と `audio-processor.js` のコメントは阻止域を
> 「約 -65dB 以下」と書いていた。48kHz 入力の最悪点（帯域端の 9kHz）は **-64.6dB** で -65dB に
> わずかに届かないため、コメントは `lowpass.js`（定数の移動先）で実測値に書き換えてある。
> 44.1kHz は入力ナイキストが低いぶん阻止域が 9.8kHz 付近まで押し下がり、10dB 以上の余裕がある。
> 実用上の差は無いが、閾値は実測から決めている。

### AudioWorklet は2行のスタブで Node から走らせられる

> 2026-08-27 追加（Issue #26）: `tests/audio-stats.test.ts`。

`public/audio-processor.js` が Node から読めないのは `AudioWorkletProcessor` と
`registerProcessor` が無いからだけで、**`process()` の中身は素の JS**。この2つを
`globalThis` に置いてから `import()` すれば、そのまま決定的に叩ける。

```
globalThis.AudioWorkletProcessor = class { /* port.postMessage を記録するだけ */ };
globalThis.registerProcessor = (_name, ctor) => { Registered = ctor; };
await import("../public/audio-processor.js");
```

**ESM のモジュールキャッシュがあるので import は1度きり。** コンストラクタを掴んだら
以後はそれを `new` する（テストごとに import し直そうとすると 2 回目以降は
`registerProcessor` が呼ばれず `Registered` が undefined のままになる）。
post されたものはインスタンスごとに溜める。

これで**ソース文字列を読まずに済む性質**が増える。`app-wiring.test.ts` の不格好さは
`app.js` がモジュール評価時に `document` を触るせいで、worklet 側には同じ制約が無い。

**「統計をローパス前から取っている」ことは、順番を目で確かめても守れない。**
後から `this.filter(channel)` の後ろへ動かせば静かに壊れる。阻止域（12kHz）の信号を
入れて **RMS が落ちないこと**で判定すれば、位置が動いた瞬間に落ちる。

## LLM 評価（`src/eval/`）

### 実行方法

```
RUN_LLM_EVAL=1 npm test          # node:test の中で回す
npm run eval:llm                  # 単体で回す。表は stderr、JSON は stdout
npm run eval:llm -- --out /tmp/eval.json   # JSON をファイルへ
npm run eval:llm > /tmp/eval.json          # stdout のリダイレクトでも同じ
```

**JSON はリポジトリに書き出さない。** 既定の出力先は標準出力で、保存したいときだけ
`--out` に任意のパスを渡す。JSON にはケース別スコアと全体スコアの両方が入るので、
前回の結果との差分比較に使える。

### ケース（`tests/fixtures/term-cases.json`）

17件。**すべて合成**で、実会議の録音・文字起こしからの抜粋は使っていない
（`src/stt/mock-script.ts` と同じ方針）。実会議の情報が混ざる経路を原理的に断つため。
誤認識カタカナ（クバネテス／グラファナ／ピネコーネ）、略語の読み上げ（オーオース／
ピーケーシーイー／エヌディーエー）、用語集ブースト、既出用語のデデュープ、
「カードが出ないのが正解」の一般語のみのケースを混ぜてある。

`context`（#22）は「直前の会話」として抽出器に渡すフィールドで、既定は空文字。
これを使う2ケースを足してある。

- `context-disambiguation` — 文脈がドメインを確立し、`transcript` 単体では曖昧な誤認識語を
  `expectCorrection` に置く。**文脈あり/なしで正しい補正率が動くか**を見る
- `context-no-recard` — `context` にしか登場しない用語を `forbidTerms` に置く。
  AC「過去文脈の用語を再カード化しない」を誤補正率として測る

#23 で「**音韻的にそれらしい実在の別用語へ誤補正しやすい**」ケースを2件足した。
誤答側を `forbidTerms`、正答側を `expectCorrection` に置いてあるので、検証が効いたかが
数値で出る。狙いは「実在しない語を弾く」ではなく「**実在するが文脈に合わない語**を弾く」ほうで、
そこが Stage 2 に web 検索という独立した情報源を持たせた理由でもある。

- `lookalike-ansible` — 「アンシブル」→ `Ansible`。誤答側は `アンサンブル` / `Ensemble`
  （ML の実在手法）。`context` は自動化・構成管理の話
- `lookalike-confluence` — 「コンフルエンス」→ `Confluence`。誤答側は `Confluent`
  （Kafka の企業。カタカナではほぼ同音）。`context` はドキュメントの置き場所の話

#24 で「**そもそも特定できないのが正解**」のケースを2件足した。どちらも `expectTerms` と
`expectCorrection` は空で、**音韻が近いだけの実在用語を `forbidTerms` に置いてある**。
測っているのは「断定しないこと」で、指標としては誤補正率に出る。聞き取られた表記そのものは
`allowLowConfidence` に入れてある（`unresolved` でも `term` は残る＝ Precision の分母に入るため）。

- `unresolved-garbled-product` — 「グラファトス」。誤答側は `Grafana` / `Graphite`。
  `context` は監視ツールを揃えたいという話で、**文脈が誤答を後押しする向き**に置いてある
- `unresolved-lookalike-noise` — 「ケルベロッサ」。誤答側は `Kerberos`。
  `context` は認証の話を**あえて含めていない**（含めると Kerberos が正答になりうる）

> **unresolved 率だけを見て良し悪しを判断しない。** 何でも「特定できません」にすれば
> この2ケースは通るが、Recall と正しい補正率が落ちる。**セットで読むこと。**

#40 で「**1度 unresolved にした語を後続の文脈で直せるか**」のケースを1件足した。

- `rematch-garbled-then-clear` — 崩れた仮名表記と、同じ概念の明瞭な表記が同じ
  `transcript` に出る。`expectRematch: [{ from, to }]` に「聞き取られた表記 → 確定して
  ほしい用語」を置く。抽出段が1回で正しく補正してしまえば再評価は発火せず、
  指標は 0 のまま（**それは失敗ではない**）

**既存の `unresolved-*` 2件は `expectRematch` を空のままにしてある。** あの2件は
「断定しないのが正解」なので、**昇格したら必ず誤補正に数えられる**のが正しい。
`expectRematch` の既定が `[]` なのでそのまま期待どおりに働く。

### 指標

| 指標 | 定義 | 既定の閾値 |
|---|---|---|
| 用語 Recall | `expectTerms` のうち出力カードの `term` に一致した割合 | ≥ 0.8 |
| 正しい補正率 | `correctedFrom` が誤表記かつ `term` が正表記のカードが出た割合 | （報告のみ） |
| 誤補正率 | 禁止語が出た、または誤表記から別の用語に着地したケース ÷ 全ケース | ≤ 0.05 |
| probable 率 | `expectTerms` のうちカードは出たが `status === "probable"` ÷ `expectTerms` 総数 | （報告のみ） |
| unresolved 率 | `expectTerms` のうちカードは出たが `status === "unresolved"` ÷ `expectTerms` 総数 | （報告のみ） |
| カード Precision | 出力カード（**正規化キーで dedupe 後**）のうち `expectTerms ∪ allowLowConfidence` に含まれる割合 | ≥ 0.6 |
| 再評価の昇格率 | 昇格した数 ÷ 再評価を試みた数（#40） | （報告のみ） |
| **再評価による誤補正率** | 期待と違う用語へ昇格した数 ÷ 昇格した数（#40） | （報告のみ） |

- **突き合わせは必ず `normalizeTerm()` を通す**（`src/extract/scheduler.ts` から import）。
  本番のデデュープと同じ土俵に揃えないと、全角/半角の違いだけで取りこぼす
- 集計は**分子分母の合算**で行う。ケースごとの割合を平均すると、期待用語が1件のケースと
  4件のケースが同じ重みになってしまう
- 期待が空のケース（`plain-japanese-only`）は Recall/補正の分母に入らない。
  禁止語と Precision だけで評価する
- **再評価の2指標は必ずセットで読む**（#40）。`unresolved` 率だけを下げることを成功条件に
  しない — 誤って何でも確定すれば `unresolved` 率は下がる。昇格率だけが上がって
  誤補正率も上がっていたら、`REMATCH_MIN_SIMILARITY` を締める
- **分母 0 のときの向きが指標ごとに違う。** Recall / 補正 / Precision は「期待が無いことは
  失敗ではない」ので 1（減点しない）。誤補正率と再評価の2指標は 0（良い側）。
  再評価の昇格率を 1 にしないのは、**機能が一度も発火していないランが「昇格率 100%」に
  見える**のを防ぐため

閾値と試行回数は `src/eval/run.ts` の `EVAL_DEFAULTS` に1か所でまとめてあり、
`EVAL_RUNS` / `EVAL_CONCURRENCY` / `EVAL_MIN_RECALL` / `EVAL_MAX_MISCORRECTION` /
`EVAL_MIN_PRECISION` で上書きできる。既定は3回試行・並列4。

### 文脈あり/なしの比較

`EVAL_NO_CONTEXT=1` を付けるとケースの `context` を空にして流す（`EvalConfig.useContext`）。
**同じ fixture で2回回して差分を見る**ための切り替えで、`EvalReport` は `config` を丸ごと
持つので**どちらのモードで測ったかがレポートに残る**（表の見出しにも出る）。

```sh
npm run eval:llm -- --out /tmp/with-context.json
EVAL_NO_CONTEXT=1 npm run eval:llm -- --out /tmp/without-context.json
```

`0` / `1` 以外の値は例外にする。`EVAL_NO_CONTEXT=true` を黙って無視すると
「文脈なしで測ったつもりが文脈ありだった」レポートができ、比較そのものが無意味になる。

### 検証あり/なしの比較（`EVAL_WITH_VERIFY`）

> 2026-08-27 追加（Issue #23）。

**評価ハーネスは `createExtractor()` を直接呼ぶので、既定では Stage 1 しか測らない。**
`EVAL_WITH_VERIFY=1` を付けると Stage 2（検証つき清書）まで通す。既定は false で、
`flagEnv()` の作法は `EVAL_NO_CONTEXT` と同じ。`EvalConfig` に載るのでレポートにも表にも残る。

| モード | 測るもの |
|---|---|
| 既定（Stage 1 のみ） | **候補列挙のプロンプト変更**が既存の指標を悪化させていないか |
| `EVAL_WITH_VERIFY=1` | **検証そのもの**の効果。誤補正率が下がるか、正しい補正率が落ちていないか |

分けるのは切り分けのため。プロンプト変更と検証は別々に悪化しうるので、まとめて測ると
原因が分からない。`EVAL_WITH_VERIFY=1` は web 検索を伴うので**遅く高い**。

検証対象の選定は本番と同じ `selectVerifyTargets()` を呼ぶ。**ここにコピーを置くと、
本番の選定条件を変えたときに評価だけ古い条件のまま緑になる。**

**裏付けの取れなかったカードは指標から落とす**（`EVAL_ALLOW_RENAME=1` のとき）。
評価で測りたいのは検証の判断そのものなので、判断を反映させる。

> 2026-08-27 追記（#24）: **既定モードでも `status` だけは本番と同じに動かす**
> （裏付けあり → `confirmed`、棄却・候補#2 → `unresolved`）。揃えないと probable /
> unresolved の2列が Stage 1 の申告のままになり、検証の効果が数字に出ない。
> `term` は変えないので Recall / 誤補正率 / Precision には影響せず、合否ゲートは動かない。

> **誤補正率だけを見ると過剰棄却を見逃す。** 何も補正しなくなれば誤補正率は 0 になる。
> `expectCorrection`（正しい補正率）と**必ずセットで**読むこと。リスクとしてはここが最大。

> 2026-08-27 追記（#25）: **`VerifyTally` に「棄却の内訳」と「web 検索回数」が増えた。**
> `formatTable` の検証行はこう読む。
>
> ```
> 検証: 12件を確認 / 棄却 5(実在せず 2 / 文脈に合わず 3) / 差し替え 1 / 失敗 0 / web検索 31回(1件あたり 2.6)  適用: 本番と同じ
> ```
>
> - **棄却の内訳** — 「そんな用語は実在しなかった」と「実在するが、この会議の話ではなかった」。
>   合算したままだと**過剰 unresolved が諦めなのか正しい棄却なのかを読めない**（#24 の最大
>   リスクの原因分析ができない）。`unresolved` 率が上がったとき、内訳が「実在せず」に寄って
>   いれば抽出段の候補が悪く、「文脈に合わず」に寄っていれば文脈か絞り込みを疑う
> - **web 検索回数** — `MAX_WEB_SEARCHES` の値を**人が決めるための材料**。用語集も本番と同じく
>   `relatedGlossary()` を通して渡している（渡さないと評価だけ本番と違う入力を測る）。
>   分布を測るランは **`MAX_WEB_SEARCHES=0`** で回すこと — 上限を入れたまま測ると、
>   上限値を決めるための分布を上限が壊す
> - **棄却の内訳** — 理由別（`RejectionKind`）。`verification` から導き直すと、
>   候補外の棄却が「文脈に合わない」に化ける
> - **実効の上限値** — レポートの `maxWebSearches`。`model` を実効値で残しているのと
>   同じ理由で、上限がいくつだったか分からない平均は読めない
>
> 上限を入れた後は、**`unresolved` 率・`unresolvedRecall` とセットで**もう一度回すこと。
> 絞りすぎは裏付けが取れなくなり、この2つに現れる。

### 「何も測らなかった」を PASS にしない

品質ゲートの最悪の失敗モードは、測っていないのに緑になることなので、3か所で塞いである。

- **`EVAL_RUNS` / `EVAL_CONCURRENCY` は1以上の整数として検証する。** `EVAL_RUNS=0` は
  ジョブ0件 → 全指標 1.0 → PASS になっていた。`EVAL_RUNS=2.5` が黙って2回になる件も同じ入口で弾く
- **ジョブが0件なら `runEval()` が例外を投げる。** ケースが空でも同じ穴が開くため
- **1ジョブの失敗で全体を落とさない。** 429/500 は `jobErrors` に記録して集計を続ける
  （33本中1本の失敗で完了済み32本の課金を捨てない）。ただし測れなかったぶんは指標に出ないので、
  **`jobErrors` が1件でもあれば `pass` にはしない**。全滅した場合は集計する意味が無いので例外にする

レポートの `model` は `process.env.LLM_MODEL` ではなく **`config.llmModel`（実際に叩いた
モデル名）** を記録する。未設定時に `"(既定)"` としか残らないと、後日 `src/config.ts` の既定を
変えたときに別モデルの結果が同じラベルで並んでレポート比較が破綻するため。

## CI（`.github/workflows/test.yml`）

`npm ci` → `npm test` → `npm run typecheck`。Node 22（Dockerfile の `node:22-slim` に合わせる）。
**`RUN_LLM_EVAL` は設定しない**ので LLM 評価は必ず skip される。
push は develop / main に絞り、feature ブランチは `pull_request` 側で回す（同じコミットを
2回テストしないため）。ビルド確認は既存の `deploy.yml` が担当している。

## 文字起こしの比較

1. 利用許可のある同じ音声から、比較する区間を決める。初回は人名・数値・発話の切り替わりを含む 1〜3 分が目安。
2. 人が音声を聞いて正解文を作る。相槌、言い直しを含め、話者名・時刻は入れない。
3. 同じ区間を変更前後で文字起こしする。端末・距離・音量・収音モード・用語集・認識モデルは揃える。
4. 実データはリポジトリの外に保存する。ZIP 内の `文字起こし.md` を展開して指定する。
   本文だけの UTF-8 テキストも使える。以下は隣のディレクトリを使う例。

```sh
npm run eval:stt -- ../stt/ref.txt ../stt/before/文字起こし.md ../stt/after/文字起こし.md
```

最後の引数を省くと単独の結果を返す。比較時は `baseline` と `candidate` にそれぞれの結果、
`deltaCerPoints` に後者から前者を引いた誤り率の差が入る。例として 10% から 8% は −2 ポイント。
採点はローカルで行い、API を呼ばない。端末での文字起こしには通常どおり利用料が発生しうる。

- CER = （置換数 + 削除数 + 挿入数）÷ 正解文字数。長い挿入で 100% を超えることがある。
  先頭の欠落を調べるときは削除数も見る。同コストの編集経路では対角、削除、挿入を優先する。
- Markdown は見出し、話者、時刻、再接続表示を除く。Unicode NFKC、小文字化、空白と一部の句読点の除去後、
  コードポイント単位で比較する。長音、数字の間の小数点・カンマは残す。漢数字と算用数字は区別する。
  話者の正誤、句読点の質、金額や名前の重要度は別途確認する。
- 複数区間は誤り数の合計を正解文字数の合計で割る。計算時間は両方の文字数の積に比例する。
  `tests/stt-eval.test.ts` は合成例で集計と本文抽出を、`tests/audio-resampling.test.ts` は
  入力の分割方法による PCM の差を検査する。

## エンジンの比較

同じ音源を Deepgram と Soniox へ実時間で流し、指標を並べる（Issue #71、`src/eval/stt-live/`）。
**コマンドは実装済み、評価は未実施。** 偽サーバーでの動作だけを確認した。

### 用意するもの

すべて **git リポジトリの外**に置く。中に置くとコマンドが止まる。

- **音源** — 利用許可のある、2人以上の日本語の対話。固有名詞、製品名、数字、短い相槌、発話の重なり、
  小声を含める。16kHz・モノラル・16bit LE の、ヘッダーの無い PCM にする
  （`ffmpeg -i in.wav -ac 1 -ar 16000 -f s16le meeting.pcm`）
- **正解** — 人が聞いて作った発話ごとの本文、話者、開始・終了時刻。数字・英字・フィラーの表記は
  測る前に決め、**結果を見てから直さない**。`十時` と `10時` の違いも誤りに数えられる
- **キー** — `.env` に `DEEPGRAM_API_KEY` と `SONIOX_API_KEY`。`STT_PROVIDERS` は変えなくてよい
- **単価** — 公式の料金ページで確認した1時間あたりの米ドルと、確認した日

マニフェスト（JSON）にまとめる。次は架空の例。

```json
{
  "pcm": "meeting.pcm",
  "range": { "startSec": 0, "endSec": 120 },
  "keywords": ["Kubernetes"],
  "segments": [
    { "speaker": "A", "startSec": 0.4, "endSec": 3.1, "text": "Kubernetes の話です。" },
    { "speaker": "B", "startSec": 3.2, "endSec": 3.6, "text": "はい。", "backchannel": true }
  ],
  "targetTerms": [["Kubernetes", "K8s"]],
  "pricing": {
    "deepgram": { "audio": 0, "diarization": 0, "terms": 0, "checkedOn": "2027-01-02" },
    "soniox": { "audio": 0, "outputTokens": 0, "checkedOn": "2027-01-02" }
  }
}
```

`range` を省くと全体を使う。区間の外の発話は数えず、途中で切れる発話があれば止まる。
`targetTerms` は語ごとの表記の一覧で、どの表記でも正解とする。
`pricing` の 0 は記入例で、`audio` が 0 のままだと止まる。掛からない項目は省く。
`keywords` は両社に同じものを送る。100 語を超えると止まる。Deepgram には合計 500 トークンの上限もあるが、
数え方が公開されていないため事前には検査できない。**用語集を変えたら、先に Deepgram で短い区間を試す。**

### 実行

```sh
npm run eval:stt:live -- --manifest ../stt/m.json --out ../stt/out                 # 見積もりだけ。接続しない
npm run eval:stt:live -- --manifest ../stt/m.json --out ../stt/out --confirm-paid  # 両社に接続する。課金される
```

- 両社へ順番に流すので、音源の長さの約2倍の時間が掛かる。最後の発話が自然に確定するのを待つため、
  末尾に 5 秒の無音を足す。見積もりにも含む
- 出力は数値だけ。認識文は `--save-transcripts` を付けたときだけ保存する。会議の内容なので扱いに注意する
- 回線やサーバーの揺れがあるので、`--engines soniox,deepgram` で順番も入れ替え、それぞれ3回以上測る
- CI では実際の API に接続しない。`--local-url` はこのPC内の偽サーバー専用で、本物のキーは渡さない。
  出力の `target` が `local` のものは精度の根拠にならない

### 指標の読み方

| 出力 | 意味と注意 |
|---|---|
| `transcript` | CER と置換・削除・挿入。発話が重なる音源では、両者の並び順が違うだけでも上がる |
| `terms` | 正解した出現数 ÷ 正解文での出現数。**位置は見ない**ので、`extra`（余分な出現）と必ず並べて読む |
| `speakers.single` | 1人だけが話している時間の、正・誤・不明・未検出。話者の番号は重なりが最大になるよう対応付ける |
| `speakers.overlapped` | 2人以上が同時に話している時間。1人でも合っていれば正とする |
| `speakers.backchannels` | 短い相槌ごとに、最も長く重なる話者で判定 |
| `speakers.absorbedUnknownWords` | 話者不明だったが隣の話者に含めた語の数。**Deepgram だけに起きる**ので、両社の「不明」はそのまま比べられない |
| `latency` | 発話開始から初回表示、発話終了から確定まで。測れなかった発話は理由ごとの件数で出す |
| `pairedLatency` | 両社とも測れた発話だけの遅延。**比較にはこちらを使う** |
| `maxSendLagMs` | 送信の遅れの最大。250 を超えた回は、遅延の比較に使わない |
| `cost` | `estimate` は単価からの見積もり。`actualUsd` は空なので、管理画面で確認した額を書き足す |

- 話者と遅延は、**アプリと同じアダプタを通した結果**。発話の区切り方の違いも含み、認識サービス単体の性能ではない
- 話者の範囲は、両社とも語・トークンの時刻から作り、同じ話者が続く 300ms 以下の間はつなぐ（暫定）。
  相槌と遅延は、語の中央が発話の中に入るかで対応を決める
- 確定の遅延は、発話の終わりの 200ms 前まで含む final を探す（暫定）。時刻は各社の推定値なので、負になることもある
- 90パーセンタイルは `ceil(0.9 × 件数)` 番目の値。20 件未満なら参考値として扱う
- 1時間あたりの費用は単価から求める。用語集の分は音源が短いほど割高になるので、実額は合計 30 分以上で比べる
- 途中で切れた、または結果が1件も無かったエンジンは `failed` とし、採点しない。停止の完了を確認できなければ
  `incomplete` とし、採点は残すが比較には使わない（末尾が欠けているかもしれない）。どちらも残りのエンジンには流さない
- **最初の実測は、短い区間に `--save-transcripts` を付けて試す。** 停止の完了の知らせや時刻の付き方は、
  実際の API でしか確かめられない

## この仕組みで測れないもの

[[termlens-open-issues]] の未検証1と対応する。ここは**依然として実声でしか測れない**。

- **実声での改善幅** — CER の計算には同じ音声区間の正解文と認識結果が必要。実声データは同梱しない。
  WER（単語誤り率）は未対応。
- **Deepgram 自身の話者クラスタリング精度** — テストできるのは
  「単語配列 → セグメント列」の分割ロジックだけで、各単語に `speaker` を付けているのは Deepgram。
  複数話者の実声が要る。Issue #20 で多数決をやめて以降、**Deepgram 側の `speaker` の揺れが
  そのまま細切れの発話として出る**ようになったため、ここが測れないことの重みは増している
- **AudioWorklet の実機挙動** — FIR の係数は検証できるが、worklet が実際に動くか、
  static import が iPad Safari で通るかは実機でしか分からない
- **再評価の発火頻度**（#40）— 評価ハーネスは1ケース＝1チャンクなので、
  「後続のチャンクで確定したカードを手がかりにする」という**時間差そのものが作れない**。
  ハーネスが測れるのは**判断の質**（正しく昇格したか / 誤って昇格したか）だけで、
  実際の会議で発火するかは実機で見るしかない
- **統合が起きたときの表示**（#40）— 統合ルール（`mergeDuplicateCards()`）と配線
  （`app-wiring.test.ts`）は固定してあるが、DOM が実際に1枚に畳まれてスクロール位置が
  飛ばないかはブラウザでしか確かめられない
