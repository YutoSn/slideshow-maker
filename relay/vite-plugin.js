import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { relayDownload } from './google-photos-relay.js';

/** 手元の開発サーバーに、Google フォトの中継を組み込む（公開ページ用と同じ処理を使う） */
export function googlePhotosRelay() {
  return {
    name: 'google-photos-relay',
    configureServer(server) {
      server.middlewares.use('/__google-photos-relay', async (req, res) => {
        const abort = new AbortController();
        // 取り込みを中止したら、Google からの受け取りもやめる
        res.on('close', () => abort.abort());
        try {
          const response = await relayDownload(
            new Request(new URL(req.url ?? '/', 'http://localhost'), {
              method: req.method,
              headers: req.headers.authorization ? { Authorization: req.headers.authorization } : {},
              signal: abort.signal,
            }),
          );
          res.writeHead(response.status, Object.fromEntries(response.headers));
          if (response.body) await pipeline(Readable.fromWeb(response.body), res);
          else res.end();
        } catch {
          if (res.headersSent) res.destroy();
          else res.writeHead(502).end('Google フォトから受け取れませんでした');
        }
      });
    },
  };
}
