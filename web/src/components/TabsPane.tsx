import { ConfirmDialog, type ConfirmDialogProps } from '@fusion/web-ui';
import { FileDiff, FileText, MessageSquare, Plus, Search, SquareTerminal, X } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { useT } from '../i18n';

export function ActionConfirmation({
    title,
    onConfirm,
    onCancel,
    confirmNameLabel,
    ...props
}: Omit<ConfirmDialogProps, 'open' | 'danger'> & { confirmNameLabel?: string }) {
    const ref = useRef<HTMLDialogElement>(null);
    const answered = useRef(false);
    useLayoutEffect(() => {
        const modal = ref.current;
        if (!modal) return;
        modal.showModal();
        modal.querySelector('button')?.focus();
        return () => modal.close();
    }, []);
    useLayoutEffect(() => {
        if (!confirmNameLabel) return;
        const input = ref.current?.querySelector('input');
        input?.setAttribute('aria-label', confirmNameLabel);
        input?.setAttribute('placeholder', confirmNameLabel);
    }, [confirmNameLabel]);

    const answer = (action: () => void) => {
        if (answered.current) return;
        answered.current = true;
        action();
    };
    return (
        <dialog
            ref={ref}
            aria-label={title}
            className="fixed inset-0 m-0 h-full max-h-none w-full max-w-none bg-transparent p-0 text-text-primary"
            onCancel={(event) => {
                event.preventDefault();
                answer(onCancel);
            }}
        >
            <ConfirmDialog
                {...props}
                open
                danger
                title={title}
                onCancel={() => answer(onCancel)}
                onConfirm={() => answer(onConfirm)}
            />
        </dialog>
    );
}

export type WorkTab = {
    id: string;
    kind: 'file' | 'blank';
    title: string;
    path?: string;
    diff?: string;
    loading?: boolean;
    error?: string;
};

type Props = {
    tabs: WorkTab[];
    activeTabId: string | null;
    changedFiles: string[];
    onActivate: (id: string) => void;
    onClose: (id: string) => void;
    onNewBlank: () => void;
    onHide: () => void;
    onOpenFile: (path: string) => void;
    onOpenComments?: (path: string) => void;
};

const STATUS_ICON = {
    sidechat: MessageSquare,
    terminal: SquareTerminal,
    page: FileText,
    file: FileDiff,
} as const;

const TILE_KEYS = ['sidechat', 'terminal', 'page', 'file'] as const;
const TILE_LABELS: Record<(typeof TILE_KEYS)[number], [string, string]> = {
    sidechat: ['侧边聊天', 'Side chat'],
    terminal: ['终端', 'Terminal'],
    page: ['页面', 'Page'],
    file: ['文件', 'Files'],
};

/**
 * Spec §12 workspace tabs (642px): tab bar with 28px items, blank new-tab
 * page (search + four quick tiles), file tabs render the session diff.
 * Side chat / terminal / page tiles are scaffold-only until a backend
 * provides them — shown disabled, never faked.
 */
export function TabsPane({
    tabs,
    activeTabId,
    changedFiles,
    onActivate,
    onClose,
    onNewBlank,
    onHide,
    onOpenFile,
    onOpenComments,
}: Props) {
    const t = useT();
    const [query, setQuery] = useState('');
    const active = tabs.find((tab) => tab.id === activeTabId) ?? null;
    const match = query.trim().toLowerCase();
    const filtered = (match ? changedFiles.filter((f) => f.toLowerCase().includes(match)) : changedFiles).slice(0, 8);

    return (
        <div className="flex h-full flex-col">
            {/* Tab bar: 28px items, active = light rounded, + new, right = hide */}
            <div className="flex items-center gap-1 border-b border-border px-2 py-1.5">
                <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                    {tabs.map((tab) => (
                        <div
                            key={tab.id}
                            className={`group flex h-7 w-[238px] shrink-0 items-center gap-1.5 rounded-lg px-2 ${
                                tab.id === activeTabId
                                    ? 'bg-bg-muted text-text-primary'
                                    : 'text-text-muted hover:bg-bg-muted/60'
                            }`}
                        >
                            <button
                                type="button"
                                onClick={() => onActivate(tab.id)}
                                className="flex min-w-0 flex-1 items-center gap-1.5"
                            >
                                {tab.kind === 'file' ? (
                                    <FileDiff size={13} className="shrink-0" />
                                ) : (
                                    <Plus size={13} className="shrink-0" />
                                )}
                                <span className="truncate text-xs">{tab.title}</span>
                            </button>
                            <button
                                type="button"
                                aria-label={t('关闭标签', 'Close tab')}
                                onClick={() => onClose(tab.id)}
                                className={`rounded p-0.5 transition-opacity hover:bg-bg-elevated ${
                                    tab.id === activeTabId ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                                }`}
                            >
                                <X size={12} />
                            </button>
                        </div>
                    ))}
                    <button
                        type="button"
                        aria-label={t('新标签页', 'New tab')}
                        onClick={onNewBlank}
                        className="rounded-lg p-1.5 text-text-muted transition-colors hover:bg-bg-muted hover:text-text-primary"
                    >
                        <Plus size={14} />
                    </button>
                </div>
                <button
                    type="button"
                    aria-label={t('隐藏标签页', 'Hide tabs')}
                    onClick={onHide}
                    title={t('隐藏（保留已有标签）', 'Hide (keeps existing tabs)')}
                    className="rounded-lg p-1.5 text-text-muted transition-colors hover:bg-bg-muted hover:text-text-primary"
                >
                    <X size={14} />
                </button>
            </div>

            {active?.kind === 'file' && (
                <div className="min-h-0 flex-1 overflow-auto p-4">
                    {active.loading && <div className="text-xs text-text-muted">{t('加载中…', 'Loading…')}</div>}
                    {active.error && (
                        <div className="rounded-lg border border-error/30 bg-error/10 px-3 py-2 text-xs text-error">
                            {active.error}
                        </div>
                    )}
                    {!active.loading && !active.error && (
                        <div className="font-mono text-[11px] leading-5">
                            <div className="sticky top-0 mb-2 flex items-center gap-2 bg-bg-elevated pb-1 text-[11px] text-text-muted">
                                <span className="min-w-0 flex-1 truncate">{active.path}</span>
                                {onOpenComments && (
                                    <button
                                        type="button"
                                        onClick={() => onOpenComments(active.path ?? '')}
                                        title={t('查看批注', 'View comments')}
                                        className="rounded p-1 transition-colors hover:bg-bg-muted hover:text-text-primary"
                                    >
                                        <MessageSquare size={12} />
                                    </button>
                                )}
                            </div>
                            {(active.diff ?? '').split('\n').map((line, i) => (
                                <div
                                    key={i}
                                    className={
                                        line.startsWith('+')
                                            ? 'bg-success/10 text-success'
                                            : line.startsWith('-')
                                              ? 'bg-error/10 text-error'
                                              : line.startsWith('@@')
                                                ? 'text-brand'
                                                : 'text-text-secondary'
                                    }
                                >
                                    {line || ' '}
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}

            {active?.kind === 'blank' && (
                <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-8 py-10">
                    <div className="flex w-full max-w-[577px] items-center gap-2.5 rounded-[14px] border border-border bg-bg px-4 h-[49px]">
                        <Search size={16} className="shrink-0 text-text-muted" />
                        <input
                            value={query}
                            onChange={(e) => setQuery(e.target.value)}
                            placeholder={t('搜索文件或输入 URL', 'Search files or enter a URL')}
                            className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-text-muted/70"
                        />
                    </div>
                    {/* tabBody.jpg: 打开 group (tiles) then 推荐 file list */}
                    <div className="mt-6 w-full max-w-[577px]">
                        <div className="flex items-center justify-between pb-2">
                            <span className="text-[13px] text-text-muted">{t('打开', 'Open')}</span>
                            <span className="text-text-muted">···</span>
                        </div>
                        <div className="grid grid-cols-4 gap-2">
                            {TILE_KEYS.map((key) => {
                                const Icon = STATUS_ICON[key];
                                const enabled = key === 'file';
                                return (
                                    <button
                                        key={key}
                                        type="button"
                                        disabled={!enabled}
                                        title={
                                            enabled
                                                ? t('浏览本会话的文件', 'Browse session files')
                                                : t('即将支持', 'Coming soon')
                                        }
                                        onClick={() => enabled && onOpenFile(changedFiles[0] ?? '')}
                                        className="flex h-[89px] flex-col justify-between rounded-xl bg-bg-muted p-3 text-left transition-colors enabled:hover:bg-bg-elevated disabled:opacity-45"
                                    >
                                        <Icon size={16} className="text-text-secondary" />
                                        <span className="text-[13px] text-text-primary">
                                            {t(TILE_LABELS[key][0], TILE_LABELS[key][1])}
                                        </span>
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                    {filtered.length > 0 && (
                        <div className="mt-6 w-full max-w-[577px]">
                            <div className="pb-2 text-[13px] text-text-muted">{t('推荐', 'Suggested')}</div>
                            {filtered.map((path) => (
                                <button
                                    key={path}
                                    type="button"
                                    onClick={() => onOpenFile(path)}
                                    className="flex h-[54px] w-full items-center gap-3 rounded-xl px-2 text-left transition-colors hover:bg-bg-muted"
                                >
                                    <FileDiff size={16} className="shrink-0 text-text-muted" />
                                    <span className="min-w-0 flex-1">
                                        <span className="block truncate text-[14px] font-medium text-text-primary">
                                            {path.split('/').pop()}
                                        </span>
                                        <span className="block truncate text-[12px] text-text-muted">{path}</span>
                                    </span>
                                </button>
                            ))}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
