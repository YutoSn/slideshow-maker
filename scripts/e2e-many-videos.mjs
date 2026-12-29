// 動画の多いプロジェクトで、素材が失われず、デコーダを使いすぎないことを確認する。
// 以前は全部の動画を同時に開いており、時間切れで読めなかった動画が
// 自動保存のときに保存領域からも消えていた。
// - 同時に開く動画は 2 本まで。読み終えたらつないだままにしない
// - 開き直して読めなかった素材も、自動保存で消えず、並び順も保たれる
// - 読めるようになれば、開き直すだけで元に戻る
// - 再生中・停止中とも、つなぐ動画は近くのカットの分だけで、コマも描けている
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const COUNT = Number(process.env.COUNT ?? 16);
const clips = ['clip-a', 'clip-b'].map((name) => readFileSync(`assets/demo-video/${name}.webm`));
const files = Array.from({ length: COUNT }, (_, i) => ({
  name: `v${String(i).padStart(2, '0')}.webm`,
  mimeType: 'video/webm',
  buffer: clips[i % clips.length],
}));

const browser = await chromium.launch({
  executablePath: '/opt/pw-browsers/chromium',
  args: ['--autoplay-policy=no-user-gesture-required'],
});
const page = await (await browser.newContext({ viewport: { width: 1500, height: 1000 } })).newPage();

let failed = false;
const expect = (label, ok, detail = '') => {
  if (!ok) failed = true;
  console.log(`${ok ? 'ok  ' : 'NG  '} ${label}${detail !== '' ? `: ${detail}` : ''}`);
};
page.on('pageerror', (e) => expect('例外が出ない', false, e.message));

await page.addInitScript(() => {
  // 作られた video をすべて覚え、中身がつながっている本数の最大を数える
  const videos = [];
  window.__attached = () => videos.filter((v) => v.hasAttribute('src')).length;
  window.__peak = 0;
  const create = Document.prototype.createElement;
  Document.prototype.createElement = function (name, ...rest) {
    const el = create.call(this, name, ...rest);
    if (String(name).toLowerCase() === 'video') videos.push(el);
    return el;
  };
  const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
  Object.defineProperty(HTMLMediaElement.prototype, 'src', {
    ...src,
    set(value) {
      // 読めない状況を作る（3 本に 1 本を失敗させる）
      const broken =
        sessionStorage.getItem('break') && this instanceof HTMLVideoElement && videos.indexOf(this) % 3 === 0;
      src.set.call(this, broken ? 'data:video/webm;base64,AAAA' : value);
      window.__peak = Math.max(window.__peak, window.__attached());
    },
  });
});

/** 保存されている動画の件数と、並び順 */
const stored = () =>
  page.evaluate(
    () =>
      new Promise((done) => {
        const open = indexedDB.open('slideshow-maker');
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction(['projects', 'media'], 'readonly');
          const projects = tx.objectStore('projects').getAll();
          const keys = tx.objectStore('media').getAllKeys();
          tx.oncomplete = () => {
            db.close();
            done({
              files: keys.result.filter((k) => String(k).includes('/photo/')).length,
              names: projects.result[0]?.photos.map((p) => p.name).join(',') ?? '',
              updatedAt: projects.result[0]?.updatedAt ?? 0,
            });
          };
        };
      }),
  );
const waitForSave = async (after) => {
  for (let i = 0; i < 100; i++) {
    const now = await stored();
    if (now.updatedAt > after) return now;
    await page.waitForTimeout(100);
  }
  return stored();
};
const poolCount = () => page.locator('.tray > li').count();
/** 読み込みが全部済むまで待つ（開発時は復元が 2 回走るので、途中で操作すると上書きされる） */
const waitForPool = async () => {
  await page.waitForSelector('.segments .segment', { timeout: 60000 });
  await page.waitForFunction(() => !document.body.innerText.includes('素材を読み込んでいます'), null, { timeout: 60000 });
};
const names = files.map((f) => f.name).join(',');

await page.goto('http://127.0.0.1:5173/');
await page.setInputFiles('input[type=file][multiple]', files);
await page.waitForFunction((n) => document.querySelectorAll('.tray > li').length === n, COUNT, { timeout: 60000 });
const loading = await page.evaluate(() => ({ peak: window.__peak, left: window.__attached() }));
expect('同時に開く動画は 2 本まで', loading.peak <= 2, `最大 ${loading.peak} 本`);
expect('読み終えたらつないだままにしない', loading.left === 0, `${loading.left} 本`);

await page.setInputFiles('input[type=file][accept="audio/*"]', resolve('assets/demo-audio', process.env.AUDIO_FILE ?? 'click-40s.webm'));
await waitForPool();
await page.waitForTimeout(1800);
const first = await waitForSave(0);
expect('すべて保存される', first.files === COUNT && first.names === names, `${first.files} 件`);

// 動画の情報を持たない、以前の版で保存した形にする（情報があれば、開くときに動画を読み込まない）
await page.evaluate(
  () =>
    new Promise((done) => {
      const open = indexedDB.open('slideshow-maker');
      open.onsuccess = () => {
        const tx = open.result.transaction('media', 'readwrite');
        const store = tx.objectStore('media');
        const keys = store.getAllKeys();
        keys.onsuccess = () => {
          for (const key of keys.result) if (String(key).includes('/meta/')) store.delete(key);
        };
        tx.oncomplete = () => {
          open.result.close();
          done();
        };
      };
    }),
);

// 1/3 の動画が読めない状態で開き直し、自動保存が走るまで待つ
await page.evaluate(() => sessionStorage.setItem('break', '1'));
let opened = Date.now();
await page.reload();
await waitForPool();
const partial = await poolCount();
const saved = await waitForSave(opened);
expect('一部が読めない状態を作れている', partial > 0 && partial < COUNT, `${partial} / ${COUNT}`);
expect('自動保存が走った', saved.updatedAt > opened);
expect('読めなかった素材も保存から消えない', saved.files === COUNT, `${saved.files} 件`);
expect('並び順も保たれる', saved.names === names);
const notice = (await page.textContent('.notice:not(.notice--info)').catch(() => '')) ?? '';
expect('読めなかったことを知らせる', notice.includes('保存した素材は消えていません'), notice.trim());

// 読めるようになれば元に戻る
await page.evaluate(() => sessionStorage.removeItem('break'));
await page.reload();
await waitForPool();
expect('開き直すとすべて戻る', (await poolCount()) === COUNT, `${await poolCount()} 点`);

// 1 カット 2 拍（1 秒）にして、動画が次々に切り替わるようにする
await page
  .locator('.panel--global .field:has-text("1 枚あたりの拍数") input[type=range]')
  .evaluate((el) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '2');
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
await page.waitForTimeout(500);
expect('カットが動画の本数より多い', (await page.locator('.segments .segment').count()) > COUNT);
const played = await page.evaluate(async () => {
  let real = 0;
  let standIn = 0;
  const draw = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (image, ...rest) {
    if (this.canvas.classList.contains('stage')) {
      if (image instanceof HTMLVideoElement) real++;
      else standIn++;
    }
    return draw.call(this, image, ...rest);
  };
  window.__peak = 0;
  const audio = document.querySelector('audio');
  audio.currentTime = 0;
  await audio.play();
  await new Promise((done) => setTimeout(done, 8000));
  audio.pause();
  return { real, standIn, peak: window.__peak };
});
expect('再生中につなぐ動画は 8 本まで', played.peak <= 8, `最大 ${played.peak} 本`);
expect(
  '再生中は動画そのものを描いている',
  played.real > 100 && played.standIn < played.real * 0.02,
  `動画 ${played.real} 回 / 代役 ${played.standIn} 回`,
);

// 停止中に離れたカットを選んでも、代役のままにならず、正しいコマが出る
await page.evaluate(() => {
  const draw = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (image, ...rest) {
    if (this.canvas.classList.contains('stage')) {
      window.__last = image instanceof HTMLVideoElement ? `video:${image.seeking}` : 'stand-in';
    }
    return draw.call(this, image, ...rest);
  };
});
await page.locator('.segments .segment').nth(COUNT - 1).click();
await page.waitForTimeout(1500);
const last = await page.evaluate(() => window.__last);
expect('停止中も、選んだカットの動画のコマが出る', last === 'video:false', last);

await browser.close();
if (failed) {
  console.log('FAILED');
  process.exit(1);
}
console.log('MANY VIDEOS OK');
