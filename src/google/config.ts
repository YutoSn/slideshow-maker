/**
 * Google 連携の設定。値はビルド時に環境変数から入る（docs/google-setup.md）。
 * どれもブラウザに渡る前提の値で、秘密ではない。使えるページは Google 側の設定で限る。
 */
const clientId = (import.meta.env.VITE_GOOGLE_CLIENT_ID ?? '').trim();
const apiKey = (import.meta.env.VITE_GOOGLE_API_KEY ?? '').trim();
const relay =
  (import.meta.env.VITE_GOOGLE_PHOTOS_RELAY ?? '').trim() ||
  // 手元の開発サーバーには、中継が組み込まれている（relay/vite-plugin.js）
  (import.meta.env.DEV ? '/__google-photos-relay' : '');

export const googleConfig = {
  clientId,
  apiKey,
  /** Google Cloud のプロジェクト番号。クライアント ID の先頭に入っている */
  appId: clientId.split('-')[0],
  relay,
};

export const canUseDrive = clientId !== '' && apiKey !== '';
export const canUsePhotos = clientId !== '' && relay !== '';
