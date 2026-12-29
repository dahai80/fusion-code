import { BarChart3, Code2, FolderGit2, Layers, MessageSquare, Settings, ShieldCheck } from 'lucide-react';
import type { ReactNode } from 'react';
import pkg from '../../package.json';
import { useT } from '../i18n';

// macOS-style app shell: fixed left sidebar navigation + content pane.
// Active in the desktop build (html.macos) and degrades gracefully in the
// browser: without the class the shell renders the same structure with the
// stock palette, so pages do not need mode-specific layouts.
export type ShellRoute = 'sessions' | 'repos' | 'reviews' | 'batches' | 'usage' | 'settings';

interface AppShellProps {
    route: ShellRoute;
    onNavigate: (route: ShellRoute) => void;
    /** Right-side header content (session name, page title, actions). */
    header?: ReactNode;
    children: ReactNode;
}

export function AppShell({ route, onNavigate, header, children }: AppShellProps) {
    const t = useT();
    const navItems: Array<{
        id: ShellRoute;
        label: string;
        icon: typeof MessageSquare;
    }> = [
        { id: 'sessions', label: t('会话', 'Sessions'), icon: MessageSquare },
        { id: 'repos', label: t('仓库', 'Repos'), icon: FolderGit2 },
        { id: 'reviews', label: t('评审', 'Reviews'), icon: ShieldCheck },
        { id: 'batches', label: t('批量', 'Batches'), icon: Layers },
        { id: 'usage', label: t('用量', 'Usage'), icon: BarChart3 },
        { id: 'settings', label: t('权限与环境', 'Permissions'), icon: Settings },
    ];

    return (
        <div className="flex h-screen overflow-hidden bg-bg text-text-primary">
            <aside className="macos-sidebar flex w-56 shrink-0 flex-col border-r border-border">
                <div className="traffic-light-inset flex h-12 items-center gap-2 px-4">
                    <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-brand/15 text-brand">
                        <Code2 size={16} />
                    </span>
                    <span className="text-sm font-semibold tracking-tight">Fusion Code</span>
                </div>
                <nav className="flex flex-1 flex-col gap-0.5 px-2 py-2">
                    {navItems.map((item) => {
                        const active = item.id === route;
                        return (
                            <button
                                key={item.id}
                                type="button"
                                onClick={() => onNavigate(item.id)}
                                className={`flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors ${
                                    active
                                        ? 'bg-brand/15 font-medium text-brand'
                                        : 'text-text-secondary hover:bg-bg-muted hover:text-text-primary'
                                }`}
                            >
                                <item.icon size={16} />
                                {item.label}
                            </button>
                        );
                    })}
                </nav>
                <div className="px-4 py-3 text-xs text-text-muted">v{pkg.version}</div>
            </aside>
            <div className="flex min-w-0 flex-1 flex-col">
                {header !== undefined && (
                    <header className="macos-titlebar flex h-12 shrink-0 items-center justify-between border-b border-border px-4">
                        {header}
                    </header>
                )}
                <main className="min-h-0 flex-1 overflow-y-auto">{children}</main>
            </div>
        </div>
    );
}
