// 書き出しの画質と、演出の初期値を確認する。素材は ffmpeg で作る。
// - 新しいプロジェクトは演出なしで始まる
// - 書き出した動画で、コマが重複したり飛んだりしていない
//   （以前は 3 コマに 1 コマが前のコマの繰り返しになっていた）
// - 標準でも 1080p で、元の動画に十分近い
// - 4K でも書き出せて、MP4 の目次が先頭にある
// - 前から演出を入れていたプロジェクトは、そのまま開き、ボタン 1 つで切れる
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'slideshow-quality-'));
const SECONDS = 4;
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 1 << 30 });
// 上の帯にコマ番号を 2 進数（白黒 8 マス）で入れ、下には細かい模様を動かす
const clip = join(dir, 'clip.mp4');
ffmpeg(
  '-f', 'lavfi', '-i', `testsrc2=s=1920x1080:r=30:d=${SECONDS},noise=alls=6:allf=t`,
  '-f', 'lavfi', '-i', `color=c=black:s=32x8:r=30:d=${SECONDS},geq=lum='235*mod(floor(N/pow(2,floor(X/4))),2)':cb=128:cr=128,scale=1920:120:flags=neighbor`,
  '-filter_complex', '[0][1]overlay=0:0', '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '25M', '-g', '30', '-pix_fmt', 'yuv420p', clip,
);
const audio = join(dir, 'click.wav');
ffmpeg('-f', 'lavfi', '-i', `aevalsrc='0.8*sin(2*PI*900*t)*exp(-40*mod(t,0.5))':s=48000:d=${SECONDS}`, audio);

const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
let failed = false;
const expect = (label, ok, detail = '') => {
  if (!ok) failed = true;
  console.log(`${ok ? 'ok  ' : 'NG  '} ${label}${detail !== '' ? `: ${detail}` : ''}`);
};
/** 素材を入れた新しいページを開く（保存領域もページごとに分かれる） */
const open = async (prepare = () => {}) => {
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 }, acceptDownloads: true });
  const page = await context.newPage();
  page.on('pageerror', (e) => expect('例外が出ない', false, e.message));
  await page.addInitScript(prepare);
  await page.goto('http://127.0.0.1:5173/');
  await page.setInputFiles('input[type=file][accept="audio/*"]', audio);
  await page.setInputFiles('input[type=file][multiple]', clip);
  await page.waitForSelector('.segments .segment', { timeout: 60000 });
  return page;
};
const page = await open();

const field = (label) => page.locator(`.panel--global .field:has-text("${label}")`);
const effects = async () => [
  await field('Ken Burns').locator('input').inputValue(),
  await field('拍に合わせた拡大').locator('input').inputValue(),
  await field('拍で揺らす').locator('input').inputValue(),
  await field('周辺を暗くする').locator('input').inputValue(),
  await field('色味').locator('select').inputValue(),
  await page.locator('.panel--global .field:has(span:text-is("トランジション")) select').inputValue(),
];
const NONE = '0,0,0,0,none,none';
expect('演出なしで始まる', (await effects()).join() === NONE, (await effects()).join());
const off = page.locator('button:has-text("演出をすべてなしにする")');
expect('切るものが無ければ、ボタンは出ない', (await off.count()) === 0);

const save = async (page, quality) => {
  if (quality) await page.selectOption('.transport__quality', quality);
  const wait = page.waitForEvent('download', { timeout: 150000 });
  await page.click('button.primary:has-text("動画を書き出す")');
  const download = await wait;
  const path = join(dir, `${quality ?? 'default'}-${download.suggestedFilename()}`);
  await download.saveAs(path);
  await page.waitForSelector('button.primary:has-text("動画を書き出す")');
  const info = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=width,height,nb_frames,bit_rate', '-of', 'csv=p=0', path]).toString().trim();
  const [width, height, bitRate, frames] = info.split(',').map(Number);
  return { path, width, height, bitRate, frames };
};
/** 帯から、各コマの番号を読む */
const numbers = (path) => {
  const raw = ffmpeg('-i', path, '-vf', "crop=iw:ih/12:0:ih/36,scale=8:1:flags=area,format=gray", '-fps_mode', 'passthrough', '-f', 'rawvideo', '-');
  return Array.from({ length: raw.length / 8 }, (_, f) => [...raw.subarray(f * 8, f * 8 + 8)].reduce((n, v, i) => n + (v > 127 ? 2 ** i : 0), 0));
};

// 時間のかかる 4K は、別のページで同時に進める
const making4k = open().then((other) => save(other, 'ultra'));

// 何も選ばずに書き出す
const plain = await save(page);
/** 頭で待つコマを除いた、各コマの番号と進み方 */
const progress = (path) => {
  const all = numbers(path);
  // 曲の最初の拍が来るまでは、動画は最初のコマで待つ。そこは除いて見る
  const lead = Math.max(0, all.findIndex((n) => n !== all[0]) - 1);
  const seen = all.slice(lead);
  // クリップの頭に戻るところ（カットの切り替わり）以外は、1 コマずつ進むはず
  const steps = seen.slice(1).map((n, i) => n - seen[i]);
  const repeated = steps.filter((s) => s === 0).length;
  const skipped = steps.filter((s) => s > 1).length;
  return { lead, seen, steps, ok: seen.length > 60 && repeated <= 1 && skipped <= 1, text: `${seen.length} コマ中 重複 ${repeated} / 飛び ${skipped}` };
};
expect('初期設定でも 1080p', plain.width === 1920 && plain.height === 1080, `${plain.width}x${plain.height}`);
const { lead, seen, steps, ok, text } = progress(plain.path);
expect('コマが重複しない・飛ばない', ok, text);

// 最初のカットを、元の動画とコマ番号で揃えて比べる
const back = steps.findIndex((s) => s < 0);
const count = Math.min(back < 0 ? seen.length : back + 1, 45);
const pixels = (path, from) =>
  ffmpeg('-i', path, '-vf', `select='between(n,${from},${from + count - 1})',crop=640:360:600:400,format=gray`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-');
const [made, source] = [pixels(plain.path, lead), pixels(clip, seen[0])];
const error = made.reduce((sum, v, i) => sum + (v - source[i]) ** 2, 0) / made.length;
const psnr = 10 * Math.log10(255 ** 2 / error);
expect('標準でも元の動画に近い', made.length === source.length && psnr > 30, `PSNR ${psnr.toFixed(1)}dB / ${(plain.bitRate / 1e6).toFixed(1)}Mbps`);

// 端末が重いと、シーク完了の知らせが来ても前のコマが残っていることがある。
// 知らせを早く出して同じ状態を作り、それでも正しいコマを描くことを確かめる
const hasty = await open(() => {
  const own = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
  Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
    ...own,
    set(time) {
      own.set.call(this, time);
      if (this instanceof HTMLVideoElement) queueMicrotask(() => this.dispatchEvent(new Event('seeked')));
    },
  });
});
const late = progress((await save(hasty, 'light')).path);
expect('コマが出るのが遅れても、古いコマを描かない', late.ok, late.text);

// 演出を入れて保存したプロジェクトは、開き直しても残る。ボタンでまとめて切れる
await page.locator('.panel--global .field:has(span:text-is("トランジション")) select').selectOption('mixed');
await field('色味').locator('select').selectOption('mono');
await page.waitForTimeout(3500);
await page.reload();
await page.waitForSelector('.segments .segment', { timeout: 60000 });
await page.waitForTimeout(1500);
expect('入れた演出は開き直しても残る', (await effects()).slice(4).join() === 'mono,mixed', (await effects()).join());
await off.click();
expect('ボタンでまとめて切れる', (await effects()).join() === NONE, (await effects()).join());

// 4K
const ultra = await making4k;
expect('4K で書き出せる', ultra.width === 3840 && ultra.height === 2160, `${ultra.width}x${ultra.height} ${(ultra.bitRate / 1e6).toFixed(0)}Mbps`);
expect('4K でもコマ数が合う', ultra.frames === plain.frames, `${ultra.frames} コマ`);
const broken = execFileSync('sh', ['-c', `ffmpeg -v error -i '${ultra.path}' -f null - 2>&1`]).toString().trim();
expect('最後まで壊れずに再生できる', broken === '', broken.slice(0, 200));
/** MP4 の最上位の箱の並び */
const boxes = (path) => {
  const fd = openSync(path, 'r');
  const out = [];
  const header = Buffer.alloc(16);
  for (let at = 0; readSync(fd, header, 0, 16, at) >= 8; ) {
    let size = header.readUInt32BE(0);
    if (size === 1) size = Number(header.readBigUInt64BE(8));
    out.push(header.toString('latin1', 4, 8));
    if (size < 8) break;
    at += size;
  }
  closeSync(fd);
  return out;
};
if (ultra.path.endsWith('.mp4')) {
  const order = boxes(ultra.path);
  expect('目次が先頭にある', order.indexOf('moov') >= 0 && order.indexOf('moov') < order.indexOf('mdat'), order.join(' '));
}

await browser.close();
rmSync(dir, { recursive: true, force: true });
if (failed) {
  console.log('FAILED');
  process.exit(1);
}
console.log('EXPORT QUALITY OK');
