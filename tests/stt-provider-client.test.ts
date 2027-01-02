import assert from "node:assert/strict";
import test from "node:test";
import {
  isSelectedEngine,
  normalizeSttEngine,
  resolveSttProvider,
  sttProviderHint,
  sttProviderOptions,
} from "../public/stt-provider.js";
import { STT_PROVIDER_LABELS } from "../src/stt/providers.js";

/** 音声認識エンジンの選択（クライアント側の純関数、#71）。 */

const INFO = {
  sttProvider: "deepgram",
  sttProviders: [
    { id: "deepgram", label: "Deepgram", model: "nova-3" },
    { id: "soniox", label: "Soniox", model: "stt-rt-v6" },
  ],
};

test("保存された選択は、サーバーの選択肢にあるときだけ使う", () => {
  assert.equal(resolveSttProvider("soniox", INFO)?.id, "soniox");
  for (const saved of [null, "", "mock", "toString", "unknown"]) {
    assert.equal(resolveSttProvider(saved, INFO)?.id, "deepgram", String(saved));
  }
});

test("サーバー情報が無い・読めないときは選択肢なし（開始させない）", () => {
  for (const info of [null, undefined, {}, { sttProviders: "x" }, { sttProviders: [null, {}] }]) {
    assert.deepEqual(sttProviderOptions(info), []);
    assert.equal(resolveSttProvider("deepgram", info), null);
  }
});

test("説明文は送信先の会社名を示し、mock では送信しないと分かる", () => {
  assert.equal(
    sttProviderHint(resolveSttProvider("soniox", INFO)),
    "会議の音声と用語集を Soniox に送信します。",
  );
  assert.doesNotMatch(sttProviderHint({ id: "mock", label: "モック", model: "mock" }), /送信/);
  assert.equal(sttProviderHint(null), "");
});

test("復元したエンジン情報は既知の id だけを通し、表示名は保存値を信じない", () => {
  assert.deepEqual(normalizeSttEngine({ id: "deepgram", label: "偽", model: "nova-3" }), {
    id: "deepgram",
    label: "Deepgram",
    model: "nova-3",
  });
  for (const bad of [undefined, null, "deepgram", {}, { id: "constructor" }, { id: 1 }]) {
    assert.equal(normalizeSttEngine(bad), null);
  }
  for (const model of [undefined, 3, "", "a\n## b", "a|b", "x".repeat(101)]) {
    assert.equal(normalizeSttEngine({ id: "soniox", model })?.model, null);
  }
});

test("サーバーが別のエンジンで始めた・分からないときは、選んだものと認めない", () => {
  const ready = (stt: unknown) => normalizeSttEngine(stt);
  assert.equal(isSelectedEngine(ready({ id: "soniox", model: "stt-rt-v6" }), "soniox"), true);
  // モデル名が読めなくても、送信先の会社は合っている
  assert.equal(isSelectedEngine(ready({ id: "soniox" }), "soniox"), true);
  // undefined は ready.stt を返さない古いサーバー。選択を無視して既定で始めている
  for (const stt of [{ id: "deepgram", model: "nova-3" }, undefined, null, {}, { id: "x" }]) {
    assert.equal(isSelectedEngine(ready(stt), "soniox"), false, JSON.stringify(stt));
  }
});

test("表示名はサーバーとクライアントで一致する", () => {
  for (const [id, label] of Object.entries(STT_PROVIDER_LABELS)) {
    assert.equal(normalizeSttEngine({ id })?.label, label);
  }
});
