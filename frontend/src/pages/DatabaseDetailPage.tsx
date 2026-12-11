import React, { useEffect, useState } from 'react';
import {
  Archive,
  ArrowLeft,
  Check,
  Copy,
  Database,
  Download,
  Eye,
  EyeOff,
  GitBranch,
  Link2,
  Play,
  RotateCcw,
  Table2,
  Trash2,
} from 'lucide-react';
import { apiRequest, formatBytes, formatDateTime } from '../api/client';
import { StatusBadge } from '../components/StatusBadge';
import type {
  AppRecord,
  DatabaseConnectionInfo,
  DbBackupRecord,
  ManagedDatabaseRecord,
  QueryExecutionResult,
  TableSchemaInfo,
} from '../types';

interface DatabaseDetailPageProps {
  databaseId: string;
  onBack: () => void;
  onSelectDatabase: (dbId: string) => void;
}

export const DatabaseDetailPage: React.FC<DatabaseDetailPageProps> = ({
  databaseId,
  onBack,
  onSelectDatabase,
}) => {
  const [tab, setTab] = useState<'connect' | 'studio' | 'backups'>('connect');
  const [dbRec, setDbRec] = useState<ManagedDatabaseRecord | null>(null);
  const [conn, setConn] = useState<DatabaseConnectionInfo | null>(null);
  const [backups, setBackups] = useState<DbBackupRecord[]>([]);
  const [apps, setApps] = useState<AppRecord[]>([]);
  const [revealPass, setRevealPass] = useState(false);
  const [copied, setCopied] = useState('');

  // Link form
  const [linkAppId, setLinkAppId] = useState('');
  const [linkKey, setLinkKey] = useState('DATABASE_URL');
  const [linkRestart, setLinkRestart] = useState(true);
  const [branchName, setBranchName] = useState('staging');

  // Supabase Studio-lite Table Browser & SQL Console
  const [tables, setTables] = useState<TableSchemaInfo[]>([]);
  const [selectedTable, setSelectedTable] = useState<TableSchemaInfo | null>(null);
  const [sqlInput, setSqlInput] = useState('SELECT version();');
  const [queryResult, setQueryResult] = useState<QueryExecutionResult | null>(null);
  const [queryError, setQueryError] = useState('');
  const [runningSql, setRunningSql] = useState(false);

  const load = async () => {
    const [detailRes, appsRes] = await Promise.all([
      apiRequest<{
        database: ManagedDatabaseRecord;
        connection: DatabaseConnectionInfo;
        backups: DbBackupRecord[];
      }>(`/api/databases/${databaseId}`),
      apiRequest<{ apps: AppRecord[] }>('/api/apps'),
    ]);
    setDbRec(detailRes.database);
    setConn(detailRes.connection);
    setBackups(detailRes.backups);
    setApps(appsRes.apps);
    setLinkKey(detailRes.database.engine === 'redis' ? 'REDIS_URL' : 'DATABASE_URL');
    if (appsRes.apps.length > 0 && !linkAppId) {
      setLinkAppId(appsRes.apps[0].id);
    }

    if (detailRes.database.engine === 'postgres') {
      const schemaRes = await apiRequest<{ sizeBytes: number; tables: TableSchemaInfo[] }>(
        `/api/databases/${databaseId}/schema`,
      );
      setTables(schemaRes.tables);
      if (schemaRes.tables.length > 0 && !selectedTable) {
        setSelectedTable(schemaRes.tables[0]);
      }
    }
  };

  useEffect(() => {
    setSelectedTable(null);
    setQueryResult(null);
    void load();
  }, [databaseId]);

  const copy = async (label: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopied(label);
    setTimeout(() => setCopied(''), 1500);
  };

  const runSql = async (sqlOverride?: string) => {
    const sqlToRun = (sqlOverride ?? sqlInput).trim();
    if (!sqlToRun) return;
    setRunningSql(true);
    setQueryError('');
    try {
      const res = await apiRequest<QueryExecutionResult>(`/api/databases/${databaseId}/query`, {
        method: 'POST',
        body: JSON.stringify({ sql: sqlToRun }),
      });
      setQueryResult(res);
    } catch (err) {
      setQueryError(err instanceof Error ? err.message : 'クエリ実行エラー');
      setQueryResult(null);
    } finally {
      setRunningSql(false);
    }
  };

  const handleSelectTable = (t: TableSchemaInfo) => {
    setSelectedTable(t);
    const sql = `SELECT * FROM "${t.tableName}" LIMIT 50;`;
    setSqlInput(sql);
    void runSql(sql);
  };

  if (!dbRec || !conn) {
    return <div className="py-12 text-center text-xs text-slate-400">読み込み中...</div>;
  }

  const maskedUrl = revealPass
    ? conn.internalUrl
    : conn.internalUrl.replace(encodeURIComponent(conn.password), '••••••••');

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <button
            onClick={onBack}
            className="rounded-lg border border-slate-800 bg-slate-900 p-2 text-slate-300 hover:bg-slate-800"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <div>
            <div className="flex items-center gap-2.5">
              <Database className="h-5 w-5 text-emerald-400" />
              <h1 className="text-xl font-bold text-white">{dbRec.name}</h1>
              <StatusBadge status={dbRec.status} />
            </div>
            <div className="mt-0.5 text-xs text-slate-400">
              {dbRec.engine.toUpperCase()} • {dbRec.dbName} • {formatBytes(dbRec.sizeBytes)}
            </div>
          </div>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex gap-1 border-b border-slate-800">
        <button
          onClick={() => setTab('connect')}
          className={`border-b-2 px-4 py-2.5 text-xs font-medium ${
            tab === 'connect' ? 'border-emerald-500 text-emerald-300' : 'border-transparent text-slate-400'
          }`}
        >
          接続情報 & ブランチ
        </button>
        {dbRec.engine === 'postgres' && (
          <>
            <button
              onClick={() => setTab('studio')}
              className={`border-b-2 px-4 py-2.5 text-xs font-medium ${
                tab === 'studio' ? 'border-emerald-500 text-emerald-300' : 'border-transparent text-slate-400'
              }`}
            >
              テーブルブラウザ & SQLコンソール
            </button>
            <button
              onClick={() => setTab('backups')}
              className={`border-b-2 px-4 py-2.5 text-xs font-medium ${
                tab === 'backups' ? 'border-emerald-500 text-emerald-300' : 'border-transparent text-slate-400'
              }`}
            >
              バックアップ ({backups.length})
            </button>
          </>
        )}
      </div>

      {tab === 'connect' && (
        <div className="grid gap-5 lg:grid-cols-2">
          <div className="space-y-4 rounded-2xl border border-slate-800 bg-slate-900/40 p-5 text-xs">
            <h2 className="text-sm font-semibold text-white">接続情報 (Docker 内部ネットワーク)</h2>
            <div>
              <label className="mb-1 block text-slate-400">Connection String</label>
              <div className="flex gap-2">
                <input
                  readOnly
                  value={maskedUrl}
                  className="flex-1 rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-emerald-300"
                />
                <button
                  onClick={() => setRevealPass((v) => !v)}
                  className="rounded-lg border border-slate-700 bg-slate-800 px-3 text-slate-300"
                >
                  {revealPass ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
                <button
                  onClick={() => void copy('internalUrl', conn.internalUrl)}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-3 text-slate-200"
                >
                  {copied === 'internalUrl' ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                  コピー
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 rounded-xl border border-slate-800/80 bg-slate-950/60 p-3 font-mono text-[11px]">
              <div>
                <span className="text-slate-500">Host:</span> {conn.host}:{conn.port}
              </div>
              <div>
                <span className="text-slate-500">DB:</span> {conn.dbName}
              </div>
              <div>
                <span className="text-slate-500">User:</span> {conn.username}
              </div>
              <div>
                <span className="text-slate-500">Pass:</span> {revealPass ? conn.password : '••••••••'}
              </div>
            </div>

            {conn.externalUrl && (
              <div>
                <label className="mb-1 block text-slate-400">External URL</label>
                <div className="flex gap-2">
                  <input
                    readOnly
                    value={conn.externalUrl}
                    className="flex-1 rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-slate-300"
                  />
                  <button
                    onClick={() => void copy('extUrl', conn.externalUrl || '')}
                    className="rounded-lg border border-slate-700 bg-slate-800 px-3 text-slate-200"
                  >
                    コピー
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="space-y-4">
            {/* Link to App */}
            <div className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/40 p-5 text-xs">
              <h2 className="flex items-center gap-1.5 text-sm font-semibold text-white">
                <Link2 className="h-4 w-4 text-emerald-400" />
                アプリの .env にワンクリック注入
              </h2>
              <div className="grid gap-3 sm:grid-cols-2">
                <select
                  value={linkAppId}
                  onChange={(e) => setLinkAppId(e.target.value)}
                  className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                >
                  {apps.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  value={linkKey}
                  onChange={(e) => setLinkKey(e.target.value)}
                  className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
                />
              </div>
              <label className="flex items-center gap-2 text-slate-300">
                <input
                  type="checkbox"
                  checked={linkRestart}
                  onChange={(e) => setLinkRestart(e.target.checked)}
                />
                注入後にコンテナを再起動する
              </label>
              <button
                disabled={!linkAppId}
                onClick={async () => {
                  await apiRequest(`/api/databases/${databaseId}/link`, {
                    method: 'POST',
                    body: JSON.stringify({ appId: linkAppId, envKey: linkKey, restartApp: linkRestart }),
                  });
                  window.alert(`${linkKey} を設定しました。`);
                }}
                className="rounded-xl bg-emerald-600 px-4 py-2 font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                紐付ける
              </button>
            </div>

            {/* Neon Branching */}
            {dbRec.engine === 'postgres' && (
              <div className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/40 p-5 text-xs">
                <h2 className="flex items-center gap-1.5 text-sm font-semibold text-white">
                  <GitBranch className="h-4 w-4 text-indigo-400" />
                  Neon風 DB ブランチ作成
                </h2>
                <p className="text-slate-400">
                  現在のスキーマと全データをクローンした検証用 DB を作成します。
                </p>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={branchName}
                    onChange={(e) => setBranchName(e.target.value)}
                    placeholder="staging"
                    className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                  />
                  <button
                    onClick={async () => {
                      const res = await apiRequest<{ database: ManagedDatabaseRecord }>(
                        `/api/databases/${databaseId}/branch`,
                        { method: 'POST', body: JSON.stringify({ branchName }) },
                      );
                      onSelectDatabase(res.database.id);
                    }}
                    className="rounded-xl bg-indigo-600 px-4 py-2 font-semibold text-white hover:bg-indigo-500"
                  >
                    ブランチ作成
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'studio' && (
        <div className="grid gap-4 lg:grid-cols-4">
          {/* Table List Sidebar (Supabase Studio-lite) */}
          <div className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/40 p-4 text-xs">
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1.5 font-semibold text-white">
                <Table2 className="h-4 w-4 text-emerald-400" />
                public テーブル ({tables.length})
              </span>
            </div>

            {tables.length === 0 ? (
              <p className="text-slate-500">テーブルがまだありません。</p>
            ) : (
              <div className="space-y-1">
                {tables.map((t) => (
                  <button
                    key={t.tableName}
                    onClick={() => handleSelectTable(t)}
                    className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left ${
                      selectedTable?.tableName === t.tableName
                        ? 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30'
                        : 'text-slate-300 hover:bg-slate-800/70'
                    }`}
                  >
                    <span className="truncate font-mono">{t.tableName}</span>
                    <span className="text-[10px] text-slate-500">~{t.estimatedRows}行</span>
                  </button>
                ))}
              </div>
            )}

            {selectedTable && (
              <div className="border-t border-slate-800 pt-3">
                <div className="mb-1.5 font-semibold text-slate-300">
                  カラム構成 ({selectedTable.tableName})
                </div>
                <div className="space-y-1">
                  {selectedTable.columns.map((c) => (
                    <div
                      key={c.name}
                      className="flex items-center justify-between text-[11px] text-slate-400"
                    >
                      <span className="font-mono text-slate-200">{c.name}</span>
                      <span className="font-mono text-sky-300">{c.dataType}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* SQL Console + Results */}
          <div className="space-y-4 lg:col-span-3">
            <div className="rounded-2xl border border-slate-800 bg-slate-900/40 p-4 text-xs">
              <div className="mb-2 flex items-center justify-between">
                <span className="font-semibold text-white">SQL コンソール (専有ロール実行 / 10秒タイムアウト)</span>
                <button
                  disabled={runningSql}
                  onClick={() => void runSql()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  <Play className="h-3.5 w-3.5" />
                  {runningSql ? '実行中...' : 'SQL を実行'}
                </button>
              </div>
              <textarea
                rows={4}
                value={sqlInput}
                onChange={(e) => setSqlInput(e.target.value)}
                className="w-full rounded-xl border border-slate-800 bg-slate-950 p-3 font-mono text-xs text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
              {queryError && (
                <div className="mt-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-2.5 text-rose-300">
                  {queryError}
                </div>
              )}
            </div>

            {queryResult && (
              <div className="overflow-hidden rounded-2xl border border-slate-800 bg-slate-900/40">
                <div className="flex items-center justify-between border-b border-slate-800 px-4 py-2 text-[11px] text-slate-400">
                  <span>
                    {queryResult.command} • {queryResult.rowCount} 件
                  </span>
                  <span>{queryResult.durationMs} ms</span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left font-mono text-xs">
                    <thead className="border-b border-slate-800 bg-slate-950 text-slate-400">
                      <tr>
                        {queryResult.columns.map((col) => (
                          <th key={col} className="px-3 py-2 font-medium whitespace-nowrap">
                            {col}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                      {queryResult.rows.map((row, idx) => (
                        <tr key={idx} className="hover:bg-slate-900/60">
                          {queryResult.columns.map((col) => (
                            <td key={col} className="px-3 py-2 text-slate-200 whitespace-nowrap">
                              {row[col] === null ? (
                                <span className="text-slate-500 italic">NULL</span>
                              ) : typeof row[col] === 'object' ? (
                                JSON.stringify(row[col])
                              ) : (
                                String(row[col])
                              )}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'backups' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between rounded-2xl border border-slate-800 bg-slate-900/40 p-4 text-xs">
            <div>
              <div className="font-semibold text-white">PostgreSQL スナップショット (pg_dump .sql.gz)</div>
              <div className="text-slate-400">
                直近10世代まで自動保持されます。
              </div>
            </div>
            <button
              onClick={async () => {
                await apiRequest(`/api/databases/${databaseId}/backups`, { method: 'POST' });
                await load();
              }}
              className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 font-semibold text-white hover:bg-emerald-500"
            >
              <Archive className="h-3.5 w-3.5" />
              今すぐバックアップ作成
            </button>
          </div>

          <div className="space-y-2">
            {backups.length === 0 ? (
              <p className="py-8 text-center text-xs text-slate-500">バックアップはまだありません。</p>
            ) : (
              backups.map((b) => (
                <div
                  key={b.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900/40 p-3.5 text-xs"
                >
                  <div>
                    <div className="font-mono font-medium text-slate-200">{b.filename}</div>
                    <div className="mt-0.5 text-[11px] text-slate-500">
                      {formatBytes(b.sizeBytes)} • {formatDateTime(b.createdAt)}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <a
                      href={`/api/databases/${databaseId}/backups/${b.id}/download`}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-slate-200 hover:bg-slate-700"
                    >
                      <Download className="h-3 w-3" />
                      DL
                    </a>
                    <button
                      onClick={async () => {
                        if (!window.confirm(`${b.filename} からリストアしますか？現在のデータは上書きされます。`)) return;
                        await apiRequest(`/api/databases/${databaseId}/backups/${b.id}/restore`, {
                          method: 'POST',
                        });
                        window.alert('リストアが完了しました。');
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-amber-300"
                    >
                      <RotateCcw className="h-3 w-3" />
                      リストア
                    </button>
                    <button
                      onClick={async () => {
                        await apiRequest(`/api/databases/${databaseId}/backups/${b.id}`, {
                          method: 'DELETE',
                        });
                        await load();
                      }}
                      className="rounded p-1.5 text-slate-400 hover:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
};
