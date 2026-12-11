import React, { useEffect, useState } from 'react';
import {
  Database,
  GitBranch,
  Link2,
  Plus,
  Trash2,
} from 'lucide-react';
import { apiRequest, formatBytes, formatDateTime } from '../api/client';
import { Modal } from '../components/Modal';
import { StatusBadge } from '../components/StatusBadge';
import type { AppRecord, ManagedDatabaseRecord } from '../types';

interface DatabasesPageProps {
  onSelectDatabase: (dbId: string) => void;
}

export const DatabasesPage: React.FC<DatabasesPageProps> = ({ onSelectDatabase }) => {
  const [databases, setDatabases] = useState<ManagedDatabaseRecord[]>([]);
  const [apps, setApps] = useState<AppRecord[]>([]);
  const [loading, setLoading] = useState(true);

  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState('');
  const [newEngine, setNewEngine] = useState<'postgres' | 'redis'>('postgres');
  const [newSchedule, setNewSchedule] = useState('0 3 * * *');
  const [creating, setCreating] = useState(false);

  const [branchTarget, setBranchTarget] = useState<ManagedDatabaseRecord | null>(null);
  const [branchName, setBranchName] = useState('staging');

  const [linkTarget, setLinkTarget] = useState<ManagedDatabaseRecord | null>(null);
  const [linkAppId, setLinkAppId] = useState('');
  const [linkEnvKey, setLinkEnvKey] = useState('DATABASE_URL');
  const [linkRestart, setLinkRestart] = useState(true);

  const load = async () => {
    setLoading(true);
    try {
      const [dbRes, appRes] = await Promise.all([
        apiRequest<{ databases: ManagedDatabaseRecord[] }>('/api/databases'),
        apiRequest<{ apps: AppRecord[] }>('/api/apps'),
      ]);
      setDatabases(dbRes.databases);
      setApps(appRes.apps);
      if (appRes.apps.length > 0 && !linkAppId) {
        setLinkAppId(appRes.apps[0].id);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    try {
      const res = await apiRequest<{ database: ManagedDatabaseRecord }>('/api/databases', {
        method: 'POST',
        body: JSON.stringify({
          name: newName,
          engine: newEngine,
          backupSchedule: newEngine === 'postgres' ? newSchedule : '',
        }),
      });
      setShowCreate(false);
      setNewName('');
      await load();
      onSelectDatabase(res.database.id);
    } finally {
      setCreating(false);
    }
  };

  const handleBranch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!branchTarget) return;
    const res = await apiRequest<{ database: ManagedDatabaseRecord }>(
      `/api/databases/${branchTarget.id}/branch`,
      {
        method: 'POST',
        body: JSON.stringify({ branchName }),
      },
    );
    setBranchTarget(null);
    await load();
    onSelectDatabase(res.database.id);
  };

  const handleLink = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!linkTarget || !linkAppId) return;
    await apiRequest(`/api/databases/${linkTarget.id}/link`, {
      method: 'POST',
      body: JSON.stringify({
        appId: linkAppId,
        envKey: linkEnvKey,
        restartApp: linkRestart,
      }),
    });
    setLinkTarget(null);
    window.alert(`${linkEnvKey} をアプリの .env に書き込みました！`);
  };

  const handleDelete = async (d: ManagedDatabaseRecord) => {
    if (!window.confirm(`データベース「${d.name}」(${d.dbName}) を完全に削除しますか？`)) return;
    await apiRequest(`/api/databases/${d.id}`, { method: 'DELETE' });
    await load();
  };

  const byId = new Map(databases.map((d) => [d.id, d]));

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-white">データベース (DBaaS / NeonDB 代替)</h1>
          <p className="text-xs text-slate-400">
            PostgreSQL 16 (ロール分離・ブランチ作成・テーブルブラウザ・自動バックアップ) & Redis 7 ACL
          </p>
        </div>
        <button
          onClick={() => setShowCreate(true)}
          className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
        >
          <Plus className="h-4 w-4" />
          新規 DB をプロビジョニング
        </button>
      </div>

      {loading ? (
        <div className="py-12 text-center text-xs text-slate-400">読み込み中...</div>
      ) : databases.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-800 py-16 text-center text-xs text-slate-500">
          データベースがありません。「新規 DB をプロビジョニング」から1クリックで作成できます。
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {databases.map((d) => {
            const parent = d.parentId ? byId.get(d.parentId) : null;
            return (
              <div
                key={d.id}
                className="flex flex-col justify-between rounded-2xl border border-slate-800 bg-slate-900/50 p-5 transition hover:border-slate-700"
              >
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <button
                        onClick={() => onSelectDatabase(d.id)}
                        className="flex items-center gap-2 text-base font-bold text-white hover:text-emerald-300"
                      >
                        <Database className="h-4 w-4 text-emerald-400" />
                        {d.name}
                      </button>
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                        <span
                          className={`rounded px-1.5 py-0.5 font-semibold uppercase ${
                            d.engine === 'postgres'
                              ? 'bg-sky-500/15 text-sky-300'
                              : 'bg-rose-500/15 text-rose-300'
                          }`}
                        >
                          {d.engine}
                        </span>
                        <span className="font-mono text-slate-300">{d.dbName}</span>
                        {d.engine === 'postgres' && <span>{formatBytes(d.sizeBytes)}</span>}
                      </div>
                    </div>
                    <StatusBadge status={d.status} />
                  </div>

                  {parent && (
                    <div className="mt-2.5 inline-flex items-center gap-1 rounded-full border border-indigo-500/30 bg-indigo-500/10 px-2.5 py-0.5 text-[11px] text-indigo-300">
                      <GitBranch className="h-3 w-3" />
                      Branch from: {parent.name}
                    </div>
                  )}
                </div>

                <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-3">
                  <span className="text-[11px] text-slate-500">
                    作成: {formatDateTime(d.createdAt)}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <button
                      onClick={() => {
                        setLinkTarget(d);
                        setLinkEnvKey(d.engine === 'redis' ? 'REDIS_URL' : 'DATABASE_URL');
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-emerald-300 hover:bg-emerald-500/20"
                    >
                      <Link2 className="h-3 w-3" />
                      アプリに紐付け
                    </button>
                    {d.engine === 'postgres' && (
                      <button
                        onClick={() => {
                          setBranchTarget(d);
                          setBranchName('staging');
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-indigo-500/30 bg-indigo-500/10 px-2.5 py-1 text-indigo-300 hover:bg-indigo-500/20"
                      >
                        <GitBranch className="h-3 w-3" />
                        ブランチ作成
                      </button>
                    )}
                    <button
                      onClick={() => onSelectDatabase(d.id)}
                      className="rounded-lg border border-slate-700 px-2.5 py-1 text-slate-200 hover:bg-slate-800"
                    >
                      管理 / SQL
                    </button>
                    <button
                      onClick={() => void handleDelete(d)}
                      className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-500/15 hover:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Create DB Modal */}
      <Modal open={showCreate} onClose={() => setShowCreate(false)} title="新規データベース作成">
        <form onSubmit={handleCreate} className="space-y-4 text-xs">
          <div>
            <label className="mb-1 block font-medium text-slate-300">表示名 *</label>
            <input
              type="text"
              required
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="kakeibo-prod"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
            />
          </div>
          <div>
            <label className="mb-1 block font-medium text-slate-300">エンジン</label>
            <select
              value={newEngine}
              onChange={(e) => setNewEngine(e.target.value as 'postgres' | 'redis')}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
            >
              <option value="postgres">PostgreSQL 16 (分離DB & 専有ロール)</option>
              <option value="redis">Redis 7 (ACL ネームスペース分離)</option>
            </select>
          </div>
          {newEngine === 'postgres' && (
            <div>
              <label className="mb-1 block font-medium text-slate-300">自動バックアップ Cron (任意)</label>
              <input
                type="text"
                value={newSchedule}
                onChange={(e) => setNewSchedule(e.target.value)}
                placeholder="0 3 * * *"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
              />
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setShowCreate(false)}
              className="rounded-lg border border-slate-700 px-4 py-2 text-slate-300"
            >
              キャンセル
            </button>
            <button
              type="submit"
              disabled={creating}
              className="rounded-lg bg-emerald-600 px-4 py-2 font-semibold text-white hover:bg-emerald-500"
            >
              {creating ? '作成中...' : '作成する'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Branch DB Modal */}
      <Modal
        open={Boolean(branchTarget)}
        onClose={() => setBranchTarget(null)}
        title={`Neon風 DB ブランチ作成 (${branchTarget?.name || ''})`}
      >
        <form onSubmit={handleBranch} className="space-y-4 text-xs">
          <p className="text-slate-400">
            親データベースのスキーマとデータをクローンした独立ブランチ DB を即座に作成します。
          </p>
          <div>
            <label className="mb-1 block font-medium text-slate-300">ブランチ名 *</label>
            <input
              type="text"
              required
              value={branchName}
              onChange={(e) => setBranchName(e.target.value)}
              placeholder="staging"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setBranchTarget(null)}
              className="rounded-lg border border-slate-700 px-4 py-2 text-slate-300"
            >
              キャンセル
            </button>
            <button
              type="submit"
              className="rounded-lg bg-indigo-600 px-4 py-2 font-semibold text-white hover:bg-indigo-500"
            >
              ブランチを作成
            </button>
          </div>
        </form>
      </Modal>

      {/* Link to App Modal */}
      <Modal
        open={Boolean(linkTarget)}
        onClose={() => setLinkTarget(null)}
        title={`アプリに接続URLを紐付け (${linkTarget?.name || ''})`}
      >
        <form onSubmit={handleLink} className="space-y-4 text-xs">
          <div>
            <label className="mb-1 block font-medium text-slate-300">対象アプリ</label>
            <select
              required
              value={linkAppId}
              onChange={(e) => setLinkAppId(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
            >
              {apps.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({a.slug})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block font-medium text-slate-300">注入する環境変数キー</label>
            <input
              type="text"
              required
              value={linkEnvKey}
              onChange={(e) => setLinkEnvKey(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
            />
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-slate-300">
            <input
              type="checkbox"
              checked={linkRestart}
              onChange={(e) => setLinkRestart(e.target.checked)}
            />
            注入後すぐにアプリコンテナを再起動して反映する
          </label>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setLinkTarget(null)}
              className="rounded-lg border border-slate-700 px-4 py-2 text-slate-300"
            >
              キャンセル
            </button>
            <button
              type="submit"
              className="rounded-lg bg-emerald-600 px-4 py-2 font-semibold text-white hover:bg-emerald-500"
            >
              環境変数に紐付ける
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
