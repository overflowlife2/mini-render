import React, { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Database,
  Download,
  Eye,
  EyeOff,
  FileText,
  Plus,
  RefreshCw,
  Save,
  Search,
  Table2,
  Trash2,
} from 'lucide-react';
import { apiRequest } from '../api/client';
import type { DatabaseConnectionInfo, EnvVarItem, ManagedDatabaseRecord } from '../types';

interface EnvEditorProps {
  appId: string;
  appSlug: string;
  onAfterSaveRestart?: () => void;
}

interface EditableVar {
  localId: string;
  key: string;
  value: string;
  isSecret: boolean;
  revealed: boolean;
}

export const EnvEditor: React.FC<EnvEditorProps> = ({
  appId,
  appSlug,
  onAfterSaveRestart,
}) => {
  const [mode, setMode] = useState<'table' | 'raw'>('table');
  const [vars, setVars] = useState<EditableVar[]>([]);
  const [rawText, setRawText] = useState('');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [databases, setDatabases] = useState<ManagedDatabaseRecord[]>([]);
  const [showDbPicker, setShowDbPicker] = useState(false);

  const loadEnv = async () => {
    setLoading(true);
    try {
      const data = await apiRequest<{ vars: EnvVarItem[] }>(`/api/apps/${appId}/env`);
      setVars(
        data.vars.map((v) => ({
          localId: v.id || crypto.randomUUID(),
          key: v.key,
          value: v.value,
          isSecret: v.isSecret,
          revealed: false,
        })),
      );
      const exported = await apiRequest<string>(`/api/apps/${appId}/env/export`);
      setRawText(typeof exported === 'string' ? exported : '');
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : '読み込み失敗' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadEnv();
  }, [appId]);

  const openDbPicker = async () => {
    try {
      const res = await apiRequest<{ databases: ManagedDatabaseRecord[] }>('/api/databases');
      setDatabases(res.databases);
      setShowDbPicker(true);
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'DB取得失敗' });
    }
  };

  const insertDbUrl = async (dbItem: ManagedDatabaseRecord) => {
    try {
      const detail = await apiRequest<{ connection: DatabaseConnectionInfo }>(
        `/api/databases/${dbItem.id}`,
      );
      const envKey = dbItem.engine === 'redis' ? 'REDIS_URL' : 'DATABASE_URL';
      const url = detail.connection.internalUrl;
      setVars((prev) => {
        const idx = prev.findIndex((p) => p.key === envKey);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = { ...next[idx], value: url, isSecret: true };
          return next;
        }
        return [
          ...prev,
          { localId: crypto.randomUUID(), key: envKey, value: url, isSecret: true, revealed: false },
        ];
      });
      setShowDbPicker(false);
      setMessage({ type: 'ok', text: `${envKey} をフォームに挿入しました（保存ボタンで反映）` });
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : '接続情報取得失敗' });
    }
  };

  const handleSave = async (saveAndRestart: boolean) => {
    setSaving(true);
    setMessage(null);
    try {
      if (mode === 'raw') {
        const res = await apiRequest<{ vars: EnvVarItem[] }>(`/api/apps/${appId}/env/import`, {
          method: 'POST',
          body: JSON.stringify({
            envText: rawText,
            replaceExisting: true,
            saveAndRestart,
          }),
        });
        setVars(
          res.vars.map((v) => ({
            localId: v.id || crypto.randomUUID(),
            key: v.key,
            value: v.value,
            isSecret: v.isSecret,
            revealed: false,
          })),
        );
      } else {
        const cleanVars = vars
          .map((v) => ({ key: v.key.trim(), value: v.value, isSecret: v.isSecret }))
          .filter((v) => v.key !== '');
        await apiRequest<{ vars: EnvVarItem[] }>(`/api/apps/${appId}/env`, {
          method: 'PUT',
          body: JSON.stringify({ vars: cleanVars, saveAndRestart }),
        });
        const exported = await apiRequest<string>(`/api/apps/${appId}/env/export`);
        setRawText(typeof exported === 'string' ? exported : '');
      }

      setMessage({
        type: 'ok',
        text: saveAndRestart
          ? '環境変数を暗号化保存し、コンテナを即時再起動しました。'
          : '環境変数を暗号化保存しました。',
      });
      if (saveAndRestart) onAfterSaveRestart?.();
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : '保存エラー' });
    } finally {
      setSaving(false);
    }
  };

  const handleAddRow = () => {
    setVars((prev) => [
      ...prev,
      { localId: crypto.randomUUID(), key: '', value: '', isSecret: true, revealed: true },
    ]);
  };

  const handleCopy = async (key: string, val: string) => {
    await navigator.clipboard.writeText(val);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1500);
  };

  const filteredVars = vars.filter((v) =>
    search.trim() ? v.key.toLowerCase().includes(search.toLowerCase()) : true,
  );

  if (loading) {
    return <div className="py-12 text-center text-sm text-slate-400">環境変数を読み込み中...</div>;
  }

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900/60 p-3">
        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-lg border border-slate-700 bg-slate-950 p-0.5">
            <button
              type="button"
              onClick={() => setMode('table')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium ${
                mode === 'table' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Table2 className="h-3.5 w-3.5" />
              テーブル編集
            </button>
            <button
              type="button"
              onClick={() => setMode('raw')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium ${
                mode === 'raw' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <FileText className="h-3.5 w-3.5" />
              .env 一括貼り付け
            </button>
          </div>

          <button
            type="button"
            onClick={openDbPicker}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20"
          >
            <Database className="h-3.5 w-3.5" />
            DBから接続URLを挿入
          </button>

          <a
            href={`/api/apps/${appId}/env/export`}
            download={`${appSlug}.env`}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800"
          >
            <Download className="h-3.5 w-3.5" />
            .env ダウンロード
          </a>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSave(false)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            <Save className="h-3.5 w-3.5" />
            保存のみ
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSave(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${saving ? 'animate-spin' : ''}`} />
            保存して即再起動
          </button>
        </div>
      </div>

      {message && (
        <div
          className={`rounded-lg border px-4 py-2.5 text-xs ${
            message.type === 'ok'
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
              : 'border-rose-500/30 bg-rose-500/10 text-rose-300'
          }`}
        >
          {message.text}
        </div>
      )}

      {showDbPicker && (
        <div className="rounded-xl border border-emerald-500/30 bg-slate-900 p-4">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-semibold text-emerald-300">
              挿入するDBaaSインスタンスを選択
            </span>
            <button
              type="button"
              onClick={() => setShowDbPicker(false)}
              className="text-xs text-slate-400 hover:text-slate-200"
            >
              閉じる
            </button>
          </div>
          {databases.length === 0 ? (
            <p className="text-xs text-slate-400">
              管理DBがまだありません。「データベース (DBaaS)」画面から作成できます。
            </p>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2">
              {databases.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => void insertDbUrl(d)}
                  className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-left hover:border-emerald-500/40"
                >
                  <div>
                    <div className="text-xs font-medium text-slate-200">{d.name}</div>
                    <div className="text-[11px] text-slate-400">
                      {d.engine.toUpperCase()} • {d.dbName}
                    </div>
                  </div>
                  <span className="rounded bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-300">
                    挿入
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {mode === 'table' ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="relative w-64">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="キー名で検索..."
                className="w-full rounded-lg border border-slate-800 bg-slate-900 py-1.5 pl-8 pr-3 text-xs text-slate-200 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
              />
            </div>
            <button
              type="button"
              onClick={handleAddRow}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
            >
              <Plus className="h-3.5 w-3.5" />
              環境変数を追加
            </button>
          </div>

          <div className="overflow-hidden rounded-xl border border-slate-800 bg-slate-900/40">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 bg-slate-900/80 text-slate-400">
                <tr>
                  <th className="w-1/3 px-3 py-2.5 font-medium">KEY</th>
                  <th className="px-3 py-2.5 font-medium">VALUE (AES-256-GCM 暗号化保存)</th>
                  <th className="w-28 px-3 py-2.5 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {filteredVars.length === 0 ? (
                  <tr>
                    <td colSpan={3} className="px-4 py-8 text-center text-slate-500">
                      環境変数が登録されていません。「環境変数を追加」または「.env 一括貼り付け」をご利用ください。
                    </td>
                  </tr>
                ) : (
                  filteredVars.map((v) => (
                    <tr key={v.localId} className="hover:bg-slate-900/50">
                      <td className="px-3 py-2">
                        <input
                          type="text"
                          value={v.key}
                          onChange={(e) =>
                            setVars((prev) =>
                              prev.map((item) =>
                                item.localId === v.localId ? { ...item, key: e.target.value } : item,
                              ),
                            )
                          }
                          placeholder="KEY_NAME"
                          className="w-full rounded border border-slate-800 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-indigo-200 focus:border-indigo-500 focus:outline-none"
                        />
                      </td>
                      <td className="px-3 py-2">
                        <input
                          type={v.revealed || !v.isSecret ? 'text' : 'password'}
                          value={v.value}
                          onChange={(e) =>
                            setVars((prev) =>
                              prev.map((item) =>
                                item.localId === v.localId ? { ...item, value: e.target.value } : item,
                              ),
                            )
                          }
                          placeholder="value"
                          className="w-full rounded border border-slate-800 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-200 focus:border-indigo-500 focus:outline-none"
                        />
                      </td>
                      <td className="px-3 py-2 text-right">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() =>
                              setVars((prev) =>
                                prev.map((item) =>
                                  item.localId === v.localId
                                    ? { ...item, revealed: !item.revealed }
                                    : item,
                                ),
                              )
                            }
                            title={v.revealed ? '隠す' : '表示'}
                            className="rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                          >
                            {v.revealed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleCopy(v.localId, v.value)}
                            title="値をコピー"
                            className="rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                          >
                            {copiedKey === v.localId ? (
                              <Check className="h-3.5 w-3.5 text-emerald-400" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setVars((prev) => prev.filter((item) => item.localId !== v.localId))
                            }
                            title="削除"
                            className="rounded p-1.5 text-slate-400 hover:bg-rose-500/15 hover:text-rose-400"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <p className="text-xs text-slate-400">
            手元の <code className="text-indigo-300">.env</code> ファイルの内容をそのまま貼り付けて一括保存できます（コメントやクォートも自動解釈します）。
          </p>
          <textarea
            value={rawText}
            onChange={(e) => setRawText(e.target.value)}
            rows={14}
            placeholder={'NODE_ENV=production\nDATABASE_URL="postgresql://..."\nAPI_KEY=secret'}
            className="w-full rounded-xl border border-slate-800 bg-slate-950 p-3 font-mono text-xs leading-relaxed text-slate-200 focus:border-indigo-500 focus:outline-none"
          />
        </div>
      )}
    </div>
  );
};
