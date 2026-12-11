import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Globe,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { apiRequest, formatDateTime } from '../api/client';
import { StatusBadge } from '../components/StatusBadge';
import type {
  CaddyStatus,
  DdnsProvider,
  DdnsRecord,
  SystemSettings,
  TlsMode,
} from '../types';

interface SettingsPageProps {
  onSaved: () => void;
}

export const SettingsPage: React.FC<SettingsPageProps> = ({ onSaved }) => {
  const [settings, setSettings] = useState<SystemSettings | null>(null);
  const [caddyStatus, setCaddyStatus] = useState<CaddyStatus | null>(null);
  const [caddyPreview, setCaddyPreview] = useState('');
  const [ddnsRecords, setDdnsRecords] = useState<DdnsRecord[]>([]);

  // Form states
  const [baseDomain, setBaseDomain] = useState('');
  const [panelSubdomain, setPanelSubdomain] = useState('panel');
  const [tlsMode, setTlsMode] = useState<TlsMode>('auto');
  const [acmeEmail, setAcmeEmail] = useState('');
  const [ddnsProvider, setDdnsProvider] = useState<DdnsProvider>('none');
  const [ddnsDomain, setDdnsDomain] = useState('');
  const [ddnsZoneId, setDdnsZoneId] = useState('');
  const [ddnsToken, setDdnsToken] = useState('');
  const [ddnsProxied, setDdnsProxied] = useState(false);
  const [ddnsWebhookUrl, setDdnsWebhookUrl] = useState('');
  const [ddnsIntervalSec, setDdnsIntervalSec] = useState(300);
  const [autoExpose, setAutoExpose] = useState(false);
  const [githubPat, setGithubPat] = useState('');
  const [globalWebhookSecret, setGlobalWebhookSecret] = useState('');
  const [pgExternalHost, setPgExternalHost] = useState('');
  const [pgExternalPort, setPgExternalPort] = useState(5432);

  // Per-app legacy DDNS add
  const [newRecProvider, setNewRecProvider] = useState<'duckdns' | 'cloudflare'>('duckdns');
  const [newRecHost, setNewRecHost] = useState('');

  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [notice, setNotice] = useState('');

  const load = async () => {
    const [sRes, previewRes, recRes] = await Promise.all([
      apiRequest<{ settings: SystemSettings; caddy: CaddyStatus }>('/api/settings'),
      apiRequest<{ config: Record<string, unknown>; status: CaddyStatus }>('/api/settings/caddy/preview'),
      apiRequest<{ records: DdnsRecord[] }>('/api/settings/ddns/records'),
    ]);

    const s = sRes.settings;
    setSettings(s);
    setCaddyStatus(sRes.caddy);
    setCaddyPreview(JSON.stringify(previewRes.config, null, 2));
    setDdnsRecords(recRes.records);

    setBaseDomain(s.base_domain);
    setPanelSubdomain(s.panel_subdomain);
    setTlsMode(s.tls_mode);
    setAcmeEmail(s.acme_email);
    setDdnsProvider(s.ddns_provider);
    setDdnsDomain(s.ddns_domain);
    setDdnsZoneId(s.ddns_zone_id);
    setDdnsProxied(s.ddns_proxied);
    setDdnsWebhookUrl(s.ddns_webhook_url);
    setDdnsIntervalSec(s.ddns_interval_sec);
    setAutoExpose(s.auto_expose_discovered);
    setPgExternalHost(s.pg_external_host);
    setPgExternalPort(s.pg_external_port);
  };

  useEffect(() => {
    void load();
  }, []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setNotice('');
    try {
      await apiRequest('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({
          base_domain: baseDomain,
          panel_subdomain: panelSubdomain,
          tls_mode: tlsMode,
          acme_email: acmeEmail,
          ddns_provider: ddnsProvider,
          ddns_domain: ddnsDomain,
          ddns_zone_id: ddnsZoneId,
          ddns_token: ddnsToken,
          ddns_proxied: ddnsProxied,
          ddns_webhook_url: ddnsWebhookUrl,
          ddns_interval_sec: ddnsIntervalSec,
          auto_expose_discovered: autoExpose,
          github_pat: githubPat,
          global_webhook_secret: globalWebhookSecret,
          pg_external_host: pgExternalHost,
          pg_external_port: pgExternalPort,
        }),
      });
      setDdnsToken('');
      setGithubPat('');
      setGlobalWebhookSecret('');
      setNotice('設定を保存し、Caddy へ設定を反映しました。');
      await load();
      onSaved();
    } finally {
      setSaving(false);
    }
  };

  const handleDdnsSync = async () => {
    setSyncing(true);
    setNotice('');
    try {
      const res = await apiRequest<{ result: { message: string; status: string } }>(
        '/api/settings/ddns/sync',
        { method: 'POST' },
      );
      setNotice(`DDNS 同期 (${res.result.status}): ${res.result.message}`);
      await load();
      onSaved();
    } finally {
      setSyncing(false);
    }
  };

  const handleCaddySync = async () => {
    setSyncing(true);
    try {
      const res = await apiRequest<{ status: CaddyStatus }>('/api/settings/caddy/sync', {
        method: 'POST',
      });
      setNotice(`Caddy 同期ステータス: ${res.status.lastSyncStatus}`);
      await load();
    } finally {
      setSyncing(false);
    }
  };

  if (!settings) {
    return <div className="py-12 text-center text-xs text-slate-400">読み込み中...</div>;
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-white">ドメイン / DDNS / SSL 自動設定</h1>
          <p className="text-xs text-slate-400">
            ワイルドカード DDNS (DuckDNS / Cloudflare / sslip.io) と Caddy による Let&apos;s Encrypt 自動SSL発行
          </p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            disabled={syncing}
            onClick={handleDdnsSync}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
            今すぐ DDNS 同期
          </button>
          <button
            type="button"
            disabled={syncing}
            onClick={handleCaddySync}
            className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20"
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            Caddy へ強制反映
          </button>
        </div>
      </div>

      {notice && (
        <div className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-xs text-emerald-300">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          {notice}
        </div>
      )}

      <form onSubmit={handleSave} className="space-y-6 text-xs">
        <div className="grid gap-6 lg:grid-cols-2">
          {/* Domain & TLS */}
          <div className="space-y-4 rounded-2xl border border-slate-800 bg-slate-900/40 p-5">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-white">
              <Globe className="h-4 w-4 text-indigo-400" />
              ベースドメイン & TLS/SSL 証明書
            </h2>

            <div>
              <label className="mb-1 block text-slate-300">ベースドメイン (例: mitsuo-oci.duckdns.org)</label>
              <input
                type="text"
                value={baseDomain}
                onChange={(e) => setBaseDomain(e.target.value)}
                placeholder="mitsuo-oci.duckdns.org"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
              />
              <p className="mt-1 text-[11px] text-slate-500">
                各アプリは <code className="text-indigo-300">&lt;subdomain&gt;.{baseDomain || 'example.com'}</code> で公開されます。
              </p>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-slate-300">管理パネルのサブドメイン</label>
                <input
                  type="text"
                  value={panelSubdomain}
                  onChange={(e) => setPanelSubdomain(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                />
              </div>
              <div>
                <label className="mb-1 block text-slate-300">ACME 通知メール (Let&apos;s Encrypt)</label>
                <input
                  type="email"
                  value={acmeEmail}
                  onChange={(e) => setAcmeEmail(e.target.value)}
                  placeholder="you@example.com"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                />
              </div>
            </div>

            <div>
              <label className="mb-1 block text-slate-300">SSL / TLS モード</label>
              <select
                value={tlsMode}
                onChange={(e) => setTlsMode(e.target.value as TlsMode)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
              >
                <option value="auto">自動 HTTP-01 (Let&apos;s Encrypt / ZeroSSL — 標準構成)</option>
                <option value="dns01_duckdns">DNS-01 ワイルドカード (DuckDNS — 要 dns01 compose)</option>
                <option value="dns01_cloudflare">DNS-01 ワイルドカード (Cloudflare — 要 dns01 compose)</option>
                <option value="local_internal">ローカル内部 CA (開発用)</option>
                <option value="disabled">無効 (HTTP のみ)</option>
              </select>
            </div>
          </div>

          {/* DDNS Provider */}
          <div className="space-y-4 rounded-2xl border border-slate-800 bg-slate-900/40 p-5">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-white">DDNS 自動同期</h2>
              <StatusBadge status={settings.ddns_last_status || 'idle'} />
            </div>

            <div className="text-[11px] text-slate-400">
              現在IP: <span className="font-mono text-slate-200">{settings.ddns_last_ip || '未取得'}</span> • 最終同期:{' '}
              {formatDateTime(settings.ddns_last_synced_at)}
            </div>

            <div>
              <label className="mb-1 block text-slate-300">DDNS プロバイダー</label>
              <select
                value={ddnsProvider}
                onChange={(e) => setDdnsProvider(e.target.value as DdnsProvider)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
              >
                <option value="duckdns">DuckDNS (無料・ワイルドカード *.xxx.duckdns.org 自動対応)</option>
                <option value="cloudflare">Cloudflare DNS API (独自ドメイン + *.domain)</option>
                <option value="sslip">sslip.io (ドメイン登録不要・IP直結)</option>
                <option value="webhook">カスタム Webhook DDNS</option>
                <option value="none">無効 (手動DNS)</option>
              </select>
            </div>

            {ddnsProvider === 'duckdns' && (
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-slate-300">DuckDNS サブドメイン</label>
                  <input
                    type="text"
                    value={ddnsDomain}
                    onChange={(e) => setDdnsDomain(e.target.value)}
                    placeholder="mitsuo-oci"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-slate-300">
                    DuckDNS Token {settings.has_ddns_token && <span className="text-emerald-400">(設定済)</span>}
                  </label>
                  <input
                    type="password"
                    value={ddnsToken}
                    onChange={(e) => setDdnsToken(e.target.value)}
                    placeholder="変更する場合のみ入力"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                  />
                </div>
              </div>
            )}

            {ddnsProvider === 'cloudflare' && (
              <div className="space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-slate-300">Cloudflare Zone ID</label>
                    <input
                      type="text"
                      value={ddnsZoneId}
                      onChange={(e) => setDdnsZoneId(e.target.value)}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-slate-300">
                      API Token {settings.has_ddns_token && <span className="text-emerald-400">(設定済)</span>}
                    </label>
                    <input
                      type="password"
                      value={ddnsToken}
                      onChange={(e) => setDdnsToken(e.target.value)}
                      placeholder="変更する場合のみ入力"
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                    />
                  </div>
                </div>
                <label className="flex items-center gap-2 text-slate-300">
                  <input
                    type="checkbox"
                    checked={ddnsProxied}
                    onChange={(e) => setDdnsProxied(e.target.checked)}
                  />
                  Cloudflare Proxy (オレンジ雲) を有効にする
                </label>
              </div>
            )}

            {ddnsProvider === 'webhook' && (
              <div>
                <label className="mb-1 block text-slate-300">Webhook URL (&#123;&#123;ip&#125;&#125; / &#123;&#123;domain&#125;&#125;)</label>
                <input
                  type="text"
                  value={ddnsWebhookUrl}
                  onChange={(e) => setDdnsWebhookUrl(e.target.value)}
                  placeholder="https://dns.example.com/update?ip={{ip}}&domain={{domain}}"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
                />
              </div>
            )}

            <div>
              <label className="mb-1 block text-slate-300">同期間隔 (秒)</label>
              <input
                type="number"
                min={60}
                value={ddnsIntervalSec}
                onChange={(e) => setDdnsIntervalSec(Number(e.target.value))}
                className="w-32 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
              />
            </div>
          </div>

          {/* GitHub & Auto-Discovery */}
          <div className="space-y-4 rounded-2xl border border-slate-800 bg-slate-900/40 p-5">
            <h2 className="text-sm font-semibold text-white">GitHub 連携 & Docker 自動検出</h2>
            <div>
              <label className="mb-1 block text-slate-300">
                GitHub Personal Access Token (Private Repo 用){' '}
                {settings.has_github_pat && <span className="text-emerald-400">(設定済)</span>}
              </label>
              <input
                type="password"
                value={githubPat}
                onChange={(e) => setGithubPat(e.target.value)}
                placeholder="ghp_... (変更する場合のみ入力)"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
              />
            </div>
            <div>
              <label className="mb-1 block text-slate-300">
                グローバル Webhook Secret (任意){' '}
                {settings.has_global_webhook_secret && <span className="text-emerald-400">(設定済)</span>}
              </label>
              <input
                type="password"
                value={globalWebhookSecret}
                onChange={(e) => setGlobalWebhookSecret(e.target.value)}
                placeholder="変更する場合のみ入力"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
              />
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-slate-300">
              <input
                type="checkbox"
                checked={autoExpose}
                onChange={(e) => setAutoExpose(e.target.checked)}
              />
              ホスト上で新規起動された Docker コンテナを自動的に HTTPS 公開する
            </label>
          </div>

          {/* DBaaS External Info */}
          <div className="space-y-4 rounded-2xl border border-slate-800 bg-slate-900/40 p-5">
            <h2 className="text-sm font-semibold text-white">DBaaS 外部接続ホスト設定 (任意)</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-slate-300">外部公開ホスト名 / IP</label>
                <input
                  type="text"
                  value={pgExternalHost}
                  onChange={(e) => setPgExternalHost(e.target.value)}
                  placeholder="db.mitsuo-oci.duckdns.org"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                />
              </div>
              <div>
                <label className="mb-1 block text-slate-300">外部公開ポート</label>
                <input
                  type="number"
                  value={pgExternalPort}
                  onChange={(e) => setPgExternalPort(Number(e.target.value))}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                />
              </div>
            </div>
            <div className="flex justify-end pt-2">
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-5 py-2.5 font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                <Save className="h-4 w-4" />
                {saving ? '保存中...' : '設定を保存'}
              </button>
            </div>
          </div>
        </div>
      </form>

      {/* Per-app legacy DDNS records */}
      <div className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/40 p-5 text-xs">
        <h2 className="text-sm font-semibold text-white">個別 DDNS ホスト名管理（レガシー移行用）</h2>
        <div className="flex flex-wrap gap-2">
          <select
            value={newRecProvider}
            onChange={(e) => setNewRecProvider(e.target.value as 'duckdns' | 'cloudflare')}
            className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
          >
            <option value="duckdns">DuckDNS</option>
            <option value="cloudflare">Cloudflare</option>
          </select>
          <input
            type="text"
            value={newRecHost}
            onChange={(e) => setNewRecHost(e.target.value)}
            placeholder="my-old-app.duckdns.org"
            className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
          />
          <button
            type="button"
            onClick={async () => {
              if (!newRecHost.trim()) return;
              await apiRequest('/api/settings/ddns/records', {
                method: 'POST',
                body: JSON.stringify({ provider: newRecProvider, hostname: newRecHost }),
              });
              setNewRecHost('');
              await load();
            }}
            className="inline-flex items-center gap-1 rounded-lg bg-slate-800 px-3 py-1.5 text-slate-200 hover:bg-slate-700"
          >
            <Plus className="h-3.5 w-3.5" />
            追加
          </button>
        </div>

        {ddnsRecords.length > 0 && (
          <div className="divide-y divide-slate-800 pt-2">
            {ddnsRecords.map((r) => (
              <div key={r.id} className="flex items-center justify-between py-2">
                <div>
                  <span className="font-mono text-slate-200">{r.hostname}</span>{' '}
                  <span className="text-slate-500">({r.provider})</span>
                </div>
                <div className="flex items-center gap-3">
                  <StatusBadge status={r.lastStatus} />
                  <button
                    onClick={async () => {
                      await apiRequest(`/api/settings/ddns/records/${r.id}`, { method: 'DELETE' });
                      await load();
                    }}
                    className="text-slate-400 hover:text-rose-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Caddy Preview */}
      <div className="space-y-2 rounded-2xl border border-slate-800 bg-slate-900/40 p-5 text-xs">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-white">Caddy 生成済み JSON ルーティングプレビュー</h2>
          {caddyStatus && <StatusBadge status={caddyStatus.lastSyncStatus} />}
        </div>
        <pre className="max-h-72 overflow-auto rounded-xl border border-slate-800 bg-slate-950 p-3 font-mono text-[11px] text-slate-300">
          {caddyPreview}
        </pre>
      </div>
    </div>
  );
};
