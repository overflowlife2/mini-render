import React, { useEffect, useState } from 'react';
import {
  ExternalLink,
  GitBranch,
  Play,
  Plus,
  Rocket,
  Search,
  Square,
} from 'lucide-react';
import { apiRequest, formatDateTime } from '../api/client';
import { StatusBadge } from '../components/StatusBadge';
import { CreateAppModal } from '../components/CreateAppModal';
import type { AppRecord } from '../types';

interface AppsPageProps {
  baseDomain: string;
  onSelectApp: (appId: string) => void;
}

export const AppsPage: React.FC<AppsPageProps> = ({ baseDomain, onSelectApp }) => {
  const [apps, setApps] = useState<AppRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [showCreate, setShowCreate] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadApps = async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{ apps: AppRecord[] }>('/api/apps');
      setApps(res.apps);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadApps();
  }, []);

  const handleAction = async (appId: string, action: 'deploy' | 'start' | 'stop') => {
    setBusyId(appId);
    try {
      await apiRequest(`/api/apps/${appId}/${action}`, { method: 'POST' });
      await loadApps();
    } finally {
      setBusyId(null);
    }
  };

  const filtered = apps.filter((a) => {
    if (typeFilter !== 'all' && a.serviceType !== typeFilter) return false;
    if (search.trim()) {
      const q = search.toLowerCase();
      return (
        a.name.toLowerCase().includes(q) ||
        a.slug.toLowerCase().includes(q) ||
        a.repoUrl.toLowerCase().includes(q)
      );
    }
    return true;
  });

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-white">アプリ管理</h1>
          <p className="text-xs text-slate-400">
            GitHub Push 自動デプロイ、.env 管理、Web / Worker / Cron サービス
          </p>
        </div>
        <button
          onClick={() => setShowCreate(true)}
          className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
        >
          <Plus className="h-4 w-4" />
          新規アプリ作成
        </button>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative w-64">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="アプリ名・リポジトリ検索..."
            className="w-full rounded-lg border border-slate-800 bg-slate-900 py-1.5 pl-8 pr-3 text-xs text-slate-200 focus:border-indigo-500 focus:outline-none"
          />
        </div>
        <div className="inline-flex rounded-lg border border-slate-800 bg-slate-900 p-0.5 text-xs">
          {['all', 'web', 'worker', 'cron'].map((t) => (
            <button
              key={t}
              onClick={() => setTypeFilter(t)}
              className={`rounded-md px-3 py-1 font-medium uppercase ${
                typeFilter === t ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {t === 'all' ? 'すべて' : t}
            </button>
          ))}
        </div>
      </div>

      {loading ? (
        <div className="py-12 text-center text-xs text-slate-400">読み込み中...</div>
      ) : filtered.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-800 py-16 text-center text-xs text-slate-500">
          条件に一致するアプリがありません。
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {filtered.map((app) => (
            <div
              key={app.id}
              className="flex flex-col justify-between rounded-2xl border border-slate-800 bg-slate-900/50 p-5 transition hover:border-slate-700"
            >
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <button
                      onClick={() => onSelectApp(app.id)}
                      className="text-base font-bold text-white hover:text-indigo-300"
                    >
                      {app.name}
                    </button>
                    <div className="mt-1 flex items-center gap-2 text-[11px] text-slate-400">
                      <span className="rounded bg-slate-800 px-1.5 py-0.5 uppercase text-slate-300">
                        {app.serviceType}
                      </span>
                      <span>{app.memoryLimitMb} MB</span>
                      {app.sourceType === 'git' ? (
                        <span className="inline-flex items-center gap-1">
                          <GitBranch className="h-3 w-3" />
                          {app.branch}
                        </span>
                      ) : (
                        <span className="font-mono">{app.dockerImage}</span>
                      )}
                    </div>
                  </div>
                  <StatusBadge status={app.status} />
                </div>

                {app.publicUrl && (
                  <a
                    href={app.publicUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="mt-3 inline-flex items-center gap-1.5 text-xs text-emerald-400 hover:underline"
                  >
                    {app.publicUrl}
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                )}

                {app.repoUrl && (
                  <div className="mt-1.5 truncate text-[11px] text-slate-500">{app.repoUrl}</div>
                )}
              </div>

              <div className="mt-4 flex items-center justify-between border-t border-slate-800/80 pt-3">
                <span className="text-[11px] text-slate-500">
                  最終デプロイ: {formatDateTime(app.lastDeployedAt)}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    disabled={busyId === app.id}
                    onClick={() => void handleAction(app.id, 'deploy')}
                    className="inline-flex items-center gap-1 rounded-lg bg-indigo-600/20 px-2.5 py-1 text-[11px] font-medium text-indigo-300 hover:bg-indigo-600/30"
                  >
                    <Rocket className="h-3 w-3" />
                    デプロイ
                  </button>
                  {app.status === 'running' || (app.serviceType === 'cron' && app.status === 'scheduled') ? (
                    <button
                      disabled={busyId === app.id}
                      onClick={() => void handleAction(app.id, 'stop')}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
                    >
                      <Square className="h-3 w-3" />
                      停止
                    </button>
                  ) : (
                    <button
                      disabled={busyId === app.id}
                      onClick={() => void handleAction(app.id, 'start')}
                      className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[11px] text-emerald-300 hover:bg-emerald-500/20"
                    >
                      <Play className="h-3 w-3" />
                      {app.serviceType === 'cron' ? '再開' : '起動'}
                    </button>
                  )}
                  <button
                    onClick={() => onSelectApp(app.id)}
                    className="rounded-lg border border-slate-700 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-800"
                  >
                    詳細
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      <CreateAppModal
        open={showCreate}
        onClose={() => setShowCreate(false)}
        baseDomain={baseDomain}
        onCreated={(app) => {
          void loadApps();
          onSelectApp(app.id);
        }}
      />
    </div>
  );
};
