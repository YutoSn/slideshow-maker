import type { CaptureDateSource } from './captureDate';

export type MediaKind = 'photo' | 'video';

export interface MediaItem {
  id: string;
  name: string;
  url: string;
  kind: MediaKind;
  /**
   * canvas に描ける実体。写真なら img、動画なら video。
   * video の中身は、使うときにだけつなぐ（videoPool.ts）。
   * 書き出しでは、写真を縮小・デコード済みの ImageBitmap に差し替える。
   */
  element: HTMLImageElement | HTMLVideoElement | ImageBitmap;
  width: number;
  height: number;
  /** 動画の長さ（秒）。写真は 0 */
  duration: number;
  /** 一覧に出すサムネイル。動画は先頭付近のコマから作る */
  thumbnail: string;
  /** 撮影日時（ミリ秒）。撮影日時順に並べるときに使う */
  takenAt: number;
  /** metadata: 写真・動画に記録された日時 / file: 記録が無くファイルの日付で代用した */
  takenAtSource: CaptureDateSource;
  /**
   * 小さく縮めたもの。写真では、プレビュー用の画像が間に合わないときの代役と、
   * ぼかし背景に使う（元の大きな画像を描くと重いため）。
   * 動画では、コマがまだ出ていないときの代役に使う
   */
  lowres?: ImageBitmap | HTMLCanvasElement;
  /** 動画の lowres を JPEG にしたもの。保存しておき、開き直したときに読み込みを省く */
  lowresBlob?: Blob;
}

export const MIN_VIDEO_RATE = 0.25;
export const MAX_VIDEO_RATE = 4;

export function clampVideoRate(rate: number | undefined): number {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return 1;
  return Math.min(MAX_VIDEO_RATE, Math.max(MIN_VIDEO_RATE, rate));
}

export function isVideo(item: MediaItem): item is MediaItem & { element: HTMLVideoElement } {
  return item.kind === 'video';
}

/** none は重ねずに、拍の頭でぱっと切り替える */
export type TransitionKind =
  | 'none'
  | 'crossfade'
  | 'slide'
  | 'slideUp'
  | 'zoom'
  | 'whip'
  | 'dipBlack'
  | 'wipe'
  | 'circle'
  | 'spin'
  | 'blur';

/** 全体にかける色味。canvas の filter で処理するので負荷は軽い。 */
export type LookFilter = 'none' | 'mono' | 'sepia' | 'vivid' | 'warm' | 'cool';

/**
 * 写真を画面にどう収めるか。
 * cover: 画面を埋める（はみ出した部分は切れる）
 * contain: 写真全体を収める（縦横比が違うと余白ができる）
 */
export type FitMode = 'cover' | 'contain';

/**
 * 画面の向き。プレビューと書き出しの両方に効く。
 * landscape: 横長 16:9（PC・テレビ・YouTube 向け）
 * portrait: 縦長 9:16（スマホ・ショート動画・ストーリーズ向け）
 */
export type AspectRatio = 'landscape' | 'portrait';

/** 短い辺の長さから、向きに合わせた画面の大きさを求める（16:9 / 9:16）。 */
export function frameSize(aspect: AspectRatio, shortSide: number): { width: number; height: number } {
  // 符号化器（H.264 など）は奇数の大きさを受け付けないので偶数にそろえる
  const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);
  const longSide = even((shortSide * 16) / 9);
  const short = even(shortSide);
  return aspect === 'portrait'
    ? { width: short, height: longSide }
    : { width: longSide, height: short };
}

/**
 * 素材を自動でカットに当てはめるときの順番。
 * added: 入れた順 / taken: 撮影日時の古い順 / shuffle: ランダム
 */
export type MediaOrder = 'added' | 'taken' | 'shuffle';

const MEDIA_ORDERS: MediaOrder[] = ['added', 'taken', 'shuffle'];

/** contain で余白ができたときの、背景の埋め方。 */
export type BackgroundKind = 'black' | 'white' | 'blur' | 'color';

export interface Segment {
  id: string;
  mediaId: string;
  /** 開始時刻（秒）— ビート格子にスナップ済み */
  start: number;
  /** 終了時刻（秒）— ビート格子にスナップ済み */
  end: number;
  /** この区間が占める拍数 */
  beats: number;
  transition: TransitionKind;
  /** 画面への収め方 */
  fit: FitMode;
  /** 動画のとき、クリップのどこから使うか（秒） */
  videoStart: number;
  /** 動画の再生速度（1 が等速。0.25〜4） */
  videoRate: number;
  /** Ken Burns の演出をセグメントごとに固定するための種 */
  seed: number;
}

export interface ProjectSettings {
  /** 画面の向き（横長 16:9 / 縦長 9:16） */
  aspect: AspectRatio;
  /** 1 枚あたりの拍数 */
  beatsPerPhoto: number;
  /** トランジションの長さ（拍） */
  transitionBeats: number;
  /** ビートに合わせた拡大の強さ（0 で無効） */
  beatPulse: number;
  /** Ken Burns の強さ（0 で静止） */
  kenBurns: number;
  /** 拍に合わせた揺れの強さ（0 で無効） */
  shake: number;
  /** 画面の四隅を落とす強さ（0 で無効） */
  vignette: number;
  /** 全体の色味 */
  filter: LookFilter;
  transition: TransitionKind | 'mixed';
  /** 全体の既定の収め方。カットごとに上書きできる */
  fit: FitMode;
  /** contain のときの背景 */
  background: BackgroundKind;
  /** background が 'color' のときに使う色 */
  backgroundColor: string;
  /** 素材を当てはめる順番 */
  order: MediaOrder;
}

/** 演出をすべて切った状態。新しいプロジェクトの初期値にも使う */
export const NO_EFFECTS = {
  beatPulse: 0,
  kenBurns: 0,
  shake: 0,
  vignette: 0,
  filter: 'none',
  transition: 'none',
} as const satisfies Partial<ProjectSettings>;

export const DEFAULT_SETTINGS: ProjectSettings = {
  ...NO_EFFECTS,
  aspect: 'landscape',
  beatsPerPhoto: 8,
  transitionBeats: 1,
  fit: 'cover',
  background: 'blur',
  backgroundColor: '#101018',
  order: 'added',
};

/**
 * カットごとの手編集。ビート格子から組み直しても消えないよう、
 * 生成されたセグメントとは別に持つ。
 */
/**
 * 保存されたプロジェクトの設定を、いまの版で安全に使える形にする。
 *
 * 古い版で保存したものには、あとから足した項目が無い。そのまま渡すと
 * undefined が描画まで届いて落ちるので、既定値に重ねて欠けを埋め、
 * 数値は有限かどうかも確かめる。
 */
export function normalizeSettings(stored: Partial<ProjectSettings> | null | undefined): ProjectSettings {
  // 以前は「シャッフルするか」だけを shuffle で持っていた
  const { shuffle: legacyShuffle, ...rest } = (stored ?? {}) as Partial<ProjectSettings> & {
    shuffle?: boolean;
  };
  const merged = { ...DEFAULT_SETTINGS, ...rest };
  const number = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback;

  return {
    ...merged,
    aspect: merged.aspect === 'portrait' ? 'portrait' : 'landscape',
    beatsPerPhoto: number(merged.beatsPerPhoto, DEFAULT_SETTINGS.beatsPerPhoto),
    transitionBeats: number(merged.transitionBeats, DEFAULT_SETTINGS.transitionBeats),
    beatPulse: number(merged.beatPulse, DEFAULT_SETTINGS.beatPulse),
    kenBurns: number(merged.kenBurns, DEFAULT_SETTINGS.kenBurns),
    shake: number(merged.shake, DEFAULT_SETTINGS.shake),
    vignette: number(merged.vignette, DEFAULT_SETTINGS.vignette),
    filter: merged.filter ?? DEFAULT_SETTINGS.filter,
    fit: merged.fit ?? DEFAULT_SETTINGS.fit,
    background: merged.background ?? DEFAULT_SETTINGS.background,
    backgroundColor: merged.backgroundColor ?? DEFAULT_SETTINGS.backgroundColor,
    transition: merged.transition ?? DEFAULT_SETTINGS.transition,
    order: MEDIA_ORDERS.includes(rest.order as MediaOrder)
      ? (rest.order as MediaOrder)
      : legacyShuffle
        ? 'shuffle'
        : 'added',
  };
}

export interface SegmentOverride {
  /** 割り当てた写真（プールから当てはめたもの） */
  mediaId?: string;
  transition?: TransitionKind;
  /** 尺（拍数） */
  beats?: number;
  /** このカットだけの収め方 */
  fit?: FitMode;
  /** 動画のとき、クリップのどこから使うか（秒） */
  videoStart?: number;
  /** 動画の再生速度 */
  videoRate?: number;
}
