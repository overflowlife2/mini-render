# AI Maintainer Handbook (`AGENTS.md`)

このリポジトリは「導入後の保守・機能追加を AI エージェントに任せる」運用を前提として、モジュールの境界・テスト・検証手順が明確になるよう設計されています。

---

## 1. ディレクトリ構成と主要モジュール

```
mini-render/
├── backend/src/
│   ├── config.ts                 # 環境変数読み込み
│   ├── app.ts                    # Express アプリ構築 & DI (テスト用 override 対応)
│   ├── index.ts                  # エントリポイント & スケジューラ起動
│   ├── demoSeeder.ts             # DEMO_MODE=true 用のサンプルデータ投入
│   ├── db/
│   │   ├── schema.sql.ts         # SQLite テーブル定義
│   │   └── sqlite.ts             # node:sqlite 接続 (WAL, FK, busy_timeout)
│   ├── middleware/authMiddleware.ts
│   ├── routes/                   # Express ルーター (auth, dashboard, app, discovery, webhook, database, settings)
│   ├── services/
│   │   ├── authService.ts
│   │   ├── settingsService.ts
│   │   ├── dockerService.ts      # IDockerDriver (RealDockerDriver / MockDockerDriver)
│   │   ├── caddyService.ts       # 純粋関数 buildCaddyConfig() + CaddyService
│   │   ├── ddnsService.ts        # DuckDNS / Cloudflare / sslip.io / Webhook
│   │   ├── discoveryService.ts   # Docker イベント監視 & ネットワーク自動接続
│   │   ├── dockerfileGen.ts      # Dockerfile 不在時のランタイム自動生成
│   │   ├── appService.ts         # アプリ CRUD & .env 暗号化管理
│   │   ├── deployService.ts      # Git clone/build, Webhook, ゼロダウンタイムスワップ, ロールバック
│   │   ├── cronService.ts        # 1分周期 Cron ランナー & 定期 DB バックアップ
│   │   ├── postgresService.ts    # IPostgresAdminDriver (Real / Mock) + ブランチ/SQL/バックアップ
│   │   └── redisService.ts       # IRedisAdminDriver (Real / Mock) + ACL分離
│   ├── utils/                    # crypto, envParser, cronParser, gitUrl, slug, logger
│   └── __tests__/                # Vitest 単体 & 結合テスト (9ファイル)
├── frontend/src/                 # React 19 + TypeScript + Tailwind v4
├── caddy/                        # Bootstrap Caddyfile & DNS-01 カスタムビルド
├── scripts/                      # OCI セットアップ & バックアップスクリプト
├── Dockerfile                    # ARM64 / AMD64 マルチステージビルド
├── docker-compose.yml            # 本番構成 (Mini-Render + Caddy + PostgreSQL 16 + Redis 7)
└── docker-compose.dns01.yml      # ワイルドカード証明書用オーバーライド
```

---

## 2. 必ず守る開発・検証ルール

コード変更後は、必ず以下をすべて実行してパスすることを確認してからコミットしてください：

```bash
npm test
npm run typecheck
npm run build
```

1. **Docker なしのローカル検証**: `MockDockerDriver` / `MockPostgresAdminDriver` / `MockRedisAdminDriver` により、すべてのテストは Docker デーモン不要で高速に実行できます。`DEMO_MODE=true npm run start` で UI ごとローカル起動もできます。
2. **テストとドライバ境界**: 外部インフラ操作（Docker / Caddy HTTP / DDNS HTTP / PostgreSQL / Redis）を伴うロジックを追加する場合は、必ず既存のドライバインターフェースや fetcher 注入パターンを維持し、Vitest テストを追加してください。

---

## 3. よくある機能追加のレシピ

### 新しい DDNS プロバイダーを追加する場合
1. `backend/src/services/settingsService.ts`: `DdnsProvider` 型にプロバイダー名を追加。
2. `backend/src/routes/settingsRoutes.ts`: `updateSettingsSchema` の `ddns_provider` enum に追加。
3. `backend/src/services/ddnsService.ts`: `syncAll()` 内の分岐に更新ロジックを追加。
4. `frontend/src/types/index.ts` と `frontend/src/pages/SettingsPage.tsx`: 選択肢と入力欄を追加。
5. `backend/src/__tests__/ddnsService.test.ts`: モック `fetcher` を使ったテストを追加。

### 新しい API エンドポイントを追加する場合
1. `backend/src/routes/` の該当ルーターに `zod` バリデーション付きでルートを追加（認証必須にする場合は `app.ts` で `requireAuth` 配下へマウント済みか確認）。
2. `backend/src/__tests__/apiIntegration.test.ts` に結合テストケースを追加。

### SQLite スキーマを変更する場合
1. `backend/src/db/schema.sql.ts` にテーブル・カラムを追加。
2. 既存 DB の互換性が必要な場合は `backend/src/db/sqlite.ts` の `openDatabase()` 内で `PRAGMA table_info(...)` を確認し `ALTER TABLE ... ADD COLUMN` マイグレーションを記述する。

---

## 4. 踏んではいけない地雷 (Pitfalls)

- **GitHub Webhook HMAC**: 署名検証は必ず `express.json({ verify })` で保存した `req.rawBody` (`Buffer`) に対して行うこと。`JSON.stringify(req.body)` を使うと空白差異で署名が壊れます。
- **PostgreSQL 識別子**: SQL 文にユーザー入力を埋め込む際は必ず `toPgIdentifier()` / `isValidPgIdentifier()` (`^[a-z][a-z0-9_]{1,48}$`) を通すこと。
- **シークレット漏洩**: `.env` 値や GitHub PAT、DB パスワードをビルドログ・エラーメッセージ・未認証APIレスポンスに含めないこと（`maskSecrets()` を使用）。
- **Caddy Admin API**: `unix//var/run/caddy/admin.sock|0600` の専用 Unix ソケット (`caddy_admin` ボリューム) でのみ待ち受け、TCP ポートをホストやアプリ用ネットワークへ公開しないこと。
