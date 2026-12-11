import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, Search, ArrowDownToLine } from 'lucide-react';

interface LogViewerProps {
  lines: string[];
  title?: string;
  heightClass?: string;
  streaming?: boolean;
}

export const LogViewer: React.FC<LogViewerProps> = ({
  lines,
  title = 'ログ出力',
  heightClass = 'h-96',
  streaming = false,
}) => {
  const [filter, setFilter] = useState('');
  const [autoScroll, setAutoScroll] = useState(true);
  const [copied, setCopied] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const filteredLines = useMemo(() => {
    if (!filter.trim()) return lines;
    const q = filter.toLowerCase();
    return lines.filter((l) => l.toLowerCase().includes(q));
  }, [lines, filter]);

  useEffect(() => {
    if (autoScroll && containerRef.current) {
      containerRef.current.scrollTop = containerRef.current.scrollHeight;
    }
  }, [filteredLines, autoScroll]);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(filteredLines.join('\n'));
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="overflow-hidden rounded-xl border border-slate-800 bg-slate-950">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-900/70 px-3 py-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-slate-300">{title}</span>
          {streaming && (
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-300">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
              LIVE
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="ログを絞り込み..."
              className="w-44 rounded-lg border border-slate-700 bg-slate-900 py-1 pl-8 pr-2.5 text-xs text-slate-200 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
            />
          </div>
          <button
            type="button"
            onClick={() => setAutoScroll((v) => !v)}
            className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs ${
              autoScroll
                ? 'border-indigo-500/40 bg-indigo-500/15 text-indigo-300'
                : 'border-slate-700 bg-slate-900 text-slate-400'
            }`}
          >
            <ArrowDownToLine className="h-3.5 w-3.5" />
            自動追従
          </button>
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? 'コピー済' : 'コピー'}
          </button>
        </div>
      </div>

      <div
        ref={containerRef}
        className={`${heightClass} overflow-y-auto p-3 font-mono text-xs leading-relaxed text-slate-300`}
      >
        {filteredLines.length === 0 ? (
          <div className="text-slate-500">ログはまだありません。</div>
        ) : (
          filteredLines.map((line, idx) => (
            <div
              key={idx}
              className={`whitespace-pre-wrap break-all ${
                line.includes('ERROR') || line.includes('failed')
                  ? 'text-rose-300'
                  : line.includes('succeeded') || line.includes('Started container')
                    ? 'text-emerald-300'
                    : 'text-slate-300'
              }`}
            >
              {line}
            </div>
          ))
        )}
      </div>
    </div>
  );
};
