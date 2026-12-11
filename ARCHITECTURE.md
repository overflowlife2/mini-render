# Architecture Guide — Mini-Render

Mini-Render は、OCI Free Tier のような単一 VPS (ARM64 / AMD64) 上で最小のメモリフットプリントで稼働するよう設計された **4コンテナ構成** の PaaS + DBaaS です。

## 1. コンテナトポロジ

1. **`mini-render` (Control Plane + UI)**
   - Node.js 24 (`node:24-bookworm-slim`) + Express 4 + ビルド済み React SPA (`frontend/dist`)
   - SQLite (`node:sqlite` / WAL モード) によるメタデータ・暗号化シークレット永続化 (`/data/mini-render.sqlite`)
   - Docker Socket (`/var/run/docker.sock`) + static `docker` CLI によるビルドとコンテナライフサイクル管理
2. **`mini-render-caddy` (Ingress & Auto-SSL)**
   - `caddy:2-alpine` (標準 HTTP-01) または `caddy/Dockerfile.dns01` (`xcaddy` ビルド版 Cloudflare / DuckDNS DNS-01)
   - Admin API (`unix//var/run/caddy/admin.sock|0600`) は専用ボリューム `caddy_admin` 経由で `mini-render` と `caddy` のみで共有し、アプリ用ネットワーク `mini-render-net` には露出しない
   - 起動スクリプト ([caddy/start-caddy.sh](caddy/start-caddy.sh)) により残存ソケット `/var/run/caddy/admin.sock` の削除および旧版 TCP Admin 設定の `/config/caddy/autosave.json` を自動移行（`caddy validate` 検証付き）した上で `--resume` 起動し、`SystemContainerWatcher` が `mini-render-caddy` の Docker `start` イベントを検知して自動再同期するため、Caddy 単体再起動や旧版からのアップグレード時も公開ルートと Unix ソケットを維持する
3. **`mini-render-postgres` (Shared PostgreSQL 16 DBaaS)**
   - アプリごとに専有ユーザー (`NOSUPERUSER NOCREATEDB NOCREATEROLE`) と専用データベースを作成し、`PUBLIC` 権限を剥奪して分離
4. **`mini-render-redis` (Shared Redis 7 DBaaS)**
   - Redis 7 ACL (`ACL SETUSER <user> on resetpass ><pass> resetkeys ~<prefix>:* +@all -@dangerous`) によるキー空間分離
   - `--aclfile /data/users.acl` と `ACL SAVE` により ACL を永続化しつつ、`SystemContainerWatcher` が `mini-render-redis` の Docker `start` イベントを検知して自動再同期するため、Redis 単体再起動時も ACL ユーザーが即時復旧する

---

## 2. デプロイと無停止コンテナ入れ替えフロー

```mermaid
sequenceDiagram
  participant GH as GitHub Webhook
  participant API as Mini-Render API
  participant Q as Per-App Build Queue
  participant D as Docker Engine
  participant C as Caddy Admin API

  GH->>API: POST /api/webhooks/github (HMAC-SHA256)
  API->>API: Verify rawBody HMAC & match repo/branch
  API-->>GH: 202 Accepted (deploymentId)
  API->>Q: Enqueue build (BUILD_CONCURRENCY=1)
  Q->>D: git clone/fetch + docker build -t mini-render/slug:id
  Q->>D: Create & start new container on mini-render-net
  Q->>Q: Wait & optional HTTP healthcheck
  Q->>C: POST /load over Unix Socket (route -> new container)
  Q->>D: Stop & remove previous container
  Q->>D: Prune images older than last 3 succeeded deploys
```

---

## 3. Docker 自動検出 (Auto-Discovery)

`DiscoveryService` は以下の2経路でホスト上のコンテナ変更を検知します：

1. `docker.getEvents()` のリアルタイム購読（`start`, `stop`, `die`, `destroy`, `rename` を 500ms デバウンスでスキャン）
2. 30秒ごとの定期リコンサイル

システムコンテナ（`mini-render`, `mini-render-caddy`, `mini-render-postgres`, `mini-render-redis`, `mini-render.system=true`）と Mini-Render 自身が管理するコンテナ（`mini-render.app-id` ラベル付き）は除外されます。

`mini-render.enable=true` ラベルが付いている場合、または全体設定 `auto_expose_discovered=true` の場合は、自動的に `mini-render-net` へ `network.connect()` した上で `caddyService.sync()` を実行します。

---

## 4. DBaaS 分離とブランチ複製

- **新規 DB**: `toPgIdentifier` で厳格にサニタイズした識別子 (`^[a-z][a-z0-9_]{1,48}$`) のみを許可し、DDL パラメータを生成します。
- **Neon風ブランチ作成**: 親 DB に接続中のアプリがあっても失敗しないよう、`CREATE DATABASE ... TEMPLATE` ではなく `pg_dump --no-owner --no-acl | psql`（ターゲットロールで実行）を採用しています。
- **SQL コンソール**: 管理者ロールではなく、その DB 専用の隔離ロールで接続し、`SET statement_timeout = 10000` を設定して実行します。
- **PostgreSQL 復元契約と検証**:
  - **バックアップ時点へ戻す対象**: スキーマ（カスタムスキーマ含む）、テーブル・シーケンス・ビュー・ルーチン・拡張機能、および全データ（空のステージング DB へ単一トランザクションで復元）。
  - **復元直前のライブ DB から維持する対象**: 単一 `BEGIN ... COMMIT` 切り替えトランザクション内で、DB 所有者 (`datdba`)・接続上限 (`datconnlimit`)・DB レベル権限 (`datacl`、所有者の剥奪状態と `grantor` 委譲チェーンを含む)・DB/ロール単位の実行設定 (`pg_db_role_setting`, `search_path` 等) をステージング DB へ引き継いでから `ALTER DATABASE ... RENAME` でアトミックに切り替えます。これによりバックアップ後に新しいテーブルを追加した状態からの復元や、切り替え途中の接続断でも元の DB 名と権限挙動が保たれます。
  - **実 PostgreSQL 16 契約テスト**: `PG_TEST_HOST=127.0.0.1 PG_TEST_PASSWORD=... npm run test:pg-real` により、上記復元契約全体を実サーバー上でエンドツーエンド検証できます。

---

## 5. セキュリティ設計

- **運用前提・信頼境界**: 単一 VPS 上で管理プレーン (`mini-render`) が `/var/run/docker.sock` を保持し、同一ホスト上で公開 Ingress (Caddy) と共有 DB (PostgreSQL / Redis) を同居させる設計です。自分が管理・運用する信頼済みアプリのセルフホスト用途を前提としており、管理プレーン侵害やホスト障害はホスト全体に影響します（不特定第三者の任意コードを隔離ホストするマルチテナント用途には適しません）。

- **暗号化保存 (Encryption at Rest)**: アプリの `.env` 値、DB/Redis パスワード、GitHub PAT、DDNS トークン、Webhook シークレットはすべて `MASTER_KEY` から `scrypt` 導出した鍵で **AES-256-GCM** 暗号化し、`v1:<iv>:<tag>:<ciphertext>` 形式で SQLite に保存します。
- **認証**: 初回管理者登録 (`POST /api/auth/setup`) はワンタイムの `SETUP_TOKEN`（または `/data/setup-token`）を定数時間比較 (`crypto.timingSafeEqual`) で検証し、登録完了後にトークンを失効・削除します。管理者パスワードはランダムソルト付き `scrypt` + `timingSafeEqual` で検証し、セッションは `HttpOnly; SameSite=Lax` Cookie の HMAC-SHA256 JWT で管理します。
- **ログ秘匿**: `maskSecrets()` により、GitHub PAT や認証ヘッダがビルドログ・エラーメッセージに一切出力されないようマスクします。
