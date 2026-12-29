import { AlertCircle, Ban, Layers, Loader2, Plus } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { type Batch, type BatchSummary, api } from '../api';
import { useT } from '../i18n';

// P2-2 (epic #531): batch-parallel workbench — fan a task list out to N
// isolated-worktree sessions with a concurrency cap, watch each task's live
// state, and jump into the underlying session for transcript/diff.

const TASK_STYLES: Record<string, string> = {
    pending: 'bg-bg-muted text-text-secondary',
    running: 'bg-brand/10 text-brand',
    done: 'bg-success/15 text-success',
    failed: 'bg-error/10 text-error',
    cancelled: 'bg-bg-muted text-text-muted',
};

function taskStyle(state: string): string {
    return TASK_STYLES[state] ?? TASK_STYLES.pending!;
}

export function BatchesPage() {
    const t = useT();
    const [batches, setBatches] = useState<BatchSummary[]>([]);
    const [repos, setRepos] = useState<Array<{ id: string; name: string }>>([]);
    const [expanded, setExpanded] = useState<string>('');
    const [detail, setDetail] = useState<Batch | null>(null);
    const [error, setError] = useState('');
    const [creating, setCreating] = useState(false);
    const [form, setForm] = useState({ repoId: '', title: '', tasksText: '', maxParallel: 3 });

    const refresh = useCallback(async () => {
        try {
            const [{ batches: list }, { repos: repoList }] = await Promise.all([api.listBatches(), api.listRepos()]);
            setBatches(list);
            setRepos(repoList.map((r) => ({ id: r.id, name: r.name })));
            setError('');
        } catch (err) {
            setError(String(err));
        }
    }, []);

    useEffect(() => {
        void refresh();
        // Poll while mounted: batch tasks advance server-side without input.
        const timer = setInterval(() => void refresh(), 3000);
        return () => clearInterval(timer);
    }, [refresh]);

    useEffect(() => {
        if (!expanded) {
            setDetail(null);
            return;
        }
        let alive = true;
        const load = async () => {
            try {
                const { batch } = await api.getBatch(expanded);
                if (alive) setDetail(batch);
            } catch (err) {
                if (alive) setError(String(err));
            }
        };
        void load();
        const timer = setInterval(() => void load(), 3000);
        return () => {
            alive = false;
            clearInterval(timer);
        };
    }, [expanded]);

    const create = async () => {
        setCreating(true);
        setError('');
        try {
            const tasks = form.tasksText
                .split('\n')
                .map((line) => line.trim())
                .filter(Boolean)
                .map((line) => {
                    const sep = line.indexOf('|');
                    return sep > 0
                        ? { title: line.slice(0, sep).trim(), message: line.slice(sep + 1).trim() }
                        : { title: '', message: line };
                });
            const { batch } = await api.createBatch({
                repoId: form.repoId,
                title: form.title,
                tasks,
                maxParallel: form.maxParallel,
            });
            setForm({ repoId: '', title: '', tasksText: '', maxParallel: 3 });
            setExpanded(batch.id);
            void refresh();
        } catch (err) {
            setError(String(err));
        } finally {
            setCreating(false);
        }
    };

    const cancel = async (id: string) => {
        try {
            await api.cancelBatch(id);
            void refresh();
        } catch (err) {
            setError(String(err));
        }
    };

    return (
        <div className="mx-auto w-full max-w-4xl space-y-4 p-6">
            <div>
                <h1 className="text-lg font-semibold">{t('批量工作台', 'Batch Workbench')}</h1>
                <p className="mt-1 text-sm text-text-muted">
                    {t(
                        '把任务清单并行分派到独立 worktree 会话 — 并发受控，逐个跟踪状态。',
                        'Dispatch a task list to isolated-worktree sessions in parallel — concurrency-capped, tracked per task.'
                    )}
                </p>
            </div>

            {error && (
                <div className="flex items-center gap-2 rounded-[10px] border border-error/30 bg-error/10 px-3 py-2 text-sm text-error">
                    <AlertCircle size={15} /> {error}
                </div>
            )}

            <div className="rounded-[10px] border border-border bg-bg-elevated p-4">
                <div className="flex items-center gap-2 text-sm font-medium">
                    <Layers size={15} className="text-brand" /> {t('新建批次', 'New batch')}
                </div>
                <div className="mt-3 grid gap-3">
                    <div className="grid gap-3 sm:grid-cols-2">
                        <input
                            value={form.title}
                            onChange={(e) => setForm({ ...form, title: e.target.value })}
                            placeholder={t('批次标题', 'Batch title')}
                            className="h-9 rounded-md border border-border bg-bg px-3 text-sm outline-none focus:border-brand/50"
                        />
                        <select
                            value={form.repoId}
                            onChange={(e) => setForm({ ...form, repoId: e.target.value })}
                            className="h-9 rounded-md border border-border bg-bg px-3 text-sm outline-none focus:border-brand/50"
                        >
                            <option value="">{t('选择仓库…', 'Select a repo…')}</option>
                            {repos.map((r) => (
                                <option key={r.id} value={r.id}>
                                    {r.name}
                                </option>
                            ))}
                        </select>
                    </div>
                    <textarea
                        value={form.tasksText}
                        onChange={(e) => setForm({ ...form, tasksText: e.target.value })}
                        rows={4}
                        placeholder={t(
                            '每行一个任务，可用 “标题 | 提示词” 格式',
                            'One task per line, optional "title | prompt" format'
                        )}
                        className="rounded-md border border-border bg-bg px-3 py-2 font-mono text-xs outline-none focus:border-brand/50"
                    />
                    <div className="flex items-center justify-between gap-3">
                        <label className="flex items-center gap-2 text-xs text-text-secondary">
                            {t('并发上限', 'Max parallel')}
                            <input
                                type="number"
                                min={1}
                                max={8}
                                value={form.maxParallel}
                                onChange={(e) =>
                                    setForm({
                                        ...form,
                                        maxParallel: Math.max(1, Math.min(8, Number(e.target.value) || 3)),
                                    })
                                }
                                className="w-16 rounded-md border border-border bg-bg px-2 py-1 text-xs outline-none focus:border-brand/50"
                            />
                        </label>
                        <button
                            type="button"
                            onClick={() => void create()}
                            disabled={creating || !form.repoId || !form.tasksText.trim()}
                            className="flex h-9 items-center gap-1.5 rounded-md bg-brand/10 px-3 text-xs font-medium text-brand transition-colors hover:bg-brand/20 disabled:opacity-40"
                        >
                            {creating ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}
                            {t('创建并运行', 'Create & run')}
                        </button>
                    </div>
                </div>
            </div>

            {batches.length === 0 && !error && (
                <div className="flex flex-col items-center gap-2 rounded-[10px] border border-border bg-bg-elevated py-12 text-text-muted">
                    <Layers size={24} />
                    <p className="text-sm">
                        {t('暂无批次 — 用上方表单创建第一个。', 'No batches yet — create the first one above.')}
                    </p>
                </div>
            )}

            {batches.map((batch) => {
                const isOpen = expanded === batch.id;
                const active = batch.counts.pending + batch.counts.running > 0;
                return (
                    <div key={batch.id} className="rounded-[10px] border border-border bg-bg-elevated p-4">
                        <button
                            type="button"
                            onClick={() => setExpanded(isOpen ? '' : batch.id)}
                            className="flex w-full items-start justify-between gap-3 text-left"
                        >
                            <div className="min-w-0">
                                <div className="flex items-center gap-2 text-sm font-medium">
                                    {batch.title}
                                    {active && <Loader2 size={13} className="animate-spin text-brand" />}
                                </div>
                                <div className="mt-1 text-xs text-text-muted">
                                    {batch.id} · {t('并发', 'parallel')} {batch.maxParallel} · {batch.createdAt}
                                </div>
                            </div>
                            <div className="flex shrink-0 flex-wrap gap-1">
                                {(['running', 'pending', 'done', 'failed', 'cancelled'] as const)
                                    .filter((k) => batch.counts[k] > 0)
                                    .map((k) => (
                                        <span
                                            key={k}
                                            className={`rounded-full px-2 py-0.5 text-xs font-medium ${taskStyle(k)}`}
                                        >
                                            {k}: {batch.counts[k]}
                                        </span>
                                    ))}
                            </div>
                        </button>

                        {isOpen && detail && (
                            <div className="mt-3 space-y-2">
                                <div className="divide-y divide-border overflow-hidden rounded-md border border-border bg-bg">
                                    {detail.tasks.map((task) => (
                                        <div key={task.id} className="px-3 py-2">
                                            <div className="flex flex-wrap items-center gap-2">
                                                <span
                                                    className={`rounded-full px-2 py-0.5 text-xs font-medium ${taskStyle(task.state)}`}
                                                >
                                                    {task.state}
                                                </span>
                                                <span className="text-sm">{task.title}</span>
                                                <a
                                                    href={`#/session/${task.sessionId}`}
                                                    className="text-xs text-brand underline-offset-2 hover:underline"
                                                >
                                                    {t('打开会话', 'Open session')}
                                                </a>
                                                {task.sessionStatus && task.sessionStatus !== 'unknown' && (
                                                    <span className="text-xs text-text-muted">
                                                        {t('会话', 'session')}: {task.sessionStatus}
                                                    </span>
                                                )}
                                            </div>
                                            <div className="mt-1 line-clamp-2 text-xs text-text-muted">
                                                {task.message}
                                            </div>
                                            {task.error && <div className="mt-1 text-xs text-error">{task.error}</div>}
                                        </div>
                                    ))}
                                </div>
                                {active && (
                                    <button
                                        type="button"
                                        onClick={() => void cancel(batch.id)}
                                        className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs text-text-muted transition-colors hover:text-error"
                                    >
                                        <Ban size={12} /> {t('取消剩余任务', 'Cancel remaining tasks')}
                                    </button>
                                )}
                            </div>
                        )}
                    </div>
                );
            })}
        </div>
    );
}
