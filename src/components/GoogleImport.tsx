import { useEffect, useRef, useState } from 'react';
import { isMediaFile } from '../engine/loadMedia';
import { CancelledError, loadSignIn } from '../google/auth';
import { canUseDrive, canUsePhotos } from '../google/config';
import type { ImportProgress, ImportResult } from '../google/download';
import { importFromDrive, prepareDrive } from '../google/drive';
import { importFromPhotos } from '../google/photos';

interface Props {
  onPhotos: (files: File[]) => void;
  onAudio: (file: File) => void;
}

type State =
  | { phase: 'idle' }
  | { phase: 'opening' }
  | { phase: 'picking'; url: string; opened: boolean }
  | { phase: 'loading'; progress: ImportProgress };

/** 失敗した名前を並べる数の上限 */
const SHOWN_FAILURES = 5;

/** Google ドライブ・Google フォトから選んで取り込む。設定（docs/google-setup.md）があるときだけ出す */
export default function GoogleImport({ onPhotos, onAudio }: Props) {
  const [state, setState] = useState<State>({ phase: 'idle' });
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState<ImportResult['failed']>([]);
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);

  if (!canUseDrive && !canUsePhotos) {
    return import.meta.env.DEV ? (
      <p className="hint">
        Google ドライブ・フォトから直接選ぶには、初回の設定が必要です（docs/google-setup.md）。
      </p>
    ) : null;
  }

  const run = async (source: 'drive' | 'photos') => {
    const controller = new AbortController();
    running.current = controller;
    setState({ phase: 'opening' });
    setMessage('');
    setFailed([]);
    try {
      const options = {
        signal: controller.signal,
        onProgress: (progress: ImportProgress) => setState({ phase: 'loading', progress }),
      };
      const result =
        source === 'drive'
          ? await importFromDrive(options)
          : await importFromPhotos({
              ...options,
              onReadyToPick: (url) => setState({ phase: 'picking', url, opened: false }),
            });
      const audio = result.files.find((file) => file.type.startsWith('audio/'));
      const media = result.files.filter(isMediaFile);
      if (audio) onAudio(audio);
      if (media.length > 0) onPhotos(media);
      const count = media.length + (audio ? 1 : 0);
      setMessage(
        controller.signal.aborted
          ? `中止しました${count > 0 ? `（受け取り終えた ${count} 件は取り込みました）` : ''}`
          : `${count} 件を取り込みました`,
      );
      setFailed(result.failed);
    } catch (cause) {
      if (!(cause instanceof CancelledError)) {
        setMessage(cause instanceof Error ? cause.message : 'Google から取り込めませんでした');
      }
    } finally {
      running.current = null;
      setState({ phase: 'idle' });
    }
  };

  const busy = state.phase !== 'idle';
  // ログインの小窓は、クリックから間を置くとブラウザに止められる。押しそうになったら先に読んでおく
  const prepare = (source: 'drive' | 'photos') => {
    void loadSignIn().catch(() => undefined);
    if (source === 'drive') prepareDrive();
  };

  return (
    <div className="google">
      <div className="row">
        {canUseDrive && (
          <button
            type="button"
            disabled={busy}
            onPointerEnter={() => prepare('drive')}
            onFocus={() => prepare('drive')}
            onClick={() => void run('drive')}
          >
            Google ドライブ
          </button>
        )}
        {canUsePhotos && (
          <button
            type="button"
            disabled={busy}
            title="動画は Google が圧縮し直したものになります。元の画質で使うときはドライブから"
            onPointerEnter={() => prepare('photos')}
            onFocus={() => prepare('photos')}
            onClick={() => void run('photos')}
          >
            Google フォト
          </button>
        )}
      </div>

      {state.phase === 'picking' && (
        <div className="row">
          <button
            type="button"
            className="primary"
            onClick={() => {
              window.open(state.url, '_blank');
              setState({ ...state, opened: true });
            }}
          >
            {state.opened ? 'もう一度フォトを開く' : 'フォトを開いて選ぶ'}
          </button>
        </div>
      )}

      {busy && (
        <p className="status" role="status">
          {state.phase === 'opening' && 'Google を開いています…'}
          {state.phase === 'picking' &&
            (state.opened
              ? '別のタブで写真・動画を選んで「完了」を押すと、ここに取り込まれます…'
              : '動画は圧縮された版になります。元の画質で使うときは、ドライブから選んでください。')}
          {state.phase === 'loading' &&
            `Google から受け取っています… ${state.progress.done} / ${state.progress.total}（${(
              state.progress.bytes / 1e6
            ).toFixed(0)}MB）`}{' '}
          {state.phase !== 'opening' && (
            <button type="button" className="linkish" onClick={() => running.current?.abort()}>
              中止
            </button>
          )}
        </p>
      )}

      {message && (
        <p className="status" role="status">
          {message}
        </p>
      )}
      {failed.length > 0 && (
        <p className="status" role="alert">
          {failed.length} 件は取り込めませんでした:{' '}
          {failed
            .slice(0, SHOWN_FAILURES)
            .map(({ name, reason }) => `${name}（${reason}）`)
            .join('、')}
          {failed.length > SHOWN_FAILURES && ' ほか'}
        </p>
      )}
    </div>
  );
}
