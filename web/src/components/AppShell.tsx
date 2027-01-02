import { SubmitButton } from '@fusion/web-ui';
import {
    BarChart3,
    ChevronDown,
    Code2,
    FolderGit2,
    Layers,
    LogOut,
    type MessageSquare,
    MessageSquarePlus,
    Settings,
    ShieldCheck,
    UserRound,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RepoRecord, UsageSummary, WebSession } from '../../shared/types';
import { navigate } from '../App';
import { api } from '../api';
import { useAuth } from '../auth';
import { useT } from '../i18n';
import { LoginDialog } from './LoginDialog';
import { ActionConfirmation } from './TabsPane';
import { WorkspacePicker } from './WorkspacePicker';

// macOS-style app shell: fixed left sidebar navigation + content pane.
// Active in the desktop build (html.macos) and degrades gracefully in the
// browser: without the class the shell renders the same structure with the
// stock palette, so pages do not need mode-specific layouts.
//
// Codex-aligned sidebar (docs/codex1.png): 新聊天 primary action on top,
// then a 项目 section that groups live session threads under their repo
// with status dots, then the secondary tool nav.
export type ShellRoute = 'sessions' | 'repos' | 'reviews' | 'batches' | 'usage' | 'settings';

interface AppShellProps {
    route: ShellRoute;
    desktop: boolean;
    onNavigate: (route: ShellRoute) => void;
    /** Right-side header content (session name, page title, actions). */
    header?: ReactNode;
    children: ReactNode;
}

function statusDotClass(status: string): string {
    if (status === 'running') return 'bg-running animate-pulse';
    if (status === 'error') return 'bg-error';
    return 'bg-text-muted/40';
}

export function AppShell(props: AppShellProps) {
    const t = useT();
    const auth = useAuth();
    const [organization, setOrganization] = useState(false);
    const [loginOpen, setLoginOpen] = useState(false);
    const [signingOut, setSigningOut] = useState(false);
    const [signOutFailed, setSignOutFailed] = useState(false);

    const signOut = async (reauthenticate = false) => {
        if (signingOut) return;
        setSigningOut(true);
        setSignOutFailed(false);
        const ok = await auth.logout();
        setSignOutFailed(!ok);
        if (ok && reauthenticate) setLoginOpen(true);
        setSigningOut(false);
    };

    return (
        <>
            {organization ? (
                <div className="flex h-screen flex-col bg-bg text-text-primary">
                    <header className="macos-titlebar traffic-light-inset flex h-12 shrink-0 items-center border-b border-border px-4 text-sm font-semibold">
                        Fusion Code
                    </header>
                    <main className="mx-auto w-full max-w-2xl overflow-y-auto p-6">
                        {signingOut && <p role="status">{t('正在退出…', 'Signing out…')}</p>}
                        {signOutFailed && (
                            <SubmitButton
                                label={t('退出失败，重试退出', 'Sign-out failed. Retry.')}
                                onAction={() => signOut()}
                            />
                        )}
                        {!signingOut && !signOutFailed && !loginOpen && (
                            <WorkspacePicker
                                personal={() => setOrganization(false)}
                                signOut={() => signOut()}
                                switchOrganization={() => signOut(true)}
                            />
                        )}
                    </main>
                </div>
            ) : (
                <PersonalShell
                    {...props}
                    auth={auth}
                    openLogin={() => setLoginOpen(true)}
                    openOrganization={
                        props.desktop
                            ? () => {
                                  setSignOutFailed(false);
                                  setOrganization(true);
                              }
                            : undefined
                    }
                    signOut={() => void signOut()}
                    signingOut={signingOut}
                    signOutFailed={signOutFailed}
                />
            )}
            {loginOpen && (
                <LoginDialog
                    onClose={() => setLoginOpen(false)}
                    login={auth.login}
                    register={auth.register}
                    allowRegistration={!organization}
                />
            )}
        </>
    );
}

function PersonalShell({
    route,
    onNavigate,
    header,
    children,
    auth,
    openLogin,
    openOrganization,
    signOut,
    signingOut,
    signOutFailed,
}: AppShellProps & {
    auth: ReturnType<typeof useAuth>;
    openLogin: () => void;
    openOrganization?: () => void;
    signOut: () => void;
    signingOut: boolean;
    signOutFailed: boolean;
}) {
    const t = useT();
    // Track edits conservatively: pages do not share a save/reset lifecycle.
    const edited = useRef(false);
    const [confirmModeSwitch, setConfirmModeSwitch] = useState(false);
    const markEdited = () => {
        edited.current = true;
    };
    const [repos, setRepos] = useState<RepoRecord[]>([]);
    const [sessions, setSessions] = useState<WebSession[]>([]);
    const [expanded, setExpanded] = useState<Set<string>>(new Set());
    const [activeSessionId, setActiveSessionId] = useState('');
    // Codex §19: bottom-left quota entry — popover over the account bar.
    // No quota-total field exists in the backend, so we show real measured
    // usage only and never fabricate a percentage.
    const [usageOpen, setUsageOpen] = useState(false);
    const [usage, setUsage] = useState<UsageSummary | null>(null);

    const refresh = useCallback(async () => {
        try {
            const [repoRes, sessionRes] = await Promise.all([api.listRepos(), api.listSessions()]);
            setRepos(repoRes.repos);
            setSessions(sessionRes.sessions);
        } catch {
            // Sidebar is a navigation aid — silent retry on next poll.
        }
    }, []);

    useEffect(() => {
        void refresh();
        const timer = setInterval(() => void refresh(), 8000);
        return () => clearInterval(timer);
    }, [refresh]);

    // Track the active session from the hash so the sidebar can highlight it.
    useEffect(() => {
        const sync = () => {
            const m = window.location.hash.match(/^#\/session\/(.+)$/);
            setActiveSessionId(m ? decodeURIComponent(m[1]) : '');
        };
        sync();
        window.addEventListener('hashchange', sync);
        return () => window.removeEventListener('hashchange', sync);
    }, []);

    // Auto-expand the repo that owns the active session.
    useEffect(() => {
        if (!activeSessionId) return;
        const session = sessions.find((s) => s.id === activeSessionId);
        if (session) {
            setExpanded((prev) => new Set(prev).add(session.repoId));
        }
    }, [activeSessionId, sessions]);

    const navItems: Array<{
        id: ShellRoute;
        label: string;
        icon: typeof MessageSquare;
    }> = [
        { id: 'repos', label: t('仓库', 'Repos'), icon: FolderGit2 },
        { id: 'reviews', label: t('评审', 'Reviews'), icon: ShieldCheck },
        { id: 'batches', label: t('批量', 'Batches'), icon: Layers },
        { id: 'usage', label: t('用量', 'Usage'), icon: BarChart3 },
        { id: 'settings', label: t('权限与环境', 'Permissions'), icon: Settings },
    ];

    const grouped = new Map<string, WebSession[]>();
    for (const session of sessions) {
        const list = grouped.get(session.repoId) ?? [];
        list.push(session);
        grouped.set(session.repoId, list);
    }
    const repoName = (id: string): string => repos.find((r) => r.id === id)?.name ?? id.slice(0, 8);

    const toggleRepo = (repoId: string) => {
        setExpanded((prev) => {
            const next = new Set(prev);
            if (next.has(repoId)) {
                next.delete(repoId);
            } else {
                next.add(repoId);
            }
            return next;
        });
    };

    return (
        <div className="flex h-screen overflow-hidden bg-bg text-text-primary">
            <aside className="macos-sidebar flex w-60 shrink-0 flex-col border-r border-border">
                <div className="traffic-light-inset flex h-12 items-center gap-2 px-4">
                    <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-brand/15 text-brand">
                        <Code2 size={16} />
                    </span>
                    <span className="text-sm font-semibold tracking-tight">Fusion Code</span>
                </div>

                {/* Primary action: 新聊天 (Codex-aligned) */}
                <div className="px-2 pb-1">
                    <button
                        type="button"
                        onClick={() => onNavigate('sessions')}
                        className={`flex h-[30px] w-full items-center gap-2 rounded-[10px] px-2 text-left text-sm transition-colors ${
                            route === 'sessions'
                                ? 'bg-bg-muted text-text-primary'
                                : 'text-text-primary hover:bg-bg-muted'
                        }`}
                    >
                        <MessageSquarePlus size={15} />
                        {t('新聊天', 'New chat')}
                    </button>
                </div>

                {/* 项目 section: repos with nested live session threads */}
                <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-1">
                    {grouped.size > 0 && (
                        <div className="px-1.5 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wider text-text-muted">
                            {t('项目', 'Projects')}
                        </div>
                    )}
                    {[...grouped.entries()].map(([repoId, list]) => {
                        const isOpen = expanded.has(repoId);
                        const repoHasActivity = list.some((s) => s.status === 'running');
                        return (
                            <div key={repoId}>
                                <button
                                    type="button"
                                    onClick={() => toggleRepo(repoId)}
                                    className="flex h-[30px] w-full items-center gap-1.5 rounded-[10px] px-2 text-left text-sm text-text-secondary transition-colors hover:bg-bg-muted hover:text-text-primary"
                                >
                                    <ChevronDown
                                        size={12}
                                        className={`shrink-0 text-text-muted transition-transform ${isOpen ? '' : '-rotate-90'}`}
                                    />
                                    <FolderGit2 size={13} className="shrink-0 text-text-muted" />
                                    <span className="min-w-0 flex-1 truncate">{repoName(repoId)}</span>
                                    {repoHasActivity && (
                                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-running animate-pulse" />
                                    )}
                                </button>
                                {isOpen && (
                                    <div className="ml-4 border-l border-border pl-1.5">
                                        {list.slice(0, 12).map((session) => {
                                            const active = session.id === activeSessionId;
                                            return (
                                                <button
                                                    key={session.id}
                                                    type="button"
                                                    onClick={() =>
                                                        navigate(`/session/${encodeURIComponent(session.id)}`)
                                                    }
                                                    className={`flex h-[30px] w-full items-center gap-1.5 rounded-[10px] px-2 text-left text-xs transition-colors ${
                                                        active
                                                            ? 'bg-bg-muted font-medium text-text-primary'
                                                            : 'text-text-secondary hover:bg-bg-muted hover:text-text-primary'
                                                    }`}
                                                >
                                                    <span
                                                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusDotClass(session.status)}`}
                                                    />
                                                    <span className="min-w-0 flex-1 truncate">{session.title}</span>
                                                </button>
                                            );
                                        })}
                                        {list.length > 12 && (
                                            <button
                                                type="button"
                                                onClick={() => onNavigate('sessions')}
                                                className="w-full rounded-md px-2 py-1 text-left text-[11px] text-text-muted hover:text-text-primary"
                                            >
                                                {t('展开显示', 'Show all')}
                                            </button>
                                        )}
                                    </div>
                                )}
                            </div>
                        );
                    })}
                </div>

                {/* Secondary tool nav */}
                <nav className="flex shrink-0 flex-col gap-0.5 border-t border-border px-2 py-2">
                    {navItems.map((item) => {
                        const active = item.id === route;
                        return (
                            <button
                                key={item.id}
                                type="button"
                                onClick={() => onNavigate(item.id)}
                                className={`flex h-[30px] items-center gap-2.5 rounded-[10px] px-2 text-left text-sm transition-colors ${
                                    active
                                        ? 'bg-bg-muted font-medium text-text-primary'
                                        : 'text-text-secondary hover:bg-bg-muted hover:text-text-primary'
                                }`}
                            >
                                <item.icon size={16} />
                                {item.label}
                            </button>
                        );
                    })}
                </nav>

                <div className="relative border-t border-border px-3 py-2.5">
                    {/* Codex §19 usage popover: real measured numbers only
                        (no quota totals exist server-side, so no percentage). */}
                    {usageOpen && (
                        <div className="absolute bottom-14 left-3 z-30 w-64 rounded-2xl border border-border bg-bg-elevated p-3 shadow-md shadow-zinc-900/10">
                            <div className="text-xs font-medium text-text-secondary">
                                {t('用量概览', 'Usage overview')}
                            </div>
                            {usage ? (
                                <div className="mt-2 space-y-1 text-xs text-text-primary">
                                    <div className="flex justify-between">
                                        <span className="text-text-muted">{t('累计费用', 'Total cost')}</span>
                                        <span className="tabular-nums">${usage.totalCostUsd.toFixed(2)}</span>
                                    </div>
                                    <div className="flex justify-between">
                                        <span className="text-text-muted">{t('输入 tokens', 'Input tokens')}</span>
                                        <span className="tabular-nums">{usage.totalInputTokens.toLocaleString()}</span>
                                    </div>
                                    <div className="flex justify-between">
                                        <span className="text-text-muted">{t('输出 tokens', 'Output tokens')}</span>
                                        <span className="tabular-nums">{usage.totalOutputTokens.toLocaleString()}</span>
                                    </div>
                                    <div className="flex justify-between">
                                        <span className="text-text-muted">{t('轮次', 'Turns')}</span>
                                        <span className="tabular-nums">{usage.totalTurns.toLocaleString()}</span>
                                    </div>
                                </div>
                            ) : (
                                <div className="mt-2 text-xs text-text-muted">{t('加载中…', 'Loading…')}</div>
                            )}
                            <button
                                type="button"
                                onClick={() => {
                                    setUsageOpen(false);
                                    onNavigate('usage');
                                }}
                                className="mt-2 flex w-full items-center justify-center rounded-xl border border-border py-1.5 text-xs font-medium text-text-primary transition-colors hover:bg-bg-muted"
                            >
                                {t('管理用量', 'Manage usage')}
                            </button>
                        </div>
                    )}
                    {openOrganization && (
                        <div className="mb-2">
                            <SubmitButton
                                onAction={() => {
                                    if (edited.current) setConfirmModeSwitch(true);
                                    else openOrganization();
                                }}
                                disabled={signingOut}
                                label={t('组织工作区', 'Organization workspaces')}
                            />
                        </div>
                    )}
                    {signOutFailed && (
                        <p role="alert" className="mb-2 text-xs text-error">
                            {t('退出失败，请重试。', 'Sign-out failed. Try again.')}
                        </p>
                    )}
                    {auth.authenticated && auth.identity ? (
                        <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
                                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-brand/15 text-brand">
                                    <UserRound size={13} />
                                </span>
                                <div className="min-w-0">
                                    <div className="truncate text-xs font-medium text-text-primary">
                                        {auth.identity.tenant || auth.identity.tid || auth.identity.sub}
                                    </div>
                                    <div className="text-[10px] text-text-muted">{auth.identity.role}</div>
                                </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                                <button
                                    type="button"
                                    onClick={() => {
                                        if (!usageOpen)
                                            void api
                                                .usage()
                                                .then(setUsage)
                                                .catch(() => {});
                                        setUsageOpen((v) => !v);
                                    }}
                                    title={t('用量', 'Usage')}
                                    aria-label={t('用量', 'Usage')}
                                    className="rounded-md p-1 text-text-muted transition-colors hover:bg-bg-muted hover:text-text-primary"
                                >
                                    <BarChart3 size={13} />
                                </button>
                                <button
                                    type="button"
                                    onClick={signOut}
                                    disabled={signingOut}
                                    title={t('退出登录', 'Sign out')}
                                    aria-label={t('退出登录', 'Sign out')}
                                    className="rounded-md p-1 text-text-muted transition-colors hover:bg-bg-muted hover:text-text-primary"
                                >
                                    <LogOut size={13} />
                                </button>
                            </div>
                        </div>
                    ) : (
                        <div className="flex items-center gap-1.5">
                            <button
                                type="button"
                                onClick={openLogin}
                                disabled={signingOut}
                                className="flex h-8 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md border border-border bg-bg text-xs font-medium text-text-secondary transition-colors hover:border-brand/40 hover:text-brand"
                            >
                                <UserRound size={13} />
                                {t('登录 / 注册', 'Sign in / Register')}
                            </button>
                            <button
                                type="button"
                                onClick={() => {
                                    if (!usageOpen)
                                        void api
                                            .usage()
                                            .then(setUsage)
                                            .catch(() => {});
                                    setUsageOpen((v) => !v);
                                }}
                                title={t('用量', 'Usage')}
                                aria-label={t('用量', 'Usage')}
                                className="shrink-0 rounded-md p-1.5 text-text-muted transition-colors hover:bg-bg-muted hover:text-text-primary"
                            >
                                <BarChart3 size={13} />
                            </button>
                        </div>
                    )}
                    <div className="mt-2 px-1 text-[10px] text-text-muted">Fusion Code Workbench</div>
                </div>
            </aside>
            <div className="flex min-w-0 flex-1 flex-col">
                {header !== undefined && (
                    <header className="macos-titlebar flex h-12 shrink-0 items-center justify-between border-b border-border px-4">
                        {header}
                    </header>
                )}
                <main
                    className="min-h-0 flex-1 overflow-y-auto"
                    onChangeCapture={markEdited}
                    onInputCapture={markEdited}
                >
                    {children}
                </main>
            </div>
            {confirmModeSwitch && openOrganization && (
                <ActionConfirmation
                    title={t('切换到组织工作区？', 'Switch to organization workspaces?')}
                    description={t(
                        '切换会丢弃个人工作台中未保存的编辑。留在个人工作台可继续编辑或保存。',
                        'Switching discards unsaved edits in your personal workbench. Stay to keep editing or save your work.'
                    )}
                    cancelLabel={t('留在个人工作台', 'Stay in personal workbench')}
                    confirmLabel={t('放弃编辑并切换', 'Discard edits and switch')}
                    onCancel={() => setConfirmModeSwitch(false)}
                    onConfirm={openOrganization}
                />
            )}
        </div>
    );
}
