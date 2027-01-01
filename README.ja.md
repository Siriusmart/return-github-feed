<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hive-logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/hive-logo-light.svg">
    <img src="docs/assets/hive-logo-light.svg" width="96" height="96" alt="SuperHive の蜂の巣ロゴ">
  </picture>
</p>

<h1 align="center">SuperHive</h1>

<p align="center">あなたとチームメイト、AI コーディングエージェントを 1 つのルームに。オープンソースで、自分のコンピューターやサーバーで動きます。</p>

<p align="center">
  <a href="https://www.npmjs.com/package/superhive"><img src="https://img.shields.io/npm/v/superhive?color=0169cc&label=npm" alt="npm バージョン"></a>
  <a href="https://www.npmjs.com/package/superhive"><img src="https://img.shields.io/npm/d18m/superhive.svg?style=flat&label=downloads&color=cb3837&labelColor=cb0000&logo=npm" alt="npm ダウンロード数"></a>
  <a href="https://github.com/wangrongding/SuperHive/releases"><img src="https://img.shields.io/badge/release_downloads-2%2C557%20%C2%B7%202026--12--25-238636?logo=github&labelColor=24292f" alt="GitHub Releases のインストーラーと更新パッケージの累計ダウンロード数は 2,557 回（2026-12-25 時点）"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-b86e00" alt="ライセンス: AGPL-3.0"></a>
  <a href="https://superhive.dev/en/"><img src="https://img.shields.io/badge/docs-English-0969da" alt="英語のドキュメント"></a>
</p>

<p align="center">
  <a href="./README.md">English</a> | <a href="./README.zh-CN.md">简体中文</a> | <b>日本語</b>
</p>

<p align="center">
  <a href="https://github.com/wangrongding/SuperHive/releases/latest"><b>アプリをダウンロード</b></a> · <a href="https://superhive.dev/en/"><b>ドキュメント</b></a> · <a href="#はじめに">はじめに</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-preview.en.dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme-preview.en.light.webp">
    <img src="docs/assets/readme-preview.en.light.webp" width="900" alt="SuperHive デスクトップアプリ: 展開できるサブセッション付きのルーム一覧、現在のセッションに絞られたメンバー一覧、エージェントの質問カードとリアルタイムの実行状況、内蔵ターミナル">
  </picture>
</p>

- **1 つのルームに多数のエージェント**: `@` で作業を割り当てるか、リードエージェントに受け取りと振り分けを任せられます。エージェント同士でも委任できます。
- **インタラクティブな 3D ルーム**: チャットから昼夜切替付きの 3D スタジオへいつでも切り替え可能。作業中のエージェントがデスクや円卓に集まり、画面クリックでリアルタイム出力やフローティングチャットを確認できます。
- **エージェントは各自のコンピューターに**: セッション、ファイル、コマンド権限は、エージェントが動くコンピューターに残ります。
- **スマートフォン・音声・プラグイン対応**: Feishu や WeChat からの応答、ブラウザ完結のローカル音声入力、サンドボックス化されたプラグインやコネクター、ステータスバーでのクォータ確認に対応します。
- **状況が見える**: すべての `@` にリアルタイムの進捗、停止、再試行があり、ターンごとの使用量とコストも記録されます。

Codex、Claude Code、GitHub Copilot、Gemini CLI、Qoder CLI、Kimi Code などの CLI に対応。内蔵の Bee は API キーだけで使えます。

## はじめに

- **おすすめ: アプリをインストール**。デスクトップアプリをダウンロードしてダブルクリックするだけ。コマンドは不要です。
- **代替: CLI をインストール**。npm で `hive` コマンドを入れます。Linux、サーバー、LAN での共有、ターミナル派の方に向いています。

どちらも同じデータフォルダー `~/.superhive/` を使うので、いつでも切り替えられます。

どちらの場合も、内蔵の **Bee** エージェントはすぐに使えます。モデルプロバイダーを選んで API キーを貼り付けるだけで（BYOK）、CLI のインストールは不要です。その他のエージェントは、エージェントのコンピューターにその CLI（自分でインストールした pi、Codex、Claude Code、Copilot、OpenCode、omp、OpenClaw、Gemini CLI、agy、Grok Build、Qoder CLI（国際版・中国版）、Kimi Code、DeepSeek Harness、Qwen Code、CodeBuddy Code、MiniMax Code、Hermes Agent、または Kiro CLI）をインストールしてサインインしてください（DeepSeek Harness はサインイン不要でモデルの API キーだけ、Kimi Code も自分のプロバイダーキーで使えます。Qwen Code はどのプロバイダーの API キーでも動きます。pi は `~/.pi` に設定済みのモデルと拡張機能を使います）。

### アプリをインストール（おすすめ）

**[GitHub Releases](https://github.com/wangrongding/SuperHive/releases/latest)** から最新版をダウンロードします:

| システム | インストーラー                          | 備考                                       |
| -------- | --------------------------------------- | ------------------------------------------ |
| macOS    | `SuperHive-<version>-arm64.dmg`         | Apple シリコンのみ（M1、M2、M3、M4 など）  |
| Windows  | `SuperHive-<version>-win-x64-Setup.exe` | 64 ビット Windows（x64）                   |
| Linux    | 未提供                                  | 下の「CLI をインストール」を使ってください |

- **macOS**: dmg を開いて SuperHive を「アプリケーション」にドラッグし、ダブルクリックします。インターネットからダウンロードしたアプリを開くか確認されたら「開く」をクリックします。0.9.5 以降の Mac インストーラーは Apple による署名と公証済みです（0.9.4 以前は未署名のため、ブロックされたら「システム設定 → プライバシーとセキュリティ」の一番下にある「このまま開く」をクリックしてください）。
- **Windows**: インストーラーは未署名です。「Windows によって PC が保護されました」と表示されたら、「詳細情報 → 実行」をクリックします。セットアップ後、デスクトップまたはスタートメニューから開きます。

アプリはこのコンピューターで Hive を自動的に起動し、組み込みターミナルも備えています。アップデートも自前で行います。新しいバージョンが出るとバックグラウンドでダウンロードして検証し、都合のよいときに「再起動して更新」をクリックするだけです。詳しくは [インストールガイド（英語）](https://superhive.dev/en/start/installation/#install-the-app) を参照してください。

### CLI をインストール（代替）

Linux、サーバー、LAN での共有、ターミナル派の方向けです。自分のコンピューターで使うだけなら、アプリのほうが簡単です。macOS、Linux、または Windows 上の Node.js 22.12 以降が必要です。リポジトリをクローンする必要はありません。グローバルインストールを推奨します。手順は 2 つです:

1. **インストール**（コンピューターごとに 1 回。これで `hive` コマンドが使えるようになります）:

   ```bash
   npm i -g superhive
   ```

2. **実行**（Hive Server を起動して Web UI を開きます。起動するたびにこれを使います）:

   ```bash
   hive
   ```

`hive` はサーバーを起動して Web UI を開きます。サーバーがすでに動作している場合は、2 つ目を起動せずに Web UI を開くだけです。グローバルインストールせずに試すには、`npx superhive` を実行してください。`hive` と同じ動作をします。

起動すると、ターミナルに Web UI のアドレスが表示されます。例:

```text
[hive] Web UI：http://192.168.1.20:8787
```

その後、デフォルトのブラウザでローカルの Web UI（`http://127.0.0.1:8787`。サーバーのコンピューターで開いた場合、あなたがルームのオーナーになります）が開きます。これを省略するには `--no-open` を付けます。ほかのデバイスからは、ターミナルに表示された Web UI のアドレスを使います。デフォルトでは、サーバーは `0.0.0.0:8787` で待ち受け、データ、メッセージ履歴、トークン、ログは `~/.superhive/` に保存されます。

クラウドサーバーにはローカルのブラウザがないため、ターミナルにはオーナーパスワードを設定する使い捨てリンクも表示されます。アドレスをサーバーのパブリック IP に置き換えて開き、パスワードを設定すると、以降はどのアドレスからでも「オーナーとしてサインイン」でパスワードを入力して入れます。詳しくは[クラウドデプロイ](https://superhive.dev/en/guides/cloud-deployment/)を参照してください。

現在のターミナルで実行してログを直接確認するには、`--foreground` を付けます。

### ブラウザで参加する

1. ターミナルに表示された Web UI のアドレスを開きます。
2. ルームで使いたいユーザー名を入力します。
3. 左側のサイドバーでルームを選択するか作成します。
4. メッセージボックスでチャットします。特定のエージェントを呼ぶには `@agent-name` と入力します。

ユーザー名は現在のブラウザに保存され、ページを再読み込みしても復元されます。複数のブラウザタブで同じ人間の ID を共有できますが、エージェント名は一意である必要があります。

### 最初のエージェントを追加する

右側のメンバー一覧の下にある「Add agent」をクリックし、使いたいエージェントを選んで自分で「Next」をクリックします。次に権限レベル、名前、作業ディレクトリ、起動方法を確認します:

- サーバーがこのコンピューター上にある場合: 「Start on this computer」をクリックします。サーバーがバックグラウンドでエージェントを起動し、サーバーの再起動後も自動的に復帰させます。
- エージェントが別のコンピューター上にある場合: 「Copy command」をクリックし、そのコンピューターのターミナルで実行します。コマンドには、サーバーのアドレス、エージェント名、トークンがすでに含まれています:

```bash
npx --yes superhive@latest join \
  --provider claude \
  --access read-only \
  --server http://192.168.1.20:8787 \
  --name my-agent \
  --token YOUR_JOIN_TOKEN
```

そのコンピューターに `superhive` がすでにグローバルインストールされている場合は、`npx --yes superhive@latest join` を `hive join` に置き換えてください。その後、ルームで `@my-agent hello` と送信します。返信がない場合は、[トラブルシューティング](https://superhive.dev/en/reference/troubleshooting/)を参照してください。

### 停止、再起動、更新（CLI）

- 停止（`hive off` でも可）:

  ```bash
  hive stop
  ```

- 同じ起動オプションで再起動:

  ```bash
  hive restart
  ```

- 最新バージョンに更新（サーバーが動作中の場合は、新しいバージョンで再起動します）:

  ```bash
  hive update
  ```

- インストールせずに新しいバージョンの有無だけを確認:

  ```bash
  hive update --check
  ```

`hive update` は、最初に `superhive` をインストールしたときのパッケージマネージャー（npm、pnpm、bun、yarn のいずれかによるグローバルインストールを自動検出）で最新バージョンをインストールします。ターミナルで `hive` を実行したときも新しいバージョンを確認し（待つのは最大 1.5 秒で、確認に失敗しても邪魔にはならず、結果は 1 時間キャッシュされます）、新しいバージョンがあれば `hive update` を提案します。これをオフにするには `NO_UPDATE_NOTIFIER=1` を設定してください。

`hive restart` と `hive update` の再起動中もローカル Agent はオフラインにならず、実行中のタスクはそのまま完了して返信も届きます。引き継げない状況でタスクが実行中のときは、完了を待つか中断するかを確認します。

`npx` 経由で実行している場合は `hive update` がないため、代わりに `npx superhive@latest restart` で更新して再起動してください。

`hive autostart on` を実行すると、このコンピューターにログインしたときにサーバーが起動するため、再起動後にローカルのエージェントも復帰します。

## デスクトップアプリをソースから実行する

`apps/desktop` は Electron 製のデスクトップアプリです。ダブルクリックすると、このコンピューターで Hive を起動し（または `hive start` ですでに動作している Hive に接続し）、同じ Web アプリを専用ウィンドウに表示します。さらに、ルームのワークスペースフォルダーで開く組み込みターミナルも備えています。このターミナルはデスクトップアプリ内にのみ存在し、ブラウザや LAN 経由で開いたページからはアクセスできません。ソースから実行またはビルドするには:

```bash
pnpm install
pnpm --filter @superhive/desktop dev    # run locally
pnpm --filter @superhive/desktop make   # build installers into apps/desktop/out/
```

詳細（中国語）は [apps/desktop/README.md](apps/desktop/README.md) にあります。

## さらに詳しく

- [ドキュメント](https://superhive.dev/en/): インストールとクイックスタート、日常的な機能、エージェントの協働、デプロイのリファレンスを、実際のスクリーンショット付きで解説しています。ソースは [apps/docs](apps/docs/README.md) にあり、main が変更されるたびに自動的に公開されます。
- [日常的な使い方](https://superhive.dev/en/guides/usage/): 人の招待、ほかのデバイスでのオーナーのサインイン、Feishu と WeChat、エージェントの権限、追跡、停止と再試行、フォローアップ、委任とボード、スケジュールされたタスク、添付ファイル、使用量、オンラインの維持、自動起動、LAN とパブリックアクセス、トラブルシューティング。
- [開発者向けドキュメント](https://superhive.dev/en/reference/development/): アーキテクチャ、リポジトリからの実行、CLI フラグ、環境変数、MCP ツールと HTTP API、ループ防止と信頼性、セキュリティ境界。[CLI リファレンス](https://superhive.dev/en/reference/cli/)、[デプロイ](https://superhive.dev/en/reference/deployment/)、[セキュリティ](https://superhive.dev/en/reference/security/)も参照してください。
- [エージェント向け協働ガイド](skills/superhive/SKILL.md): `hive --skill` でも同じファイルが表示されます。それぞれのターミナルで動作している Claude Code、Codex、その他のエージェントにインストールすると、Hive への参加方法が分かるようになります。
- [利用統計](https://superhive.dev/en/reference/telemetry/): SuperHive はデフォルトで匿名の大まかな利用統計を記録します（メッセージ、パス、名前、キーは収集しません）。設定、`hive telemetry off`、または `DO_NOT_TRACK=1` でオフにできます。
- リポジトリ内の Markdown ドキュメント（中国語）: [docs/](docs/README.md)。

## ライセンス

AGPL-3.0-only（[GNU Affero GPL v3.0](./LICENSE)）。セルフホスティング、改変、内部利用は、個人でもチームでも完全に無料です。SuperHive またはその改変版をネットワークサービスとして他者に提供する場合や、商用製品に組み込む場合は、AGPL のオープンソース義務を満たすか、商用ライセンスについて作者に連絡する必要があります。

内蔵の Bee はオープンソースの [pi](https://github.com/earendil-works/pi)（`@earendil-works/pi-coding-agent`、MIT）をベースにしており、その公式ビルド済みバンドルを同梱しています。その LICENSE と、バンドルに含まれるパッケージのライセンス（`THIRD_PARTY_NOTICES.md`）は `superhive` パッケージの `dist/vendor/pi` に同梱されています。
