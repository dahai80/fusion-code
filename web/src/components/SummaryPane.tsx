import { FileText, Link2, PanelRightClose } from 'lucide-react';
import type { ReactNode } from 'react';
import { useT } from '../i18n';

export type SummaryFile = {
    path: string;
    status: string;
    additions: number;
    deletions: number;
};

type Props = {
    prUrl?: string;
    changes: SummaryFile[];
    onOpenFile: (path: string) => void;
    onHide?: () => void;
    children?: ReactNode;
};

// rightSum.jpg: PR rows show the short "PR #N" label, not the full URL.
function prLabel(prUrl: string): string {
    const match = prUrl.match(/\/pull\/(\d+)/);
    return match ? `PR #${match[1]}` : prUrl;
}

/**
 * Spec §11 summary sidebar (539px), reworked against rightSum.jpg: bold
 * "Summary" header with a pane-collapse control, PR row from real session
 * data, flat type-icon + filename output rows. Side chats / sources stay
 * hidden until a backend provides them — never faked.
 */
export function SummaryPane({ prUrl, changes, onOpenFile, onHide, children }: Props) {
    const t = useT();
    return (
        <div className="flex h-full flex-col">
            <div className="flex items-center justify-between px-5 pb-2 pt-4">
                <h2 className="text-[15px] font-semibold text-text-primary">{t('摘要', 'Summary')}</h2>
                {onHide && (
                    <button
                        type="button"
                        aria-label={t('收起摘要', 'Collapse summary')}
                        onClick={onHide}
                        className="rounded-lg p-1.5 text-text-muted transition-colors hover:bg-bg-muted hover:text-text-primary"
                    >
                        <PanelRightClose size={15} />
                    </button>
                )}
            </div>
            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 pb-4">
                {prUrl && (
                    <section>
                        <h3 className="pb-1 text-[13px] text-text-muted">{t('拉取请求', 'Pull request')}</h3>
                        <a
                            href={prUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="flex h-10 items-center gap-3 rounded-lg px-1 text-[14px] text-text-primary transition-colors hover:bg-bg-muted"
                        >
                            <Link2 size={15} className="shrink-0 text-text-muted" />
                            <span className="truncate">{prLabel(prUrl)}</span>
                        </a>
                    </section>
                )}

                {changes.length > 0 && (
                    <section>
                        <h3 className="flex items-center justify-between pb-1 text-[13px] text-text-muted">
                            {t('输出内容', 'Outputs')}
                            <span className="text-[11px]">{changes.length}</span>
                        </h3>
                        {changes.map((file) => (
                            <button
                                key={file.path}
                                type="button"
                                onClick={() => onOpenFile(file.path)}
                                title={file.path}
                                className="flex h-10 w-full items-center gap-3 rounded-lg px-1 text-left text-[14px] transition-colors hover:bg-bg-muted"
                            >
                                <FileText size={15} className="shrink-0 text-text-muted" />
                                <span className="min-w-0 flex-1 truncate text-text-primary">
                                    {file.path.split('/').pop()}
                                </span>
                            </button>
                        ))}
                    </section>
                )}

                {children}
            </div>
        </div>
    );
}
