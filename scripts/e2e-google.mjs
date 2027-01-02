// Google ドライブ・Google フォトからの取り込みを確認する。素材は ffmpeg で作る。
// Google 側（ログイン・選択画面・API）は模擬する。フォトの中継は本物のコードを通す。
// 設定を変えて確かめるため、開発サーバーは自分で起動する（npm run dev は要らない）。
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import worker from '../relay/google-photos-relay.js';

const dir = mkdtempSync(join(tmpdir(), 'slideshow-google-'));
const ffmpeg = (name, ...args) => {
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...args, join(dir, name)]);
  return readFileSync(join(dir, name));
};
const photo = (name, color) => ffmpeg(name, '-f', 'lavfi', '-i', `color=${color}:s=640x480`, '-frames:v', '1');
const red = photo('red.jpg', 'red');
const green = photo('green.jpg', 'green');
const video = ffmpeg('clip.mp4', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=2', '-pix_fmt', 'yuv420p', '-metadata', 'creation_time=2030-01-01T00:00:00Z');
const song = ffmpeg('song.mp3', '-f', 'lavfi', '-i', "aevalsrc='0.8*sin(2*PI*900*t)*exp(-40*mod(t,0.5))':s=44100:d=6");

let failed = false;
const expect = (label, ok, detail = '') => {
  if (!ok) failed = true;
  console.log(`${ok ? 'ok  ' : 'NG  '} ${label}${!ok && detail !== '' ? `: ${detail}` : ''}`);
};

// --- 公開ページ用の中継 -------------------------------------------
const FILE = 'https://lh3.googleusercontent.com/ppa/abc=d';
const upstream = []; // 中継が Google へ出した要求
const realFetch = globalThis.fetch;
const files = { 'https://lh3.googleusercontent.com/ppa/p1=d': [green, 'image/jpeg'], 'https://lh3.googleusercontent.com/ppa/v1=dv': [video, 'video/mp4'], [FILE]: [red, 'image/jpeg'] };
let flaky = 1; // 最初の 1 回だけ 503 を返す
globalThis.fetch = async (url, init) => {
  if (!String(url).includes('googleusercontent')) return realFetch(url, init);
  upstream.push({ url: String(url), authorization: init.headers.Authorization });
  if (String(url).includes('p1') && flaky-- > 0) return new Response('busy', { status: 503 });
  const [body, type] = files[url] ?? [];
  return body ? new Response(body, { headers: { 'Content-Type': type } }) : new Response('', { status: 404 });
};
const ask = (target, { origin = 'https://yutosn.github.io', method = 'GET', auth = 'Bearer t' } = {}) =>
  worker.fetch(new Request(`https://relay.test/?url=${encodeURIComponent(target)}`, { method, headers: { Origin: origin, ...(auth && { Authorization: auth }) } }));
const preflight = await ask(FILE, { method: 'OPTIONS', auth: '' });
expect('中継: 事前確認に、ログイン情報を付けてよいと答える', preflight.status === 204 && preflight.headers.get('Access-Control-Allow-Headers') === 'Authorization' && preflight.headers.get('Access-Control-Allow-Origin') === 'https://yutosn.github.io');
const passed = await ask(FILE);
expect('中継: 中身をそのまま渡す', passed.status === 200 && Buffer.from(await passed.arrayBuffer()).equals(red) && passed.headers.get('Access-Control-Allow-Origin') !== null);
expect('中継: ほかのページからは使えない', (await ask(FILE, { origin: 'https://evil.example' })).status === 403);
expect('中継: ログイン情報が無ければ断る', (await ask(FILE, { auth: '' })).status === 401);
const before = upstream.length;
for (const target of ['https://example.com/a', 'http://lh3.googleusercontent.com/a', 'https://lh3.googleusercontent.com.evil.example/a', 'https://a@lh3.googleusercontent.com/a', 'https://lh3.googleusercontent.com:8443/a', 'x']) {
  expect(`中継: Google のファイル置き場以外は断る（${target}）`, (await ask(target)).status === 400);
}
expect('中継: 断った宛先へは通信しない', upstream.length === before);

// --- アプリ -------------------------------------------------------
const serve = async (port, env) => {
  for (const key of ['CLIENT_ID', 'API_KEY', 'PHOTOS_RELAY']) process.env[`VITE_GOOGLE_${key}`] = env[key] ?? '';
  const server = await createServer({ server: { port, host: '127.0.0.1', strictPort: true }, cacheDir: join(dir, `cache-${port}`), logLevel: 'error' });
  await server.listen();
  return server;
};
const server = await serve(5181, { CLIENT_ID: '123456-abc.apps.googleusercontent.com', API_KEY: 'test-key' });
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
const page = await context.newPage();
page.on('pageerror', (e) => expect('例外が出ない', false, e.message));

const script = (body) => ({ contentType: 'text/javascript', body });
const loaded = [];
await context.route('https://accounts.google.com/**', (r) => {
  loaded.push('signin');
  return r.fulfill(script(`window.google = Object.assign(window.google ?? {}, { accounts: { oauth2: {
    hasGrantedAllScopes: () => true,
    initTokenClient: (o) => ({ requestAccessToken: () => {
      (window.__asked ??= []).push(o.scope + ' ' + o.client_id);
      const mode = window.__login; window.__login = undefined;
      setTimeout(() => mode ? o.error_callback({ type: mode }) : o.callback({ access_token: 'token-' + o.scope.split('/').pop(), expires_in: 3600 }), 20);
    } }),
  } } });`));
});
await context.route('https://apis.google.com/**', (r) => r.fulfill(script(`window.gapi = { load: (n, o) => {
  const chain = (log) => new Proxy({}, { get: (_, k) => (...a) => { log.push([k, ...a]); return chain.self; } });
  class DocsView { constructor() { return new Proxy(this, { get: (t, k, self) => () => self }); } }
  class PickerBuilder { constructor() { const set = window.__picker = {}; return new Proxy(this, { get: (t, k, self) => k === 'build'
    ? () => ({ setVisible() { setTimeout(() => { set.setCallback({ action: 'loaded' }); set.setCallback(window.__choose); }, 50); } })
    : (v) => { set[k] = v; return self; } }); } }
  window.google = Object.assign(window.google ?? {}, { picker: { DocsView, PickerBuilder, ViewId: { DOCS: 'all' }, DocsViewMode: { LIST: 'list' }, Feature: { MULTISELECT_ENABLED: 'multi' }, Action: { PICKED: 'picked', CANCEL: 'cancel', ERROR: 'error' } } });
  o.callback();
} };`)));

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization', 'Access-Control-Allow-Methods': 'GET,POST,DELETE' };
const calls = [];
const json = (r, body) => r.fulfill({ headers: cors, contentType: 'application/json', body: JSON.stringify(body) });
const drive = {
  red: { name: '赤.jpg', mimeType: 'image/jpeg', body: red },
  clip: { name: 'clip.mp4', mimeType: 'video/mp4', body: video },
  song: { name: 'song.mp3', mimeType: 'audio/mpeg', body: song },
  locked: { name: 'locked.jpg', mimeType: 'image/jpeg', status: 403 },
};
let polls = 0;
await context.route('https://www.googleapis.com/**', (r) => {
  const url = new URL(r.request().url());
  if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 200, headers: cors });
  calls.push({ url: url.href, auth: r.request().headers().authorization });
  const file = drive[url.pathname.split('/').pop()];
  if (url.searchParams.get('alt') !== 'media') return json(r, { name: file.name, mimeType: file.mimeType, size: String(file.body?.length ?? 9), modifiedTime: '2024-05-01T00:00:00Z' });
  return file.status ? r.fulfill({ status: file.status, headers: cors }) : r.fulfill({ headers: cors, contentType: file.mimeType, body: file.body });
});
await context.route('https://photospicker.googleapis.com/**', (r) => {
  const url = new URL(r.request().url());
  const method = r.request().method();
  if (method === 'OPTIONS') return r.fulfill({ status: 200, headers: cors });
  calls.push({ url: url.href, method, auth: r.request().headers().authorization });
  const pollingConfig = { pollInterval: '0.2s', timeoutIn: '60s' };
  if (method === 'POST') return json(r, { id: 's1', pickerUri: 'https://photos.google.com/picker/s1', pollingConfig });
  if (method === 'DELETE') return json(r, {});
  if (url.pathname.endsWith('/sessions/s1')) return json(r, { id: 's1', mediaItemsSet: ++polls >= 3, pollingConfig });
  const item = (id, type, filename, createTime, extra) => ({ id, type, createTime, mediaFile: { baseUrl: `https://lh3.googleusercontent.com/ppa/${id}`, filename, mimeType: type === 'VIDEO' ? 'video/mp4' : 'image/heic', ...extra } });
  return url.searchParams.get('pageToken')
    ? json(r, { mediaItems: [item('v1', 'VIDEO', 'IMG_2.MOV', '2021-02-02T00:00:00Z', { mediaFileMetadata: { videoMetadata: { processingStatus: 'READY' } } }), item('v2', 'VIDEO', 'IMG_3.MOV', '2021-02-02T00:00:00Z', { mediaFileMetadata: { videoMetadata: { processingStatus: 'PROCESSING' } } })] })
    : json(r, { mediaItems: [item('p1', 'PHOTO', 'IMG_1.HEIC', '2021-01-01T00:00:00Z')], nextPageToken: 'next' });
});
await context.route('https://photos.google.com/**', (r) => r.fulfill({ contentType: 'text/html', body: 'picker' }));

await page.goto('http://127.0.0.1:5181/');
const driveButton = page.locator('button:has-text("Google ドライブ")');
const photosButton = page.locator('button:has-text("Google フォト")');
await driveButton.waitFor();
expect('使うまでは Google の部品を読み込まない', loaded.length === 0);
const titles = () => page.$$eval('.tray__assign', (els) => els.map((e) => e.title.replace(/.*?(\S+\.\w+).*\n/, '$1 ')));
const count = (n) => page.waitForFunction((n) => document.querySelectorAll('.tray__item').length === n, n, { timeout: 30000 }).then(() => true, () => false);
const text = () => page.textContent('.google');

// やめたとき・小窓が止められたとき
await page.evaluate(() => (window.__login = 'popup_closed'));
await driveButton.click();
await page.waitForFunction(() => !document.querySelector('.google button').disabled);
expect('ログインをやめても、失敗とは言わない', (await text()) === 'Google ドライブGoogle フォト', await text());
await page.evaluate(() => (window.__login = 'popup_failed_to_open'));
await driveButton.click();
await page.waitForSelector('.google:has-text("ポップアップを許可")');
await page.evaluate(() => (window.__choose = { action: 'cancel' }));
await driveButton.click();
await page.waitForFunction(() => window.__picker && !document.querySelector('.google button').disabled);
expect('選択画面を閉じただけなら、何も起きない', calls.length === 0 && (await text()) === 'Google ドライブGoogle フォト', await text());

// ドライブ
await page.evaluate(() => (window.__choose = { action: 'picked', docs: ['red', 'clip', 'song', 'locked'].map((id) => ({ id, name: `${id}.x` })) }));
await driveButton.click();
await page.waitForSelector('.google:has-text("3 件を取り込みました")', { timeout: 30000 });
expect('ドライブ: 写真と動画が素材に入る', await count(2), (await titles()).join());
expect('ドライブ: 音源は曲になる', await page.waitForSelector('.segments .segment', { timeout: 30000 }).then(() => true, () => false) && (await page.textContent('.panel:has(.dropzone)')).includes('song.mp3'));
expect('ドライブ: 取り込めないものは名前と理由を出す', (await text()).includes('locked.x（ダウンロードが許可されていません）'), await text());
const picker = await page.evaluate(() => ({ ...window.__picker, setCallback: null }));
expect('ドライブ: 選択画面に設定が渡る', picker.setAppId === '123456' && picker.setDeveloperKey === 'test-key' && picker.setOAuthToken === 'token-drive.file' && picker.enableFeature === 'multi', JSON.stringify(picker));
expect('ドライブ: ログイン情報は URL に入れない', calls.every((c) => c.auth === 'Bearer token-drive.file' && !c.url.includes('token')));
await driveButton.click();
await page.waitForSelector('.google:has-text("3 件を取り込みました")', { timeout: 30000 });
await page.waitForTimeout(1000);
expect('ドライブ: 同じものを選び直しても増えない', (await titles()).length === 2, (await titles()).join());
const asked = await page.evaluate(() => window.__asked);
expect('一度ログインしたら、続けて使える', asked.length === 4 - 1 && asked[0].startsWith('https://www.googleapis.com/auth/drive.file '), asked.join());

// フォト
calls.length = 0;
upstream.length = 0;
await photosButton.click();
const open = page.locator('button:has-text("フォトを開いて選ぶ")');
await open.waitFor();
expect('フォト: 選ぶ前に、動画が圧縮された版になると知らせる', (await text()).includes('動画は圧縮された版'));
await page.locator('.google').screenshot({ path: join(process.env.SHOTS_DIR ?? dir, 'google-photos.png') });
const [tab] = await Promise.all([context.waitForEvent('page'), open.click()]);
expect('フォト: 選ぶ画面が別のタブで開き、終わると閉じる指定になっている', tab.url() === 'https://photos.google.com/picker/s1/autoclose', tab.url());
await tab.close();
await page.waitForSelector('.google:has-text("2 件を取り込みました")', { timeout: 30000 });
expect('フォト: 写真と動画が素材に入る', await count(4), (await titles()).join());
const all = (await titles()).join(' / ');
expect('フォト: 届いた形式に名前を合わせ、撮影日時は Google の記録を使う', all.includes('IMG_1.jpg 撮影 2021/01/01') && all.includes('IMG_2.mp4 撮影 2021/02/02'), all);
expect('フォト: 混雑（503）はやり直す', upstream.filter((u) => u.url.endsWith('p1=d')).length === 2);
expect('フォト: 写真は元の大きさ、動画は動画として受け取る', upstream.some((u) => u.url.endsWith('p1=d')) && upstream.some((u) => u.url.endsWith('v1=dv')) && !upstream.some((u) => u.url.includes('v2')));
expect('フォト: 中継に渡すログイン情報はフォト用だけ', upstream.every((u) => u.authorization === 'Bearer token-photospicker.mediaitems.readonly'));
expect('フォト: 処理中の動画は理由を出して飛ばす', (await text()).includes('IMG_3.MOV（Google フォト側で動画を処理中'), await text());
await page.waitForTimeout(300);
expect('フォト: 使い終わった選択画面を片付ける', calls.some((c) => c.method === 'DELETE'));

// 中止
polls = -1000;
calls.length = 0;
await photosButton.click();
await open.waitFor();
await page.click('.google button:has-text("中止")');
await page.waitForFunction(() => ![...document.querySelectorAll('.google button')].some((b) => b.disabled));
await page.waitForTimeout(300);
expect('フォト: 待っているあいだに中止できる', calls.some((c) => c.method === 'DELETE') && !(await text()).includes('取り込みました'), await text());
await server.close();

// 設定していないとき
const plain = await serve(5182, {});
await page.goto('http://127.0.0.1:5182/');
await page.waitForSelector('.dropzone');
expect('設定していなければ、ボタンを出さず案内する', (await driveButton.count()) + (await photosButton.count()) === 0 && (await page.textContent('.panel:has(.dropzone)')).includes('docs/google-setup.md'));
await plain.close();

await browser.close();
rmSync(dir, { recursive: true, force: true });
if (failed) {
  console.log('FAILED');
  process.exit(1);
}
console.log('GOOGLE OK');
process.exit(0);
