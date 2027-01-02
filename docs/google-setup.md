# Google ドライブ・Google フォトから直接選べるようにする

素材プールに「Google ドライブ」「Google フォト」のボタンを出すための、最初の 1 回だけの設定です。
Google が「どのアプリが写真を読もうとしているか」を確かめるために必要で、**料金はかかりません**。
設定しなくても、ほかの機能はこれまでどおり使えます。

画面の言葉は変わることがあります。同じ場所が見つからないときは、英語の名前（かっこ内）も手がかりにしてください。

| 用意するもの | ドライブ | フォト |
|---|---|---|
| クライアント ID（手順 3） | 必要 | 必要 |
| API キー（手順 4） | 必要 | 不要 |
| 中継（手順 6） | 不要 | 公開ページで使うときだけ |

## 1. プロジェクトを作り、使う機能を有効にする

1. [Google Cloud コンソール](https://console.cloud.google.com/) を開き、プロジェクトを新しく作る（名前は自由）
2. 「API とサービス」→「ライブラリ」（APIs & Services → Library）で、次の 3 つを検索して「有効にする」を押す
   - **Google Drive API**
   - **Google Picker API**（ドライブの選択画面）
   - **Google Photos Picker API**（フォトの選択画面。上とは別のものです）

## 2. ログイン画面を設定する

「Google Auth Platform」を開き、案内に沿って入力します。

1. アプリ名（例: Slideshow Maker）と、自分のメールアドレスを入れる
2. 対象（Audience）は「外部」（External）を選ぶ
3. 作り終えたら「対象」（Audience）の「テストユーザー」（Test users）に、**使う人の Google アカウントを追加する**。自分の分も必要です

公開状態は「テスト中」（Testing）のままで使えます。使えるのは追加した人だけになります。

## 3. クライアント ID を作る

「クライアント」（Clients）→「クライアントを作成」で、種類は「ウェブ アプリケーション」を選びます。
「承認済みの JavaScript 生成元」（Authorized JavaScript origins）に、次を追加します。

- `https://yutosn.github.io`
- `http://localhost`
- `http://localhost:5173`
- `http://127.0.0.1:5173`

できたクライアント ID（`…apps.googleusercontent.com`）を控えます。
一緒に表示されるクライアント シークレットは使いません。どこにも貼らないでください。

## 4. API キーを作る（ドライブ用）

「API とサービス」→「認証情報」→「認証情報を作成」→「API キー」。
このキーは公開ページの中に入る前提のものです。**他人に使われないよう、必ず次の制限を付けます。**

- アプリケーションの制限: 「ウェブサイト」にして、次を追加
  - `https://yutosn.github.io/*`
  - `http://localhost:5173/*`
  - `http://127.0.0.1:5173/*`
  - `https://docs.google.com/*`（選択画面がここから表示されるため。無いと「API キーが無効」と出ます）
- API の制限: **Google Picker API** と **Google Drive API** だけ

## 5. 手元で試す

1. `.env.example` を同じ場所に複製し、名前を `.env.local` にする
2. 手順 3・4 の値を入れる
   ```
   VITE_GOOGLE_CLIENT_ID=（クライアント ID）
   VITE_GOOGLE_API_KEY=（API キー）
   ```
3. アプリを起動し直す（`start.bat` / `start.sh`）

素材プールに 2 つのボタンが出ます。初回のログインでは「このアプリは Google で確認されていません」と出ますが、
自分で作ったアプリなので「続行」で進めます。

フォトの中継は手元の起動に組み込まれているので、手順 6 は要りません。
`.env.local` は GitHub には送られません。

## 6. 公開ページで使う

### フォトの中継を置く（フォトを使うときだけ）

Google フォトは、ページから写真を直接受け取ることを許可していません。
そこで、受け取って渡すだけの小さな中継を、[Cloudflare Workers](https://workers.cloudflare.com/) の無料枠に置きます。

1. Cloudflare に登録し、「Workers」で新しい Worker を作る（見本のままで作成）
2. コードの編集画面を開き、中身をすべて消して、[`relay/google-photos-relay.js`](../relay/google-photos-relay.js) の中身を貼り付け、デプロイする
3. 表示された URL（`https://….workers.dev`）を控える

中継は、写真もログイン情報も保存しません。使えるのは `https://yutosn.github.io` のページだけ、
宛先は Google フォトのファイル置き場だけに限っています。
別の場所で公開するときは、コードの先頭の `ALLOWED_ORIGINS` を書き換えてください。

### GitHub に値を登録する

リポジトリの Settings → Secrets and variables → Actions → **Variables** で、次を追加します。

| 名前 | 値 |
|---|---|
| `GOOGLE_CLIENT_ID` | クライアント ID |
| `GOOGLE_API_KEY` | API キー |
| `GOOGLE_PHOTOS_RELAY` | 中継の URL（フォトを使うときだけ） |

次に公開されるときから、ボタンが出ます。すぐ反映するときは、Actions の「Deploy to GitHub Pages」を手動で実行します。

## うまくいかないとき

| 表示 | 確かめること |
|---|---|
| ボタンが出ない | `.env.local` の名前と場所。保存したあと、アプリを起動し直したか |
| `origin_mismatch`（エラー 400） | 手順 3 の生成元に、いま開いているアドレスが入っているか（末尾の `/` は付けない） |
| `access_denied`（エラー 403） | 手順 2 のテストユーザーに、そのアカウントが入っているか |
| API キーが無効（API developer key is invalid） | 手順 4 のウェブサイトに `https://docs.google.com/*` と、いま開いているアドレスが入っているか |
| ダウンロードが許可されていません | 手順 1 の機能が有効か。ドライブでは、持ち主がダウンロードを禁止していないか |

設定を変えてから効くまで、数分かかることがあります。

## 参考（Google の公式資料）

- [ウェブアプリに Google Picker を組み込む](https://developers.google.com/workspace/drive/picker/guides/web-picker)
- [Google Photos API を使う準備](https://developers.google.com/photos/overview/configure-your-app)
- [フォトの写真・動画を受け取る](https://developers.google.com/photos/picker/guides/media-items)
