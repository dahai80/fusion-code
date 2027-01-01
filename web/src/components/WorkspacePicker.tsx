import { ErrorState, FormField, SelectInput, SubmitButton } from '@fusion/web-ui';
import { Building2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useT } from '../i18n';
import { type WorkspaceDiscoveryState, workspaceDiscovery } from '../workspace';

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
    useEffect(() => {
        const reader = workspaceDiscovery((next) => {
            setState(next);
            setSelected((id) => (next.kind === 'ready' && next.ids.includes(id) ? id : ''));
        });
        discovery.current = reader;
        const recheck = () => {
            if (document.visibilityState === 'visible') void reader.refresh();
            else reader.clear();
        };
        recheck();
        document.addEventListener('visibilitychange', recheck);
        window.addEventListener('focus', recheck);
        const timer = window.setInterval(() => {
            if (document.visibilityState === 'visible') void reader.refresh(false);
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
                </div>
            )}
        </section>
    );
}
