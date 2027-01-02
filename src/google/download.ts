import { CancelledError, forgetToken } from './auth';

/** ダウンロードの結果。1 つ失敗しても、ほかは使えるようにする */
export interface ImportResult {
  files: File[];
  failed: { name: string; reason: string }[];
}

export interface ImportProgress {
  done: number;
  total: number;
  /** 受け取ったバイト数（全体） */
  bytes: number;
}

export interface ImportOptions {
  signal: AbortSignal;
  onProgress: (progress: ImportProgress) => void;
}

/** HTTP の失敗。status を見て、やり直すか・何と伝えるかを決める */
export class HttpError extends Error {
  constructor(readonly status: number) {
    super(
      status === 401
        ? 'ログインの期限が切れました。もう一度選んでください'
        : status === 403
          ? 'ダウンロードが許可されていません'
          : status === 404
            ? '見つかりませんでした'
            : `Google から受け取れませんでした（${status}）`,
    );
  }
}

/** 通信の途切れ。やり直せば届くことがある */
class ConnectionError extends Error {}

/** 同時に受け取る数。多すぎると 1 本ずつが遅くなり、制限にも掛かりやすい */
const CONCURRENCY = 3;
const ATTEMPTS = 3;
/** メモリに貯めず、この大きさごとに Blob にする（大きいものはブラウザがディスクへ逃がせる） */
const CHUNK_BYTES = 8 * 1024 * 1024;

export function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(new CancelledError());
    };
    if (signal.aborted) return stop();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal.addEventListener('abort', stop, { once: true });
  });
}

/** 混雑や通信の途切れは、少し待ってやり直す */
export async function withRetry<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (cause) {
      if (signal.aborted) throw new CancelledError();
      const retryable =
        cause instanceof ConnectionError ||
        (cause instanceof HttpError && (cause.status === 429 || cause.status >= 500));
      if (!retryable || attempt >= ATTEMPTS) throw cause;
      await wait(1000 * 2 ** (attempt - 1), signal);
    }
  }
}

export async function fetchWithToken(
  url: string,
  token: string,
  init: RequestInit,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}` } });
  } catch (cause) {
    if (init.signal?.aborted) throw new CancelledError();
    throw new ConnectionError('通信が途切れました', { cause });
  }
  if (response.status === 401) forgetToken(token);
  if (!response.ok) throw new HttpError(response.status);
  return response;
}

/** 受け取りながら進み具合を知らせ、Blob にまとめる */
async function readBlob(response: Response, onBytes: (bytes: number) => void): Promise<Blob> {
  const reader = response.body?.getReader();
  if (!reader) return response.blob();
  const parts: Blob[] = [];
  let pending: Uint8Array<ArrayBuffer>[] = [];
  let pendingBytes = 0;
  const flush = () => {
    parts.push(new Blob(pending));
    pending = [];
    pendingBytes = 0;
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    pending.push(value);
    pendingBytes += value.byteLength;
    onBytes(value.byteLength);
    if (pendingBytes >= CHUNK_BYTES) flush();
  }
  flush();
  return new Blob(parts);
}

export interface RemoteFile {
  name: string;
  url: string;
  /** 分かっているときは、全部届いたかを確かめる */
  size?: number;
  toFile: (body: Blob, contentType: string) => File;
}

/** まとめて受け取る。並びは選んだ順のまま返す */
export async function downloadAll(
  sources: (() => Promise<RemoteFile>)[],
  names: string[],
  token: string,
  { signal, onProgress }: ImportOptions,
): Promise<ImportResult> {
  const results: (File | { name: string; reason: string } | null)[] = sources.map(() => null);
  let done = 0;
  let bytes = 0;
  let next = 0;
  const report = () => onProgress({ done, total: sources.length, bytes });
  report();

  const work = async () => {
    while (next < sources.length && !signal.aborted) {
      const index = next++;
      try {
        results[index] = await withRetry(signal, async () => {
          const source = await sources[index]();
          const response = await fetchWithToken(source.url, token, { signal });
          let received = 0;
          let body: Blob;
          try {
            body = await readBlob(response, (n) => {
              received += n;
              bytes += n;
              report();
            });
            if (source.size !== undefined && body.size !== source.size) {
              throw new Error('大きさが合わない');
            }
          } catch (cause) {
            bytes -= received;
            throw new ConnectionError('通信が途切れました', { cause });
          }
          return source.toFile(body, response.headers.get('Content-Type') ?? '');
        });
      } catch (cause) {
        if (signal.aborted) return;
        results[index] = {
          name: names[index],
          reason: cause instanceof Error ? cause.message : '取り込めませんでした',
        };
      }
      done++;
      report();
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, sources.length) }, work));

  return {
    files: results.filter((r): r is File => r instanceof File),
    failed: results.filter((r): r is { name: string; reason: string } => r !== null && !(r instanceof File)),
  };
}
