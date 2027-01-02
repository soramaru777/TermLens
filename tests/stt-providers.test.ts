import assert from "node:assert/strict";
import test from "node:test";
import { parseSttProviders } from "../src/stt/providers.js";

/** 選べる音声認識エンジンを環境変数から決める規則（#71）。 */

const DG = { DEEPGRAM_API_KEY: "dummy" };

test("STT_PROVIDERS が未設定・空なら、有効なのは STT_PROVIDER の1つだけ", () => {
  assert.deepEqual(parseSttProviders({}), { defaultId: "mock", enabled: ["mock"] });
  for (const STT_PROVIDERS of [undefined, "", " , "]) {
    assert.deepEqual(parseSttProviders({ STT_PROVIDER: "deepgram", STT_PROVIDERS, ...DG }), {
      defaultId: "deepgram",
      enabled: ["deepgram"],
    });
  }
});

test("一覧は空白と重複を除いて読む", () => {
  assert.deepEqual(
    parseSttProviders({ STT_PROVIDER: "deepgram", STT_PROVIDERS: " deepgram , deepgram,", ...DG }),
    { defaultId: "deepgram", enabled: ["deepgram"] },
  );
});

test("キーがあっても、明示しないエンジンは有効にしない", () => {
  assert.deepEqual(parseSttProviders({ ...DG, SONIOX_API_KEY: "dummy" }).enabled, ["mock"]);
});

test("有効にしていないエンジンのキーは要求しない", () => {
  assert.deepEqual(parseSttProviders({ STT_PROVIDER: "mock" }).enabled, ["mock"]);
  assert.deepEqual(parseSttProviders({ STT_PROVIDER: "deepgram", ...DG }).enabled, ["deepgram"]);
});

test("両方を有効にすると、書いた順に選べる", () => {
  const env = { ...DG, SONIOX_API_KEY: "dummy", STT_PROVIDERS: "deepgram,soniox" };
  assert.deepEqual(parseSttProviders({ ...env, STT_PROVIDER: "deepgram" }), {
    defaultId: "deepgram",
    enabled: ["deepgram", "soniox"],
  });
  assert.equal(parseSttProviders({ ...env, STT_PROVIDER: "soniox" }).defaultId, "soniox");
});

test("壊れた設定は、原因の変数名を示して落とす", () => {
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ STT_PROVIDER: "whisper" }, /^STT_PROVIDER must be one of .*whisper/],
    [{ STT_PROVIDER: "" }, /^STT_PROVIDER must be/],
    [{ STT_PROVIDER: "toString" }, /^STT_PROVIDER must be/],
    [{ STT_PROVIDER: "deepgram", STT_PROVIDERS: "deepgram,foo", ...DG }, /^STT_PROVIDERS must be.*foo/],
    [{ STT_PROVIDER: "deepgram" }, /DEEPGRAM_API_KEY/],
    // 一覧だけ書いて既定を書き忘れた場合（既定は mock）
    [{ STT_PROVIDERS: "deepgram", ...DG }, /STT_PROVIDER \(mock\) must be included in STT_PROVIDERS/],
    [{ STT_PROVIDER: "mock", STT_PROVIDERS: "mock,deepgram", ...DG }, /mix mock/],
    [{ STT_PROVIDER: "soniox" }, /SONIOX_API_KEY/],
    [{ STT_PROVIDER: "deepgram", STT_PROVIDERS: "deepgram,soniox", ...DG }, /SONIOX_API_KEY/],
  ];
  for (const [env, expected] of cases) {
    assert.throws(() => parseSttProviders(env), { message: expected }, JSON.stringify(env));
  }
});
