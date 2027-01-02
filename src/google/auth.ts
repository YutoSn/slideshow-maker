import { googleConfig } from './config';

interface TokenResponse {
  access_token?: string;
  expires_in?: number | string;
  error?: string;
}

/** Google のログイン部品（Google Identity Services）のうち、使うところだけ */
interface SignInLibrary {
  initTokenClient(options: {
    client_id: string;
    scope: string;
    callback: (response: TokenResponse) => void;
    error_callback: (error: { type?: string }) => void;
  }): { requestAccessToken(options?: { prompt?: string }): void };
  hasGrantedAllScopes(response: TokenResponse, scope: string): boolean;
}

declare global {
  interface Window {
    google?: { accounts?: { oauth2: SignInLibrary } };
  }
}

/** 利用者がやめたとき。失敗としては知らせない */
export class CancelledError extends Error {}

const scripts = new Map<string, Promise<void>>();

/** Google の部品を読み込む。使うときまで読み込まない。失敗したら次にやり直せる */
export function loadScript(src: string): Promise<void> {
  const loading = scripts.get(src);
  if (loading) return loading;
  const started = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = () => resolve();
    script.onerror = () => {
      scripts.delete(src);
      script.remove();
      reject(new Error('Google に接続できませんでした。通信環境か、広告ブロックの設定を確認してください'));
    };
    document.head.append(script);
  });
  scripts.set(src, started);
  return started;
}

export const loadSignIn = () => loadScript('https://accounts.google.com/gsi/client');

/** 読み取りの許可。ページを閉じれば消える（どこにも保存しない） */
const tokens = new Map<string, { value: string; expires: number }>();
/** 大きな動画の途中で切れないよう、残りがこれより短ければ取り直す */
const MIN_REMAINING_MS = 20 * 60 * 1000;

/** 期限切れなどで使えなくなった許可を捨てる。次はログインからやり直す */
export function forgetToken(value: string): void {
  for (const [scope, token] of tokens) if (token.value === value) tokens.delete(scope);
}

/**
 * 読み取りの許可をもらう。必要ならログインの小窓が開く。
 * 小窓はクリックの直後でないとブラウザに止められるので、部品は loadSignIn() で先に読んでおく。
 */
export async function requestToken(scope: string): Promise<string> {
  const saved = tokens.get(scope);
  if (saved && saved.expires - Date.now() > MIN_REMAINING_MS) return saved.value;

  await loadSignIn();
  const library = window.google?.accounts?.oauth2;
  if (!library) throw new Error('Google のログイン画面を用意できませんでした');

  const response = await new Promise<TokenResponse>((resolve, reject) => {
    library
      .initTokenClient({
        client_id: googleConfig.clientId,
        scope,
        callback: resolve,
        error_callback: ({ type }) =>
          reject(
            type === 'popup_closed'
              ? new CancelledError()
              : new Error(
                  type === 'popup_failed_to_open'
                    ? 'ログインの小窓を開けませんでした。ポップアップを許可して、もう一度押してください'
                    : 'Google にログインできませんでした',
                ),
          ),
      })
      .requestAccessToken({ prompt: '' });
  });
  if (response.error === 'access_denied') throw new CancelledError();
  if (!response.access_token) throw new Error('Google にログインできませんでした');
  if (!library.hasGrantedAllScopes(response, scope)) {
    throw new Error('読み取りの許可にチェックが入っていませんでした。もう一度押して、許可してください');
  }
  tokens.set(scope, {
    value: response.access_token,
    expires: Date.now() + Number(response.expires_in ?? 3600) * 1000,
  });
  return response.access_token;
}
