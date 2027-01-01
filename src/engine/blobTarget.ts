import { StreamTarget, type StreamTargetChunk } from 'mediabunny';

/** 後から書き直される先頭部分の大きさ。目次（moov）の予約ぶんがここに収まる */
const HEAD_BYTES = 16 * 1024 * 1024;

/**
 * 書き出した動画を Blob に少しずつ貯める。
 *
 * 1 本の ArrayBuffer に貯めると、4K の書き出し（1 分で約 340MB）では途中で確保し直す
 * ぶんも含めてメモリが足りなくなる。Blob に分ければ、大きいものはブラウザが
 * ディスクへ逃がせる。MP4 は最後に先頭の目次と大きさだけを書き直すので、
 * 先頭だけを書き直せる形で持ち、残りは書いた順に Blob にする。
 */
export function createBlobTarget(type: string): { target: StreamTarget; finish: () => Blob } {
  const head = new Uint8Array(HEAD_BYTES);
  let headEnd = 0;
  const rest: Blob[] = [];
  let end = HEAD_BYTES;

  const writable = new WritableStream<StreamTargetChunk>({
    write({ data, position }) {
      const inHead = Math.max(0, Math.min(data.byteLength, HEAD_BYTES - position));
      if (inHead > 0) {
        head.set(data.subarray(0, inHead), position);
        headEnd = Math.max(headEnd, position + inHead);
      }
      if (inHead === data.byteLength) return;
      if (position + inHead !== end) throw new Error('書き出した動画の順番が想定と違います');
      rest.push(new Blob([data.subarray(inHead)]));
      end += data.byteLength - inHead;
    },
  });

  return {
    target: new StreamTarget(writable, { chunked: true, chunkSize: 8 * 1024 * 1024 }),
    finish: () => new Blob([head.subarray(0, headEnd), ...rest], { type }),
  };
}
