// 編集用の軽い動画（プロキシ）を確認する。素材は ffmpeg で作る。
// - 重い動画だけ軽い版を作って保存し、軽い動画はそのまま使う
// - 軽い版の時刻・向きが、元の動画とずれていない
// - プレビューは軽い版、書き出しは元の動画で描く
// - 再生中は作るのを休む
// - 開き直すと、動画を読み込まずに戻り、軽い版も作り直さない
// - 素材を外すと軽い版も消える
// - 容量が足りないときは軽い版だけをあきらめ、元の素材は残す
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'slideshow-proxy-'));
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
/** 左上が明るく、時間とともに全体の明るさが変わる動画。コマの時刻と向きを見分けられる */
const make = (name, size, rate, seconds, extra = []) => {
  // 画素ごとの計算は遅いので、小さく作ってから引き伸ばす
  ffmpeg(
    '-f', 'lavfi',
    '-i', `color=c=black:s=192x108:r=${rate}:d=${seconds},geq=lum='20+150*T/${seconds}+60*lt(X,64)*lt(Y,36)':cb=128:cr=128,scale=${size}:flags=neighbor`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', '-g', String(rate * 2), '-pix_fmt', 'yuv420p',
    ...extra,
    join(dir, name),
  );
};
make('wide.mp4', '1920x1080', 30, 4);
make('fast.mp4', '1920x1080', 60, 4);
make('small.mp4', '640x360', 30, 4);
make('flat.mp4', '1920x1080', 30, 4);
// スマホの縦持ちと同じく、横向きの映像に回転の印だけを付ける
ffmpeg('-display_rotation', '90', '-i', join(dir, 'flat.mp4'), '-c', 'copy', join(dir, 'tall.mp4'));
make('extra.mp4', '1920x1080', 30, 2);
const extra = join(dir, 'extra.mp4');
const names = ['wide.mp4', 'fast.mp4', 'tall.mp4', 'small.mp4'];
const files = names.map((name) => join(dir, name));
const audio = resolve('assets/demo-audio', 'click-10s.webm');

// 普段の使い方と同じく、ディスクに残るプロファイルで開く
const context = await chromium.launchPersistentContext(join(dir, 'profile'), {
  executablePath: '/opt/pw-browsers/chromium',
  args: ['--autoplay-policy=no-user-gesture-required'],
  viewport: { width: 1500, height: 1000 },
});
const page = await context.newPage();

let failed = false;
const expect = (label, ok, detail = '') => {
  if (!ok) failed = true;
  console.log(`${ok ? 'ok  ' : 'NG  '} ${label}${detail !== '' ? `: ${detail}` : ''}`);
};
page.on('pageerror', (e) => expect('例外が出ない', false, e.message));

await page.addInitScript(() => {
  window.__sources = 0;
  const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
  Object.defineProperty(HTMLMediaElement.prototype, 'src', {
    ...src,
    set(value) {
      // カットが並ぶ前に開いた動画 = 素材の読み込みのために開いた動画
      if (this instanceof HTMLVideoElement && !document.querySelector('.segments .segment')) window.__sources++;
      src.set.call(this, value);
    },
  });
  // プレビューと書き出しで、それぞれどの大きさの動画を描いたか
  window.__drawn = { stage: new Set(), export: new Set() };
  const draw = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (image, ...rest) {
    if (image instanceof HTMLVideoElement && this.canvas.width >= 300) {
      const where = this.canvas.classList.contains('stage') ? 'stage' : window.__exporting ? 'export' : null;
      if (where) window.__drawn[where].add(Math.max(image.videoWidth, image.videoHeight));
    }
    return draw.call(this, image, ...rest);
  };
  window.__store = (work) =>
    new Promise((done) => {
      const open = indexedDB.open('slideshow-maker');
      open.onsuccess = () => {
        const tx = open.result.transaction('media', 'readonly');
        const out = work(tx.objectStore('media'));
        tx.oncomplete = () => {
          open.result.close();
          done(out.result);
        };
      };
    });
});

const kinds = async () => {
  const keys = (await page.evaluate(() => window.__store((s) => s.getAllKeys()))).map(String);
  const of = (kind) => keys.filter((k) => k.includes(`/${kind}/`));
  return { photo: of('photo').length, meta: of('meta').length, proxy: of('proxy').length, proxies: of('proxy') };
};
const until = async (check, seconds = 40) => {
  for (let i = 0; i < seconds * 5; i++) {
    if (await check()) return true;
    await page.waitForTimeout(200);
  }
  return false;
};
const working = () => page.evaluate(() => document.body.innerText.match(/動画を軽くしています… 残り (\d+) 本（(\d+)%）/)?.[0] ?? null);
const idle = () =>
  until(async () => !(await working()) && !(await page.evaluate(() => document.body.innerText.includes('素材を読み込んでいます'))));
const ready = () => page.waitForSelector('.segments .segment', { timeout: 60000 });
const beats = (value) =>
  page.locator('.panel--global .field:has-text("1 枚あたりの拍数") input[type=range]').evaluate((el, v) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);

await page.goto('http://127.0.0.1:5173/');
await page.setInputFiles('input[type=file][accept="audio/*"]', audio);
await page.setInputFiles('input[type=file][multiple]', files);
await ready();

// 作っている途中で再生すると、進みが止まる
await until(async () => await working(), 10);
const hold = await page.evaluate(async () => {
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  const text = () => document.body.innerText.match(/残り \d+ 本（\d+%）/)?.[0] ?? 'なし';
  await document.querySelector('audio').play();
  await wait(700); // 流れているぶんが出切るのを待つ
  const before = text();
  await wait(2000);
  const after = text();
  document.querySelector('audio').pause();
  return { before, after };
});
expect('再生中は作るのを休む', hold.before === hold.after && hold.before !== 'なし', `${hold.before} → ${hold.after}`);

expect('作り終わる', await idle());
await until(async () => (await kinds()).proxy === 3, 10);
const made = await kinds();
expect('重い動画だけ軽い版を作って保存する', made.proxy === 3 && !made.proxies.some((k) => k.includes('small')), made.proxies.map((k) => k.split('/').pop()).join(', '));
expect('動画の情報も保存する', made.meta === 4, `${made.meta} 件`);

// 元の動画と軽い版を同じ時刻で並べて比べる
const compared = await page.evaluate(async (list) => {
  const load = async (blob) => {
    const video = document.createElement('video');
    video.muted = true;
    video.src = URL.createObjectURL(blob);
    await new Promise((done) => (video.onloadeddata = done));
    return video;
  };
  const shown = (video) => {
    const frame = new VideoFrame(video);
    const time = frame.timestamp / 1e6;
    frame.close();
    return time;
  };
  const pick = async (video, time) => {
    await new Promise((done) => {
      video.onseeked = done;
      video.currentTime = time;
    });
    // 重いときは、seeked の後も前のコマが残っていることがある
    for (let i = 0; i < 200 && Math.abs(shown(video) - time) > 0.05; i++) await new Promise((done) => setTimeout(done, 5));
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 60;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(video, 0, 0, 60, 60);
    // 四隅の明るさ。時刻と向きのどちらがずれても変わる
    return [[8, 8], [52, 8], [8, 52], [52, 52]].map(([x, y]) => ctx.getImageData(x, y, 1, 1).data[1]);
  };
  const keys = (await window.__store((s) => s.getAllKeys())).map(String);
  const out = [];
  for (const name of list) {
    const get = (kind) => window.__store((s) => s.get(keys.find((k) => k.includes(`/${kind}/${name}`))));
    const files = [await get('photo'), await get('proxy')];
    const [a, b] = await Promise.all(files.map(load));
    let worst = 0;
    const detail = [];
    for (const time of [0.25, 1.51, 2.27, 3.55]) {
      const [x, y] = [await pick(a, time), await pick(b, time)];
      worst = Math.max(worst, ...x.map((v, i) => Math.abs(v - y[i])));
      detail.push(`${time} 秒: 元 ${x}（${shown(a).toFixed(2)}） 軽い版 ${y}（${shown(b).toFixed(2)}）`);
    }
    out.push({ name, from: `${a.videoWidth}x${a.videoHeight}`, to: `${b.videoWidth}x${b.videoHeight}`, worst, detail, gap: Math.abs(a.duration - b.duration) });
  }
  return out;
}, ['wide.mp4', 'fast.mp4', 'tall.mp4']);
for (const { name, from, to, worst, gap, detail } of compared) {
  if (worst > 4) console.log(detail.join('\n'));
  // 明るさは 1 秒で約 44 変わるので、差 4 はおよそ 0.1 秒
  expect(`${name}: 時刻と向きが元と合う`, worst <= 4 && gap < 0.1, `明るさの差 ${worst} / 長さの差 ${gap.toFixed(3)} 秒`);
  expect(`${name}: 長い辺 1280 で向きも同じ`, to === (name === 'tall.mp4' ? '720x1280' : '1280x720'), `${from} → ${to}`);
}

// 開き直す
await page.waitForTimeout(1800);
await page.reload();
await ready();
await page.waitForTimeout(1000);
const opened = await page.evaluate(() => window.__sources);
expect('開き直すとき、素材の読み込みに動画を開かない', opened === 0, `${opened} 本`);
expect('軽い版を作り直さない', (await working()) === null);
expect('素材がそろっている', (await page.locator('.tray > li').count()) === 4);
await beats('4');
await page.waitForTimeout(500);

// プレビューは軽い版で描く
await page.evaluate(async () => {
  window.__drawn.stage.clear();
  const audio = document.querySelector('audio');
  audio.currentTime = 0;
  await audio.play();
  await new Promise((done) => setTimeout(done, 7000));
  audio.pause();
});
const stage = await page.evaluate(() => [...window.__drawn.stage].sort((a, b) => a - b));
expect('プレビューは軽い版で描く', stage.includes(1280) && !stage.includes(1920), stage.join(', '));

// 書き出しは元の動画で描く
await page.evaluate(() => (window.__exporting = true));
const download = page.waitForEvent('download', { timeout: 90000 });
await page.click('button:has-text("動画を書き出す")');
await download;
const exported = await page.evaluate(() => [...window.__drawn.export].sort((a, b) => a - b));
expect('書き出しは元の動画で描く', exported.includes(1920) && !exported.includes(1280), exported.join(', '));

// 素材を外すと、軽い版も情報も消える
await page.locator('.tray > li').first().hover();
await page.locator('.tray__remove').first().click();
await until(async () => (await kinds()).photo === 3, 10);
const removed = await kinds();
expect('素材を外すと、軽い版と情報も消える', removed.photo === 3 && removed.meta === 3 && removed.proxy === 2, JSON.stringify({ ...removed, proxies: undefined }));

// 容量不足を起こす。ブラウザと同じく、書き込みのあとでトランザクションが
// QuotaExceededError で中断される形にする
await page.evaluate(() => {
  const full = new WeakSet();
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (value, key) {
    const request = put.call(this, value, key);
    const fail = () => {
      full.add(this.transaction);
      this.transaction.abort();
    };
    if (window.__full && String(key).includes('/photo/')) {
      // 軽い版が場所を取っているあいだは、元の素材が入らない
      const keys = this.getAllKeys();
      keys.onsuccess = () => keys.result.some((k) => String(k).includes('/proxy/')) && fail();
    } else if (window.__full && String(key).includes('/proxy/')) {
      request.addEventListener('success', fail);
    }
    return request;
  };
  const error = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'error');
  Object.defineProperty(IDBTransaction.prototype, 'error', {
    get() {
      return full.has(this) ? new DOMException('full', 'QuotaExceededError') : error.get.call(this);
    },
  });
  window.__full = true;
});
await page.setInputFiles('input[type=file][multiple]', extra);
await until(async () => (await kinds()).photo === 4, 15);
await idle();
await page.waitForTimeout(2500);
const tight = await kinds();
const message = await page.evaluate(() => document.querySelector('.notice:not(.notice--info)')?.textContent ?? '');
expect(
  '容量が足りないときは軽い版をあきらめ、元の素材は残す',
  tight.photo === 4 && tight.meta === 4 && tight.proxy === 0 && message === '',
  `素材 ${tight.photo} / 軽い版 ${tight.proxy} ${message}`,
);

await context.close();
rmSync(dir, { recursive: true, force: true });
if (failed) {
  console.log('FAILED');
  process.exit(1);
}
console.log('PROXY OK');
