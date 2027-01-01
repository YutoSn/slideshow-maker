import {
  AudioBufferSource,
  BufferTarget,
  CanvasSource,
  Mp4OutputFormat,
  Output,
  Quality,
  WebMOutputFormat,
  canEncodeAudio,
  canEncodeVideo,
  type AudioCodec,
  type VideoCodec,
} from 'mediabunny';
import { decodeAudioFile } from './audio';
import { createBlobTarget } from './blobTarget';
import {
  ExportAborted,
  PROGRESS_INTERVAL_MS,
  prepareMedia,
  type ExportContainer,
  type ExportOptions,
} from './exportShared';
import { renderFrame, type RenderContext } from './renderer';
import { isVideo } from './types';
import { trimVideos, waitForFrame } from './videoPool';
import { clipTimeFor, pauseAllVideos, segmentsOnScreen } from './videoSync';

/**
 * WebCodecs による書き出し。mediabunny ごと重いので、書き出すときにだけ読み込む
 * （exporter.ts から動的に import される）。
 */

/** 書き出しに使う入れ物とコーデックの組み合わせ */
export interface OfflineCodecs {
  container: ExportContainer;
  video: VideoCodec;
  audio: AudioCodec;
}

/**
 * MP4（H.264 + AAC）を優先する。iPhone の写真アプリや LINE・SNS へそのまま渡せるため。
 * H.264 を符号化できないブラウザでは、従来の WebM（VP9 / VP8 + Opus）にする。
 */
const CANDIDATES: OfflineCodecs[] = [
  { container: 'mp4', video: 'avc', audio: 'aac' },
  { container: 'webm', video: 'vp9', audio: 'opus' },
  { container: 'webm', video: 'vp8', audio: 'opus' },
];

/** WebAssembly 版の AAC 符号化器を登録したか（何度も書き出すときに重ねて登録しない） */
let aacEncoderRegistered = false;

async function canEncodeAudioCodec(codec: AudioCodec, options: ExportOptions): Promise<boolean> {
  const config = {
    numberOfChannels: 2,
    sampleRate: AUDIO_SAMPLE_RATE,
    quality: new Quality({ bitrate: options.audioBitsPerSecond }),
  };
  if (await canEncodeAudio(codec, config)) return true;
  if (codec !== 'aac' || aacEncoderRegistered) return false;
  // AAC を符号化できないブラウザ（Firefox や Linux 版 Chromium など）では、
  // WebAssembly 版の AAC 符号化器を足す。約 1MB あるので、要るときにだけ読み込む
  try {
    const { registerAacEncoder } = await import('@mediabunny/aac-encoder');
    registerAacEncoder();
    aacEncoderRegistered = true;
    return await canEncodeAudio(codec, config);
  } catch {
    return false;
  }
}

/** WebCodecs で書き出せるなら、使う入れ物とコーデックを返す。 */
export async function offlineCodecs(options: ExportOptions): Promise<OfflineCodecs | null> {
  for (const candidate of CANDIDATES) {
    try {
      const videoOk = await canEncodeVideo(candidate.video, {
        width: options.width,
        height: options.height,
        frameRate: options.fps,
        quality: new Quality({ bitrate: options.videoBitsPerSecond }),
      });
      if (!videoOk) continue;
      if (await canEncodeAudioCodec(candidate.audio, options)) return candidate;
    } catch {
      // 判定できない組み合わせは飛ばす
    }
  }
  return null;
}

/** 音声は 48kHz で符号化する（Opus はこれしか受け付けず、AAC もこれで問題ない） */
const AUDIO_SAMPLE_RATE = 48_000;

/** 音源を 48kHz・ステレオにそろえる（符号化器が受け付ける形） */
async function audioForEncoding(file: File): Promise<AudioBuffer> {
  const decoded = await decodeAudioFile(file);
  const frames = Math.ceil(decoded.duration * AUDIO_SAMPLE_RATE);
  const offline = new OfflineAudioContext(2, Math.max(1, frames), AUDIO_SAMPLE_RATE);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  return offline.startRendering();
}

/** いま描かれるコマの、動画の中での時刻（秒）。分からないときは null */
function shownFrameTime(video: HTMLVideoElement): number | null {
  try {
    const frame = new VideoFrame(video);
    const time = frame.timestamp / 1_000_000;
    frame.close();
    return time;
  } catch {
    return null; // コマがまだ無い
  }
}

/** 狙った時刻と映るコマの時刻の、正常な差の上限。コマの間隔が長い動画では、待ってみて覚える */
const frameGaps = new WeakMap<HTMLVideoElement, number>();
const DEFAULT_FRAME_GAP = 1 / 30 + 0.002;
/** 覚える差の上限（15fps ぶん）。広げすぎると、古いコマを見逃す */
const MAX_FRAME_GAP = 1 / 15 + 0.002;
const STALE_FRAME_WAIT_MS = 300;
const SEEK_WAIT_MS = 2000;

/**
 * シーク後のコマが実際に出るまで待つ。
 * 端末が重いと、seeked が来ても前のコマが残っていることがあり、そのまま描くと
 * 古いコマが書き出した動画に混ざる。
 */
async function waitForSeekedFrame(
  video: HTMLVideoElement,
  time: number,
  before: number | null,
): Promise<void> {
  const start = performance.now();
  let arrived = start;
  for (;;) {
    const now = performance.now();
    // シークがまだ続いているあいだは、遅れているだけなので待つ
    if (video.seeking && now - start < SEEK_WAIT_MS) arrived = now;
    const shown = shownFrameTime(video);
    const gap = shown === null ? Infinity : Math.abs(time - shown);
    if (gap <= (frameGaps.get(video) ?? DEFAULT_FRAME_GAP)) return;
    if (!video.seeking && shown !== null && shown !== before) return;
    if (now - arrived > STALE_FRAME_WAIT_MS) {
      if (gap <= MAX_FRAME_GAP) frameGaps.set(video, gap + 0.002);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 4));
  }
}

/** 動画のシークが終わり、そのコマが出るのを待つ（終わらないときも固まらないよう上限を設ける） */
async function seekVideo(video: HTMLVideoElement, time: number): Promise<void> {
  if (Math.abs(video.currentTime - time) < 0.001 && video.readyState >= 2) return;
  const before = shownFrameTime(video);
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      video.removeEventListener('seeked', done);
      resolve();
    };
    const timer = setTimeout(done, SEEK_WAIT_MS);
    video.addEventListener('seeked', done);
    video.currentTime = time;
  });
  await waitForSeekedFrame(video, time, before);
}

/**
 * 狙う時刻を、コマの境目から少し後ろへずらす量（秒）。
 * 境目ちょうどを狙うと、時刻の丸めでひとつ前のコマが出ることがあり、30fps の動画では
 * 3 コマに 1 コマが前と同じになってカクついていた。30fps の 1 コマの 1/4 なら、
 * 丸め（スマホの動画で約 0.002 秒）より大きく、次のコマには届かない。
 */
const SEEK_MARGIN = 1 / 120;

/** この時刻に映る（トランジションで重なる前のカットも含む）動画を、正しいコマに合わせる */
async function seekVideosAt(
  job: RenderContext,
  time: number,
  transitionSeconds: number,
): Promise<void> {
  const active = new Set<HTMLVideoElement>();
  for (const segment of segmentsOnScreen(job.segments, time, transitionSeconds)) {
    const item = job.media.get(segment.mediaId);
    // 同じ動画を続けて使うときは、いまのカットに合わせる（プレビューと同じ）
    if (!item || !isVideo(item) || active.has(item.element)) continue;
    active.add(item.element);
    await waitForFrame(item, { original: true });
    if (item.element.error) continue;
    const at = clipTimeFor(segment, item, Math.max(time, segment.start)) + SEEK_MARGIN;
    await seekVideo(item.element, Math.min(at, Math.max(0, item.duration - 0.001)));
  }
  trimVideos(active);
}

/**
 * WebCodecs で書き出す。1/fps 秒ごとの時刻で 1 コマずつ描いて符号化するので、
 * 端末が重くてもコマが抜けたり時刻がずれたりしない。
 * 音声は元の音源をそのまま符号化する（録音しないので、音質も落ちない）。
 */
export async function exportOffline(
  render: RenderContext,
  audioFile: File,
  options: ExportOptions,
  codecs: OfflineCodecs,
): Promise<Blob> {
  const { width, height, fps, videoBitsPerSecond, audioBitsPerSecond, onProgress, signal } =
    options;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('2D コンテキストを取得できませんでした');

  const [{ media, release }, audioBuffer] = await Promise.all([
    prepareMedia(render.media, width, height),
    audioForEncoding(audioFile),
  ]);
  // プレビュー用の縮めた画像や軽い動画ではなく、書き出し用の画像と元の動画で描く
  const job: RenderContext = { ...render, media, imageFor: undefined, original: true };
  pauseAllVideos(job.media);

  const duration = job.analysis.duration;
  const total = Math.max(1, Math.round(duration * fps));

  const isMp4 = codecs.container === 'mp4';
  const memory = isMp4 ? null : new BufferTarget();
  const file = createBlobTarget('video/mp4');
  const output = new Output({
    // MP4 は先頭に目次（moov）の場所を空けておき、最後に書き込む。
    // スマホなどで読み込みながら再生できる
    format: isMp4 ? new Mp4OutputFormat({ fastStart: 'reserve' }) : new WebMOutputFormat(),
    target: memory ?? file.target,
  });
  const video = new CanvasSource(canvas, {
    codec: codecs.video,
    quality: new Quality({ bitrate: videoBitsPerSecond }),
    keyFrameInterval: 2,
  });
  const audio = new AudioBufferSource({
    codec: codecs.audio,
    quality: new Quality({ bitrate: audioBitsPerSecond }),
  });
  // 目次の場所を空けるための見込み。音声は 1 つ約 10ms と短めに見て、余裕を足す
  output.addVideoTrack(video, { frameRate: fps, maximumPacketCount: total + 30 });
  output.addAudioTrack(audio, { maximumPacketCount: Math.ceil(duration * 100 * 1.33) + 100 });

  const transitionSeconds = (job.settings.transitionBeats * 60) / job.analysis.bpm;

  try {
    await output.start();
    await audio.add(audioBuffer);
    audio.close();

    let lastYield = performance.now();
    let lastProgress = 0;
    for (let frame = 0; frame < total; frame++) {
      if (signal.aborted) throw new ExportAborted();
      const time = frame / fps;
      await seekVideosAt(job, time, transitionSeconds);
      renderFrame(ctx, time, job);
      await video.add(time, 1 / fps);

      // ときどき手を離して、進捗の表示や中止ボタンが動けるようにする
      const now = performance.now();
      if (now - lastProgress >= PROGRESS_INTERVAL_MS) {
        lastProgress = now;
        onProgress(frame / total);
      }
      if (now - lastYield >= 50) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        lastYield = performance.now();
      }
    }
    video.close();
    await output.finalize();
    onProgress(1);

    if (!memory) return file.finish();
    if (!memory.buffer) throw new Error('書き出した動画を取り出せませんでした');
    return new Blob([memory.buffer], { type: 'video/webm' });
  } catch (cause) {
    if (output.state !== 'finalized' && output.state !== 'canceled') await output.cancel();
    throw cause;
  } finally {
    release();
    pauseAllVideos(job.media);
  }
}
