import assert from "node:assert/strict";
import test from "node:test";
import { TARGET_SAMPLE_RATE } from "../public/lowpass.js";

// Worklet の登録・送信だけを代替し、FIR と変換処理は実装そのものを通す。
class WorkletStub {
  chunks: number[] = [];
  port = {
    postMessage: (msg: { type: string; buf?: ArrayBuffer }) => {
      if (msg.type === "audio" && msg.buf) this.chunks.push(...new Int16Array(msg.buf));
    },
  };
}
type Processor = new (opts: {
  processorOptions: { inputSampleRate: number; targetSampleRate: number };
}) => WorkletStub & {
  process(inputs: Float32Array[][]): boolean;
  out: Int16Array;
  outLen: number;
};

async function loadProcessor(): Promise<Processor> {
  let ctor: Processor | undefined;
  const globals = ["AudioWorkletProcessor", "registerProcessor"];
  const previous = globals.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  try {
    Object.assign(globalThis, {
      AudioWorkletProcessor: WorkletStub,
      registerProcessor(name: string, value: Processor) {
        if (name === "pcm16-downsampler") ctor = value;
      },
    });
    await import("../public/audio-processor.js");
    assert.ok(ctor);
    return ctor;
  } finally {
    globals.forEach((key, i) => {
      const descriptor = previous[i];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
}

const Downsampler = await loadProcessor();
function render(input: Float32Array, rate: number, sizes: number[]) {
  const processor = new Downsampler({
    processorOptions: { inputSampleRate: rate, targetSampleRate: TARGET_SAMPLE_RATE },
  });
  for (let start = 0, i = 0; start < input.length; i++) {
    const end = Math.min(input.length, start + sizes[i % sizes.length]);
    processor.process([[input.subarray(start, end)]]);
    start = end;
  }
  // 送信単位未満の残りも比較に含め、余分な出力を見逃さない。
  return Int16Array.from([...processor.chunks, ...processor.out.subarray(0, processor.outLen)]);
}

for (const rate of [48000, 44100, 96000]) {
  const signal = Float32Array.from({ length: rate }, (_, i) =>
    0.4 * Math.sin((2 * Math.PI * 997 * i) / rate) +
    0.2 * Math.cos((2 * Math.PI * 4313 * i) / rate));
  const reference = render(signal, rate, [rate]);
  for (const sizes of [[128], [33, 128, 7, 256, 1]]) {
    test(`${rate} Hz / ${sizes.join(",")} サンプル分割で一括変換と同じ PCM になる`, () => {
      const actual = render(signal, rate, sizes);
      assert.equal(reference.length, TARGET_SAMPLE_RATE);
      assert.equal(actual.length, reference.length);
      assert.equal(actual.findIndex((v, i) => v !== reference[i]), -1);
    });
  }
}
