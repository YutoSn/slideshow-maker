import { readCaptureDate } from './captureDate';
import type { MediaItem } from './types';
import { detachVideo, trackFrames } from './videoPool';

/**
 * ファイルから、canvas に描ける素材を作る。
 * 写真は img、動画は video。動画は一覧用にサムネイルも切り出す。
 */

/** 画像・動画として読み込んだもの。撮影日時は loadMedia() で別に読んで足す */
type LoadedMedia = Omit<MediaItem, 'takenAt' | 'takenAtSource'>;

export function mediaIdFor(file: File): string {
  return `${file.name}-${file.size}-${file.lastModified}`;
}

/** 描画の代役に使う小さな画像の長辺（px）。本命の画像が間に合わないときに使う */
const LOWRES_EDGE = 480;
/** 一覧（素材プール・タイムライン）のサムネイルの長辺（px） */
const THUMB_EDGE = 200;

/**
 * 写真を長辺 edge px まで縮めた画像にする。
 * ファイルから直接 createImageBitmap すると、展開と縮小がメインスレッドの外で行われる。
 * 使えないブラウザでは、読み込み済みの img から canvas に縮めて描く。
 */
export async function shrinkPhoto(
  source: Blob,
  fallback: HTMLImageElement,
  width: number,
  height: number,
  edge: number,
): Promise<ImageBitmap | HTMLCanvasElement> {
  const scale = Math.min(1, edge / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  try {
    return await createImageBitmap(source, {
      resizeWidth: w,
      resizeHeight: h,
      resizeQuality: 'high',
    });
  } catch {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d')?.drawImage(fallback, 0, 0, w, h);
    return canvas;
  }
}

/** 小さな画像から、一覧用の JPEG を作って URL にする */
async function thumbnailFrom(image: CanvasImageSource, width: number, height: number): Promise<string> {
  const scale = Math.min(1, THUMB_EDGE / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/jpeg', 0.8),
  );
  return blob ? URL.createObjectURL(blob) : canvas.toDataURL('image/jpeg', 0.8);
}

/**
 * iPhone の写真（HEIC / HEIF）かどうか。
 * Windows では MIME が空になることがあるので、拡張子でも見る。
 */
export function isHeicFile(file: File): boolean {
  return /^image\/hei[cf](-sequence)?$/i.test(file.type) || /\.hei[cf]$/i.test(file.name);
}

/** HEIC の変換は重いので、1 枚ずつ順番に流す */
let heicQueue: Promise<unknown> = Promise.resolve();

/**
 * HEIC を JPEG に変換する。変換器（数 MB）は HEIC が来たときだけ読み込む。
 * 変換に失敗したら null。
 */
function heicToJpeg(file: File): Promise<Blob | null> {
  const run = heicQueue.then(async () => {
    try {
      const { heicTo } = await import('heic-to');
      return await heicTo({ blob: file, type: 'image/jpeg', quality: 0.92 });
    } catch {
      return null;
    }
  });
  heicQueue = run;
  return run;
}

/** URL の画像を img に読み込む。表示できない形式なら null。 */
function decodeImage(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => resolve(null);
    image.src = url;
  });
}

/**
 * 写真を読み込む。
 *
 * スマホの写真（1200 万画素など）をそのまま一覧に並べたりプレビューに描いたりすると、
 * 展開に時間がかかり、切り替わりのたびに画面が止まる。
 * 読み込み時に小さな画像とサムネイルを作っておき、元の画像は書き出しにだけ使う。
 *
 * HEIC は Safari ならそのまま表示できるので、まずはそのまま試し、
 * 表示できなければ JPEG に変換してから読み込む。
 */
async function loadPhoto(file: File, url: string): Promise<LoadedMedia | null> {
  let source: Blob = file;
  let image = await decodeImage(url);
  if (!image && isHeicFile(file)) {
    URL.revokeObjectURL(url);
    const jpeg = await heicToJpeg(file);
    if (!jpeg) return null;
    source = jpeg;
    url = URL.createObjectURL(jpeg);
    image = await decodeImage(url);
  }
  // ブラウザが表示できず、変換もできない形式は静かに読み飛ばす
  if (!image) {
    URL.revokeObjectURL(url);
    return null;
  }

  const width = image.naturalWidth;
  const height = image.naturalHeight;
  const lowres = await shrinkPhoto(source, image, width, height, LOWRES_EDGE);
  const thumbnail = await thumbnailFrom(lowres, width, height).catch(() => url);
  return {
    id: mediaIdFor(file),
    name: file.name,
    url,
    kind: 'photo',
    element: image,
    width,
    height,
    duration: 0,
    thumbnail,
    lowres,
  };
}

/** いま映っているコマを、長辺 edge px までの小さな画像にする。 */
function grabFrame(source: HTMLVideoElement | HTMLCanvasElement, width: number, height: number, edge: number) {
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, edge / Math.max(1, width, height));
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  canvas.getContext('2d')?.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/**
 * 同時に開く動画の本数。
 * 全部を一度に開くとデコーダを取り合って 1 本も終わらず、時間切れで
 * 正常な動画まで「読めない」ことになっていた。
 */
const VIDEO_SLOTS = 2;
/** 1 本にかける時間の上限（ミリ秒）。順番待ちの時間は含めない */
const VIDEO_TIMEOUT_MS = 30_000;

let busySlots = 0;
const waiting: (() => void)[] = [];

/** 空きが出るまで待ってから実行する。 */
async function withVideoSlot<T>(work: () => Promise<T>): Promise<T> {
  if (busySlots >= VIDEO_SLOTS) await new Promise<void>((resolve) => waiting.push(resolve));
  else busySlots++;
  try {
    return await work();
  } finally {
    // 待っているものがあれば、空けずにそのまま譲る
    const next = waiting.shift();
    if (next) next();
    else busySlots--;
  }
}

function createVideo(): HTMLVideoElement {
  const video = document.createElement('video');
  trackFrames(video);
  video.muted = true; // 音は曲を使うので鳴らさない
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';
  return video;
}

/** 動画を開かずに素材を作り直すための情報。プロジェクトと一緒に保存する */
export type VideoMeta = Pick<
  MediaItem,
  'width' | 'height' | 'duration' | 'thumbnail' | 'takenAt' | 'takenAtSource' | 'lowresBlob'
>;

export function videoMeta(item: MediaItem): VideoMeta | undefined {
  if (item.kind !== 'video') return undefined;
  const { width, height, duration, thumbnail, takenAt, takenAtSource, lowresBlob } = item;
  return { width, height, duration, thumbnail, takenAt, takenAtSource, lowresBlob };
}

/** 保存しておいた情報から、動画の素材を作り直す。動画そのものは開かないので、本数が多くてもすぐ終わる。 */
export async function restoreVideo(file: File, meta: VideoMeta): Promise<MediaItem> {
  const lowres = meta.lowresBlob
    ? await createImageBitmap(meta.lowresBlob).catch(() => undefined)
    : undefined;
  return {
    ...meta,
    id: mediaIdFor(file),
    name: file.name,
    url: URL.createObjectURL(file),
    kind: 'video',
    element: createVideo(),
    lowres,
  };
}

function loadVideo(file: File, url: string): Promise<LoadedMedia | null> {
  return new Promise((resolve) => {
    const video = createVideo();

    let settled = false;
    const done = (item: LoadedMedia | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.onloadeddata = null;
      video.onseeked = null;
      video.onerror = null;
      // 使うときにつなぎ直すので、読み込みが済んだらデコーダを手放す
      detachVideo(video);
      if (!item) URL.revokeObjectURL(url);
      resolve(item);
    };
    // 壊れたファイルで固まらないよう、頭打ちを設ける
    const timer = setTimeout(() => done(null), VIDEO_TIMEOUT_MS);

    video.onloadeddata = () => {
      const finish = async () => {
        const { videoWidth, videoHeight } = video;
        const lowres = grabFrame(video, videoWidth, videoHeight, LOWRES_EDGE);
        const lowresBlob = await new Promise<Blob | null>((ready) =>
          lowres.toBlob(ready, 'image/jpeg', 0.8),
        );
        done({
          id: mediaIdFor(file),
          name: file.name,
          url,
          kind: 'video',
          element: video,
          width: videoWidth,
          height: videoHeight,
          duration: Number.isFinite(video.duration) ? video.duration : 0,
          thumbnail: grabFrame(lowres, videoWidth, videoHeight, THUMB_EDGE).toDataURL('image/jpeg', 0.7),
          lowres,
          lowresBlob: lowresBlob ?? undefined,
        });
      };

      // 先頭は真っ黒なことが多いので、少し進めた位置のコマを使う
      const at = Math.min(0.4, (video.duration || 1) * 0.1);
      if (video.currentTime < at - 0.01) {
        video.onseeked = () => void finish();
        video.currentTime = at;
      } else {
        void finish();
      }
    };

    video.onerror = () => done(null);
    video.src = url;
  });
}

/** 読み込みの進み具合。すべて終わると 0 / 0 に戻る */
export interface LoadProgress {
  done: number;
  total: number;
}

let progress: LoadProgress = { done: 0, total: 0 };
const progressListeners = new Set<() => void>();

function setProgress(done: number, total: number): void {
  progress = done >= total ? { done: 0, total: 0 } : { done, total };
  for (const listener of progressListeners) listener();
}

export function loadProgress(): LoadProgress {
  return progress;
}

export function onLoadProgress(listener: () => void): () => void {
  progressListeners.add(listener);
  return () => progressListeners.delete(listener);
}

/** 画像でも動画でも受け取れる読み込み口。読めなかったもの・対応していないものは null。 */
export async function loadMedia(file: File): Promise<MediaItem | null> {
  setProgress(progress.done, progress.total + 1);
  try {
    return await readMedia(file);
  } catch {
    // 1 つの失敗で、一緒に入れたほかの素材まで失わないようにする
    return null;
  } finally {
    setProgress(progress.done + 1, progress.total);
  }
}

async function readMedia(file: File): Promise<MediaItem | null> {
  const kind = file.type.startsWith('video/')
    ? 'video'
    : file.type.startsWith('image/') || isHeicFile(file)
      ? 'photo'
      : null;
  if (!kind) return null;

  const url = URL.createObjectURL(file);
  // 撮影日時は元のファイルから読む（HEIC を JPEG に変換すると EXIF が残らないため）
  const [item, taken] = await Promise.all([
    kind === 'video' ? withVideoSlot(() => loadVideo(file, url)) : loadPhoto(file, url),
    readCaptureDate(file, kind),
  ]);
  return item ? { ...item, takenAt: taken.time, takenAtSource: taken.source } : null;
}

export function isMediaFile(file: File): boolean {
  return file.type.startsWith('image/') || file.type.startsWith('video/') || isHeicFile(file);
}
