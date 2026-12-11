import React, { useState } from 'react';
import { KeyRound, Lock, Server, User } from 'lucide-react';
import { apiRequest } from '../api/client';
import type { UserInfo } from '../types';

interface AuthPageProps {
  needsSetup: boolean;
  requiresSetupToken?: boolean;
  onAuthenticated: (user: UserInfo) => void;
}

export const AuthPage: React.FC<AuthPageProps> = ({
  needsSetup,
  requiresSetupToken = false,
  onAuthenticated,
}) => {
  const [username, setUsername] = useState('mitsuo');
  const [password, setPassword] = useState('');
  const [setupToken, setSetupToken] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError('');
    try {
      const endpoint = needsSetup ? '/api/auth/setup' : '/api/auth/login';
      const payload =
        needsSetup && requiresSetupToken
          ? { username, password, setupToken }
          : { username, password };
      const res = await apiRequest<{ user: UserInfo }>(endpoint, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      onAuthenticated(res.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : '認証に失敗しました');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-950 px-4">
      <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900/70 p-8 shadow-2xl">
        <div className="mb-6 flex flex-col items-center text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-500 to-emerald-500 shadow-lg shadow-indigo-500/20">
            <Server className="h-6 w-6 text-white" />
          </div>
          <h1 className="text-xl font-bold text-white">Mini-Render</h1>
          <p className="mt-1 text-xs text-slate-400">
            {needsSetup
              ? '初回セットアップ：管理者アカウントを作成してください'
              : 'OCI セルフホスト PaaS & DBaaS 管理パネル'}
          </p>
        </div>

        {error && (
          <div className="mb-4 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">ユーザー名</label>
            <div className="relative">
              <User className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
              <input
                type="text"
                required
                minLength={2}
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 py-2.5 pl-9 pr-3 text-sm text-slate-100 focus:border-indigo-500 focus:outline-none"
              />
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              パスワード {needsSetup && <span className="text-slate-500">(8文字以上)</span>}
            </label>
            <div className="relative">
              <Lock className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
              <input
                type="password"
                required
                minLength={needsSetup ? 8 : 1}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full rounded-xl border border-slate-700 bg-slate-950 py-2.5 pl-9 pr-3 text-sm text-slate-100 focus:border-indigo-500 focus:outline-none"
              />
            </div>
          </div>

          {needsSetup && requiresSetupToken && (
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300">
                セットアップトークン
              </label>
              <div className="relative">
                <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
                <input
                  type="password"
                  required
                  value={setupToken}
                  onChange={(e) => setSetupToken(e.target.value)}
                  placeholder="SETUP_TOKEN または ./data/setup-token"
                  className="w-full rounded-xl border border-slate-700 bg-slate-950 py-2.5 pl-9 pr-3 text-sm text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </div>
              <p className="mt-1.5 text-[11px] text-slate-400">
                サーバーの <code className="text-slate-300">.env (SETUP_TOKEN)</code> または{' '}
                <code className="text-slate-300">./data/setup-token</code> の値を入力してください
              </p>
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-xl bg-indigo-600 py-2.5 text-sm font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-50"
          >
            {submitting ? '処理中...' : needsSetup ? '管理者を作成して開始' : 'ログイン'}
          </button>
        </form>
      </div>
    </div>
  );
};
