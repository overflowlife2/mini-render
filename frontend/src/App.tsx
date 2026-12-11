import React, { useEffect, useState } from 'react';
import { apiRequest, setOnUnauthorized } from './api/client';
import { Layout, type NavSection } from './components/Layout';
import { AuthPage } from './pages/AuthPage';
import { DashboardPage } from './pages/DashboardPage';
import { AppsPage } from './pages/AppsPage';
import { AppDetailPage } from './pages/AppDetailPage';
import { DiscoveryPage } from './pages/DiscoveryPage';
import { DatabasesPage } from './pages/DatabasesPage';
import { DatabaseDetailPage } from './pages/DatabaseDetailPage';
import { SettingsPage } from './pages/SettingsPage';
import type { DashboardData, UserInfo } from './types';

export const App: React.FC = () => {
  const [booting, setBooting] = useState(true);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [requiresSetupToken, setRequiresSetupToken] = useState(false);
  const [user, setUser] = useState<UserInfo | null>(null);

  const [section, setSection] = useState<NavSection>('dashboard');
  const [selectedAppId, setSelectedAppId] = useState<string | null>(null);
  const [selectedDbId, setSelectedDbId] = useState<string | null>(null);
  const [dashboard, setDashboard] = useState<DashboardData | null>(null);

  const refreshDashboard = async () => {
    try {
      const data = await apiRequest<DashboardData>('/api/dashboard');
      setDashboard(data);
    } catch {
      // Ignore if unauthorized
    }
  };

  useEffect(() => {
    setOnUnauthorized(() => {
      setUser(null);
      setDashboard(null);
    });

    const bootstrap = async () => {
      try {
        const status = await apiRequest<{ needsSetup: boolean; requiresSetupToken?: boolean }>(
          '/api/auth/status',
        );
        setNeedsSetup(status.needsSetup);
        setRequiresSetupToken(Boolean(status.requiresSetupToken));
        if (!status.needsSetup) {
          try {
            const me = await apiRequest<{ user: UserInfo }>('/api/auth/me');
            setUser(me.user);
            await refreshDashboard();
          } catch {
            setUser(null);
          }
        }
      } finally {
        setBooting(false);
      }
    };
    void bootstrap();
  }, []);

  if (booting) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-950 text-xs text-slate-400">
        Mini-Render を起動中...
      </div>
    );
  }

  if (!user) {
    return (
      <AuthPage
        needsSetup={needsSetup}
        requiresSetupToken={requiresSetupToken}
        onAuthenticated={async (loggedInUser) => {
          setNeedsSetup(false);
          setRequiresSetupToken(false);
          setUser(loggedInUser);
          await refreshDashboard();
        }}
      />
    );
  }

  const handleNavigate = (next: NavSection) => {
    setSection(next);
    setSelectedAppId(null);
    setSelectedDbId(null);
    void refreshDashboard();
  };

  const handleLogout = async () => {
    await apiRequest('/api/auth/logout', { method: 'POST' });
    setUser(null);
    setDashboard(null);
  };

  const baseDomain = dashboard?.settings.base_domain || '';

  return (
    <Layout
      activeSection={section}
      onNavigate={handleNavigate}
      user={user}
      onLogout={() => void handleLogout()}
      health={dashboard?.health}
      demoMode={dashboard?.demoMode}
      publicIp={dashboard?.settings.ddns_last_ip}
    >
      {section === 'dashboard' && dashboard && (
        <DashboardPage
          data={dashboard}
          onRefresh={() => void refreshDashboard()}
          onSelectApp={(id) => {
            setSection('apps');
            setSelectedAppId(id);
          }}
          onNavigate={handleNavigate}
        />
      )}

      {section === 'apps' &&
        (selectedAppId ? (
          <AppDetailPage
            appId={selectedAppId}
            onBack={() => {
              setSelectedAppId(null);
              void refreshDashboard();
            }}
            onDeleted={() => {
              setSelectedAppId(null);
              void refreshDashboard();
            }}
          />
        ) : (
          <AppsPage
            baseDomain={baseDomain}
            onSelectApp={(id) => setSelectedAppId(id)}
          />
        ))}

      {section === 'discovery' && (
        <DiscoveryPage
          baseDomain={baseDomain}
          onAdoptedApp={(appId) => {
            setSection('apps');
            setSelectedAppId(appId);
            void refreshDashboard();
          }}
        />
      )}

      {section === 'databases' &&
        (selectedDbId ? (
          <DatabaseDetailPage
            databaseId={selectedDbId}
            onBack={() => {
              setSelectedDbId(null);
              void refreshDashboard();
            }}
            onSelectDatabase={(id) => setSelectedDbId(id)}
          />
        ) : (
          <DatabasesPage onSelectDatabase={(id) => setSelectedDbId(id)} />
        ))}

      {section === 'settings' && (
        <SettingsPage onSaved={() => void refreshDashboard()} />
      )}
    </Layout>
  );
};

export default App;
