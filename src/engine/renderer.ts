import type { BeatAnalysis } from './beatDetect';
import { seededRandom } from './segments';
import { isVideo, type FitMode, type LookFilter, type MediaItem, type ProjectSettings, type Segment } from './types';
import { videoImage } from './videoPool';

export interface RenderContext {
  segments: Segment[];
  media: Map<string, MediaItem>;
  analysis: BeatAnalysis;
  settings: ProjectSettings;
  /**
   * 写真ごとの見せる位置。-1〜1 で、はみ出しぶん（slack）に対する割合。
   * プレビューをドラッグして決める。
   */
  focus: Record<string, PhotoFocus>;
  /**
   * 素材から、実際に描く画像を選ぶ。プレビューでは縮めた画像を返す。
   * 省略すると素材そのもの（書き出しでは書き出し用に縮めた画像）を描く。
   */
  imageFor?: (item: MediaItem) => CanvasImageSource;
  /** 動画を、編集用の軽い版ではなく元のもので描く（書き出し用） */
  original?: boolean;
}

export interface PhotoFocus {
  x: number;
  y: number;
}

export const NO_FOCUS: PhotoFocus = { x: 0, y: 0 };

/**
 * cover 表示ではみ出す量（片側）を返す。
 * プレビューのドラッグ量を -1〜1 の割合へ換算するのに使う。
 */
export function coverSlack(
  item: MediaItem,
  width: number,
  height: number,
): { x: number; y: number } {
  const cover = Math.max(width / item.width, height / item.height);
  return {
    x: Math.max(0, item.width * cover - width) / 2,
    y: Math.max(0, item.height * cover - height) / 2,
  };
}

interface KenBurns {
  fromScale: number;
  toScale: number;
  fromX: number;
  toX: number;
  fromY: number;
  toY: number;
}

const kenBurnsCache = new Map<number, KenBurns>();

/** セグメントの種から Ken Burns の始点・終点を決める（毎フレーム同じ値になる）。 */
function kenBurnsFor(seed: number, strength: number): KenBurns {
  const cached = kenBurnsCache.get(seed);
  if (cached) return scaleKenBurns(cached, strength);

  const random = seededRandom(seed);
  const zoomIn = random() > 0.5;
  const drift = 0.5;
  const base: KenBurns = {
    fromScale: zoomIn ? 1 : 1 + drift,
    toScale: zoomIn ? 1 + drift : 1,
    fromX: (random() - 0.5) * 2,
    toX: (random() - 0.5) * 2,
    fromY: (random() - 0.5) * 2,
    toY: (random() - 0.5) * 2,
  };
  kenBurnsCache.set(seed, base);
  return scaleKenBurns(base, strength);
}

function scaleKenBurns(base: KenBurns, strength: number): KenBurns {
  return {
    fromScale: 1 + (base.fromScale - 1) * strength,
    toScale: 1 + (base.toScale - 1) * strength,
    fromX: base.fromX * strength,
    toX: base.toX * strength,
    fromY: base.fromY * strength,
    toY: base.toY * strength,
  };
}

function easeInOut(t: number): number {
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

/** 直近のビートからの経過に応じた、拍に合わせた微妙な拡大量。 */
function beatPulse(time: number, analysis: BeatAnalysis, amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0 || analysis.beats.length === 0) return 1;
  const period = 60 / analysis.bpm;
  const since = (time - analysis.offset) % period;
  if (since < 0) return 1;
  const decay = Math.exp(-since * 9);
  return 1 + amount * decay;
}

/**
 * 画面いっぱいに写真を敷き、拡大・平行移動を適用して 1 枚描く。
 * alpha が 1 未満なら重ね合わせに使われる。
 */
function drawPhoto(
  ctx: CanvasRenderingContext2D,
  item: MediaItem,
  image: CanvasImageSource,
  width: number,
  height: number,
  scale: number,
  offsetX: number,
  offsetY: number,
  alpha: number,
  fit: FitMode,
): void {
  if (alpha <= 0.001) return;

  // cover は画面を覆い、contain は全体を収める。どちらも縦横比は保つ
  const base =
    fit === 'contain'
      ? Math.min(width / item.width, height / item.height)
      : Math.max(width / item.width, height / item.height);
  const drawn = base * scale;
  const drawWidth = item.width * drawn;
  const drawHeight = item.height * drawn;
  const slackX = Math.max(0, drawWidth - width) / 2;
  const slackY = Math.max(0, drawHeight - height) / 2;
  // 端を越えると余白が見えてしまうので、はみ出し量の範囲に収める
  const clampedX = Math.min(1, Math.max(-1, offsetX));
  const clampedY = Math.min(1, Math.max(-1, offsetY));
  const x = (width - drawWidth) / 2 + clampedX * slackX;
  const y = (height - drawHeight) / 2 + clampedY * slackY;

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.drawImage(image, x, y, drawWidth, drawHeight);
  ctx.restore();
}

/**
 * contain で余白ができたときの背景を描く。
 * 'blur' は同じ写真を画面いっぱいに引き伸ばしてぼかしたもので、
 * 余白が写真の続きのように見える。
 */
function drawBackground(
  ctx: CanvasRenderingContext2D,
  item: MediaItem | undefined,
  width: number,
  height: number,
  settings: ProjectSettings,
  alpha: number,
): void {
  if (alpha <= 0.001) return;

  if (settings.background === 'blur') {
    if (!item) return;
    // 全画面に blur フィルタをかけると、スマホでは 1 フレームが数百 ms になる。
    // いったん小さく描いてから引き伸ばすと、見た目はほぼ同じで桁違いに軽い。
    const small = blurScratch(item, width, height);
    if (!small) return;

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'low';
    ctx.drawImage(small, 0, 0, width, height);
    // 手前の写真との境目を出すため、少し暗く落とす
    ctx.fillStyle = 'rgba(0,0,0,0.28)';
    ctx.fillRect(0, 0, width, height);
    ctx.restore();
    return;
  }

  const color =
    settings.background === 'white'
      ? '#ffffff'
      : settings.background === 'color'
        ? settings.backgroundColor
        : '#000000';
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, width, height);
  ctx.restore();
}

/** 全体の色味。canvas の filter なので、画素を自前で回すより格段に軽い。 */
const FILTERS: Record<LookFilter, string> = {
  none: 'none',
  mono: 'grayscale(1) contrast(1.08)',
  sepia: 'sepia(0.62) saturate(1.15)',
  vivid: 'saturate(1.45) contrast(1.06)',
  warm: 'sepia(0.28) saturate(1.25) hue-rotate(-10deg)',
  cool: 'saturate(1.1) hue-rotate(14deg) brightness(1.03)',
};

let vignetteCache: { key: string; gradient: CanvasGradient } | null = null;

/**
 * ぼかし背景用の小さな canvas。引き伸ばすことでぼかしの代わりにする。
 * 写真は中身が変わらないので、素材ごとに作ったものを使い回す。
 * 動画は毎フレーム変わるので作り直す（40px 幅なので十分軽い）。
 */
const blurCache = new Map<string, HTMLCanvasElement>();

function blurScratch(item: MediaItem, width: number, height: number): HTMLCanvasElement | null {
  const w = 40;
  const h = Math.max(1, Math.round((w * height) / width));
  const key = `${item.id}:${w}x${h}`;

  const cached = blurCache.get(key);
  if (cached && item.kind === 'photo') return cached;

  const canvas = cached ?? document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const cover = Math.max(w / item.width, h / item.height) * 1.12;
  const dw = item.width * cover;
  const dh = item.height * cover;
  ctx.clearRect(0, 0, w, h);
  // ぼかしに使うだけなので、写真は小さな代役で十分（元の大きな画像は描かない）
  const image = isVideo(item) ? videoImage(item) : (item.lowres ?? item.element);
  ctx.drawImage(image, (w - dw) / 2, (h - dh) / 2, dw, dh);

  if (blurCache.size > 60) blurCache.clear();
  blurCache.set(key, canvas);
  return canvas;
}

/** 四隅を落とす。毎フレーム作り直さないよう、グラデーションは使い回す。 */
function drawVignette(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  strength: number,
): void {
  // 保存データが古いなどで値が欠けていても、描画は止めない
  if (!Number.isFinite(strength) || strength <= 0) return;
  const key = `${width}x${height}:${strength.toFixed(3)}`;
  if (vignetteCache?.key !== key) {
    const gradient = ctx.createRadialGradient(
      width / 2,
      height / 2,
      Math.min(width, height) * 0.32,
      width / 2,
      height / 2,
      Math.max(width, height) * 0.72,
    );
    gradient.addColorStop(0, 'rgba(0,0,0,0)');
    gradient.addColorStop(1, `rgba(0,0,0,${strength})`);
    vignetteCache = { key, gradient };
  }
  ctx.save();
  ctx.fillStyle = vignetteCache.gradient;
  ctx.fillRect(0, 0, width, height);
  ctx.restore();
}

/** 拍のたびに小さく揺らす。決まった向きに動くので画が破綻しない。 */
function beatShake(
  time: number,
  analysis: BeatAnalysis,
  amount: number,
  size: number,
): { x: number; y: number } {
  if (!Number.isFinite(amount) || amount <= 0) return { x: 0, y: 0 };
  const period = 60 / analysis.bpm;
  const index = Math.floor((time - analysis.offset) / period);
  const since = (time - analysis.offset) % period;
  if (since < 0) return { x: 0, y: 0 };
  const decay = Math.exp(-since * 14);
  const random = seededRandom(1013 + index * 7919);
  const scale = amount * size * 0.03 * decay;
  return { x: (random() - 0.5) * 2 * scale, y: (random() - 0.5) * 2 * scale };
}

export function segmentAt(segments: Segment[], time: number): number {
  for (let i = 0; i < segments.length; i++) {
    if (time >= segments[i].start && time < segments[i].end) return i;
  }
  return time >= (segments.at(-1)?.end ?? 0) ? segments.length - 1 : 0;
}

/** 指定時刻のフレームを canvas に描画する。 */
export function renderFrame(
  ctx: CanvasRenderingContext2D,
  time: number,
  render: RenderContext,
): void {
  const { segments, media, analysis, settings, focus } = render;
  const width = ctx.canvas.width;
  const height = ctx.canvas.height;

  ctx.fillStyle = '#07070b';
  ctx.fillRect(0, 0, width, height);
  if (segments.length === 0) return;

  const index = segmentAt(segments, time);
  const segment = segments[index];
  if (!media.get(segment.mediaId)) return;

  const pulse = beatPulse(time, analysis, settings.beatPulse);
  const transitionSeconds = (settings.transitionBeats * 60) / analysis.bpm;
  // 縦長でも横長と同じ揺れ幅に見えるよう、長い辺を基準にする
  const shake = beatShake(time, analysis, settings.shake, Math.max(width, height));

  // 揺れと色味は 1 フレームまとめて適用する。写真ごとにかけるより軽い
  ctx.save();
  if (shake.x !== 0 || shake.y !== 0) ctx.translate(shake.x, shake.y);
  ctx.filter = FILTERS[settings.filter] ?? 'none';

  const draw = (target: Segment, at: number, alpha: number, shift = 0, extraScale = 1) => {
    const source = media.get(target.mediaId);
    if (!source) return;
    const span = Math.max(0.001, target.end - target.start);
    const progress = Math.min(1, Math.max(0, (at - target.start) / span));
    const eased = easeInOut(progress);
    const kb = kenBurnsFor(target.seed, settings.kenBurns);
    const grow = (kb.fromScale + (kb.toScale - kb.fromScale) * eased) * pulse * extraScale;
    // contain は写真全体を見せるのが目的なので、拡大すると切れてしまう。
    // 代わりに同じ量だけ縮めて、動きを保ちつつ画面内に収め続ける
    const scale = target.fit === 'contain' ? 1 / grow : grow;
    const framing = focus[target.mediaId] ?? NO_FOCUS;
    const offsetX = kb.fromX + (kb.toX - kb.fromX) * eased + framing.x + shift;
    const offsetY = kb.fromY + (kb.toY - kb.fromY) * eased + framing.y;
    const image = isVideo(source)
      ? videoImage(source)
      : (render.imageFor?.(source) ?? source.element);
    drawPhoto(ctx, source, image, width, height, scale, offsetX, offsetY, alpha, target.fit);
  };

  /** 手前の写真を描く前に、そのカットの背景を敷く */
  const background = (target: Segment, alpha: number) => {
    if (target.fit !== 'contain') return;
    drawBackground(ctx, media.get(target.mediaId), width, height, settings, alpha);
  };

  const sinceStart = time - segment.start;
  const previous = segments[index - 1];
  const isTransitioning =
    previous && segment.transition !== 'none' && sinceStart < transitionSeconds && transitionSeconds > 0;

  const finish = () => {
    ctx.restore();
    drawVignette(ctx, width, height, settings.vignette);
  };

  if (!isTransitioning) {
    background(segment, 1);
    draw(segment, time, 1);
    finish();
    return;
  }

  const t = Math.min(1, sinceStart / transitionSeconds);
  const eased = easeInOut(t);

  background(previous, 1);
  background(segment, eased);

  switch (segment.transition) {
    case 'slide':
      draw(previous, time, 1, -eased * 2.2);
      draw(segment, time, 1, (1 - eased) * 2.2);
      break;

    case 'slideUp':
      // 縦方向の押し出し。clip でずらして描く
      drawShifted(ctx, width, height, 0, -eased * height, () => draw(previous, time, 1));
      drawShifted(ctx, width, height, 0, (1 - eased) * height, () => draw(segment, time, 1));
      break;

    case 'zoom':
      draw(previous, time, 1 - eased, 0, 1 + eased * 0.35);
      draw(segment, time, eased, 0, 1.35 - eased * 0.35);
      break;

    case 'whip': {
      // 切り替わりの瞬間に白を差し込んで、拍を強調する
      draw(previous, time, 1 - eased);
      draw(segment, time, eased);
      flash(ctx, width, height, '255,255,255', Math.sin(Math.PI * t) * 0.55);
      break;
    }

    case 'dipBlack': {
      // 前半で暗転し、後半で明ける
      if (t < 0.5) draw(previous, time, 1);
      else draw(segment, time, 1);
      flash(ctx, width, height, '0,0,0', Math.sin(Math.PI * t));
      break;
    }

    case 'wipe': {
      draw(previous, time, 1);
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, width * eased, height);
      ctx.clip();
      draw(segment, time, 1);
      ctx.restore();
      // 境目に細い光の線を入れると、切り替わりが締まる
      const edge = width * eased;
      ctx.save();
      ctx.globalAlpha = 0.5 * Math.sin(Math.PI * t);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(edge - 2, 0, 4, height);
      ctx.restore();
      break;
    }

    case 'circle': {
      draw(previous, time, 1);
      const radius = Math.hypot(width, height) / 2;
      ctx.save();
      ctx.beginPath();
      ctx.arc(width / 2, height / 2, radius * eased, 0, Math.PI * 2);
      ctx.clip();
      draw(segment, time, 1);
      ctx.restore();
      break;
    }

    case 'spin': {
      // 前の画を回しながら送り、次の画を戻しながら受ける
      drawRotated(ctx, width, height, eased * 0.5, 1 - eased * 0.4, () =>
        draw(previous, time, 1 - eased),
      );
      drawRotated(ctx, width, height, (eased - 1) * 0.5, 0.6 + eased * 0.4, () =>
        draw(segment, time, eased),
      );
      break;
    }

    case 'blur': {
      // ぼかしながら入れ替える。強さは中央で最大
      const amount = Math.sin(Math.PI * t) * Math.min(width, height) * 0.045;
      const base = ctx.filter;
      ctx.filter = `${base === 'none' ? '' : base + ' '}blur(${amount.toFixed(1)}px)`;
      draw(previous, time, 1 - eased);
      draw(segment, time, eased);
      ctx.filter = base;
      break;
    }

    case 'crossfade':
    default:
      draw(previous, time, 1 - eased);
      draw(segment, time, eased);
      break;
  }

  finish();
}

/** 画面ぶんだけ平行移動して描く（縦のスライド用）。 */
function drawShifted(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  dx: number,
  dy: number,
  paint: () => void,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();
  ctx.translate(dx, dy);
  paint();
  ctx.restore();
}

/** 画面中央を軸に回して縮めて描く（スピン用）。 */
function drawRotated(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  radians: number,
  scale: number,
  paint: () => void,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();
  ctx.translate(width / 2, height / 2);
  ctx.rotate(radians);
  ctx.scale(scale, scale);
  ctx.translate(-width / 2, -height / 2);
  paint();
  ctx.restore();
}

/** 画面全体を一色で覆う（フラッシュ・暗転用）。 */
function flash(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  rgb: string,
  alpha: number,
): void {
  if (alpha <= 0.001) return;
  ctx.save();
  ctx.globalAlpha = Math.min(1, alpha);
  ctx.fillStyle = `rgb(${rgb})`;
  ctx.fillRect(0, 0, width, height);
  ctx.restore();
}
