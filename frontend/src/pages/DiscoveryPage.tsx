import React, { useEffect, useState } from 'react';
import {
  ArrowUpRight,
  Container,
  Download,
  ExternalLink,
  RefreshCw,
} from 'lucide-react';
import { apiRequest } from '../api/client';
import { StatusBadge } from '../components/StatusBadge';
import type { DiscoveredContainer } from '../types';

interface DiscoveryPageProps {
  baseDomain: string;
  onAdoptedApp: (appId: string) => void;
}

export const DiscoveryPage: React.FC<DiscoveryPageProps> = ({ baseDomain, onAdoptedApp }) => {
  const [containers, setContainers] = useState<DiscoveredContainer[]>([]);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [edits, setEdits] = useState<Record<string, { subdomain: string; targetPort: number }>>({});

  const load = async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{ containers: DiscoveredContainer[] }>('/api/discovery');
      setContainers(res.containers);
      const map: Record<string, { subdomain: string; targetPort: number }> = {};
      for (const c of res.containers) {
        map[c.containerId] = { subdomain: c.subdomain, targetPort: c.targetPort };
      }
      setEdits(map);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const handleScan = async () => {
    setScanning(true);
    try {
      const res = await apiRequest<{ containers: DiscoveredContainer[] }>('/api/discovery/scan', {
        method: 'POST',
      });
      setContainers(res.containers);
    } finally {
      setScanning(false);
    }
  };

  const handleToggleExpose = async (c: DiscoveredContainer, exposed: boolean) => {
    const draft = edits[c.containerId] || { subdomain: c.subdomain, targetPort: c.targetPort };
    await apiRequest(`/api/discovery/${c.containerId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        exposed,
        subdomain: draft.subdomain,
        targetPort: draft.targetPort || c.detectedPorts[0] || 3000,
      }),
    });
    await load();
  };

  const handleAdopt = async (c: DiscoveredContainer) => {
    if (!window.confirm(`「${c.containerName}」を Mini-Render 管理アプリとして取り込みますか？`)) {
      return;
    }
    const res = await apiRequest<{ app: { id: string } }>(`/api/discovery/${c.containerId}/adopt`, {
      method: 'POST',
    });
    onAdoptedApp(res.app.id);
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-white">Docker 自動検出 (Auto-Discovery)</h1>
          <p className="text-xs text-slate-400">
            OCI 上で直接起動された Docker コンテナを自動検出し、ワンクリックで DDNS + HTTPS 公開します。
          </p>
        </div>
        <button
          onClick={handleScan}
          disabled={scanning}
          className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${scanning ? 'animate-spin' : ''}`} />
          今すぐスキャン
        </button>
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-3.5 text-xs text-slate-400">
        ヒント: <code className="text-indigo-300">docker run --label mini-render.enable=true --label mini-render.port=8080 ...</code> のようにラベルを付けて起動すると、操作なしで即座に HTTPS 公開されます。
      </div>

      {loading ? (
        <div className="py-12 text-center text-xs text-slate-400">スキャン中...</div>
      ) : containers.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-800 py-16 text-center text-xs text-slate-500">
          未管理の Docker コンテナは検出されませんでした。
        </div>
      ) : (
        <div className="space-y-3">
          {containers.map((c) => {
            const draft = edits[c.containerId] || { subdomain: c.subdomain, targetPort: c.targetPort };
            return (
              <div
                key={c.containerId}
                className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-slate-800 bg-slate-900/50 p-4"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Container className="h-4 w-4 text-sky-400" />
                    <span className="text-sm font-bold text-white">{c.containerName}</span>
                    <StatusBadge status={c.state} />
                    {c.exposed && (
                      <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
                        HTTPS 公開中
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-slate-400">
                    イメージ: <span className="font-mono text-slate-300">{c.image}</span> • 検出ポート:{' '}
                    {c.detectedPorts.length > 0 ? c.detectedPorts.join(', ') : 'なし'}
                  </div>
                  {c.publicUrl && (
                    <a
                      href={c.publicUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-xs text-emerald-400 hover:underline"
                    >
                      {c.publicUrl}
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <div className="flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-950 px-2 py-1">
                    <input
                      type="text"
                      value={draft.subdomain}
                      onChange={(e) =>
                        setEdits((prev) => ({
                          ...prev,
                          [c.containerId]: { ...draft, subdomain: e.target.value },
                        }))
                      }
                      className="w-28 bg-transparent font-mono text-xs text-slate-200 focus:outline-none"
                    />
                    <span className="text-[11px] text-slate-500">
                      .{baseDomain || 'domain'}
                    </span>
                  </div>

                  <div className="flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-950 px-2 py-1">
                    <span className="text-[11px] text-slate-500">:</span>
                    <input
                      type="number"
                      value={draft.targetPort || ''}
                      placeholder="3000"
                      onChange={(e) =>
                        setEdits((prev) => ({
                          ...prev,
                          [c.containerId]: { ...draft, targetPort: Number(e.target.value) },
                        }))
                      }
                      className="w-16 bg-transparent font-mono text-xs text-slate-200 focus:outline-none"
                    />
                  </div>

                  {c.exposed ? (
                    <>
                      <button
                        onClick={() => void handleToggleExpose(c, true)}
                        className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-slate-200 hover:bg-slate-700"
                      >
                        ルート更新
                      </button>
                      <button
                        onClick={() => void handleToggleExpose(c, false)}
                        className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-rose-300 hover:bg-rose-500/20"
                      >
                        非公開にする
                      </button>
                    </>
                  ) : (
                    <button
                      onClick={() => void handleToggleExpose(c, true)}
                      className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 font-semibold text-white hover:bg-emerald-500"
                    >
                      <ArrowUpRight className="h-3.5 w-3.5" />
                      HTTPS 公開
                    </button>
                  )}

                  <button
                    onClick={() => void handleAdopt(c)}
                    title="Mini-Render 管理アプリに取り込む"
                    className="inline-flex items-center gap-1 rounded-lg border border-indigo-500/30 bg-indigo-500/10 px-3 py-1.5 text-indigo-300 hover:bg-indigo-500/20"
                  >
                    <Download className="h-3.5 w-3.5" />
                    取り込み
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
