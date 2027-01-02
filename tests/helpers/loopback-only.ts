// このPCの外への接続を遮断する。`--import` で読み込む。
//
// 評価コマンド（src/eval/stt-live/）は有料の API に繋ぐためのものなので、コマンド自身の
// 安全策が壊れていても、テストから外へ出られないようにしておく（#71）。
import net from "node:net";

/** 遮断したときの終了コード。通常の失敗（1）と区別する */
const BLOCKED_EXIT_CODE = 97;

const connect = net.Socket.prototype.connect as (...args: unknown[]) => net.Socket;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  // `net.connect()` は正規化した [options, callback] を配列で渡してくる
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options =
    typeof first === "object" && first !== null
      ? (first as { host?: string; path?: string })
      : { host: typeof args[1] === "string" ? args[1] : undefined };
  const host = options.host ?? "127.0.0.1";
  if (options.path === undefined && !["127.0.0.1", "::1", "[::1]", "localhost"].includes(host)) {
    console.error(`BLOCKED: ${host}`);
    process.exit(BLOCKED_EXIT_CODE);
  }
  return connect.apply(this, args);
} as typeof net.Socket.prototype.connect;
