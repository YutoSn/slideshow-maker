/**
 * Google フォトの写真・動画を、ブラウザへ中継する。
 *
 * Google フォトのファイル置き場（lh3.googleusercontent.com）は、ログイン情報を付けた
 * ブラウザからの取り込みを許可していない（CORS）。そこで、この中継が代わりに受け取って渡す。
 * 中身もログイン情報も、保存も記録もしない。
 *
 * - 手元で動かすとき: 開発サーバーに組み込まれる（relay/vite-plugin.js）。準備は要らない
 * - 公開ページ: このファイルの中身をそのまま Cloudflare Workers に貼り付ける（docs/google-setup.md）
 */

/** 中継を使ってよいページ。別の場所で公開するときは書き換える */
const ALLOWED_ORIGINS = ['https://yutosn.github.io'];

/** Google のファイル置き場だけに限る。何でも中継できると悪用される */
function isGooglePhotosUrl(text) {
  try {
    const url = new URL(text);
    return (
      url.protocol === 'https:' &&
      url.hostname === 'lh3.googleusercontent.com' &&
      url.port === '' &&
      url.username === ''
    );
  } catch {
    return false;
  }
}

/** ?url= の写真・動画を、受け取ったログイン情報を付けて取りに行き、そのまま流す */
export async function relayDownload(request) {
  if (request.method !== 'GET') return new Response('GET だけを受け付けます', { status: 405 });
  const target = new URL(request.url).searchParams.get('url') ?? '';
  if (!isGooglePhotosUrl(target)) return new Response('中継できない宛先です', { status: 400 });
  const authorization = request.headers.get('Authorization');
  if (!authorization) return new Response('ログイン情報がありません', { status: 401 });

  const upstream = await fetch(target, {
    headers: { Authorization: authorization },
    signal: request.signal,
  });
  const headers = new Headers({ 'Cache-Control': 'no-store' });
  for (const name of ['Content-Type', 'Content-Length']) {
    const value = upstream.headers.get(name);
    if (value && !(name === 'Content-Length' && upstream.headers.has('Content-Encoding'))) {
      headers.set(name, value);
    }
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}

export default {
  async fetch(request) {
    const origin = request.headers.get('Origin') ?? '';
    if (!ALLOWED_ORIGINS.includes(origin)) {
      return new Response('このページからは使えません', { status: 403 });
    }
    const cors = { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          'Access-Control-Allow-Methods': 'GET',
          'Access-Control-Allow-Headers': 'Authorization',
          'Access-Control-Max-Age': '86400',
        },
      });
    }
    let response;
    try {
      response = await relayDownload(request);
    } catch {
      response = new Response('Google フォトから受け取れませんでした', { status: 502 });
    }
    for (const [name, value] of Object.entries(cors)) response.headers.set(name, value);
    return response;
  },
};
