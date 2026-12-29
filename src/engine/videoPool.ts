import type { MediaItem } from './types';

/**
 * 動画の実体（video 要素）に、必要なときだけ中身をつなぐ。
 *
 * つないだままの video は、止まっていてもデコーダとコマのメモリを持ち続ける。
 * 4K の動画を何十本も同時につなぐと、読み込みが終わらなかったり、タブごと落ちたりする。
 * そこで、いま映すものと近くのカットのものだけをつなぎ、離れたものは外す。
 * 外しているあいだや、つないだ直後でコマが出ていないあいだは、小さな代役（lowres）を描く。
 */

type VideoItem = MediaItem & { element: HTMLVideoElement };

/** つないでおく本数の目安。いま必要なものがこれより多いときは、必要なぶんを優先する */
const LIMIT = 6;

/** つないでいる動画。最近使ったものほど後ろ */
const attached = new Set<HTMLVideoElement>();
/** つないでから一度でもコマが出た動画。シーク中は readyState が下がるので、別に覚えておく */
const shown = new WeakSet<HTMLVideoElement>();

/** 中身を外して、デコーダを手放す。url は残るので、またつなげる。 */
export function detachVideo(video: HTMLVideoElement): void {
  attached.delete(video);
  shown.delete(video);
  if (!video.paused) video.pause();
  video.removeAttribute('src');
  video.load();
}

/** 使う動画に中身をつなぐ（つないであれば、最近使ったものとして後ろへ回すだけ）。 */
export function attachVideo(item: VideoItem): HTMLVideoElement {
  const video = item.element;
  const already = attached.delete(video);
  attached.add(video);
  if (!already) video.src = item.url;
  return video;
}

/** keep 以外を止め、多すぎるぶんを古い順に外す。 */
export function trimVideos(keep: Set<HTMLVideoElement>): void {
  for (const video of [...attached]) {
    if (keep.has(video)) continue;
    if (attached.size > LIMIT) detachVideo(video);
    else if (!video.paused) video.pause();
  }
}

/** コマの有無を追えるようにする。video 要素を作ったときに 1 回だけ呼ぶ。 */
export function trackFrames(video: HTMLVideoElement): void {
  video.addEventListener('loadeddata', () => shown.add(video));
}

/** 動画の、いま描ける画像。まだコマが無ければ代役を返す。 */
export function videoImage(item: VideoItem): CanvasImageSource {
  return shown.has(item.element) ? item.element : (item.lowres ?? item.element);
}

/** 動画をつなぎ、最初のコマが出るまで待つ。開けないときも固まらないよう上限を設ける。 */
export function waitForFrame(item: VideoItem): Promise<void> {
  const video = attachVideo(item);
  if (shown.has(video) || video.error) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      video.removeEventListener('loadeddata', done);
      video.removeEventListener('error', done);
      resolve();
    };
    const timer = setTimeout(done, 15000);
    video.addEventListener('loadeddata', done);
    video.addEventListener('error', done);
  });
}
