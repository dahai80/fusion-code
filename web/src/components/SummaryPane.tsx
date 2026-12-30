import { FileDiff, Link2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { useT } from '../i18n';

export type SummaryFile = {
    path: string;
    status: string;
    additions: number;
    deletions: number;
};

type Props = {
    title: string;
    prUrl?: string;
    changes: SummaryFile[];
    onOpenFile: (path: string) => void;
    children?: ReactNode;
};

function groupFiles(
    files: SummaryFile[],
    t: (zh: string, en: string) => string
): { label: string; files: SummaryFile[] }[] {
    // §11 输出内容: group by top-level directory, matching the spec's
    // "type icon + clickable file name" rows. Root files group last.
    const rootLabel = t('根目录', 'Root');
    const groups = new Map<string, SummaryFile[]>();
    for (const file of files) {
        const parts = file.path.split('/');
        const label = parts.length > 1 ? parts.slice(0, -1).join('/') : rootLabel;
        const bucket = groups.get(label);
        if (bucket) bucket.push(file);
        else groups.set(label, [file]);
    }
    return [...groups.entries()]
        .sort(([a], [b]) => (a === rootLabel ? 1 : b === rootLabel ? -1 : a.localeCompare(b)))
        .map(([label, fs]) => ({ label, files: fs }));
}

const statusColor = (status: string): string =>
    status === 'A' ? 'text-success' : status === 'D' ? 'text-error' : 'text-warning';

/**
 * Spec §11 summary sidebar (539px): real data only — a PR row appears when
 * the session actually has one, output groups mirror this session's file
 * changes, everything else (side chats, sources) is hidden until a backend
 * provides it. No fabricated PRs, links, or sources.
 */
export function SummaryPane({ title, prUrl, changes, onOpenFile, children }: Props) {
    const t = useT();
    const groups = groupFiles(changes, t);
    return (
        <div className="flex h-full flex-col">
            <div className="flex items-center border-b border-border px-5 py-3">
                <h2 className="truncate text-[13px] font-medium text-text-secondary">{title}</h2>
            </div>
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
                {prUrl && (
                    <section>
                        <h3 className="text-xs font-medium text-text-muted">{t('拉取请求', 'Pull request')}</h3>
                        <a
                            href={prUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="mt-1.5 flex h-[30px] items-center gap-2 rounded-lg px-2 text-[13px] text-text-secondary transition-colors hover:bg-bg-muted hover:text-text-primary"
                        >
                            <Link2 size={14} className="shrink-0 text-text-muted" />
                            <span className="truncate">{prUrl}</span>
                        </a>
                    </section>
                )}

                {groups.length > 0 && (
                    <section>
                        <h3 className="flex h-7 items-center gap-2 text-xs font-medium text-text-muted">
                            <FileDiff size={13} />
                            {t('输出内容', 'Outputs')}
                            <span className="rounded-md bg-bg-muted px-1.5 py-0.5 text-[11px]">{changes.length}</span>
                        </h3>
                        <div className="mt-1">
                            {groups.map((group) => (
                                <div key={group.label}>
                                    <div className="mt-1 px-2 text-[11px] text-text-muted/80">{group.label}</div>
                                    {group.files.map((file) => (
                                        <button
                                            key={file.path}
                                            type="button"
                                            onClick={() => onOpenFile(file.path)}
                                            title={file.path}
                                            className="flex h-[30px] w-full items-center gap-2 rounded-lg px-2 text-left text-[13px] transition-colors hover:bg-bg-muted"
                                        >
                                            <span
                                                className={`w-3 shrink-0 text-center font-mono text-[11px] ${statusColor(file.status)}`}
                                            >
                                                {file.status}
                                            </span>
                                            <span className="min-w-0 flex-1 truncate text-text-secondary">
                                                {file.path.split('/').pop()}
                                            </span>
                                            <span className="shrink-0 font-mono text-[11px] text-success">
                                                +{file.additions}
                                            </span>
                                            <span className="shrink-0 font-mono text-[11px] text-error">
                                                -{file.deletions}
                                            </span>
                                        </button>
                                    ))}
                                </div>
                            ))}
                        </div>
                    </section>
                )}

                {children}
            </div>
        </div>
    );
}
