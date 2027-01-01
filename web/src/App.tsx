import { useEffect, useState } from 'react';
import type { ShellRoute } from './components/AppShell';
import { AppShell } from './components/AppShell';
import { useT } from './i18n';
import { BatchesPage } from './pages/BatchesPage';
import { ReposPage } from './pages/ReposPage';
import { ReviewsPage } from './pages/ReviewsPage';
import { SessionPage } from './pages/SessionPage';
import { SessionsPage } from './pages/SessionsPage';
import { SettingsPage } from './pages/SettingsPage';
import { UsagePage } from './pages/UsagePage';
import { isEmbedded } from './theme';

// Hash router (no router dep): #/sessions (default), #/session/:id,
// #/repos, #/reviews, #/usage, #/settings. Standalone shows the macOS
// sidebar shell; embedded (?embedded=1 or iframe) the host shell owns the
// chrome so own nav hides. Desktop mode (?desktop=1, set by the Tauri
// shell) opts into the macOS design layer.
type Route =
    | { name: 'sessions' | 'repos' | 'settings' | 'usage' | 'reviews' | 'batches' }
    | { name: 'session'; id: string };

function parseHash(): Route {
    const hash = location.hash.replace(/^#\/?/, '');
    const parts = hash.split('/').filter(Boolean);
    if (parts[0] === 'session' && parts[1]) return { name: 'session', id: decodeURIComponent(parts[1]) };
    if (parts[0] === 'repos') return { name: 'repos' };
    if (parts[0] === 'reviews') return { name: 'reviews' };
    if (parts[0] === 'batches') return { name: 'batches' };
    if (parts[0] === 'usage') return { name: 'usage' };
    if (parts[0] === 'settings') return { name: 'settings' };
    return { name: 'sessions' };
}

export function navigate(route: string): void {
    location.hash = route;
}

function routeToShell(name: Route['name']): ShellRoute {
    return name === 'session' ? 'sessions' : name;
}

const PAGE_TITLES: Record<Exclude<ShellRoute, 'sessions'>, { zh: string; en: string }> = {
    repos: { zh: '仓库', en: 'Repos' },
    reviews: { zh: '评审', en: 'Reviews' },
    batches: { zh: '批量任务', en: 'Batches' },
    usage: { zh: '用量', en: 'Usage' },
    settings: { zh: '权限与环境', en: 'Permissions & Environment' },
};

export function App() {
    const [route, setRoute] = useState<Route>(parseHash);
    const t = useT();
    const embedded = isEmbedded() || new URLSearchParams(location.search).get('embedded') === '1';
    const desktop = new URLSearchParams(location.search).get('desktop') === '1';

    useEffect(() => {
        const onHash = () => setRoute(parseHash());
        window.addEventListener('hashchange', onHash);
        return () => window.removeEventListener('hashchange', onHash);
    }, []);

    useEffect(() => {
        if (!desktop) return;
        document.documentElement.classList.add('macos');
        return () => document.documentElement.classList.remove('macos');
    }, [desktop]);

    // Embedded mode: the host (fusion-web-shell) owns the chrome.
    if (embedded) {
        return (
            <div className="min-h-screen bg-bg text-text-primary">
                {route.name === 'sessions' && <SessionsPage />}
                {route.name === 'repos' && <ReposPage />}
                {route.name === 'reviews' && <ReviewsPage />}
                {route.name === 'batches' && <BatchesPage />}
                {route.name === 'usage' && <UsagePage />}
                {route.name === 'settings' && <SettingsPage />}
                {route.name === 'session' && <SessionPage sessionId={route.id} />}
            </div>
        );
    }

    const header =
        route.name === 'session' ? (
            <SessionHeader id={route.id} />
        ) : route.name === 'sessions' ? (
            <span className="text-sm font-semibold">{t('会话', 'Sessions')}</span>
        ) : (
            <span className="text-sm font-semibold">
                {t(
                    PAGE_TITLES[route.name as Exclude<ShellRoute, 'sessions'>].zh,
                    PAGE_TITLES[route.name as Exclude<ShellRoute, 'sessions'>].en
                )}
            </span>
        );

    return (
        <AppShell
            desktop={desktop}
            route={routeToShell(route.name)}
            onNavigate={(r) => {
                location.hash = r === 'sessions' ? '#/sessions' : `#/${r}`;
            }}
            header={header}
        >
            {route.name === 'sessions' && <SessionsPage />}
            {route.name === 'repos' && <ReposPage />}
            {route.name === 'reviews' && <ReviewsPage />}
            {route.name === 'batches' && <BatchesPage />}
            {route.name === 'usage' && <UsagePage />}
            {route.name === 'settings' && <SettingsPage />}
            {route.name === 'session' && <SessionPage sessionId={route.id} />}
        </AppShell>
    );
}

function SessionHeader({ id }: { id: string }) {
    return (
        <span className="truncate text-sm font-semibold" title={id}>
            {id}
        </span>
    );
}
