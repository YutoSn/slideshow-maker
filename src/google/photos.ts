import { setKnownCaptureDate } from '../engine/captureDate';
import { CancelledError, requestToken } from './auth';
import { googleConfig } from './config';
import {
  downloadAll,
  fetchWithToken,
  wait,
  withRetry,
  type ImportOptions,
  type ImportResult,
} from './download';

/** 利用者が選択画面で選んだものだけを読める許可 */
const SCOPE = 'https://www.googleapis.com/auth/photospicker.mediaitems.readonly';
const API = 'https://photospicker.googleapis.com/v1';

interface Session {
  id: string;
  pickerUri: string;
  mediaItemsSet?: boolean;
  /** "5s" のような秒数 */
  pollingConfig?: { pollInterval?: string; timeoutIn?: string };
}

interface PickedItem {
  id: string;
  createTime?: string;
  type?: 'PHOTO' | 'VIDEO';
  mediaFile?: {
    baseUrl: string;
    mimeType?: string;
    filename?: string;
    mediaFileMetadata?: { videoMetadata?: { processingStatus?: string } };
  };
}

interface PhotosOptions extends ImportOptions {
  /** 選択画面の用意ができた。利用者のクリックで開いてもらう（自動で開くとブラウザに止められる） */
  onReadyToPick: (pickerUrl: string) => void;
}

const seconds = (text: string | undefined, fallback: number) => {
  const value = Number.parseFloat(text ?? '');
  return Number.isFinite(value) ? value : fallback;
};

/** 次の確認まで待つ。フォトのタブから戻ってきたら、すぐ確認する */
async function waitForNextPoll(ms: number, signal: AbortSignal): Promise<void> {
  const back = new AbortController();
  let returned = false;
  const onBack = () => {
    if (document.visibilityState !== 'visible') return;
    returned = true;
    back.abort();
  };
  document.addEventListener('visibilitychange', onBack);
  try {
    await wait(ms, AbortSignal.any([signal, back.signal]));
  } catch (cause) {
    if (!returned || signal.aborted) throw cause;
  } finally {
    document.removeEventListener('visibilitychange', onBack);
  }
}

/** 渡された形式に、名前の拡張子を合わせる（HEIC が JPEG で、MOV が MP4 で届くことがある） */
function nameFor(filename: string, type: string): string {
  const extension = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'video/mp4': 'mp4' }[type];
  if (!extension) return filename;
  const current = /\.([^.]+)$/.exec(filename)?.[1].toLowerCase();
  if (current === extension || (current === 'jpeg' && extension === 'jpg')) return filename;
  return `${filename.replace(/\.[^.]+$/, '')}.${extension}`;
}

async function waitUntilPicked(session: Session, token: string, signal: AbortSignal): Promise<void> {
  const started = Date.now();
  let current = session;
  while (!current.mediaItemsSet) {
    const limit = seconds(session.pollingConfig?.timeoutIn, 1800) * 1000;
    if (Date.now() - started > limit) {
      throw new Error('選び終わるのを待つ時間が切れました。もう一度押してください');
    }
    await waitForNextPoll(seconds(current.pollingConfig?.pollInterval, 5) * 1000, signal);
    current = await withRetry(
      signal,
      async () => (await (await fetchWithToken(`${API}/sessions/${session.id}`, token, { signal })).json()) as Session,
    );
  }
}

async function listPicked(sessionId: string, token: string, signal: AbortSignal): Promise<PickedItem[]> {
  const items: PickedItem[] = [];
  let pageToken = '';
  do {
    const query = new URLSearchParams({ sessionId, pageSize: '100' });
    if (pageToken) query.set('pageToken', pageToken);
    const page = await withRetry(
      signal,
      async () =>
        (await (await fetchWithToken(`${API}/mediaItems?${query}`, token, { signal })).json()) as {
          mediaItems?: PickedItem[];
          nextPageToken?: string;
        },
    );
    items.push(...(page.mediaItems ?? []));
    pageToken = page.nextPageToken ?? '';
  } while (pageToken);
  return items;
}

/**
 * Google フォトから選んで取り込む。
 * 写真は元の大きさ（位置情報は抜かれる）、動画は Google が圧縮し直したものになる。
 */
export async function importFromPhotos(options: PhotosOptions): Promise<ImportResult> {
  const { signal } = options;
  const token = await requestToken(SCOPE);
  if (signal.aborted) throw new CancelledError();
  const session = (await (
    await fetchWithToken(`${API}/sessions`, token, { method: 'POST', signal })
  ).json()) as Session;

  try {
    // autoclose を付けると、選び終えたときにフォトのタブが閉じる
    options.onReadyToPick(`${session.pickerUri}/autoclose`);
    await waitUntilPicked(session, token, signal);
    const items = await listPicked(session.id, token, signal);

    return await downloadAll(
      items.map((item) => async () => {
        const media = item.mediaFile;
        if (!media) throw new Error('ファイルの情報がありません');
        const isVideo = item.type === 'VIDEO';
        const status = media.mediaFileMetadata?.videoMetadata?.processingStatus;
        if (isVideo && status && status !== 'READY') {
          throw new Error('Google フォト側で動画を処理中です。しばらくしてから選んでください');
        }
        const name = media.filename ?? item.id;
        const taken = Date.parse(item.createTime ?? '') || 0;
        return {
          name,
          url: `${googleConfig.relay}?url=${encodeURIComponent(`${media.baseUrl}=${isVideo ? 'dv' : 'd'}`)}`,
          toFile: (body: Blob, contentType: string) => {
            const received = contentType.split(';')[0].trim();
            const type = /^(image|video)\//.test(received) ? received : (media.mimeType ?? '');
            const file = new File([body], nameFor(name, type), { type, lastModified: taken });
            if (taken > 0) setKnownCaptureDate(file, taken);
            return file;
          },
        };
      }),
      items.map((item) => item.mediaFile?.filename ?? item.id),
      token,
      options,
    );
  } finally {
    // 使い終わった選択画面は片付ける（作れる数に上限がある）。失敗しても期限で消える
    void fetchWithToken(`${API}/sessions/${session.id}`, token, { method: 'DELETE' }).catch(() => undefined);
  }
}
