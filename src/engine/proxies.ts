import type { ProxyRequest, ProxyResponse } from './proxy.worker';

/**
 * 編集用の軽い動画（プロキシ）の置き場と、それを裏で作る順番待ち。
 *
 * スマホの 4K 動画は 1 コマ出すだけでも重いので、プレビューでは縮めた版を使う。
 * できるまでは元の動画で編集でき、できたものから自動で切り替わる。
 * 書き出しは必ず元の動画を使うので、仕上がりの画質には影響しない。
 *
 * 作れなくても（対応していない形式・古いブラウザなど）、元の動画のまま使えればよい。
 */

export interface ProxyJob {
  id: string;
  file: File;
}

const ready = new Map<string, { blob: Blob; url: string }>();
/** 作らなくてよい、または作れないと分かった素材 */
const settled = new Set<string>();

let queue: ProxyJob[] = [];
let working: ProxyJob | null = null;
let worker: Worker | null = null;
let held = false;
let onReady: (id: string, blob: Blob) => void = () => undefined;

export interface ProxyProgress {
  /** 作り終えていない本数（作成中を含む） */
  remaining: number;
  /** 作成中の 1 本の進み具合（%） */
  percent: number;
}

let progress: ProxyProgress = { remaining: 0, percent: 0 };
const listeners = new Set<() => void>();

function report(percent: number): void {
  const remaining = queue.length + (working ? 1 : 0);
  if (progress.remaining === remaining && progress.percent === percent) return;
  progress = { remaining, percent };
  for (const listener of listeners) listener();
}

export function proxyProgress(): ProxyProgress {
  return progress;
}

export function onProxyProgress(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function proxyUrl(id: string): string | undefined {
  return ready.get(id)?.url;
}

export function proxyBlob(id: string): Blob | undefined {
  return ready.get(id)?.blob;
}

/** できあがった（または保存してあった）軽い版を登録する。 */
export function setProxy(id: string, blob: Blob): void {
  if (!ready.has(id)) ready.set(id, { blob, url: URL.createObjectURL(blob) });
}

/** 別のプロジェクトに移ったとき、使わなくなった軽い版を手放す。 */
export function forgetProxiesExcept(keep: Set<string>): void {
  for (const [id, { url }] of ready) {
    if (keep.has(id)) continue;
    URL.revokeObjectURL(url);
    ready.delete(id);
  }
}

function send(message: ProxyRequest): void {
  worker?.postMessage(message);
}

function stopWorker(): void {
  worker?.terminate();
  worker = null;
  working = null;
}

function startWorker(): Worker {
  const created = new Worker(new URL('./proxy.worker.ts', import.meta.url), { type: 'module' });
  created.onmessage = (event: MessageEvent<ProxyResponse>) => {
    const message = event.data;
    if (!working) return;
    if (message.type === 'progress') {
      report(Math.floor(message.ratio * 100));
      return;
    }
    const { id } = working;
    working = null;
    if (message.type === 'done' && message.blob) {
      setProxy(id, message.blob);
      onReady(id, message.blob);
    } else {
      settled.add(id);
      if (message.type === 'failed') console.info(`軽い版を作れませんでした（${id}）: ${message.message}`);
    }
    pump();
  };
  // Worker ごと落ちたときは、その 1 本をあきらめて次へ進む
  created.onerror = () => {
    if (working) settled.add(working.id);
    stopWorker();
    pump();
  };
  return created;
}

function pump(): void {
  if (!working) {
    const next = queue.shift();
    if (next) {
      working = next;
      worker ??= startWorker();
      send({ type: 'hold', hold: held });
      send({ type: 'start', file: next.file });
    } else {
      // 用が済んだら、符号化器ごと手放す
      stopWorker();
    }
  }
  report(0);
}

/**
 * 軽い版を作る順番を決める（先に要るものから渡す）。
 * 作成中のものが一覧から外れていたら、途中でやめる。
 */
export function planProxies(jobs: ProxyJob[], whenReady: (id: string, blob: Blob) => void): void {
  onReady = whenReady;
  if (typeof Worker === 'undefined' || typeof VideoEncoder === 'undefined') return;
  if (working && !jobs.some((job) => job.id === working?.id)) stopWorker();
  queue = jobs.filter((job) => !ready.has(job.id) && !settled.has(job.id) && job.id !== working?.id);
  const { percent } = progress;
  if (working) report(percent);
  else pump();
}

/** 再生中・書き出し中は、作るのを休んで処理能力を譲る。 */
export function holdProxies(hold: boolean): void {
  held = hold;
  send({ type: 'hold', hold });
}
