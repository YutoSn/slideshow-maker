import type { RenderContext } from './renderer';
import { segmentAt } from './renderer';
import { clampVideoRate, isVideo, type MediaItem, type Segment } from './types';
import { attachVideo, trimVideos } from './videoPool';

/**
 * 動画クリップを、曲の時刻に合わせた位置に保つ。
 *
 * 再生中は video 要素に普通に再生させ、ズレたときだけ引き戻す。
 * 毎フレーム currentTime を代入するとシークが詰まって再生が破綻するため。
 * 停止中はシークだけを行う。
 */

/** これ以上ズレたら引き戻す（秒）。小さすぎるとシークが頻発する。 */
const DRIFT_LIMIT = 0.25;
/**
 * どれだけ先のカットまで、動画をつないで頭出しを済ませておくか。
 * 4K の動画はつないでから最初のコマが出るまで時間がかかるので、余裕を見る。
 */
const PRELOAD_AHEAD = 3;
const PRELOAD_CUTS = 3;

/** そのカットが、いま何秒目のコマを映すべきか。再生速度も掛ける。 */
export function clipTimeFor(segment: Segment, item: MediaItem, time: number): number {
  const rate = clampVideoRate(segment.videoRate);
  const into = Math.max(0, time - segment.start) * rate;
  const from = Math.max(0, segment.videoStart);
  if (item.duration <= 0.05) return from;
  // クリップがカットより短いときは、頭に戻って繰り返す
  const usable = Math.max(0.05, item.duration - from);
  return from + (into % usable);
}

/** この時刻に画面へ出るカット。先頭がいまのカットで、トランジション中は前のカットも続く。 */
export function segmentsOnScreen(
  segments: Segment[],
  time: number,
  transitionSeconds: number,
): Segment[] {
  if (segments.length === 0) return [];
  const index = segmentAt(segments, time);
  const current = segments[index];
  const previous = segments[index - 1];
  return previous && current.transition !== 'none' && time - current.start < transitionSeconds
    ? [current, previous]
    : [current];
}

/**
 * いま映すべきカット（とトランジション中の前のカット）の動画を合わせ、
 * それ以外は止めておく。関係ない動画を再生したままにすると重くなる。
 */
export function syncVideos(
  render: RenderContext,
  time: number,
  playing: boolean,
  transitionSeconds: number,
): void {
  const { segments, media } = render;
  if (segments.length === 0) return;

  const index = segmentAt(segments, time);
  const active = new Set<HTMLVideoElement>();

  const involved = segmentsOnScreen(segments, time, transitionSeconds);
  const onScreen = involved.length;
  // 少し先のカットは、頭出しだけ済ませておく
  for (const next of segments.slice(index + 1, index + 1 + PRELOAD_CUTS)) {
    if (next.start - time < PRELOAD_AHEAD) involved.push(next);
  }

  for (const [order, segment] of involved.entries()) {
    const item = media.get(segment.mediaId);
    if (!item || !isVideo(item)) continue;
    // 同じ動画を続けて使うときは、先に来るもの（いま映っているカット）に合わせる
    if (active.has(item.element)) continue;

    const video = attachVideo(item, {
      original: render.original,
      keepCurrent: playing && order < onScreen && !render.original,
    });
    active.add(video);
    const wanted = clipTimeFor(segment, item, Math.max(time, segment.start));
    const isCurrent = segment === segments[index];

    const rate = clampVideoRate(segment.videoRate);
    if (video.playbackRate !== rate) video.playbackRate = rate;

    if (playing && isCurrent) {
      if (video.paused) void video.play().catch(() => undefined);
      // 再生に任せ、ズレが大きくなったときだけ直す
      if (Math.abs(video.currentTime - wanted) > DRIFT_LIMIT) {
        video.currentTime = wanted;
      }
    } else {
      if (!video.paused) video.pause();
      if (Math.abs(video.currentTime - wanted) > 0.02) {
        video.currentTime = wanted;
      }
    }
  }

  // 使っていない動画は止め、離れたものは外す
  trimVideos(active);
}

/** 書き出しの前後などで、すべての動画を止める。 */
export function pauseAllVideos(media: Map<string, MediaItem>): void {
  for (const item of media.values()) {
    if (isVideo(item) && !item.element.paused) item.element.pause();
  }
}
