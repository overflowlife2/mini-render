import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Check,
  Clock,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  History,
  KeyRound,
  Play,
  RefreshCw,
  Rocket,
  RotateCcw,
  Settings,
  Square,
  Terminal,
  Trash2,
  Webhook,
} from 'lucide-react';
import { apiRequest, formatDateTime } from '../api/client';
import { EnvEditor } from '../components/EnvEditor';
import { LogViewer } from '../components/LogViewer';
import { StatusBadge } from '../components/StatusBadge';
import type {
  AppRecord,
  ContainerStats,
  CronRunRecord,
  DeploymentRecord,
} from '../types';

type TabKey = 'overview' | 'env' | 'deployments' | 'logs' | 'webhook' | 'cron' | 'settings';

interface AppDetailPageProps {
  appId: string;
  onBack: () => void;
  onDeleted: () => void;
}

export const AppDetailPage: React.FC<AppDetailPageProps> = ({ appId, onBack, onDeleted }) => {
  const [tab, setTab] = useState<TabKey>('overview');
  const [app, setApp] = useState<AppRecord | null>(null);
  const [stats, setStats] = useState<ContainerStats | null>(null);
  const [deployments, setDeployments] = useState<DeploymentRecord[]>([]);
  const [webhookSecret, setWebhookSecret] = useState('');
  const [revealWebhookSecret, setRevealWebhookSecret] = useState(false);
  const [nextCronRuns, setNextCronRuns] = useState<string[]>([]);
  const [cronRuns, setCronRuns] = useState<CronRunRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [actionBusy, setActionBusy] = useState(false);

  // Selected deployment log streaming
  const [selectedDeploy, setSelectedDeploy] = useState<DeploymentRecord | null>(null);
  const [deployLogLines, setDeployLogLines] = useState<string[]>([]);

  // Live container logs SSE
  const [liveLogLines, setLiveLogLines] = useState<string[]>([]);
  const [copiedText, setCopiedText] = useState('');

  // Settings form state
  const [editSubdomain, setEditSubdomain] = useState('');
  const [editPort, setEditPort] = useState(3000);
  const [editBranch, setEditBranch] = useState('main');
  const [editDockerfile, setEditDockerfile] = useState('Dockerfile');
  const [editHealthPath, setEditHealthPath] = useState('');
  const [editMemory, setEditMemory] = useState(512);
  const [editAutoDeploy, setEditAutoDeploy] = useState(true);
  const [editPollSec, setEditPollSec] = useState(0);
  const [editCronSchedule, setEditCronSchedule] = useState('');
  const [saveNotice, setSaveNotice] = useState('');

  const loadDetail = async () => {
    try {
      const res = await apiRequest<{
        app: AppRecord;
        stats: ContainerStats | null;
        deployments: DeploymentRecord[];
        webhookSecret: string;
        nextCronRuns: string[];
      }>(`/api/apps/${appId}`);
      setApp(res.app);
      setStats(res.stats);
      setDeployments(res.deployments);
      setWebhookSecret(res.webhookSecret);
      setNextCronRuns(res.nextCronRuns);

      setEditSubdomain(res.app.subdomain);
      setEditPort(res.app.port);
      setEditBranch(res.app.branch);
      setEditDockerfile(res.app.dockerfilePath);
      setEditHealthPath(res.app.healthcheckPath);
      setEditMemory(res.app.memoryLimitMb);
      setEditAutoDeploy(res.app.autoDeploy);
      setEditPollSec(res.app.autoPollIntervalSec);
      setEditCronSchedule(res.app.cronSchedule);

      if (res.app.serviceType === 'cron') {
        const cronRes = await apiRequest<{ runs: CronRunRecord[] }>(`/api/apps/${appId}/cron-runs`);
        setCronRuns(cronRes.runs);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setLoading(true);
    void loadDetail();
  }, [appId]);

  // SSE stream for selected deployment
  useEffect(() => {
    if (!selectedDeploy) return;
    setDeployLogLines(selectedDeploy.logs ? selectedDeploy.logs.split('\n') : []);
    if (selectedDeploy.status === 'succeeded' || selectedDeploy.status === 'failed') {
      return;
    }

    const es = new EventSource(`/api/deployments/${selectedDeploy.id}/stream`);
    es.addEventListener('log', (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as { line: string };
      setDeployLogLines((prev) => (prev.includes(data.line) ? prev : [...prev, data.line]));
    });
    es.addEventListener('status', (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as { status: DeploymentRecord['status'] };
      setSelectedDeploy((prev) => (prev ? { ...prev, status: data.status } : null));
      if (data.status === 'succeeded' || data.status === 'failed') {
        es.close();
        void loadDetail();
      }
    });
    return () => es.close();
  }, [selectedDeploy?.id]);

  // SSE stream for live container logs
  useEffect(() => {
    if (tab !== 'logs' || !app) return;
    setLiveLogLines([]);
    const es = new EventSource(`/api/apps/${app.id}/logs/stream`);
    es.addEventListener('log', (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as { line: string };
      setLiveLogLines((prev) => [...prev.slice(-400), data.line]);
    });
    return () => es.close();
  }, [tab, app?.id, app?.currentContainerId]);

  const handleLifecycle = async (action: 'deploy' | 'start' | 'stop' | 'restart') => {
    setActionBusy(true);
    try {
      if (action === 'deploy') {
        const res = await apiRequest<{ deployment: DeploymentRecord }>(`/api/apps/${appId}/deploy`, {
          method: 'POST',
        });
        setSelectedDeploy(res.deployment);
        setTab('deployments');
      } else {
        await apiRequest(`/api/apps/${appId}/${action}`, { method: 'POST' });
      }
      await loadDetail();
    } finally {
      setActionBusy(false);
    }
  };

  const handleRollback = async (deploymentId: string) => {
    setActionBusy(true);
    try {
      const res = await apiRequest<{ deployment: DeploymentRecord }>(`/api/apps/${appId}/rollback`, {
        method: 'POST',
        body: JSON.stringify({ deploymentId }),
      });
      setSelectedDeploy(res.deployment);
      await loadDetail();
    } finally {
      setActionBusy(false);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setActionBusy(true);
    setSaveNotice('');
    try {
      await apiRequest(`/api/apps/${appId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          subdomain: editSubdomain,
          port: editPort,
          branch: editBranch,
          dockerfilePath: editDockerfile,
          healthcheckPath: editHealthPath,
          memoryLimitMb: editMemory,
          autoDeploy: editAutoDeploy,
          autoPollIntervalSec: editPollSec,
          cronSchedule: app?.serviceType === 'cron' ? editCronSchedule : undefined,
        }),
      });
      setSaveNotice('設定を保存し、Caddy ルーティングを同期しました。');
      await loadDetail();
    } finally {
      setActionBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!app) return;
    if (!window.confirm(`本当に「${app.name}」と稼働中のコンテナを削除しますか？`)) return;
    await apiRequest(`/api/apps/${appId}`, { method: 'DELETE' });
    onDeleted();
  };

  const copy = async (label: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedText(label);
    setTimeout(() => setCopiedText(''), 1500);
  };

  if (loading || !app) {
    return <div className="py-12 text-center text-xs text-slate-400">読み込み中...</div>;
  }

  const webhookUrl = `${window.location.origin}/api/webhooks/github`;

  const tabs: Array<{ id: TabKey; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'overview', label: '概要', icon: RefreshCw },
    { id: 'env', label: '環境変数 (.env)', icon: KeyRound },
    { id: 'deployments', label: 'デプロイ履歴', icon: History },
    { id: 'logs', label: 'ライブログ', icon: Terminal },
    { id: 'webhook', label: 'Webhook / 自動化', icon: Webhook },
    ...(app.serviceType === 'cron'
      ? [{ id: 'cron' as TabKey, label: 'Cron 実行履歴', icon: Clock }]
      : []),
    { id: 'settings', label: '設定', icon: Settings },
  ];

  return (
    <div className="space-y-5">
      {/* Header */}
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
              <h1 className="text-xl font-bold text-white">{app.name}</h1>
              <StatusBadge status={app.status} />
            </div>
            {app.publicUrl && (
              <a
                href={app.publicUrl}
                target="_blank"
                rel="noreferrer"
                className="mt-0.5 inline-flex items-center gap-1 text-xs text-emerald-400 hover:underline"
              >
                {app.publicUrl}
                <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            disabled={actionBusy}
            onClick={() => void handleLifecycle('deploy')}
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            <Rocket className="h-3.5 w-3.5" />
            今すぐデプロイ
          </button>
          {app.serviceType !== 'cron' && (
            <>
              <button
                disabled={actionBusy}
                onClick={() => void handleLifecycle('restart')}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-200 hover:bg-slate-800"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                再起動
              </button>
              {app.status === 'running' ? (
                <button
                  disabled={actionBusy}
                  onClick={() => void handleLifecycle('stop')}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-200 hover:bg-slate-800"
                >
                  <Square className="h-3.5 w-3.5" />
                  停止
                </button>
              ) : (
                <button
                  disabled={actionBusy}
                  onClick={() => void handleLifecycle('start')}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300 hover:bg-emerald-500/20"
                >
                  <Play className="h-3.5 w-3.5" />
                  起動
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Tabs */}
      <div className="flex gap-1 overflow-x-auto border-b border-slate-800 pb-px">
        {tabs.map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`inline-flex items-center gap-1.5 border-b-2 px-3.5 py-2.5 text-xs font-medium whitespace-nowrap transition ${
                active
                  ? 'border-indigo-500 text-indigo-300'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {t.label}
            </button>
          );
        })}
      </div>

      {/* Tab Content */}
      {tab === 'overview' && (
        <div className="grid gap-4 md:grid-cols-2">
          <div className="rounded-2xl border border-slate-800 bg-slate-900/40 p-5 text-xs">
            <h2 className="mb-3 text-sm font-semibold text-white">サービス構成</h2>
            <dl className="space-y-2.5">
              <Row label="種別" value={app.serviceType.toUpperCase()} />
              <Row label="ソース" value={app.sourceType === 'git' ? `${app.repoUrl} (${app.branch})` : app.dockerImage} />
              <Row label="内部ポート" value={app.serviceType === 'web' ? String(app.port) : '—'} />
              <Row label="イメージタグ" value={app.currentImageTag || '未ビルド'} mono />
              <Row label="コンテナID" value={app.currentContainerId ? app.currentContainerId.slice(0, 12) : '—'} mono />
              <Row label="最終コミット" value={app.lastCommitSha ? app.lastCommitSha.slice(0, 10) : '—'} mono />
              <Row label="最終デプロイ" value={formatDateTime(app.lastDeployedAt)} />
            </dl>
          </div>

          <div className="rounded-2xl border border-slate-800 bg-slate-900/40 p-5 text-xs">
            <h2 className="mb-3 text-sm font-semibold text-white">リソース稼働状況</h2>
            {stats ? (
              <div className="space-y-4">
                <div>
                  <div className="mb-1 flex justify-between text-slate-300">
                    <span>CPU 使用率</span>
                    <span className="font-mono">{stats.cpuPercent}%</span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full bg-slate-800">
                    <div
                      className="h-full bg-indigo-500"
                      style={{ width: `${Math.min(100, stats.cpuPercent)}%` }}
                    />
                  </div>
                </div>
                <div>
                  <div className="mb-1 flex justify-between text-slate-300">
                    <span>メモリ使用量</span>
                    <span className="font-mono">
                      {stats.memoryUsageMb} MB / {app.memoryLimitMb} MB ({stats.memoryPercent}%)
                    </span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full bg-slate-800">
                    <div
                      className="h-full bg-emerald-500"
                      style={{ width: `${Math.min(100, stats.memoryPercent)}%` }}
                    />
                  </div>
                </div>
              </div>
            ) : (
              <p className="text-slate-500">コンテナ停止中またはメトリクス取得不可</p>
            )}
          </div>
        </div>
      )}

      {tab === 'env' && (
        <EnvEditor
          appId={app.id}
          appSlug={app.slug}
          onAfterSaveRestart={() => void loadDetail()}
        />
      )}

      {tab === 'deployments' && (
        <div className="grid gap-4 lg:grid-cols-5">
          <div className="space-y-2 lg:col-span-2">
            {deployments.length === 0 ? (
              <p className="text-xs text-slate-500">デプロイ履歴はありません。</p>
            ) : (
              deployments.map((d) => (
                <div
                  key={d.id}
                  onClick={() => setSelectedDeploy(d)}
                  className={`cursor-pointer rounded-xl border p-3.5 transition ${
                    selectedDeploy?.id === d.id
                      ? 'border-indigo-500 bg-indigo-500/10'
                      : 'border-slate-800 bg-slate-900/40 hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <StatusBadge status={d.status} />
                    <span className="text-[11px] text-slate-400">{formatDateTime(d.createdAt)}</span>
                  </div>
                  <div className="mt-1.5 truncate text-xs font-medium text-slate-200">
                    {d.commitMessage || d.trigger}
                  </div>
                  <div className="mt-2 flex items-center justify-between text-[11px] text-slate-500">
                    <span className="font-mono">{d.imageTag || d.trigger}</span>
                    {d.status === 'succeeded' && d.imageTag && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleRollback(d.id);
                        }}
                        className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-[11px] text-slate-200 hover:bg-slate-700"
                      >
                        <RotateCcw className="h-3 w-3" />
                        ロールバック
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="lg:col-span-3">
            <LogViewer
              lines={deployLogLines}
              title={
                selectedDeploy
                  ? `ビルド & デプロイログ (${selectedDeploy.id.slice(0, 8)})`
                  : '左のリストからデプロイを選択してください'
              }
              streaming={
                selectedDeploy?.status === 'queued' ||
                selectedDeploy?.status === 'building' ||
                selectedDeploy?.status === 'deploying'
              }
            />
          </div>
        </div>
      )}

      {tab === 'logs' && (
        <LogViewer
          lines={liveLogLines}
          title={`コンテナ標準出力 (${app.name})`}
          heightClass="h-[28rem]"
          streaming={app.status === 'running'}
        />
      )}

      {tab === 'webhook' && (
        <div className="space-y-4 rounded-2xl border border-slate-800 bg-slate-900/40 p-5 text-xs">
          <h2 className="text-sm font-semibold text-white">GitHub Push 自動デプロイ設定</h2>
          <p className="text-slate-400">
            GitHub リポジトリの <strong className="text-slate-200">Settings → Webhooks → Add webhook</strong> に以下を設定すると、Push と同時に自動ビルド＆無停止入れ替えデプロイが走ります。
          </p>

          <div className="space-y-3">
            <div>
              <label className="mb-1 block text-slate-400">Payload URL</label>
              <div className="flex gap-2">
                <input
                  readOnly
                  value={webhookUrl}
                  className="flex-1 rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-slate-200"
                />
                <button
                  type="button"
                  onClick={() => void copy('url', webhookUrl)}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-3 text-slate-200 hover:bg-slate-700"
                >
                  {copiedText === 'url' ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                  コピー
                </button>
              </div>
            </div>

            <div>
              <label className="mb-1 block text-slate-400">Content type</label>
              <code className="inline-block rounded border border-slate-800 bg-slate-950 px-3 py-1.5 text-emerald-300">
                application/json
              </code>
            </div>

            <div>
              <label className="mb-1 block text-slate-400">Secret (HMAC-SHA256)</label>
              <div className="flex flex-wrap gap-2">
                <input
                  readOnly
                  type={revealWebhookSecret ? 'text' : 'password'}
                  value={webhookSecret}
                  className="flex-1 rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-slate-200"
                />
                <button
                  type="button"
                  onClick={() => setRevealWebhookSecret((v) => !v)}
                  className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-slate-300 hover:bg-slate-700"
                >
                  {revealWebhookSecret ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
                <button
                  type="button"
                  onClick={() => void copy('secret', webhookSecret)}
                  className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-slate-200 hover:bg-slate-700"
                >
                  {copiedText === 'secret' ? 'コピー済' : 'コピー'}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const res = await apiRequest<{ webhookSecret: string }>(
                      `/api/apps/${app.id}/webhook-secret/rotate`,
                      { method: 'POST' },
                    );
                    setWebhookSecret(res.webhookSecret);
                  }}
                  className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-amber-300 hover:bg-amber-500/20"
                >
                  シークレット再発行
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {tab === 'cron' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-800 bg-slate-900/40 p-5 text-xs">
            <div>
              <div className="text-sm font-semibold text-white">
                スケジュール: <code className="text-sky-300">{app.cronSchedule}</code>
              </div>
              <div className="mt-1 text-slate-400">
                次回実行予定: {nextCronRuns.slice(0, 3).map(formatDateTime).join(' / ') || '—'}
              </div>
            </div>
            <button
              onClick={async () => {
                await apiRequest(`/api/apps/${app.id}/cron-runs/trigger`, { method: 'POST' });
                await loadDetail();
              }}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 font-semibold text-white hover:bg-indigo-500"
            >
              <Play className="h-3.5 w-3.5" />
              今すぐ1回実行
            </button>
          </div>

          <div className="space-y-3">
            {cronRuns.map((run) => (
              <div key={run.id} className="rounded-xl border border-slate-800 bg-slate-900/40 p-4 text-xs">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <StatusBadge status={run.status} />
                    <span className="text-slate-400">Exit: {run.exitCode ?? '—'}</span>
                  </div>
                  <span className="text-slate-500">{formatDateTime(run.startedAt)}</span>
                </div>
                {run.logs && (
                  <pre className="mt-2 overflow-x-auto rounded-lg bg-slate-950 p-3 font-mono text-[11px] text-slate-300">
                    {run.logs}
                  </pre>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === 'settings' && (
        <div className="space-y-6">
          <form
            onSubmit={handleSaveSettings}
            className="space-y-4 rounded-2xl border border-slate-800 bg-slate-900/40 p-5 text-xs"
          >
            <h2 className="text-sm font-semibold text-white">サービス設定</h2>
            {saveNotice && (
              <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-emerald-300">
                {saveNotice}
              </div>
            )}

            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-slate-300">サブドメイン</label>
                <input
                  type="text"
                  value={editSubdomain}
                  onChange={(e) => setEditSubdomain(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                />
              </div>
              <div>
                <label className="mb-1 block text-slate-300">内部ポート</label>
                <input
                  type="number"
                  value={editPort}
                  onChange={(e) => setEditPort(Number(e.target.value))}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                />
              </div>
              <div>
                <label className="mb-1 block text-slate-300">ブランチ</label>
                <input
                  type="text"
                  value={editBranch}
                  onChange={(e) => setEditBranch(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                />
              </div>
              <div>
                <label className="mb-1 block text-slate-300">Dockerfile パス</label>
                <input
                  type="text"
                  value={editDockerfile}
                  onChange={(e) => setEditDockerfile(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                />
              </div>
              <div>
                <label className="mb-1 block text-slate-300">ヘルスチェックパス (例: /health)</label>
                <input
                  type="text"
                  value={editHealthPath}
                  onChange={(e) => setEditHealthPath(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                />
              </div>
              <div>
                <label className="mb-1 block text-slate-300">メモリ上限 (MB)</label>
                <input
                  type="number"
                  value={editMemory}
                  onChange={(e) => setEditMemory(Number(e.target.value))}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                />
              </div>
              <div>
                <label className="mb-1 block text-slate-300">Git 自動ポーリング間隔 (秒, 0=無効)</label>
                <input
                  type="number"
                  min={0}
                  value={editPollSec}
                  onChange={(e) => setEditPollSec(Number(e.target.value))}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                />
              </div>
              {app.serviceType === 'cron' && (
                <div>
                  <label className="mb-1 block text-slate-300">Cron スケジュール</label>
                  <input
                    type="text"
                    value={editCronSchedule}
                    onChange={(e) => setEditCronSchedule(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
                  />
                </div>
              )}
            </div>

            <label className="flex cursor-pointer items-center gap-2 text-slate-300">
              <input
                type="checkbox"
                checked={editAutoDeploy}
                onChange={(e) => setEditAutoDeploy(e.target.checked)}
              />
              GitHub Webhook による自動デプロイを有効にする
            </label>

            <button
              type="submit"
              disabled={actionBusy}
              className="rounded-xl bg-indigo-600 px-5 py-2 font-semibold text-white hover:bg-indigo-500"
            >
              設定を保存
            </button>
          </form>

          <div className="flex items-center justify-between rounded-2xl border border-rose-500/30 bg-rose-500/5 p-5 text-xs">
            <div>
              <div className="text-sm font-semibold text-rose-300">アプリを削除</div>
              <div className="mt-0.5 text-slate-400">
                稼働中のコンテナと登録環境変数をすべて削除します。
              </div>
            </div>
            <button
              onClick={handleDelete}
              className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 px-4 py-2 font-semibold text-white hover:bg-rose-500"
            >
              <Trash2 className="h-3.5 w-3.5" />
              削除する
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

const Row: React.FC<{ label: string; value: string; mono?: boolean }> = ({ label, value, mono }) => (
  <div className="flex items-center justify-between gap-4 border-b border-slate-800/60 pb-2 last:border-0 last:pb-0">
    <dt className="text-slate-400">{label}</dt>
    <dd className={`truncate text-right text-slate-200 ${mono ? 'font-mono' : ''}`}>{value}</dd>
  </div>
);
