import React, { useState } from 'react';
import { Modal } from './Modal';
import { apiRequest } from '../api/client';
import type { AppRecord, ServiceType, SourceType } from '../types';

interface CreateAppModalProps {
  open: boolean;
  onClose: () => void;
  baseDomain: string;
  onCreated: (app: AppRecord) => void;
}

export const CreateAppModal: React.FC<CreateAppModalProps> = ({
  open,
  onClose,
  baseDomain,
  onCreated,
}) => {
  const [name, setName] = useState('');
  const [serviceType, setServiceType] = useState<ServiceType>('web');
  const [sourceType, setSourceType] = useState<SourceType>('git');
  const [repoUrl, setRepoUrl] = useState('');
  const [branch, setBranch] = useState('main');
  const [dockerfilePath, setDockerfilePath] = useState('Dockerfile');
  const [dockerImage, setDockerImage] = useState('');
  const [port, setPort] = useState(3000);
  const [subdomain, setSubdomain] = useState('');
  const [cronSchedule, setCronSchedule] = useState('0 8 * * 1-5');
  const [memoryLimitMb, setMemoryLimitMb] = useState(512);
  const [initialEnvText, setInitialEnvText] = useState('');
  const [deployImmediately, setDeployImmediately] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const previewSlug = (subdomain || name || 'my-app')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError('');
    try {
      const res = await apiRequest<{ app: AppRecord }>('/api/apps', {
        method: 'POST',
        body: JSON.stringify({
          name,
          serviceType,
          sourceType,
          repoUrl: sourceType === 'git' ? repoUrl : undefined,
          branch: sourceType === 'git' ? branch : undefined,
          dockerfilePath: sourceType === 'git' ? dockerfilePath : undefined,
          dockerImage: sourceType === 'image' ? dockerImage : undefined,
          port,
          subdomain: subdomain || undefined,
          cronSchedule: serviceType === 'cron' ? cronSchedule : undefined,
          memoryLimitMb,
          initialEnvText,
          deployImmediately,
        }),
      });
      onCreated(res.app);
      onClose();
      setName('');
      setRepoUrl('');
      setDockerImage('');
      setSubdomain('');
      setInitialEnvText('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'アプリ作成に失敗しました');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="新規アプリ作成 (Git / Docker Image)">
      <form onSubmit={handleSubmit} className="space-y-4 text-xs">
        {error && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-rose-300">
            {error}
          </div>
        )}

        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1 block font-medium text-slate-300">アプリ名 *</label>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="LineKakeibo"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <div>
            <label className="mb-1 block font-medium text-slate-300">サービス種別</label>
            <select
              value={serviceType}
              onChange={(e) => setServiceType(e.target.value as ServiceType)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 focus:border-indigo-500 focus:outline-none"
            >
              <option value="web">Web Service (HTTPS公開)</option>
              <option value="worker">Background Worker (Bot / 常駐)</option>
              <option value="cron">Cron Job (定期バッチ)</option>
            </select>
          </div>
        </div>

        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setSourceType('git')}
            className={`flex-1 rounded-lg border py-2 font-medium ${
              sourceType === 'git'
                ? 'border-indigo-500 bg-indigo-500/15 text-indigo-200'
                : 'border-slate-800 bg-slate-950 text-slate-400'
            }`}
          >
            GitHub リポジトリからビルド
          </button>
          <button
            type="button"
            onClick={() => setSourceType('image')}
            className={`flex-1 rounded-lg border py-2 font-medium ${
              sourceType === 'image'
                ? 'border-indigo-500 bg-indigo-500/15 text-indigo-200'
                : 'border-slate-800 bg-slate-950 text-slate-400'
            }`}
          >
            Docker イメージを直接指定
          </button>
        </div>

        {sourceType === 'git' ? (
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label className="mb-1 block font-medium text-slate-300">GitHub Repo URL *</label>
              <input
                type="text"
                required
                value={repoUrl}
                onChange={(e) => setRepoUrl(e.target.value)}
                placeholder="https://github.com/user/repo"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 focus:border-indigo-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block font-medium text-slate-300">ブランチ</label>
              <input
                type="text"
                value={branch}
                onChange={(e) => setBranch(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 focus:border-indigo-500 focus:outline-none"
              />
            </div>
            <div className="sm:col-span-3">
              <label className="mb-1 block font-medium text-slate-300">
                Dockerfile パス（存在しない場合は Node/Python/Go/Static を自動生成）
              </label>
              <input
                type="text"
                value={dockerfilePath}
                onChange={(e) => setDockerfilePath(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 focus:border-indigo-500 focus:outline-none"
              />
            </div>
          </div>
        ) : (
          <div>
            <label className="mb-1 block font-medium text-slate-300">Docker イメージ *</label>
            <input
              type="text"
              required
              value={dockerImage}
              onChange={(e) => setDockerImage(e.target.value)}
              placeholder="miniflux/miniflux:latest"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
          </div>
        )}

        {serviceType === 'web' && (
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block font-medium text-slate-300">サブドメイン</label>
              <input
                type="text"
                value={subdomain}
                onChange={(e) => setSubdomain(e.target.value)}
                placeholder={previewSlug}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 focus:border-indigo-500 focus:outline-none"
              />
              <p className="mt-1 text-[11px] text-emerald-400">
                公開URL: https://{previewSlug || 'app'}.{baseDomain || 'your-domain.duckdns.org'}
              </p>
            </div>
            <div>
              <label className="mb-1 block font-medium text-slate-300">コンテナ内部ポート</label>
              <input
                type="number"
                value={port}
                onChange={(e) => setPort(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 focus:border-indigo-500 focus:outline-none"
              />
            </div>
          </div>
        )}

        {serviceType === 'cron' && (
          <div>
            <label className="mb-1 block font-medium text-slate-300">Cron スケジュール (5フィールド) *</label>
            <input
              type="text"
              required
              value={cronSchedule}
              onChange={(e) => setCronSchedule(e.target.value)}
              placeholder="0 8 * * 1-5"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
          </div>
        )}

        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1 block font-medium text-slate-300">メモリ上限 (MB)</label>
            <input
              type="number"
              min={64}
              value={memoryLimitMb}
              onChange={(e) => setMemoryLimitMb(Number(e.target.value))}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
          </div>
          <div className="flex items-end pb-2">
            <label className="flex cursor-pointer items-center gap-2 text-slate-300">
              <input
                type="checkbox"
                checked={deployImmediately}
                onChange={(e) => setDeployImmediately(e.target.checked)}
                className="rounded border-slate-700 bg-slate-950 text-indigo-600"
              />
              作成後すぐに初回デプロイを実行する
            </label>
          </div>
        </div>

        <div>
          <label className="mb-1 block font-medium text-slate-300">初期 .env 環境変数（任意）</label>
          <textarea
            rows={4}
            value={initialEnvText}
            onChange={(e) => setInitialEnvText(e.target.value)}
            placeholder={'NODE_ENV=production\nAPI_KEY=xxx'}
            className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2.5 font-mono text-slate-200 focus:border-indigo-500 focus:outline-none"
          />
        </div>

        <div className="flex justify-end gap-2 border-t border-slate-800 pt-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-700 px-4 py-2 text-slate-300 hover:bg-slate-800"
          >
            キャンセル
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="rounded-lg bg-indigo-600 px-4 py-2 font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {submitting ? '作成中...' : 'アプリを作成'}
          </button>
        </div>
      </form>
    </Modal>
  );
};
