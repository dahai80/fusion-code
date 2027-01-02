import { ErrorState, FormField, SelectInput, SubmitButton } from '@fusion/web-ui';
import { Building2 } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useT } from '../i18n';
import {
    type RepositoryDiscoveryState,
    type WorkspaceDiscoveryState,
    repositoryDiscovery,
    workspaceDiscovery,
} from '../workspace';

export function WorkspacePicker({
    personal,
    signOut,
    switchOrganization,
}: {
    personal: () => void;
    signOut: () => Promise<void>;
    switchOrganization: () => Promise<void>;
}) {
    const t = useT();
    const [state, setState] = useState<WorkspaceDiscoveryState>({ kind: 'checking' });
    const [selected, setSelected] = useState('');
    const discovery = useRef<ReturnType<typeof workspaceDiscovery> | null>(null);
    const sessionRejected = useRef(false);
    const retry = useCallback(() => void discovery.current?.refresh(false), []);
    const onRejected = useCallback((kind: 'guest' | 'denied') => {
        setSelected('');
        if (kind === 'guest') {
            sessionRejected.current = true;
            discovery.current?.cancel();
            setState({ kind: 'guest' });
        } else {
            void discovery.current?.refresh();
        }
    }, []);
    useEffect(() => {
        let latest: WorkspaceDiscoveryState = { kind: 'checking' };
        const reader = workspaceDiscovery((next) => {
            latest = next;
            setState(next);
            setSelected((id) => (next.kind === 'ready' && next.ids.includes(id) ? id : ''));
        });
        discovery.current = reader;
        const recheck = () => {
            if (sessionRejected.current) return;
            if (document.visibilityState === 'visible') void reader.refresh();
            else reader.clear();
        };
        recheck();
        document.addEventListener('visibilitychange', recheck);
        window.addEventListener('focus', recheck);
        const timer = window.setInterval(() => {
            // Poll a live workspace list and transient outages; guest/denied
            // need a user action, so polling stops until remount or focus.
            if (
                !sessionRejected.current &&
                (latest.kind === 'ready' || latest.kind === 'unavailable') &&
                document.visibilityState === 'visible'
            ) {
                void reader.refresh(false);
            }
        }, 10000);
        return () => {
            reader.cancel();
            discovery.current = null;
            window.clearInterval(timer);
            document.removeEventListener('visibilitychange', recheck);
            window.removeEventListener('focus', recheck);
        };
    }, []);

    return (
        <section className="space-y-4">
            <div className="flex flex-wrap gap-3">
                <SubmitButton label={t('个人工作台', 'Personal workbench')} onAction={personal} />
                <SubmitButton
                    label={state.kind === 'guest' ? t('登录', 'Sign in') : t('切换组织', 'Switch organization')}
                    busyLabel={t('正在退出…', 'Signing out…')}
                    onAction={switchOrganization}
                />
                <SubmitButton
                    label={t('退出登录', 'Sign out')}
                    busyLabel={t('正在退出…', 'Signing out…')}
                    onAction={signOut}
                />
            </div>
            <h2 className="flex items-center gap-2 text-lg font-semibold">
                <Building2 size={20} aria-hidden="true" /> {t('组织工作区', 'Organization workspaces')}
            </h2>
            {state.kind === 'checking' && (
                <p role="status">{t('正在检查工作区访问权限…', 'Checking workspace access…')}</p>
            )}
            {state.kind === 'guest' && (
                <p role="status">{t('请登录以查找可访问的工作区。', 'Sign in to find your available workspaces.')}</p>
            )}
            {state.kind === 'denied' && (
                <ErrorState
                    message={t(
                        '无法访问工作区。请联系组织管理员或切换组织。',
                        'Workspace access denied. Contact your administrator or switch organizations.'
                    )}
                />
            )}
            {state.kind === 'unavailable' && (
                <ErrorState
                    message={t('无法加载工作区。请重试。', 'Workspaces are unavailable. Try again.')}
                    retryLabel={t('重试', 'Retry')}
                    onRetry={() => void discovery.current?.refresh()}
                />
            )}
            {state.kind === 'ready' && (
                <div className="space-y-3 rounded-xl border border-border bg-bg-elevated p-4">
                    <p className="break-all text-sm">
                        {t('当前组织：', 'Organization: ')}
                        <bdi>{state.organization}</bdi>
                    </p>
                    <p className="text-sm text-text-secondary">
                        {t(
                            '仅供查看，不支持项目操作。',
                            'Read-only discovery. Project actions are not available here.'
                        )}
                    </p>
                    <FormField htmlFor="organization-workspace" label={t('工作区', 'Workspace')}>
                        <SelectInput
                            id="organization-workspace"
                            value={selected}
                            onChange={(id) => setSelected(state.ids.includes(id) ? id : '')}
                            options={[
                                { value: '', label: t('请选择工作区', 'Select a workspace') },
                                ...state.ids.map((id) => ({ value: id, label: id })),
                            ]}
                        />
                    </FormField>
                    {selected && state.ids.includes(selected) && (
                        <WorkspaceRepositories
                            key={selected}
                            workspace={selected}
                            grant={state}
                            onRetry={retry}
                            onRejected={onRejected}
                        />
                    )}
                </div>
            )}
        </section>
    );
}

function WorkspaceRepositories({
    workspace,
    grant,
    onRetry,
    onRejected,
}: {
    workspace: string;
    grant: Extract<WorkspaceDiscoveryState, { kind: 'ready' }>;
    onRetry: () => void;
    onRejected: (kind: 'guest' | 'denied') => void;
}) {
    const t = useT();
    const [state, setState] = useState<RepositoryDiscoveryState>({ kind: 'checking' });
    const active = useRef<ReturnType<typeof repositoryDiscovery> | null>(null);
    useLayoutEffect(() => {
        if (document.visibilityState !== 'visible') return;
        // Each successful workspace recheck supplies a fresh grant snapshot.
        const reader = repositoryDiscovery((next) => {
            if (next.kind === 'guest' || next.kind === 'denied') onRejected(next.kind);
            else setState(next);
        });
        active.current = reader;
        void reader.refresh(grant.organization, workspace);
        return () => {
            reader.cancel();
            active.current = null;
        };
    }, [grant, workspace, onRejected]);

    return (
        <section className="space-y-2 border-t border-border pt-3" aria-labelledby="workspace-repositories">
            <h3 id="workspace-repositories" className="text-base font-medium">
                {t('仓库', 'Repositories')}
            </h3>
            {state.kind === 'checking' && (
                <p role="status">{t('正在检查仓库访问权限…', 'Checking repository access…')}</p>
            )}
            {state.kind === 'unavailable' && (
                <ErrorState
                    message={t('暂时无法加载仓库。请重试。', 'Repositories are unavailable. Try again.')}
                    retryLabel={t('重试', 'Retry')}
                    onRetry={() => {
                        active.current?.cancel();
                        setState({ kind: 'checking' });
                        onRetry();
                    }}
                />
            )}
            {state.kind === 'ready' &&
                (state.ids.length > 0 ? (
                    <ul className="divide-y divide-border rounded-lg border border-border">
                        {state.ids.map((id) => (
                            <li key={id} className="break-all p-3 text-sm">
                                {id}
                            </li>
                        ))}
                    </ul>
                ) : (
                    <p role="status" className="text-sm text-text-secondary">
                        {t('此工作区没有可访问的仓库。', 'No repositories are available in this workspace.')}
                    </p>
                ))}
        </section>
    );
}
