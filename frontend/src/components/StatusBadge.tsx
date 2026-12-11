import React from 'react';

const STATUS_STYLES: Record<string, { bg: string; text: string; dot: string; label?: string }> = {
  running: { bg: 'bg-emerald-500/15 border-emerald-500/30', text: 'text-emerald-300', dot: 'bg-emerald-400', label: '稼働中' },
  succeeded: { bg: 'bg-emerald-500/15 border-emerald-500/30', text: 'text-emerald-300', dot: 'bg-emerald-400', label: '成功' },
  ready: { bg: 'bg-emerald-500/15 border-emerald-500/30', text: 'text-emerald-300', dot: 'bg-emerald-400', label: '稼働中' },
  online: { bg: 'bg-emerald-500/15 border-emerald-500/30', text: 'text-emerald-300', dot: 'bg-emerald-400', label: 'オンライン' },
  ok: { bg: 'bg-emerald-500/15 border-emerald-500/30', text: 'text-emerald-300', dot: 'bg-emerald-400', label: '正常' },
  scheduled: { bg: 'bg-sky-500/15 border-sky-500/30', text: 'text-sky-300', dot: 'bg-sky-400', label: 'スケジュール済' },
  building: { bg: 'bg-amber-500/15 border-amber-500/30', text: 'text-amber-300', dot: 'bg-amber-400 animate-pulse', label: 'ビルド中' },
  deploying: { bg: 'bg-indigo-500/15 border-indigo-500/30', text: 'text-indigo-300', dot: 'bg-indigo-400 animate-pulse', label: 'デプロイ中' },
  queued: { bg: 'bg-slate-500/15 border-slate-500/30', text: 'text-slate-300', dot: 'bg-slate-400', label: '待機中' },
  stopped: { bg: 'bg-slate-700/40 border-slate-600/40', text: 'text-slate-300', dot: 'bg-slate-400', label: '停止中' },
  exited: { bg: 'bg-slate-700/40 border-slate-600/40', text: 'text-slate-300', dot: 'bg-slate-400', label: '停止' },
  offline: { bg: 'bg-slate-700/40 border-slate-600/40', text: 'text-slate-400', dot: 'bg-slate-500', label: 'オフライン' },
  failed: { bg: 'bg-rose-500/15 border-rose-500/30', text: 'text-rose-300', dot: 'bg-rose-400', label: '失敗' },
  error: { bg: 'bg-rose-500/15 border-rose-500/30', text: 'text-rose-300', dot: 'bg-rose-400', label: 'エラー' },
};

export const StatusBadge: React.FC<{ status: string; label?: string }> = ({ status, label }) => {
  const key = status.toLowerCase();
  const style = STATUS_STYLES[key] || {
    bg: 'bg-slate-700/40 border-slate-600/40',
    text: 'text-slate-300',
    dot: 'bg-slate-400',
  };

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${style.bg} ${style.text}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${style.dot}`} />
      {label || style.label || status}
    </span>
  );
};
