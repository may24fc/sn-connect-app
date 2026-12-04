'use client';

import { ApplicationUpdateHeaderAction } from '@/components/ApplicationUpdateProvider';
import { TourProvider, useTour } from '@/components/TourProvider';
import { AppShellSkeleton } from '@/components/layout/AppShellSkeleton';
import { type UserRoleType, useAuth, useRequireAuth } from '@/contexts/AuthContext';
import { useAIChatSuperAdminOnly } from '@/contexts/AIChatAccessContext';
import { useAiSpendingAccess } from '@/hooks/useAiSpendingAccess';
import { useAtsAccess } from '@/hooks/useAtsAccess';
import { useCrmAccess } from '@/hooks/useCrmAccess';
import { useExpensesAccess } from '@/hooks/useExpensesAccess';
import { useMarketingAdSpendAccess } from '@/hooks/useMarketingAdSpendAccess';
import { useMarketingReportsAccess } from '@/hooks/useMarketingReportsAccess';
import { useHubActivityHeartbeat } from '@/hooks/useHubActivityHeartbeat';
import {
  useDeleteNotification,
  useMarkAllRead,
  useMarkNotificationRead,
  useNotifications,
  useUnreadCount,
} from '@/hooks/useNotifications';
import { usePaTaskAccess } from '@/hooks/usePaTaskAccess';
import { useRevenueForecastAccess } from '@/hooks/useRevenueForecastAccess';
import { useUhpAccess } from '@/hooks/useUhpAccess';
import { UHP_MODULE_VALUES } from '@/lib/uhp';
import type { WorkspaceKey } from '@/lib/workspace-access';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  Button,
  Header,
  NotificationBell,
  PageContextLabelProvider,
  Sidebar,
  ToastProvider,
  getNavContextLabel,
  useToast,
} from '@hr-portal/ui';
import { Sparkles } from 'lucide-react';
import { useTheme } from 'next-themes';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { type ReactNode, useState } from 'react';

const APP_SHELL_ROLES: Array<UserRoleType> = [
  'employee',
  'associate',
  'admin',
  'super_admin',
  'workspace_user',
];

export interface AppShellProps {
  children: ReactNode;
}

/**
 * The single signed-in chrome (sidebar, header, notifications, AI chat) for every role.
 *
 * Rendered once by `app/(app)/layout.tsx` so it stays mounted across client-side
 * navigation — including between admin and self-service routes. Nested layouts
 * (e.g. `(admin)/layout.tsx`) only add role/grant guards; they must not render
 * their own shell, or the sidebar remounts on every cross-section navigation.
 */
export function AppShell({ children }: AppShellProps): ReactNode {
  const user = useRequireAuth(APP_SHELL_ROLES);
  const { logout } = useAuth();
  const pathname = usePathname();
  const router = useRouter();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  if (!user) {
    return <AppShellSkeleton />;
  }

  const handleNavigate = (href: string): void => {
    router.push(href);
    setMobileMenuOpen(false);
  };

  const handleProfileClick = (): void => {
    if (user.role === 'associate') {
      router.push('/associate/profile');
      return;
    }

    if (user.role === 'admin' || user.role === 'super_admin') {
      router.push('/admin/profile');
      return;
    }

    router.push('/profile');
  };

  const handleSettingsClick = (): void => {
    if (user.role === 'associate') {
      router.push('/associate/settings');
      return;
    }

    if (user.role === 'admin' || user.role === 'super_admin') {
      router.push(user.role === 'super_admin' ? '/super-admin/settings' : '/admin/settings');
      return;
    }

    router.push('/settings');
  };

  if (user.role === 'workspace_user') {
    return (
      <ToastProvider>
        <WorkspaceOnlyShell
          user={user}
          pathname={pathname}
          collapsed={sidebarCollapsed}
          setCollapsed={setSidebarCollapsed}
          mobileMenuOpen={mobileMenuOpen}
          setMobileMenuOpen={setMobileMenuOpen}
          onNavigate={handleNavigate}
          onLogout={logout}
        >
          {children}
        </WorkspaceOnlyShell>
      </ToastProvider>
    );
  }

  return (
    <ToastProvider>
      <TourProvider>
        <AppShellInner
          user={user}
          pathname={pathname}
          sidebarCollapsed={sidebarCollapsed}
          setSidebarCollapsed={setSidebarCollapsed}
          mobileMenuOpen={mobileMenuOpen}
          setMobileMenuOpen={setMobileMenuOpen}
          onNavigate={handleNavigate}
          onLogout={logout}
          onProfileClick={handleProfileClick}
          onSettingsClick={handleSettingsClick}
        >
          {children}
        </AppShellInner>
      </TourProvider>
    </ToastProvider>
  );
}

function WorkspaceOnlyShell({
  user,
  pathname,
  collapsed,
  setCollapsed,
  mobileMenuOpen,
  setMobileMenuOpen,
  onNavigate,
  onLogout,
  children,
}: {
  user: NonNullable<ReturnType<typeof useRequireAuth>>;
  pathname: string;
  collapsed: boolean;
  setCollapsed: (value: boolean) => void;
  mobileMenuOpen: boolean;
  setMobileMenuOpen: (value: boolean) => void;
  onNavigate: (href: string) => void;
  onLogout: () => void;
  children: ReactNode;
}): ReactNode {
  const { theme, setTheme } = useTheme();
  const allowedWorkspaces = (user.workspaceGrants ?? []).map(
    (grant) => grant.workspace
  ) as WorkspaceKey[];
  const sidebar = (mobile = false) => (
    <Sidebar
      variant="workspace_user"
      currentPath={pathname}
      onNavigate={onNavigate}
      collapsed={mobile ? false : collapsed}
      {...(!mobile ? { onToggleCollapse: () => setCollapsed(!collapsed) } : {})}
      allowedWorkspaces={allowedWorkspaces}
    />
  );

  return (
    <div className="flex h-dvh bg-background">
      <div className="hidden flex-shrink-0 lg:block">{sidebar()}</div>
      <Dialog open={mobileMenuOpen} onOpenChange={setMobileMenuOpen}>
        <DialogContent className="left-0 top-0 h-dvh w-64 max-w-none translate-x-0 translate-y-0 gap-0 overflow-hidden rounded-none border-0 bg-transparent p-0 shadow-2xl [&>button]:bg-white/10 [&>button]:text-white lg:hidden sm:rounded-none">
          <DialogTitle className="sr-only">Workspace navigation</DialogTitle>
          {sidebar(true)}
        </DialogContent>
      </Dialog>
      <div className="flex flex-1 flex-col overflow-hidden">
        <Header
          user={user}
          onMenuToggle={() => setMobileMenuOpen(!mobileMenuOpen)}
          onLogout={onLogout}
          onProfileClick={() => onNavigate('/workspace')}
          theme={theme}
          onThemeChange={setTheme}
        />
        <main className="flex-1 overflow-y-auto bg-background p-4 md:p-6">{children}</main>
      </div>
    </div>
  );
}

function AppShellInner({
  user,
  pathname,
  sidebarCollapsed,
  setSidebarCollapsed,
  mobileMenuOpen,
  setMobileMenuOpen,
  onNavigate,
  onLogout,
  onProfileClick,
  onSettingsClick,
  children,
}: {
  user: NonNullable<ReturnType<typeof useRequireAuth>>;
  pathname: string;
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (value: boolean) => void;
  mobileMenuOpen: boolean;
  setMobileMenuOpen: (value: boolean) => void;
  onNavigate: (href: string) => void;
  onLogout: () => void;
  onProfileClick: () => void;
  onSettingsClick: () => void;
  children: ReactNode;
}): ReactNode {
  const chatSuperAdminOnly = useAIChatSuperAdminOnly();
  useHubActivityHeartbeat(true);
  const { startTour, currentGroup } = useTour();
  const { theme, setTheme } = useTheme();
  const marketingReportsAccess = useMarketingReportsAccess();
  const aiSpendingAccess = useAiSpendingAccess(
    user.role === 'employee' || user.role === 'associate'
  );
  const atsAccess = useAtsAccess(user.role === 'employee' || user.role === 'associate');
  const crmAccess = useCrmAccess(user.role === 'employee' || user.role === 'associate');
  const paTaskAccess = usePaTaskAccess(
    user.role === 'employee' ||
      user.role === 'associate' ||
      user.role === 'admin' ||
      user.role === 'super_admin'
  );
  const revenueForecastAccess = useRevenueForecastAccess(
    user.role === 'employee' || user.role === 'associate'
  );
  const marketingAdSpendAccess = useMarketingAdSpendAccess(
    user.role === 'employee' || user.role === 'associate'
  );
  const expensesAccess = useExpensesAccess();
  const hasAdminUhpAccess = user.role === 'admin' || user.role === 'super_admin';
  const uhpAccess = useUhpAccess(!hasAdminUhpAccess);
  const uhpModules = hasAdminUhpAccess
    ? [...UHP_MODULE_VALUES]
    : (uhpAccess.data?.grantedModules ?? []);
  const sidebarVariant =
    user.role === 'associate'
      ? 'associate'
      : user.role === 'admin' || user.role === 'super_admin'
        ? user.role
        : 'employee';
  const sidebarPath = pathname.startsWith('/my-performance') ? '/performance' : pathname;

  return (
    <div className="flex h-dvh bg-background">
      <div className="hidden flex-shrink-0 lg:block">
        <Sidebar
          variant={sidebarVariant}
          currentPath={sidebarPath}
          onNavigate={onNavigate}
          collapsed={sidebarCollapsed}
          onToggleCollapse={() => setSidebarCollapsed(!sidebarCollapsed)}
          showMarketingReports={marketingReportsAccess.canAccess}
          showAtsAccess={Boolean(atsAccess.data?.canAccess)}
          showPaTaskAccess={Boolean(paTaskAccess.data?.canAccess)}
          showCrmAccess={Boolean(crmAccess.data?.canAccess)}
          showMarketingAdSpendAccess={Boolean(marketingAdSpendAccess.data?.canAccess)}
          showSfoPerformanceAccess={expensesAccess.capabilities.isAccounting}
          showRevenueForecastAccess={Boolean(revenueForecastAccess.data?.canAccess)}
          showExpenseDeskAccess={expensesAccess.capabilities.canViewDeskGlobal}
          showFinancePropertiesAccess={expensesAccess.capabilities.isAccounting}
          showAiSpendingAccess={Boolean(aiSpendingAccess.data?.canAccess)}
          showUhpClientTracker={uhpModules.includes('client_tracker')}
          showUhpPortalReminders={uhpModules.includes('portal_reminders')}
          showUhpVolumePoints={uhpModules.includes('volume_points')}
        />
      </div>

      <Dialog open={mobileMenuOpen} onOpenChange={setMobileMenuOpen}>
        <DialogContent className="left-0 top-0 h-dvh w-64 max-w-none translate-x-0 translate-y-0 gap-0 overflow-hidden rounded-none border-0 bg-transparent p-0 shadow-2xl [&>button]:bg-white/10 [&>button]:text-white [&>button]:hover:bg-white/20 lg:hidden sm:rounded-none">
          <DialogTitle className="sr-only">Main navigation</DialogTitle>
          <Sidebar
            variant={sidebarVariant}
            currentPath={sidebarPath}
            onNavigate={onNavigate}
            showMarketingReports={marketingReportsAccess.canAccess}
            showAtsAccess={Boolean(atsAccess.data?.canAccess)}
            showPaTaskAccess={Boolean(paTaskAccess.data?.canAccess)}
            showCrmAccess={Boolean(crmAccess.data?.canAccess)}
            showMarketingAdSpendAccess={Boolean(marketingAdSpendAccess.data?.canAccess)}
            showSfoPerformanceAccess={expensesAccess.capabilities.isAccounting}
            showRevenueForecastAccess={Boolean(revenueForecastAccess.data?.canAccess)}
            showExpenseDeskAccess={expensesAccess.capabilities.canViewDeskGlobal}
            showFinancePropertiesAccess={expensesAccess.capabilities.isAccounting}
            showAiSpendingAccess={Boolean(aiSpendingAccess.data?.canAccess)}
            showUhpClientTracker={uhpModules.includes('client_tracker')}
            showUhpPortalReminders={uhpModules.includes('portal_reminders')}
            showUhpVolumePoints={uhpModules.includes('volume_points')}
          />
        </DialogContent>
      </Dialog>

      <div className="flex flex-1 flex-col overflow-hidden">
        <Header
          user={user}
          onMenuToggle={() => setMobileMenuOpen(!mobileMenuOpen)}
          onLogout={onLogout}
          onProfileClick={onProfileClick}
          onSettingsClick={onSettingsClick}
          onAccountInventoryClick={
            user.role === 'super_admin'
              ? () => onNavigate('/super-admin/account-inventory')
              : undefined
          }
          onHelpClick={currentGroup ? startTour : undefined}
          notificationSlot={<AppShellNotificationBell />}
          aiChatSlot={
            <div className="flex items-center gap-2">
              <ApplicationUpdateHeaderAction />
              {(!chatSuperAdminOnly || user.role === 'super_admin') && (
                <Button asChild variant="ghost" size="icon">
                  <Link href="/ai-chat" aria-label="Open AI assistant" aria-current={pathname === '/ai-chat' ? 'page' : undefined}>
                    <Sparkles className="h-[18px] w-[18px]" aria-hidden="true" />
                  </Link>
                </Button>
              )}
            </div>
          }
          theme={theme ?? 'light'}
          onThemeChange={setTheme}
        />

        <main className="flex-1 overflow-y-auto p-4 lg:p-6">
          <PageContextLabelProvider label={getNavContextLabel(sidebarPath, sidebarVariant)}>
            {children}
          </PageContextLabelProvider>
        </main>
      </div>
    </div>
  );
}

function AppShellNotificationBell(): ReactNode {
  const router = useRouter();
  const { user } = useAuth();
  const { addToast } = useToast();
  const { data } = useNotifications({ page: 1, pageSize: 5 });
  const { data: unreadCount } = useUnreadCount();
  const markRead = useMarkNotificationRead();
  const markAllRead = useMarkAllRead();
  const deleteNotification = useDeleteNotification();

  const notificationsPath =
    user?.role === 'super_admin'
      ? '/super-admin/notifications'
      : user?.role === 'admin'
        ? '/admin/notifications'
        : '/notifications';

  return (
    <NotificationBell
      notifications={data?.data ?? []}
      unreadCount={unreadCount ?? 0}
      onMarkRead={(id) => markRead.mutate(id)}
      onMarkAllRead={() =>
        markAllRead.mutate(undefined, {
          onSuccess: () =>
            addToast({ title: 'All notifications marked as read', variant: 'success' }),
          onError: () => addToast({ title: 'Failed to mark all as read', variant: 'error' }),
        })
      }
      onDelete={(id) =>
        deleteNotification.mutate(id, {
          onSuccess: () => addToast({ title: 'Notification deleted', variant: 'success' }),
          onError: () => addToast({ title: 'Failed to delete notification', variant: 'error' }),
        })
      }
      onNavigate={(path) => router.push(path)}
      onViewAll={() => router.push(notificationsPath)}
    />
  );
}
