# Mini-Render

**OCI Free Tier (Ubuntu ARM64 / AMD64) で動く、セルフホスト PaaS + DBaaS（「Render + NeonDB + Supabase Studio-lite」代替）**

無料枠 PaaS（Render のコールドスタート50秒問題や無料DB制限）や、VPS 上でアプリを増やすたびに DDNS・Nginx・SSL 証明書を手作業で管理する手間をすべて解消するために設計された、単一コントロールプレーン型の軽量 PaaS です。

---

## 主な機能

| カテゴリ | 機能 |
|---|---|
| **PaaS (Render / ECS 代替)** | Web Service / Background Worker / Cron Job の管理・ビルド・起動・停止・再起動 |
| **GitHub Push 自動デプロイ** | HMAC-SHA256 署名検証付き Webhook (`/api/webhooks/github`) ＋ プライベートリポ向け GitHub PAT ＋ ポーリング監視 |
| **Dockerfile 自動生成** | リポジトリに `Dockerfile` が無い場合、Node.js / Python / Go / Static を自動判定してビルド |
| **無停止スワップ & ロールバック** | 新コンテナを起動・ヘルスチェック後に Caddy 経路を切り替え、過去3世代のイメージへワンクリックロールバック |
| **Docker コンテナ自動検出** | ホスト上で既に動いている既存コンテナ（`my-podtube`, `Re-hatena-bookmark` 等）を自動検出し、1クリックで HTTPS 公開または管理アプリへ取り込み |
| **自動 DDNS & SSL (Caddy 2)** | DuckDNS（`*.yourname.duckdns.org` ワイルドカード対応）・Cloudflare DNS・`sslip.io`・カスタム Webhook に対応し、Let's Encrypt 証明書を自動取得・更新 |
| **GUI `.env` 管理** | テーブル編集（マスク/表示切替）・`.env` 一括貼り付け・エクスポート・DB接続URLワンクリック挿入・「保存して即再起動」、保存時は **AES-256-GCM** で暗号化 |
| **DBaaS (NeonDB / Supabase-lite)** | PostgreSQL 16 の分離ロール/DBプロビジョニング、**Neon風データクローンブランチ**、クリック可能なテーブルブラウザ＆SQLコンソール、gzip圧縮バックアップ＆リストア、Redis 7 ACL分離 |
| **ARM64 完全対応** | `node:24-bookworm-slim` + 組み込み `node:sqlite` によりネイティブ C++ ビルド (`node-gyp`) 不要で OCI Ampere ARM64 上で確実にビルド・稼働 |

---

## システム構成図

```mermaid
flowchart LR
  User["ブラウザ / GitHub Webhook / Bot Client"] -->|HTTPS 443 / HTTP 80| Caddy["Caddy 2 (Auto TLS)"]
  Caddy -->|panel.domain| Panel["Mini-Render Control Plane (:3000)"]
  Caddy -->|app1.domain| App1["Managed Web App 1"]
  Caddy -->|discovered.domain| Disc["既存 Docker コンテナ"]
  Panel -->|Admin API (Unix Socket 0600)| Caddy
  Panel -->|Docker Socket| Docker["Docker Engine (ARM64/AMD64)"]
  Panel -->|Metadata + AES-256-GCM| SQLite["node:sqlite (/data/mini-render.sqlite)"]
  App1 -->|mini-render-net| PG["PostgreSQL 16 (共有インスタンス・DB/ロール分離)"]
  App1 -->|mini-render-net| Redis["Redis 7 (ACLネームスペース分離)"]
  Panel -->|Provision / Branch / SQL / Backup| PG
  Panel -->|ACL SetUser| Redis
```

---

## OCI Free Tier (Ubuntu ARM64) へのセットアップ手順

### 1. クイックインストール（自動スクリプト）
まず OCI VCN の TCP 80/443 を外部公開する **前に**、OCI の Ubuntu ARM64 インスタンス（OS 側の `iptables` REJECT ルール解除・2GB Swap 作成・Docker CE 導入・`.env` 乱数生成・起動まで自動で行います）上で実行します。

```bash
git clone https://github.com/<your-account>/mini-render.git
cd mini-render
sudo bash scripts/install-oci.sh
```

### 2. 初回管理者登録（SSH トンネル + セットアップトークン）
初回管理者登録を第三者に奪われないよう、**SSH トンネル経由** で登録を完了させてください（万一ポート 80 が先に開いていても、ワンタイムのセットアップトークンなしでは `/api/auth/setup` が HTTP 403 で拒否されます）。

```bash
# ローカル PC から SSH トンネルを接続
ssh -L 3000:127.0.0.1:3000 ubuntu@<OCIパブリックIP>
```

サーバー上でワンタイムセットアップトークンを確認し、ローカルブラウザで `http://127.0.0.1:3000/` を開いて **ユーザー名・パスワード・セットアップトークン** を入力し、初回管理者アカウントを作成します（完了後、ファイル版のトークンは自動削除されます）。

```bash
# Docker Compose が解釈した SETUP_TOKEN（空・未設定の場合は /data/setup-token）を取得
docker compose exec -T mini-render node -e 'const fs=require("fs");const v=(process.env.SETUP_TOKEN||"").trim();console.log(v&&!v.startsWith("change-me-")?v:fs.readFileSync("/data/setup-token","utf8").trim())'
```

### 3. OCI コンソールの VCN セキュリティリスト設定（初回登録後に公開）
初回管理者の作成が完了したら、OCI 管理画面の **ネットワーキング → 仮想クラウド・ネットワーク (VCN) → サブネット → セキュリティ・リスト** で、以下の **イングレス・ルール** を追加してください。

| ソース CIDR | IP プロトコル | 宛先ポート | 用途 |
|---|---|---|---|
| `0.0.0.0/0` | TCP | `80` | HTTP / Let's Encrypt HTTP-01 認証 |
| `0.0.0.0/0` | TCP | `443` | HTTPS |
| `0.0.0.0/0` | UDP | `443` | HTTP/3 (QUIC) |

> **セキュリティヒント**: 初期セットアップと DDNS + HTTPS の設定が完了したら、管理パネル自体も `https://panel.<your-domain>` からアクセスできるようになり、VCN の 3000番ポート開放は不要です（`docker-compose.yml` でも `127.0.0.1:3000` のみにバインドしています）。

---

## DDNS とワイルドカードサブドメインの設定（アプリごとのDDNS登録から卒業）

### パターンA: DuckDNS（無料・一番簡単・おすすめ）
DuckDNS は 1つドメイン（例: `mitsuo-oci.duckdns.org`）を取得するだけで、`*.mitsuo-oci.duckdns.org` のすべてのサブドメインが自動的に同じ OCI IP に向きます。

1. [DuckDNS](https://www.duckdns.org/) でサブドメイン（例: `mitsuo-oci`）と Token を取得します。
2. Mini-Render の **「ドメイン / DDNS / SSL」** 画面で以下を設定して保存します。
   - ベースドメイン: `mitsuo-oci.duckdns.org`
   - DDNS プロバイダー: `DuckDNS`
   - DuckDNS サブドメイン: `mitsuo-oci`
   - DuckDNS Token: 取得したトークン
   - SSL / TLS モード: `自動 HTTP-01`
3. **「今すぐ DDNS 同期」** → **「Caddy へ強制反映」** をクリックします。
4. 以降は `kakeibo.mitsuo-oci.duckdns.org`、`stock-api.mitsuo-oci.duckdns.org` 等を作るだけで **DNS も SSL 証明書も完全自動** になります。

### パターンB: Cloudflare DNS（独自ドメイン + ワイルドカード証明書）
独自ドメインをお持ちの場合は Cloudflare DNS API を使うと `domain.com` と `*.domain.com` の両方を自動同期できます。DNS-01 ワイルドカード証明書を使う場合は以下のコマンドで Caddy をビルド起動してください：

```bash
# .env に CF_API_TOKEN=xxx を設定した上で実行
docker compose -f docker-compose.yml -f docker-compose.dns01.yml up -d --build
```

### パターンC: `sslip.io`（完全設定不要）
DDNS プロバイダーで `sslip.io` を選ぶと `<パブリックIP>.sslip.io` が自動設定され、外部サービス登録なしで即座にサブドメイン＋HTTPS が使えます。

---

## 既存の Docker コンテナをそのまま自動検出して HTTPS 化する

既に OCI 上で動かしている Docker コンテナ（例: `my-podtube`, `Re-hatena-bookmark`）を壊さずにそのまま公開したい場合：

1. 左メニューの **「Docker 自動検出」** を開きます。
2. ホスト上のコンテナが一覧表示されるので、サブドメインと内部ポートを確認して **「HTTPS 公開」** をクリックします。
3. Mini-Render が自動的にコンテナを `mini-render-net` ネットワークへ接続し、Caddy にルートと SSL 証明書を追加します。

`docker run` 時にラベルを付けるだけで最初から自動公開することも可能です：

```bash
docker run -d --name my-app \
  --label mini-render.enable=true \
  --label mini-render.port=8080 \
  --label mini-render.subdomain=my-app \
  my-image:latest
```

---

## GitHub Push 自動デプロイの設定

1. Mini-Render の **「アプリ管理」 → 「新規アプリ作成」** からリポジトリ URL・ブランチ・ポートを入力して作成します。
2. アプリ詳細画面の **「Webhook / 自動化」** タブに表示される **Payload URL**（`https://panel.<domain>/api/webhooks/github`）と **Secret** をコピーします。
3. GitHub リポジトリの **Settings → Webhooks → Add webhook** に登録（Content type: `application/json`, Event: `Just the push event`）すれば完了です。

---

## DBaaS (PostgreSQL / Redis) と Neon風ブランチ・テーブルブラウザ

1. **「データベース (DBaaS)」** から PostgreSQL または Redis インスタンスを作成します（アプリごとに独立した DB と最小権限ロールを自動発行）。
2. 詳細画面の **「アプリに紐付け」** から対象アプリを選ぶと、`DATABASE_URL` / `REDIS_URL` がアプリの `.env` に暗号化注入され、コンテナを再起動できます。
3. **Neon風ブランチ作成** ボタンを押すと、本番 DB のスキーマとデータをクローンした `staging` DB を即座に複製できます。
4. **テーブルブラウザ & SQL コンソール** タブでは、`public` スキーマのテーブル一覧とカラム型を確認し、クリック1つで `SELECT * FROM "..." LIMIT 50;` を実行できます。

---

## ローカル開発 / デモモード（Docker なしでの動作確認）

手元の PC（Windows / macOS / Linux）に Docker が無くても、`DEMO_MODE=true` でモックドライバ＆サンプルデータ付きで UI と全機能を即座に試せます。

```bash
npm install
npm run build
DEMO_MODE=true PORT=3000 node backend/dist/index.js
```

開発モード（ホットリロード）の場合：

```bash
# ターミナル 1 (Backend)
DEMO_MODE=true npm run dev

# ターミナル 2 (Frontend Vite dev server)
npm run dev:frontend
```

---

## バックアップ

- 管理画面の DB 詳細画面から、DB 単位での手動/定期スケジュール（Cron）バックアップとダウンロード・リストアが可能です。
- ホスト全体のバックアップ（SQLite メタデータ + 全 PostgreSQL DB ダンプ）は以下で実行できます：

```bash
bash scripts/backup-all.sh
```
