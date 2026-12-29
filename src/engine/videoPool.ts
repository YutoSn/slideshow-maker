import { proxyUrl } from './proxies';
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

/** つないでいる動画と、その中身（元の動画か軽い版）の URL。最近使ったものほど後ろ */
const attached = new Map<HTMLVideoElement, string>();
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

export interface AttachOptions {
  /** 軽い版があっても、元の動画をつなぐ（書き出し用） */
  original?: boolean;
  /** 別の中身がつながっていても替えない。再生中に替えると、映像が一瞬途切れるため */
  keepCurrent?: boolean;
}

/**
 * 使う動画に中身をつなぐ。軽い版（proxies.ts）ができていれば、そちらを使う。
 * 同じものがつないであれば、最近使ったものとして後ろへ回すだけ。
 */
export function attachVideo(item: VideoItem, options: AttachOptions = {}): HTMLVideoElement {
  const video = item.element;
  const wanted = (options.original ? undefined : proxyUrl(item.id)) ?? item.url;
  const current = attached.get(video);
  const source = current !== undefined && options.keepCurrent ? current : wanted;
  attached.delete(video);
  attached.set(video, source);
  if (source !== current) {
    shown.delete(video);
    video.src = source;
  }
  return video;
}

/** keep 以外を止め、多すぎるぶんを古い順に外す。 */
export function trimVideos(keep: Set<HTMLVideoElement>): void {
  for (const video of [...attached.keys()]) {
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
export function waitForFrame(item: VideoItem, options?: AttachOptions): Promise<void> {
  const video = attachVideo(item, options);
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
