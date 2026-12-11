import React from 'react';
import {
  Boxes,
  Container,
  Database,
  Globe,
  LayoutDashboard,
  LogOut,
  Server,
} from 'lucide-react';
import type { DashboardData, UserInfo } from '../types';

export type NavSection = 'dashboard' | 'apps' | 'discovery' | 'databases' | 'settings';

interface LayoutProps {
  activeSection: NavSection;
  onNavigate: (section: NavSection) => void;
  user: UserInfo;
  onLogout: () => void;
  health?: DashboardData['health'];
  demoMode?: boolean;
  publicIp?: string;
  children: React.ReactNode;
}

const NAV_ITEMS: Array<{ id: NavSection; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'dashboard', label: 'ダッシュボード', icon: LayoutDashboard },
  { id: 'apps', label: 'アプリ管理', icon: Boxes },
  { id: 'discovery', label: 'Docker自動検出', icon: Container },
  { id: 'databases', label: 'データベース (DBaaS)', icon: Database },
  { id: 'settings', label: 'ドメイン / DDNS / SSL', icon: Globe },
];

export const Layout: React.FC<LayoutProps> = ({
  activeSection,
  onNavigate,
  user,
  onLogout,
  health,
  demoMode,
  publicIp,
  children,
}) => {
  return (
    <div className="flex min-h-screen bg-slate-950 text-slate-100">
      {/* Sidebar */}
      <aside className="hidden w-64 shrink-0 flex-col border-r border-slate-800/80 bg-slate-900/50 md:flex">
        <div className="flex items-center gap-2.5 border-b border-slate-800/80 px-5 py-4">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-500 to-emerald-500 shadow-lg shadow-indigo-500/20">
            <Server className="h-5 w-5 text-white" />
          </div>
          <div>
            <div className="text-sm font-bold tracking-tight text-white">Mini-Render</div>
            <div className="text-[11px] text-slate-400">OCI PaaS + DBaaS</div>
          </div>
        </div>

        <nav className="flex-1 space-y-1 p-3">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeSection === item.id;
            return (
              <button
                key={item.id}
                onClick={() => onNavigate(item.id)}
                className={`flex w-full items-center gap-3 rounded-xl px-3.5 py-2.5 text-left text-sm font-medium transition ${
                  active
                    ? 'bg-indigo-600/20 text-indigo-300 ring-1 ring-indigo-500/30'
                    : 'text-slate-400 hover:bg-slate-800/60 hover:text-slate-200'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                {item.label}
              </button>
            );
          })}
        </nav>

        <div className="border-t border-slate-800/80 p-3">
          <div className="flex items-center justify-between rounded-xl bg-slate-900 px-3 py-2.5">
            <div>
              <div className="text-xs font-medium text-slate-200">{user.username}</div>
              <div className="text-[11px] text-slate-500">{user.role}</div>
            </div>
            <button
              onClick={onLogout}
              title="ログアウト"
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-rose-300"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top bar */}
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 bg-slate-900/30 px-4 py-3 md:px-6">
          {/* Mobile nav */}
          <div className="flex items-center gap-2 overflow-x-auto md:hidden">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  onClick={() => onNavigate(item.id)}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium whitespace-nowrap ${
                    activeSection === item.id
                      ? 'bg-indigo-600 text-white'
                      : 'bg-slate-900 text-slate-400'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {item.label}
                </button>
              );
            })}
          </div>

          <div className="hidden items-center gap-2 text-xs text-slate-400 md:flex">
            <span>コントロールプレーン稼働中</span>
            {publicIp && (
              <span className="rounded-md border border-slate-800 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-300">
                IP: {publicIp}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            {demoMode && (
              <span className="rounded-full border border-amber-500/30 bg-amber-500/15 px-2.5 py-0.5 font-semibold text-amber-300">
                DEMO MODE (Docker/DB モック稼働)
              </span>
            )}
            {health && (
              <>
                <HealthPill label="Docker" ok={health.docker === 'online'} />
                <HealthPill label="Caddy" ok={health.caddy === 'ok'} warn={health.caddy === 'offline'} />
                <HealthPill label="PostgreSQL" ok={health.postgres === 'online'} />
                <HealthPill label="Redis" ok={health.redis === 'online'} />
              </>
            )}
          </div>
        </header>

        <main className="mx-auto w-full max-w-7xl flex-1 p-4 md:p-6">{children}</main>
      </div>
    </div>
  );
};

const HealthPill: React.FC<{ label: string; ok: boolean; warn?: boolean }> = ({ label, ok, warn }) => (
  <span
    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-medium ${
      ok
        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
        : warn
          ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
          : 'border-rose-500/30 bg-rose-500/10 text-rose-300'
    }`}
  >
    <span
      className={`h-1.5 w-1.5 rounded-full ${
        ok ? 'bg-emerald-400' : warn ? 'bg-amber-400' : 'bg-rose-400'
      }`}
    />
    {label}
  </span>
);
