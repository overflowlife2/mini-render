import React from 'react';
import {
  Activity,
  Boxes,
  Container,
  Database,
  ExternalLink,
  Globe,
  RefreshCw,
} from 'lucide-react';
import { formatDateTime } from '../api/client';
import { StatusBadge } from '../components/StatusBadge';
import type { DashboardData } from '../types';
import type { NavSection } from '../components/Layout';

interface DashboardPageProps {
  data: DashboardData;
  onRefresh: () => void;
  onSelectApp: (appId: string) => void;
  onNavigate: (section: NavSection) => void;
}

export const DashboardPage: React.FC<DashboardPageProps> = ({
  data,
  onRefresh,
  onSelectApp,
  onNavigate,
}) => {
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-white">ダッシュボード</h1>
          <p className="text-xs text-slate-400">
            OCI 上のコンテナ・自動HTTPSルーティング・DBaaS の統合ステータス
          </p>
        </div>
        <button
          onClick={onRefresh}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          最新状態に更新
        </button>
      </div>

      {/* KPI Cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard
          title="稼働アプリ"
          value={`${data.counts.runningApps} / ${data.counts.totalApps}`}
          sub="Web / Worker / Cron"
          icon={Boxes}
          color="text-indigo-400"
          onClick={() => onNavigate('apps')}
        />
        <KpiCard
          title="Docker 自動検出"
          value={`${data.counts.discoveredExposed} / ${data.counts.discoveredTotal}`}
          sub="HTTPS公開済 / 検出コンテナ"
          icon={Container}
          color="text-sky-400"
          onClick={() => onNavigate('discovery')}
        />
        <KpiCard
          title="管理データベース"
          value={`${data.counts.databasesTotal}`}
          sub="PostgreSQL + Redis"
          icon={Database}
          color="text-emerald-400"
          onClick={() => onNavigate('databases')}
        />
        <KpiCard
          title="DDNS / SSL ルート"
          value={`${data.health.caddyRouteCount} ルート`}
          sub={data.settings.base_domain || 'ドメイン未設定'}
          icon={Globe}
          color="text-amber-400"
          onClick={() => onNavigate('settings')}
        />
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        {/* Apps Quick List */}
        <div className="rounded-2xl border border-slate-800 bg-slate-900/40 p-5 lg:col-span-2">
          <div className="mb-4 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white">アプリ一覧 & HTTPS エンドポイント</h2>
            <button
              onClick={() => onNavigate('apps')}
              className="text-xs text-indigo-400 hover:text-indigo-300"
            >
              すべて表示 →
            </button>
          </div>

          <div className="divide-y divide-slate-800/70">
            {data.apps.length === 0 ? (
              <p className="py-6 text-center text-xs text-slate-500">アプリがまだありません。</p>
            ) : (
              data.apps.map((app) => (
                <div
                  key={app.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                >
                  <div className="min-w-0">
                    <button
                      onClick={() => onSelectApp(app.id)}
                      className="text-left text-sm font-semibold text-slate-100 hover:text-indigo-300"
                    >
                      {app.name}
                    </button>
                    <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                      <span className="rounded bg-slate-800 px-1.5 py-0.5 uppercase text-slate-300">
                        {app.serviceType}
                      </span>
                      {app.publicUrl && (
                        <a
                          href={app.publicUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-emerald-400 hover:underline"
                        >
                          {app.publicUrl}
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                      {app.serviceType === 'cron' && (
                        <span className="font-mono text-sky-300">{app.cronSchedule}</span>
                      )}
                    </div>
                  </div>
                  <StatusBadge status={app.status} />
                </div>
              ))
            )}
          </div>
        </div>

        {/* Recent Deployments */}
        <div className="rounded-2xl border border-slate-800 bg-slate-900/40 p-5">
          <div className="mb-4 flex items-center gap-2">
            <Activity className="h-4 w-4 text-indigo-400" />
            <h2 className="text-sm font-semibold text-white">最近のデプロイ</h2>
          </div>
          <div className="space-y-3">
            {data.recentDeployments.length === 0 ? (
              <p className="text-xs text-slate-500">デプロイ履歴はありません。</p>
            ) : (
              data.recentDeployments.slice(0, 6).map((d) => (
                <div
                  key={d.id}
                  onClick={() => onSelectApp(d.appId)}
                  className="cursor-pointer rounded-xl border border-slate-800/80 bg-slate-950/60 p-3 hover:border-slate-700"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-200">
                      {d.appName || d.appId.slice(0, 8)}
                    </span>
                    <StatusBadge status={d.status} />
                  </div>
                  <div className="mt-1 truncate text-[11px] text-slate-400">
                    {d.commitMessage || d.trigger}
                  </div>
                  <div className="mt-1 text-[10px] text-slate-500">
                    {formatDateTime(d.createdAt)} • {d.trigger}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

const KpiCard: React.FC<{
  title: string;
  value: string;
  sub: string;
  icon: React.ComponentType<{ className?: string }>;
  color: string;
  onClick: () => void;
}> = ({ title, value, sub, icon: Icon, color, onClick }) => (
  <button
    onClick={onClick}
    className="rounded-2xl border border-slate-800 bg-slate-900/50 p-4 text-left transition hover:border-slate-700 hover:bg-slate-900"
  >
    <div className="flex items-center justify-between">
      <span className="text-xs font-medium text-slate-400">{title}</span>
      <Icon className={`h-4 w-4 ${color}`} />
    </div>
    <div className="mt-2 text-2xl font-bold text-white">{value}</div>
    <div className="mt-1 truncate text-[11px] text-slate-500">{sub}</div>
  </button>
);
