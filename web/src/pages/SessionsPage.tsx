import { AlertCircle, ChevronDown, CircleDot, Cloud, FolderGit2, MessageSquarePlus, Plus, Send } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ModelInfo, RepoRecord, WebSession } from '../../shared/types';
import { navigate } from '../App';
import { type Branch, api } from '../api';
import { useT } from '../i18n';

// /sessions — Codex-style home: scope tabs (此计算机 | repo), centered
// hero prompt when the scope is empty, pill composer with a "+" expander
// for advanced options (repo/branch/worktree/model), session list below.
export function SessionsPage() {
    const t = useT();
    const [repos, setRepos] = useState<RepoRecord[]>([]);
    const [sessions, setSessions] = useState<WebSession[]>([]);
    // '' = 此计算机 (all repos); otherwise a repoId scopes the page.
    const [scope, setScope] = useState('');
    const [repoId, setRepoId] = useState('');
    const [branch, setBranch] = useState('');
    const [branches, setBranches] = useState<Branch[]>([]);
    const [title, setTitle] = useState('');
    const [isolate, setIsolate] = useState(false);
    const [model, setModel] = useState('');
    const [models, setModels] = useState<ModelInfo | null>(null);
    const [advanced, setAdvanced] = useState(false);
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);

    const refresh = useCallback(async () => {
        try {
            const [repoRes, sessionRes, modelRes] = await Promise.all([
                api.listRepos(),
                api.listSessions(),
                api.modelInfo(),
            ]);
            setRepos(repoRes.repos);
            setSessions(sessionRes.sessions);
            setModels(modelRes);
            setError('');
        } catch (err) {
            setError(String(err));
        }
    }, []);

    useEffect(() => {
        void refresh();
    }, [refresh]);

    // Effective create-repo: explicit advanced selection, else current scope,
    // else first repo.
    const effectiveRepoId = repoId || scope || repos[0]?.id || '';

    useEffect(() => {
        if (!effectiveRepoId) {
            setBranches([]);
            return;
        }
        void api
            .repoBranches(effectiveRepoId)
            .then((res) => {
                setBranches(res.branches);
                setBranch(res.current || res.branches[0]?.name || 'main');
            })
            .catch(() => setBranches([]));
    }, [effectiveRepoId]);

    const scoped = useMemo(() => (scope ? sessions.filter((s) => s.repoId === scope) : sessions), [sessions, scope]);

    const repoName = (id: string): string => repos.find((r) => r.id === id)?.name ?? id.slice(0, 8);

    const createSession = async () => {
        if (!effectiveRepoId || !branch || !title.trim()) return;
        setBusy(true);
        setError('');
        try {
            const { session } = await api.createSession({
                title: title.trim(),
                repoId: effectiveRepoId,
                branch,
                isolateWorktree: isolate,
                model: model.trim() || undefined,
            });
            navigate(`/session/${encodeURIComponent(session.id)}`);
        } catch (err) {
            setError(String(err));
        } finally {
            setBusy(false);
        }
    };

    const scopeLabel = scope ? repoName(scope) : t('此计算机', 'This computer');
    const hasRepos = repos.length > 0;

    return (
        <div className="mx-auto flex max-w-3xl flex-col gap-6 py-6">
            {error && (
                <div className="flex items-start gap-2 rounded-[10px] border border-error/30 bg-error/10 px-4 py-3 text-sm text-error">
                    <AlertCircle size={16} className="mt-0.5 shrink-0" />
                    <span className="break-all">{error}</span>
                </div>
            )}

            {/* Codex-style welcome message for an empty session list. */}
            {scoped.length === 0 && (
                <div className="flex flex-col items-center gap-4 pt-10 pb-4 text-center">
                    <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-bg-muted text-text-muted">
                        <Cloud size={24} />
                    </span>
                    <p className="text-xl font-medium tracking-tight">
                        {hasRepos
                            ? t(`我们应该在${scopeLabel}中做些什么？`, `What should we work on in ${scopeLabel}?`)
                            : t('先连接一个仓库，开始第一段对话。', 'Connect a repo to start your first conversation.')}
                    </p>
                </div>
            )}

            {/* Scope tabs: 此计算机 | per-repo (Codex-aligned) */}
            {hasRepos && (
                <div className="flex items-center justify-center gap-1">
                    <button
                        type="button"
                        onClick={() => setScope('')}
                        className={`flex h-7 items-center rounded-full px-3 text-xs font-medium transition-colors ${
                            scope === ''
                                ? 'bg-brand/15 text-brand'
                                : 'text-text-muted hover:bg-bg-muted hover:text-text-primary'
                        }`}
                    >
                        {t('此计算机', 'This computer')}
                    </button>
                    {repos.map((r) => (
                        <button
                            key={r.id}
                            type="button"
                            onClick={() => setScope(r.id)}
                            className={`flex h-7 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors ${
                                scope === r.id
                                    ? 'bg-brand/15 text-brand'
                                    : 'text-text-muted hover:bg-bg-muted hover:text-text-primary'
                            }`}
                        >
                            <FolderGit2 size={12} />
                            {r.name}
                        </button>
                    ))}
                </div>
            )}

            {/* Pill composer (spec §06): one rounded surface — text on top,
                tools below, no divider. Radius 23, soft shadow. */}
            <div className="rounded-[23px] border border-border bg-bg-elevated shadow-[0_5px_32px_rgba(49,32,22,0.04),0_1px_6px_rgba(49,32,22,0.02)] focus-within:border-brand/50">
                <div className="flex items-end gap-2 px-3 pt-2.5 pb-2">
                    <textarea
                        value={title}
                        onChange={(e) => setTitle(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.shiftKey) {
                                e.preventDefault();
                                void createSession();
                            }
                        }}
                        placeholder={
                            hasRepos
                                ? t('随心输入 — 描述你的任务', 'Type freely — describe your task')
                                : t('先前往仓库页连接仓库', 'Connect a repo first')
                        }
                        rows={1}
                        className="max-h-[200px] min-h-8 flex-1 resize-none bg-transparent px-1 text-sm outline-none placeholder:text-text-muted/70"
                    />
                    <button
                        type="button"
                        onClick={() => void createSession()}
                        disabled={busy || !effectiveRepoId || !title.trim()}
                        title={t('开始新会话', 'Start a new session')}
                        aria-label={t('开始新会话', 'Start a new session')}
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-brand text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                    >
                        {busy ? <CircleDot size={14} className="animate-pulse" /> : <Send size={14} />}
                    </button>
                </div>
                <div className="flex items-center gap-2 px-3 pb-2">
                    <button
                        type="button"
                        onClick={() => setAdvanced((v) => !v)}
                        title={t(
                            '更多选项：仓库 / 分支 / worktree / 模型',
                            'More options: repo / branch / worktree / model'
                        )}
                        aria-label={t('更多选项', 'More options')}
                        className={`flex h-7 w-7 items-center justify-center rounded-full border border-border text-text-secondary transition-colors hover:border-brand/40 hover:text-brand ${
                            advanced ? 'bg-brand/10 text-brand' : ''
                        }`}
                    >
                        <Plus size={14} />
                    </button>
                    {advanced ? (
                        <span className="text-xs text-text-muted">
                            {repoName(effectiveRepoId)} · ⎇ {branch || '—'}
                            {isolate ? ` · ${t('隔离 worktree', 'isolated worktree')}` : ''}
                            {model.trim() ? ` · ${model.trim()}` : ''}
                        </span>
                    ) : (
                        <span className="text-xs text-text-muted">
                            {models?.defaultModel
                                ? t(`默认模型 ${models.defaultModel}`, `Default model ${models.defaultModel}`)
                                : t('默认模型', 'Default model')}
                        </span>
                    )}
                    {scope && !advanced && <span className="ml-auto text-xs text-text-muted">{scopeLabel}</span>}
                </div>
                {advanced && (
                    <div className="flex flex-wrap items-center gap-2 border-t border-border/60 px-3 py-2.5">
                        <div className="relative">
                            <select
                                value={repoId || scope || effectiveRepoId}
                                onChange={(e) => setRepoId(e.target.value)}
                                className="h-8 appearance-none rounded-md border border-border bg-bg pl-2.5 pr-7 text-xs outline-none focus:border-brand"
                            >
                                {repos.map((r) => (
                                    <option key={r.id} value={r.id}>
                                        {r.name}
                                    </option>
                                ))}
                            </select>
                            <ChevronDown
                                size={12}
                                className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-text-muted"
                            />
                        </div>
                        <div className="relative">
                            <select
                                value={branch}
                                onChange={(e) => setBranch(e.target.value)}
                                className="h-8 appearance-none rounded-md border border-border bg-bg pl-2.5 pr-7 text-xs outline-none focus:border-brand"
                            >
                                {branches.map((b) => (
                                    <option key={b.name} value={b.name}>
                                        ⎇ {b.name}
                                    </option>
                                ))}
                            </select>
                            <ChevronDown
                                size={12}
                                className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-text-muted"
                            />
                        </div>
                        <label
                            className="flex cursor-pointer items-center gap-1.5 text-xs text-text-secondary"
                            title={t(
                                '在独立 git worktree 中运行，编辑不直接落到仓库工作树',
                                'Run in an isolated git worktree — edits never touch the repo checkout directly'
                            )}
                        >
                            <FolderGit2 size={12} className="text-text-muted" />
                            <input
                                type="checkbox"
                                checked={isolate}
                                onChange={(e) => setIsolate(e.target.checked)}
                                className="h-3.5 w-3.5 accent-[var(--color-brand)]"
                            />
                            {t('隔离 worktree', 'Isolated worktree')}
                        </label>
                        {(models?.candidates?.length ?? 0) > 0 ? (
                            <select
                                value={model}
                                onChange={(e) => setModel(e.target.value)}
                                aria-label={t('模型', 'Model')}
                                className="h-8 appearance-none rounded-md border border-border bg-bg px-2.5 text-xs outline-none focus:border-brand"
                            >
                                <option value="">
                                    {models?.defaultModel
                                        ? t(`默认：${models.defaultModel}`, `Default: ${models.defaultModel}`)
                                        : t('默认（策略链）', 'default (policy chain)')}
                                </option>
                                {(models?.candidates ?? []).map((id) => (
                                    <option key={id} value={id}>
                                        {id}
                                    </option>
                                ))}
                            </select>
                        ) : (
                            <>
                                <input
                                    value={model}
                                    onChange={(e) => setModel(e.target.value)}
                                    list="session-model-options"
                                    placeholder={
                                        models?.defaultModel
                                            ? t(
                                                  `默认模型 ${models.defaultModel}`,
                                                  `Default model ${models.defaultModel}`
                                              )
                                            : t('模型（留空用默认）', 'Model (blank = default)')
                                    }
                                    title={
                                        models?.privacyMode === 'local_only'
                                            ? t(
                                                  '隐私模式 local_only：仅限本地模型',
                                                  'Privacy mode local_only: local models only'
                                              )
                                            : models?.allowlist?.length
                                              ? t(
                                                    `可选模型需匹配 ${models.allowlist.join(', ')}`,
                                                    `Must match ${models.allowlist.join(', ')}`
                                                )
                                              : undefined
                                    }
                                    className="h-8 w-40 rounded-md border border-border bg-bg px-2.5 text-xs outline-none focus:border-brand"
                                />
                                <datalist id="session-model-options">
                                    {models?.defaultModel && <option value={models.defaultModel} />}
                                    {models?.suggestedModel && models.suggestedModel !== models.defaultModel && (
                                        <option value={models.suggestedModel} />
                                    )}
                                    {(models?.allowlist ?? [])
                                        .filter((p) => p.includes('*'))
                                        .map((pattern) => (
                                            <option key={pattern} value={pattern.replace(/\*+$/, '')} />
                                        ))}
                                </datalist>
                            </>
                        )}
                    </div>
                )}
            </div>

            {!hasRepos && (
                <button
                    type="button"
                    onClick={() => navigate('/repos')}
                    className="mx-auto flex items-center gap-1.5 rounded-full border border-border bg-bg-elevated px-4 py-2 text-sm text-brand transition-colors hover:border-brand/40"
                >
                    <MessageSquarePlus size={14} />
                    {t('前往仓库页连接第一个仓库', 'Go to Repos to connect your first repo')}
                </button>
            )}

            {/* Session list for the active scope */}
            {scoped.map((session) => (
                <button
                    key={session.id}
                    type="button"
                    onClick={() => navigate(`/session/${encodeURIComponent(session.id)}`)}
                    className="flex w-full items-center gap-3 rounded-xl border border-border bg-bg-elevated px-4 py-3 text-left transition-colors hover:bg-bg-muted/60"
                >
                    <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            session.status === 'running'
                                ? 'bg-running animate-pulse'
                                : session.status === 'error'
                                  ? 'bg-error'
                                  : 'bg-text-muted/40'
                        }`}
                    />
                    <span className="min-w-0 flex-1 truncate text-sm">{session.title}</span>
                    {!scope && (
                        <span className="hidden shrink-0 text-xs text-text-muted sm:inline">
                            {repoName(session.repoId)}
                        </span>
                    )}
                    <span className="hidden shrink-0 text-xs text-text-muted sm:inline">⎇ {session.branch}</span>
                    {session.status === 'running' && (
                        <span className="flex shrink-0 items-center gap-1 rounded-full bg-running/10 px-2 py-0.5 text-xs text-running">
                            <CircleDot size={12} className="animate-pulse" />
                            {t('执行中', 'Running')}
                        </span>
                    )}
                    {session.status === 'error' && (
                        <span className="flex shrink-0 items-center gap-1 rounded-full bg-error/10 px-2 py-0.5 text-xs text-error">
                            <CircleDot size={12} />
                            {t('出错', 'Error')}
                        </span>
                    )}
                    {session.status === 'idle' && (
                        <span className="shrink-0 rounded-full bg-bg-muted px-2 py-0.5 text-xs text-text-muted">
                            {t('空闲', 'Idle')}
                        </span>
                    )}
                    <span className="w-20 shrink-0 text-right text-xs text-text-muted">
                        {new Date(session.updatedAt).toLocaleDateString()}
                    </span>
                </button>
            ))}
        </div>
    );
}
