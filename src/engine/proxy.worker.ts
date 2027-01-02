/// <reference lib="webworker" />
import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  Conversion,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
  WebMOutputFormat,
  getFirstEncodableVideoCodec,
} from 'mediabunny';

/**
 * 動画から、編集用の軽い版（長い辺 1280px まで）を作る。
 * 展開も符号化も重いので、画面の動きに響かないよう Worker で行う。
 */

export type ProxyRequest = { type: 'start'; file: File } | { type: 'hold'; hold: boolean };

export type ProxyResponse =
  | { type: 'progress'; ratio: number }
  /** blob が null なら、元の動画が十分軽いので作らなかった */
  | { type: 'done'; blob: Blob | null }
  | { type: 'failed'; message: string };

/** 長い辺（px）。プレビューは最大 1280×720 */
const LONG_EDGE = 1280;
const BITRATE = 4_000_000;
/** キーフレームの間隔（秒）。短いほど、狙った位置のコマがすぐ出る */
const KEY_FRAME_INTERVAL = 0.5;
/** 元がこれより軽ければ、作り直しても得が無い */
const LIGHT_BITRATE = 8_000_000;
/** 60fps や 120fps の動画は 30fps に落とす。書き出しは 30fps なので、見え方はそろう */
const MAX_FRAME_RATE = 30;

const scope = self as DedicatedWorkerGlobalScope;
const post = (message: ProxyResponse) => scope.postMessage(message);

let release: (() => void) | null = null;
let held: Promise<void> | null = null;

function setHold(hold: boolean): void {
  if (hold && !held) held = new Promise((resolve) => (release = resolve));
  if (!hold) {
    release?.();
    release = null;
    held = null;
  }
}

async function makeProxy(file: File): Promise<Blob | null> {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error('映像がありません');
    const [sourceWidth, sourceHeight, stats] = await Promise.all([
      track.getDisplayWidth(),
      track.getDisplayHeight(),
      track.computePacketStats(120),
    ]);
    const longEdge = Math.max(sourceWidth, sourceHeight);
    if (longEdge <= LONG_EDGE && stats.averageBitrate <= LIGHT_BITRATE) return null;

    // 符号化器は奇数の大きさを受け付けないので、偶数にそろえる
    const scale = Math.min(1, LONG_EDGE / longEdge);
    const width = Math.max(2, Math.round((sourceWidth * scale) / 2) * 2);
    const height = Math.max(2, Math.round((sourceHeight * scale) / 2) * 2);
    const codec = await getFirstEncodableVideoCodec(['avc', 'vp8', 'vp9'], { width, height });
    if (!codec) throw new Error('符号化できる形式がありません');

    const target = new BufferTarget();
    const output = new Output({
      format: codec === 'avc' ? new Mp4OutputFormat({ fastStart: 'in-memory' }) : new WebMOutputFormat(),
      target,
    });
    const conversion = await Conversion.init({
      input,
      output,
      // 元の動画と時刻をそろえる（省略すると、最初のコマの時刻が 0 に詰められる）
      trim: { start: 0 },
      tracks: 'primary',
      video: {
        width,
        height,
        fit: 'fill',
        codec,
        quality: new Quality({ bitrate: BITRATE }),
        keyFrameInterval: KEY_FRAME_INTERVAL,
        // わずかなずれ（29.97 など）では変えない
        frameRate: stats.averagePacketRate > MAX_FRAME_RATE * 1.2 ? MAX_FRAME_RATE : undefined,
        // 縦向きの印に頼らず、向きを直した画にしておく
        allowTransformationMetadata: false,
        forceTranscode: true,
        process: async (sample) => {
          // 再生中・書き出し中は、ここで待って譲る
          while (held) await held;
          return sample;
        },
      },
      // 音は曲を使うので要らない
      audio: { discard: true },
      showWarnings: false,
    });
    if (!conversion.isValid) throw new Error('このブラウザでは展開できない形式です');
    conversion.onProgress = (ratio) => post({ type: 'progress', ratio });
    await conversion.execute();
    if (!target.buffer) throw new Error('軽い版を取り出せませんでした');
    return new Blob([target.buffer], { type: codec === 'avc' ? 'video/mp4' : 'video/webm' });
  } finally {
    input.dispose();
  }
}

scope.onmessage = (event: MessageEvent<ProxyRequest>) => {
  const request = event.data;
  if (request.type === 'hold') {
    setHold(request.hold);
    return;
  }
  makeProxy(request.file).then(
    (blob) => post({ type: 'done', blob }),
    (cause) => post({ type: 'failed', message: cause instanceof Error ? cause.message : String(cause) }),
  );
};
