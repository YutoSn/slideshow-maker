import { CancelledError, loadScript, requestToken } from './auth';
import { googleConfig } from './config';
import { downloadAll, fetchWithToken, type ImportOptions, type ImportResult } from './download';

/** 利用者が選んだファイルだけを読める、いちばん狭い許可 */
const SCOPE = 'https://www.googleapis.com/auth/drive.file';

/** 選択画面に出す種類。アプリが読める写真・動画・音源だけにする */
const MIME_TYPES = [
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'image/heic', 'image/heif',
  'video/mp4', 'video/quicktime', 'video/webm', 'video/x-m4v',
  'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/x-m4a', 'audio/aac', 'audio/wav', 'audio/x-wav',
  'audio/ogg', 'audio/flac', 'audio/x-flac',
].join(',');

interface PickerView {
  setLabel(label: string): PickerView;
  setMimeTypes(types: string): PickerView;
  setMode(mode: string): PickerView;
  setIncludeFolders(on: boolean): PickerView;
  setSelectFolderEnabled(on: boolean): PickerView;
  setParent(id: string): PickerView;
  setOwnedByMe(on: boolean): PickerView;
}

interface PickerBuilder {
  addView(view: PickerView): PickerBuilder;
  enableFeature(feature: string): PickerBuilder;
  setOAuthToken(token: string): PickerBuilder;
  setDeveloperKey(key: string): PickerBuilder;
  setAppId(id: string): PickerBuilder;
  setLocale(locale: string): PickerBuilder;
  setTitle(title: string): PickerBuilder;
  setCallback(callback: (data: { action: string; docs?: PickedDoc[] }) => void): PickerBuilder;
  build(): { setVisible(on: boolean): void; dispose?(): void };
}

interface PickerLibrary {
  PickerBuilder: new () => PickerBuilder;
  DocsView: new (viewId: string) => PickerView;
  ViewId: { DOCS: string };
  DocsViewMode: { LIST: string };
  Feature: { MULTISELECT_ENABLED: string };
  Action: { PICKED: string; CANCEL: string; ERROR: string };
}

interface PickedDoc {
  id: string;
  name: string;
}

interface DriveFile {
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
}

interface GoogleApi {
  load(
    name: string,
    options: { callback: () => void; onerror: () => void; timeout: number; ontimeout: () => void },
  ): void;
}

async function loadPicker(): Promise<PickerLibrary> {
  await loadScript('https://apis.google.com/js/api.js');
  const { gapi } = window as unknown as { gapi: GoogleApi };
  await new Promise<void>((resolve, reject) => {
    const fail = () => reject(new Error('Google ドライブの選択画面を読み込めませんでした'));
    gapi.load('picker', { callback: resolve, onerror: fail, timeout: 20_000, ontimeout: fail });
  });
  return (window as unknown as { google: { picker: PickerLibrary } }).google.picker;
}

/** ログインのあと待たせないよう、選択画面の部品を先に読んでおく */
export function prepareDrive(): void {
  void loadPicker().catch(() => undefined);
}

function showPicker(picker: PickerLibrary, token: string): Promise<PickedDoc[]> {
  const view = (label: string) =>
    new picker.DocsView(picker.ViewId.DOCS)
      .setLabel(label)
      .setMimeTypes(MIME_TYPES)
      .setSelectFolderEnabled(false)
      // 選ぶ前のファイルの縮小画像は読めない（許可の範囲が狭いため）ので、一覧で出す
      .setMode(picker.DocsViewMode.LIST);
  return new Promise((resolve, reject) => {
    const dialog = new picker.PickerBuilder()
      .addView(view('マイドライブ').setIncludeFolders(true).setParent('root'))
      .addView(view('すべてのファイル'))
      .addView(view('共有されたもの').setIncludeFolders(true).setOwnedByMe(false))
      .enableFeature(picker.Feature.MULTISELECT_ENABLED)
      .setOAuthToken(token)
      .setDeveloperKey(googleConfig.apiKey)
      .setAppId(googleConfig.appId)
      .setLocale('ja')
      .setTitle('写真・動画・音源を選ぶ')
      .setCallback(({ action, docs }) => {
        if (action === picker.Action.PICKED) resolve(docs ?? []);
        else if (action === picker.Action.CANCEL) reject(new CancelledError());
        else if (action === picker.Action.ERROR) {
          reject(new Error('Google ドライブの選択画面を開けませんでした'));
        } else return;
        dialog.dispose?.();
      })
      .build();
    dialog.setVisible(true);
  });
}

/** Google ドライブから選んで取り込む。元のファイルをそのまま受け取る */
export async function importFromDrive(options: ImportOptions): Promise<ImportResult> {
  const token = await requestToken(SCOPE);
  const docs = await showPicker(await loadPicker(), token);

  return downloadAll(
    docs.map((doc) => async () => {
      const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(doc.id)}?supportsAllDrives=true`;
      const info = (await (
        await fetchWithToken(`${url}&fields=name,mimeType,size,modifiedTime`, token, {
          signal: options.signal,
        })
      ).json()) as DriveFile;
      return {
        name: info.name,
        url: `${url}&alt=media`,
        size: info.size === undefined ? undefined : Number(info.size),
        // 更新日時をそろえておくと、同じファイルを選び直しても二重に入らない
        toFile: (body: Blob) =>
          new File([body], info.name, {
            type: info.mimeType,
            lastModified: Date.parse(info.modifiedTime ?? '') || 0,
          }),
      };
    }),
    docs.map((doc) => doc.name),
    token,
    options,
  );
}
