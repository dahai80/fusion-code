import {
    ArrowLeft,
    CheckCircle2,
    ChevronDown,
    FileDiff,
    FileDown,
    Folder,
    Gauge,
    GitBranch,
    GitPullRequest,
    History,
    Loader2,
    Palette,
    PanelRightClose,
    PanelRightOpen,
    RotateCcw,
    ShieldCheck,
    Terminal,
    X,
    XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

// Compact token display for run_stats: 123456 -> "123k", 1234 -> "1.2k".
function fmtTokens(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`;
    return String(n);
}
import type {
    DiffComment,
    FileChange,
    PermissionMode,
    RepoRecord,
    SessionEvent,
    SessionPermissions,
    WebSession,
    WorkflowCommand,
} from '../../shared/types';
import { navigate } from '../App';
import { API_BASE, api, connectSessionWs } from '../api';
import { CommandPalette } from '../components/CommandPalette';
import { Composer } from '../components/Composer';
import { SummaryPane } from '../components/SummaryPane';
import { ActionConfirmation, TabsPane, type WorkTab } from '../components/TabsPane';
import { useT } from '../i18n';

// Spec §21 workspace-layer state: summary and tabs are INDEPENDENT booleans
// (closing tabs after switching from summary restores summary). Display shows
// the most recently opened visible pane; never stack both columns.
type RightPaneState = {
    summaryVisible: boolean;
    tabsVisible: boolean;
    lastOpened: 'summary' | 'tabs';
};

const RIGHT_PANE_KEY = 'fs.session.rightPane';

function loadRightPaneState(): RightPaneState {
    try {
        const raw = localStorage.getItem(RIGHT_PANE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw) as Partial<RightPaneState>;
            if (typeof parsed.summaryVisible === 'boolean' && typeof parsed.tabsVisible === 'boolean') {
                return {
                    summaryVisible: parsed.summaryVisible,
                    tabsVisible: parsed.tabsVisible,
                    lastOpened:
                        parsed.lastOpened === 'summary' || parsed.lastOpened === 'tabs' ? parsed.lastOpened : 'summary',
                };
            }
        }
    } catch {
        // corrupt state falls through to the default (both hidden)
    }
    return { summaryVisible: false, tabsVisible: false, lastOpened: 'summary' };
}

// /session/:id — frame C2: conversation with inline per-step commands, live
// right-rail file changes, permission panel, follow-up composer. #229 adds
// checkpoints (verify/rollback), per-file diff viewer and the PR flow.
export function SessionPage({ sessionId }: { sessionId: string }) {
    const t = useT();
    const [session, setSession] = useState<WebSession | null>(null);
    const [events, setEvents] = useState<SessionEvent[]>([]);
    const [changes, setChanges] = useState<FileChange[]>([]);
    const [permissions, setPermissions] = useState<SessionPermissions | null>(null);
    const [running, setRunning] = useState(false);
    const [input, setInput] = useState('');
    const [error, setError] = useState('');
    const [diffView, setDiffView] = useState<{ path: string; text: string; loading: boolean } | null>(null);
    // Spec §11/§12/§21: right pane = independent summary/tabs visibility +
    // workspace tabs. Persisted at workspace layer (localStorage).
    const [rightPane, setRightPane] = useState<RightPaneState>(loadRightPaneState);
    const [tabs, setTabs] = useState<WorkTab[]>([]);
    const [activeTabId, setActiveTabId] = useState<string | null>(null);
    useEffect(() => {
        try {
            localStorage.setItem(RIGHT_PANE_KEY, JSON.stringify(rightPane));
        } catch {
            // storage unavailable (private mode): state stays in-memory
        }
    }, [rightPane]);

    const toggleSummary = () =>
        setRightPane((prev) => ({
            ...prev,
            summaryVisible: !prev.summaryVisible,
            lastOpened: 'summary',
        }));
    const toggleTabs = () =>
        setRightPane((prev) => ({
            summaryVisible: prev.summaryVisible,
            tabsVisible: !prev.tabsVisible,
            lastOpened: 'tabs',
        }));

    // §13: a file name enters the tab bar. Opens (or focuses) a file tab and
    // loads its diff; switching to tabs is implicit (lastOpened tracks it).
    const openFileTab = useCallback(
        async (filePath: string) => {
            if (!filePath) return;
            setRightPane((prev) => (prev.tabsVisible ? prev : { ...prev, tabsVisible: true, lastOpened: 'tabs' }));
            const existing = tabs.find((tab) => tab.kind === 'file' && tab.path === filePath);
            if (existing) {
                setActiveTabId(existing.id);
                return;
            }
            const id = `file-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
            setTabs((prev) => [
                ...prev,
                { id, kind: 'file', title: filePath.split('/').pop() ?? filePath, path: filePath, loading: true },
            ]);
            setActiveTabId(id);
            try {
                const res = await api.fileDiff(sessionId, filePath);
                setTabs((prev) =>
                    prev.map((tab) => (tab.id === id ? { ...tab, diff: res.diff, loading: false } : tab))
                );
            } catch (err) {
                setTabs((prev) =>
                    prev.map((tab) => (tab.id === id ? { ...tab, error: String(err), loading: false } : tab))
                );
            }
        },
        [sessionId, tabs]
    );

    const closeTab = (id: string) => {
        setTabs((prev) => {
            const next = prev.filter((tab) => tab.id !== id);
            if (activeTabId === id) {
                setActiveTabId(next.length > 0 ? next[next.length - 1].id : null);
            }
            return next;
        });
    };

    const newBlankTab = () => {
        const id = `blank-${Date.now()}`;
        setTabs((prev) => [...prev, { id, kind: 'blank', title: t('新标签页', 'New tab') }]);
        setActiveTabId(id);
        setRightPane((prev) => (prev.tabsVisible ? prev : { ...prev, tabsVisible: true, lastOpened: 'tabs' }));
    };

    // §12: display the most recently opened visible pane; closing it falls
    // back to the other one if its flag is still on ("close tabs → summary
    // reappears"). Never render both columns at once.
    const showSummary = rightPane.summaryVisible && (!rightPane.tabsVisible || rightPane.lastOpened === 'summary');
    const showTabs = rightPane.tabsVisible && (rightPane.lastOpened === 'tabs' || !rightPane.summaryVisible);
    // #237: inline diff comments — anchored to a clicked diff line.
    const [diffComments, setDiffComments] = useState<DiffComment[]>([]);
    const [commentLine, setCommentLine] = useState<number | null>(null);
    const [commentText, setCommentText] = useState('');
    const [commentBusy, setCommentBusy] = useState(false);
    const [cpBusy, setCpBusy] = useState<string | null>(null);
    const [rollbackTarget, setRollbackTarget] = useState<{
        sessionId: string;
        messageUuid: string;
        label: string;
        hash: string;
    } | null>(null);
    const canRollback =
        rollbackTarget !== null &&
        rollbackTarget.sessionId === sessionId &&
        session?.id === sessionId &&
        !running &&
        cpBusy === null &&
        session.checkpoints?.some((cp) => cp.messageUuid === rollbackTarget.messageUuid);
    useEffect(() => {
        if (rollbackTarget && !canRollback) setRollbackTarget(null);
    }, [rollbackTarget, canRollback]);
    const [prOpen, setPrOpen] = useState(false);
    const [prTitle, setPrTitle] = useState('');
    const [prBody, setPrBody] = useState('');
    const [prBusy, setPrBusy] = useState(false);
    // Issue #241: command palette + transcript export.
    const [paletteOpen, setPaletteOpen] = useState(false);
    const [commands, setCommands] = useState<WorkflowCommand[]>([]);
    const [exporting, setExporting] = useState(false);
    // FCS-1 (issue #228): composer context chips + ⚙ params (model pick,
    // environment template display).
    const [permOpen, setPermOpen] = useState(false);
    const [repo, setRepo] = useState<RepoRecord | null>(null);
    const [modelPick, setModelPick] = useState('');
    const [modelDefault, setModelDefault] = useState<string | undefined>(undefined);
    const [modelCandidates, setModelCandidates] = useState<string[]>([]);
    const [setupBusy, setSetupBusy] = useState(false);
    const bottomRef = useRef<HTMLDivElement>(null);
    // Autoscroll only while the user is pinned to the bottom; scrolling up to
    // read history must not be yanked back by the streaming feed.
    const pinnedRef = useRef(true);
    const feedRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        api.listCommands()
            .then((res) => setCommands(res.commands))
            .catch(() => {});
    }, []);

    // FCS-1 §3: ⌘K opens the command palette globally, not just when the
    // composer textarea is focused.
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
                e.preventDefault();
                setPaletteOpen(true);
            }
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, []);

    const load = useCallback(async () => {
        try {
            const detail = await api.getSession(sessionId);
            setSession(detail.session);
            setEvents(detail.events);
            setChanges(detail.changes);
            setRunning(detail.running);
            const permRes = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(sessionId)}/permissions`);
            if (permRes.ok) {
                setPermissions(((await permRes.json()) as { permissions: SessionPermissions }).permissions);
            }
            // FCS-1: composer context chips + ⚙ params need the repo record
            // (name/environment/setup) and the model capability surface.
            api.getRepo(detail.session.repoId)
                .then((r) => setRepo(r.repo))
                .catch(() => {});
            api.modelInfo()
                .then((m) => {
                    setModelDefault(m.defaultModel);
                    setModelCandidates(m.candidates ?? []);
                })
                .catch(() => {});
            setError('');
        } catch (err) {
            setError(String(err));
        }
    }, [sessionId]);

    useEffect(() => {
        void load();
    }, [load]);

    useEffect(() => {
        const disconnect = connectSessionWs(
            sessionId,
            (event) => {
                setEvents((prev) => {
                    if (prev.length > 0 && prev[prev.length - 1].seq >= event.seq) return prev;
                    return [...prev, event];
                });
                if (event.kind === 'file_changes') setChanges(event.files);
                if (event.kind === 'turn_started') setRunning(true);
                if (event.kind === 'turn_completed' || event.kind === 'turn_error') setRunning(false);
            },
            (isRunning) => setRunning(isRunning)
        );
        return disconnect;
    }, [sessionId]);

    // biome notes: runs each render on purpose — autoscroll as the stream grows,
    // but only when the user has not scrolled up into history.
    useEffect(() => {
        if (pinnedRef.current) bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
    });

    // #229: checkpoints are recorded server-side at each prompt; refresh the
    // session record when a turn ends so the Checkpoints rail picks them up.
    const lastEvent = events.length > 0 ? events[events.length - 1] : null;
    const turnEnded = lastEvent?.kind === 'turn_completed' || lastEvent?.kind === 'turn_error';
    useEffect(() => {
        if (!turnEnded) return;
        void api
            .getSession(sessionId)
            .then((detail) => setSession(detail.session))
            .catch(() => {});
    }, [turnEnded, sessionId]);

    const send = async () => {
        const message = input.trim();
        if (!message || running) return;
        setInput('');
        setError('');
        try {
            await api.startRun(sessionId, message, modelPick.trim() || undefined);
        } catch (err) {
            setError(String(err));
        }
    };

    // FCS-1: running-state send button becomes the stop control.
    const stop = async () => {
        try {
            await api.cancelRun(sessionId);
        } catch (err) {
            setError(String(err));
        }
    };

    // Issue #241: download the kernel transcript as markdown.
    const exportTranscript = async () => {
        if (exporting) return;
        setExporting(true);
        setError('');
        try {
            await api.exportTranscript(sessionId);
        } catch (err) {
            setError(String(err));
        } finally {
            setExporting(false);
        }
    };

    const updatePermissions = async (mode: 'allowlist' | 'ask', tools: string[]) => {
        try {
            const { permissions: perms } = await api.setPermissions(sessionId, mode, tools);
            setPermissions(perms);
        } catch (err) {
            setError(String(err));
        }
    };

    const toggleTool = async (tool: string) => {
        if (!permissions) return;
        const has = permissions.allowedTools.includes(tool);
        const tools = has ? permissions.allowedTools.filter((x) => x !== tool) : [...permissions.allowedTools, tool];
        await updatePermissions(permissions.mode, tools);
    };

    const steps = useMemo(() => events.filter((e) => e.kind !== 'file_changes'), [events]);
    const shownChanges = useMemo(() => {
        const last = [...events].reverse().find((e) => e.kind === 'file_changes');
        return last && last.kind === 'file_changes' ? last.files : changes;
    }, [events, changes]);

    // Codex-aligned activity feed: collapse each contiguous run of
    // tool_use/tool_result events into one "已运行 N 条命令" row. The last
    // group auto-expands while the session is running; completed groups
    // collapse (click to reopen).
    const toolGroups = useMemo(() => {
        const groups: Array<{ firstSeq: number; items: SessionEvent[]; commands: number; errors: number }> = [];
        let current: (typeof groups)[number] | null = null;
        let prevTool = false;
        for (const e of steps) {
            const isTool = e.kind === 'tool_use' || e.kind === 'tool_result';
            if (isTool) {
                if (!prevTool || !current) {
                    current = { firstSeq: e.seq, items: [], commands: 0, errors: 0 };
                    groups.push(current);
                }
                current.items.push(e);
                if (e.kind === 'tool_use') current.commands += 1;
                if (e.kind === 'tool_result' && e.isError) current.errors += 1;
            }
            prevTool = isTool;
        }
        return groups;
    }, [steps]);
    const [openGroups, setOpenGroups] = useState<Set<number>>(new Set());
    const toggleGroup = (seq: number) => {
        setOpenGroups((prev) => {
            const next = new Set(prev);
            if (next.has(seq)) {
                next.delete(seq);
            } else {
                next.add(seq);
            }
            return next;
        });
    };

    // Processing pill: elapsed wall-clock since the current run started.
    const [runStartedAt, setRunStartedAt] = useState<number | null>(null);
    const [, setTick] = useState(0);

    // User-message tick rail (spec §10): one short line per user message on
    // the left edge; click jumps, the line inside the viewport-center band
    // reads darker.
    const userSeqs = useMemo(() => steps.filter((e) => e.kind === 'turn_started').map((e) => e.seq), [steps]);
    const [activeTick, setActiveTick] = useState('');
    useEffect(() => {
        const els = userSeqs
            .map((seq) => document.getElementById(`user-msg-${seq}`))
            .filter((el): el is HTMLElement => el !== null);
        if (els.length === 0) return undefined;
        const observer = new IntersectionObserver(
            (entries) => {
                for (const entry of entries) {
                    if (entry.isIntersecting) setActiveTick(entry.target.id);
                }
            },
            { rootMargin: '-40% 0px -50% 0px' }
        );
        els.forEach((el) => observer.observe(el));
        return () => observer.disconnect();
    }, [userSeqs]);
    useEffect(() => {
        if (!running) {
            setRunStartedAt(null);
            return undefined;
        }
        setRunStartedAt((prev) => prev ?? Date.now());
        const timer = setInterval(() => setTick((n) => n + 1), 1000);
        return () => clearInterval(timer);
    }, [running]);

    const TOOL_CHOICES = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'];

    // Codex §08 permission popover: two tiers backed by the session
    // permission engine ('ask' = read-only auto / writes denied, 'allowlist'
    // = listed tools auto-approved). A full-access tier needs backend
    // support and is deliberately not offered here.
    const setPermMode = async (mode: PermissionMode) => {
        if (!permissions) return;
        setPermOpen(false);
        await updatePermissions(mode, permissions.allowedTools);
    };

    // #229: open the per-file diff panel. #237: load its inline comments.
    const openDiff = async (filePath: string) => {
        setDiffView({ path: filePath, text: '', loading: true });
        setCommentLine(null);
        setCommentText('');
        try {
            const [res, commentsRes] = await Promise.all([
                api.fileDiff(sessionId, filePath),
                api.listDiffComments(sessionId),
            ]);
            setDiffView({ path: filePath, text: res.diff, loading: false });
            setDiffComments(commentsRes.comments.filter((c) => c.path === filePath));
        } catch (err) {
            setError(String(err));
            setDiffView(null);
        }
    };

    // #237: attach a comment to a diff line.
    const submitComment = async () => {
        if (!diffView || commentLine === null || !commentText.trim()) return;
        setCommentBusy(true);
        setError('');
        try {
            const { comment } = await api.addDiffComment(sessionId, {
                path: diffView.path,
                line: commentLine,
                text: commentText.trim(),
            });
            setDiffComments((prev) => [...prev, comment]);
            setCommentLine(null);
            setCommentText('');
        } catch (err) {
            setError(String(err));
        } finally {
            setCommentBusy(false);
        }
    };

    // #229: checkpoint verify — runs the repo's testCommand.
    const verifyCheckpoint = async (messageUuid: string) => {
        setCpBusy(messageUuid);
        setError('');
        try {
            await api.verifyCheckpoint(sessionId, messageUuid);
            const detail = await api.getSession(sessionId);
            setSession(detail.session);
        } catch (err) {
            setError(String(err));
        } finally {
            setCpBusy(null);
        }
    };

    // #229: checkpoint rollback — kernel --rewind-files restore.
    const rollbackCheckpoint = async () => {
        const target = rollbackTarget;
        setRollbackTarget(null);
        if (!canRollback || !target || target.hash !== location.hash) return;
        setCpBusy(target.messageUuid);
        setError('');
        try {
            await api.rollbackCheckpoint(target.sessionId, target.messageUuid);
            const detail = await api.getSession(target.sessionId);
            if (location.hash === target.hash) {
                setSession(detail.session);
                setChanges(detail.changes);
            }
        } catch (err) {
            if (location.hash === target.hash) setError(String(err));
        } finally {
            setCpBusy(null);
        }
    };

    // #229: PR flow.
    const openPrDialog = () => {
        setPrTitle(session?.title ?? '');
        setPrBody('');
        setPrOpen(true);
    };
    const submitPr = async () => {
        setPrBusy(true);
        setError('');
        try {
            await api.createPr(sessionId, { title: prTitle.trim(), body: prBody.trim() });
            const detail = await api.getSession(sessionId);
            setSession(detail.session);
            setPrOpen(false);
        } catch (err) {
            setError(String(err));
        } finally {
            setPrBusy(false);
        }
    };

    return (
        <div className="flex h-full min-h-0 flex-col gap-3">
            {canRollback && rollbackTarget && (
                <ActionConfirmation
                    key={`${rollbackTarget.sessionId}:${rollbackTarget.messageUuid}`}
                    title={t(
                        `回滚到检查点：${rollbackTarget.label}？`,
                        `Roll back to checkpoint: ${rollbackTarget.label}?`
                    )}
                    description={t(
                        '当前工作树将恢复到该检查点，之后的文件改动可能丢失。',
                        'The worktree will return to this checkpoint. Later file changes may be lost.'
                    )}
                    cancelLabel={t('取消', 'Cancel')}
                    confirmLabel={t('回滚', 'Roll back')}
                    onCancel={() => setRollbackTarget(null)}
                    onConfirm={() => void rollbackCheckpoint()}
                />
            )}
            <div className="flex shrink-0 items-center gap-3">
                <button
                    type="button"
                    onClick={() => navigate('/sessions')}
                    className="rounded-lg p-1.5 text-text-secondary transition-colors hover:bg-bg-muted hover:text-text-primary"
                >
                    <ArrowLeft size={18} />
                </button>
                <h1 className="min-w-0 flex-1 truncate text-[15px] font-semibold tracking-tight">
                    {session?.title ?? sessionId}
                </h1>
                {running ? (
                    <span className="flex items-center gap-1.5 rounded-full bg-running/10 px-3 py-1 text-xs font-medium text-running">
                        <Loader2 size={13} className="animate-spin" />
                        {t('执行中', 'Running')}
                    </span>
                ) : (
                    <span className="rounded-full border border-border bg-bg-elevated px-3 py-1 text-xs text-text-muted">
                        {t('空闲', 'Idle')}
                    </span>
                )}
                {/* Spec §11/§12: right-pane toggles — summary + workspace tabs */}
                <div className="flex items-center gap-1">
                    <button
                        type="button"
                        aria-label={t('摘要侧栏', 'Summary sidebar')}
                        aria-pressed={rightPane.summaryVisible}
                        title={t('摘要侧栏', 'Summary sidebar')}
                        onClick={toggleSummary}
                        className={`rounded-lg p-1.5 transition-colors hover:bg-bg-muted ${
                            rightPane.summaryVisible ? 'text-text-primary' : 'text-text-muted'
                        }`}
                    >
                        <PanelRightOpen size={16} />
                    </button>
                    <button
                        type="button"
                        aria-label={t('工作标签页', 'Workspace tabs')}
                        aria-pressed={rightPane.tabsVisible}
                        title={t('工作标签页', 'Workspace tabs')}
                        onClick={toggleTabs}
                        className={`rounded-lg p-1.5 transition-colors hover:bg-bg-muted ${
                            rightPane.tabsVisible ? 'text-text-primary' : 'text-text-muted'
                        }`}
                    >
                        <PanelRightClose size={16} />
                    </button>
                </div>
            </div>

            {error && (
                <div className="rounded-lg border border-error/30 bg-error/10 px-4 py-3 text-sm text-error">
                    {error}
                </div>
            )}

            {/* Spec §21 three layouts: closed → full chat; summary 539px;
                tabs 642px. Below lg the pane is hidden (chat-first). */}
            <div
                className={`grid gap-4 ${
                    showTabs
                        ? 'lg:grid-cols-[minmax(0,1fr)_642px]'
                        : showSummary
                          ? 'lg:grid-cols-[minmax(0,1fr)_539px]'
                          : 'grid-cols-1'
                }`}
            >
                {/* Conversation column: feed scrolls centered at thread width,
                    composer floats as a bottom dock (Codex full-layout shots +
                    layout.css .thread/.dock geometry). */}
                <div className="relative flex min-h-0 flex-col max-lg:space-y-3 lg:flex-1">
                    {/* User-message tick rail (spec §10) */}
                    {userSeqs.length > 1 && (
                        <div className="pointer-events-none absolute inset-y-0 -left-1 z-10 flex flex-col items-center justify-center gap-2">
                            {userSeqs.map((seq) => (
                                <button
                                    key={seq}
                                    type="button"
                                    aria-label={t(`跳转到用户消息 ${seq}`, `Go to message ${seq}`)}
                                    onClick={() =>
                                        document
                                            .getElementById(`user-msg-${seq}`)
                                            ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                                    }
                                    className="pointer-events-auto flex h-2.5 w-5 items-center justify-center"
                                >
                                    <span
                                        className={`h-[2px] w-1.5 rounded-full transition-colors ${
                                            activeTick === `user-msg-${seq}`
                                                ? 'bg-text-primary'
                                                : 'bg-text-muted/50 hover:bg-text-muted'
                                        }`}
                                    />
                                </button>
                            ))}
                        </div>
                    )}
                    <div
                        ref={feedRef}
                        onScroll={() => {
                            const el = feedRef.current;
                            if (!el) return;
                            pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
                        }}
                        className="min-h-0 flex-1 overflow-y-auto"
                    >
                        <div className="mx-auto w-full max-w-[736px] space-y-3">
                            {/* #231: design handoff context card */}
                            {session?.designContext && (
                                <div className="rounded-[10px] border border-brand/25 bg-brand/10 p-4">
                                    <div className="flex items-center gap-2">
                                        <Palette size={15} className="text-brand" />
                                        <span className="text-sm font-medium">
                                            {t('设计交付', 'Design handoff')}: {session.designContext.component}
                                        </span>
                                        <span
                                            className={`ml-auto rounded-lg px-2 py-0.5 text-xs ${
                                                session.designPending
                                                    ? 'bg-brand/15 text-brand'
                                                    : 'bg-bg-muted text-text-muted'
                                            }`}
                                        >
                                            {session.designPending
                                                ? t('将随首条指令发送', 'Attached to first run')
                                                : t('已注入首轮上下文', 'Delivered in first run')}
                                        </span>
                                    </div>
                                    <div className="mt-2 space-y-1">
                                        {session.designContext.files.map((file) => (
                                            <details key={file.path} className="rounded-lg bg-bg-elevated/80 px-3 py-2">
                                                <summary className="cursor-pointer truncate font-mono text-xs text-text-secondary">
                                                    {file.name}
                                                    <span className="ml-2 text-text-muted">{file.language}</span>
                                                </summary>
                                                <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-text-secondary">
                                                    {file.content}
                                                </pre>
                                            </details>
                                        ))}
                                    </div>
                                </div>
                            )}
                            {steps.length === 0 && (
                                <div className="flex flex-col items-center justify-center gap-4 py-28 text-center">
                                    <Terminal size={40} strokeWidth={1.5} className="text-text-muted/60" />
                                    <p className="max-w-[560px] text-2xl font-medium text-text-primary">
                                        {repo
                                            ? t(
                                                  `我们要在 ${repo.name} 中做些什么？`,
                                                  `What should we do in ${repo.name}?`
                                              )
                                            : t('我们要做些什么？', 'What should we do?')}
                                    </p>
                                </div>
                            )}
                            {steps.map((event) => {
                                if (event.kind === 'turn_started') {
                                    return (
                                        <div
                                            key={event.seq}
                                            id={`user-msg-${event.seq}`}
                                            className="ml-auto max-w-[85%] rounded-[18px] rounded-br-md bg-brand/15 px-4 py-2.5 text-sm leading-relaxed"
                                        >
                                            {event.text}
                                        </div>
                                    );
                                }
                                if (event.kind === 'assistant_text') {
                                    return (
                                        <div
                                            key={event.seq}
                                            className="whitespace-pre-wrap rounded-[18px] rounded-bl-md border border-border bg-bg-elevated px-4 py-3 text-sm leading-relaxed"
                                        >
                                            {event.text}
                                        </div>
                                    );
                                }
                                if (event.kind === 'tool_use' || event.kind === 'tool_result') {
                                    // Rendered as a collapsed Codex-style activity row at the
                                    // first event of each contiguous tool run.
                                    const group = toolGroups.find((g) => g.firstSeq === event.seq);
                                    if (!group) return null;
                                    const isLast = group === toolGroups[toolGroups.length - 1];
                                    const expanded = openGroups.has(group.firstSeq) || (running && isLast);
                                    return (
                                        <div
                                            key={group.firstSeq}
                                            className="overflow-hidden rounded-xl border border-border bg-bg-elevated"
                                        >
                                            <button
                                                type="button"
                                                onClick={() => toggleGroup(group.firstSeq)}
                                                className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-text-secondary transition-colors hover:bg-bg-muted/60"
                                            >
                                                {group.errors > 0 ? (
                                                    <XCircle size={13} className="shrink-0 text-error" />
                                                ) : running && isLast ? (
                                                    <Loader2 size={13} className="shrink-0 animate-spin text-brand" />
                                                ) : (
                                                    <CheckCircle2 size={13} className="shrink-0 text-success" />
                                                )}
                                                <span className="font-medium">
                                                    {t(
                                                        `已运行 ${group.commands} 条命令`,
                                                        `Ran ${group.commands} command${group.commands === 1 ? '' : 's'}`
                                                    )}
                                                </span>
                                                {group.errors > 0 && (
                                                    <span className="text-error">
                                                        {t(`${group.errors} 个失败`, `${group.errors} failed`)}
                                                    </span>
                                                )}
                                                <ChevronDown
                                                    size={13}
                                                    className={`ml-auto shrink-0 text-text-muted transition-transform ${expanded ? '' : '-rotate-90'}`}
                                                />
                                            </button>
                                            {expanded && (
                                                <div className="space-y-1 border-t border-border/60 px-3 py-2">
                                                    {group.items.map((item) => {
                                                        if (item.kind === 'tool_use') {
                                                            return (
                                                                <div
                                                                    key={item.seq}
                                                                    className="flex items-center gap-2 rounded-lg px-1 py-1 text-xs text-text-secondary"
                                                                >
                                                                    <Terminal
                                                                        size={12}
                                                                        className="shrink-0 text-brand"
                                                                    />
                                                                    <span className="font-medium">{item.toolName}</span>
                                                                    {item.input && (
                                                                        <span className="truncate opacity-80">
                                                                            {item.input}
                                                                        </span>
                                                                    )}
                                                                </div>
                                                            );
                                                        }
                                                        if (item.kind !== 'tool_result') return null;
                                                        return (
                                                            <div
                                                                key={item.seq}
                                                                className={`flex items-start gap-2 rounded-lg px-1 py-1 text-xs ${
                                                                    item.isError ? 'text-error' : 'text-text-secondary'
                                                                }`}
                                                            >
                                                                {item.isError ? (
                                                                    <XCircle size={12} className="mt-0.5 shrink-0" />
                                                                ) : (
                                                                    <CheckCircle2
                                                                        size={12}
                                                                        className="mt-0.5 shrink-0 text-success"
                                                                    />
                                                                )}
                                                                <span className="max-h-24 overflow-y-auto whitespace-pre-wrap break-all">
                                                                    {item.content}
                                                                </span>
                                                            </div>
                                                        );
                                                    })}
                                                </div>
                                            )}
                                        </div>
                                    );
                                }
                                if (event.kind === 'turn_completed') {
                                    return (
                                        <div key={event.seq} className="flex items-center gap-2 text-xs text-success">
                                            <CheckCircle2 size={13} />
                                            {t(
                                                `完成 · ${event.num_turns} 轮 · ${(event.duration_ms / 1000).toFixed(1)}s`,
                                                `Done · ${event.num_turns} turns · ${(event.duration_ms / 1000).toFixed(1)}s`
                                            )}
                                        </div>
                                    );
                                }
                                if (event.kind === 'turn_error') {
                                    return (
                                        <div key={event.seq} className="flex items-center gap-2 text-xs text-error">
                                            <XCircle size={13} />
                                            {event.text}
                                        </div>
                                    );
                                }
                                if (event.kind === 'run_stats') {
                                    return (
                                        <div
                                            key={event.seq}
                                            className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-text-muted"
                                        >
                                            <Gauge size={13} />
                                            <span className="tabular-nums">
                                                {t(
                                                    `${event.turns} 轮 · 输入 ${fmtTokens(event.inputTokens)} · 输出 ${fmtTokens(event.outputTokens)} · ${event.costUsd > 0 ? `$${event.costUsd.toFixed(4)}` : '—'} · skill ${event.skillCalls} 次 · ${(event.durationMs / 1000).toFixed(0)}s`,
                                                    `${event.turns} turns · in ${fmtTokens(event.inputTokens)} · out ${fmtTokens(event.outputTokens)} · ${event.costUsd > 0 ? `$${event.costUsd.toFixed(4)}` : '—'} · ${event.skillCalls} skill calls · ${(event.durationMs / 1000).toFixed(0)}s`
                                                )}
                                            </span>
                                        </div>
                                    );
                                }
                                return null;
                            })}
                            <div ref={bottomRef} />
                        </div>
                    </div>

                    {/* Bottom dock (Codex full layout): processing pill centered
                        above the floating composer, both at thread width. */}
                    <div className="shrink-0 px-2 pb-4">
                        {/* Codex-aligned processing pill (spec §06/§10): centered
                        above the composer, ∞ + 处理中 + mm:ss in tabular
                        numerals, 7px gap to the composer surface. */}
                        {running && runStartedAt !== null && (
                            <div className="mb-2 flex items-center justify-center">
                                <div className="flex h-[34px] items-center gap-2 rounded-[17px] border border-border bg-bg-elevated px-3 text-[13px] text-text-secondary">
                                    <span className="text-brand">∞</span>
                                    <span className="font-medium">{t('处理中', 'Working')}</span>
                                    <span className="tabular-nums text-text-muted">
                                        {Math.max(0, Math.floor((Date.now() - runStartedAt) / 1000)) >= 3600
                                            ? `${Math.floor((Date.now() - runStartedAt) / 3600000)}:${String(
                                                  Math.floor((((Date.now() - runStartedAt) / 1000) % 3600) / 60)
                                              ).padStart(
                                                  2,
                                                  '0'
                                              )}:${String(Math.floor(((Date.now() - runStartedAt) / 1000) % 60)).padStart(2, '0')}`
                                            : `${Math.floor((Date.now() - runStartedAt) / 60000)}:${String(
                                                  Math.floor(((Date.now() - runStartedAt) / 1000) % 60)
                                              ).padStart(2, '0')}`}
                                    </span>
                                </div>
                            </div>
                        )}

                        {/* Follow-up composer (mid-run instruction = next turn input).
                        FCS-1 five-zone anatomy: context chips / auto-grow input /
                        tool row (📎→＠ left, ⚙+⬆ right) / persistent hint row. */}
                        <div className="mx-auto w-full max-w-[738px]">
                            <Composer
                                value={input}
                                onChange={setInput}
                                onSend={() => void send()}
                                onStop={() => void stop()}
                                running={running}
                                onOpenPalette={() => setPaletteOpen(true)}
                                rightExtra={
                                    <span className="flex h-8 items-center px-1.5 text-xs text-text-muted">
                                        {modelPick.trim() || modelDefault || ''}
                                    </span>
                                }
                                placeholder={t(
                                    '输入消息，@ 引用，/ 命令',
                                    'Type a message, @ to reference, / for commands'
                                )}
                                chips={
                                    repo ? (
                                        <div className="flex items-center gap-2 px-4 pt-3">
                                            <span className="flex items-center gap-1.5 rounded-lg bg-bg-muted px-2 py-0.5 text-xs text-text-secondary">
                                                <Folder size={12} />
                                                {repo.name}
                                            </span>
                                            <span className="flex items-center gap-1.5 rounded-lg bg-bg-muted px-2 py-0.5 text-xs text-text-secondary">
                                                <GitBranch size={12} />
                                                {session?.branch ?? ''}
                                            </span>
                                        </div>
                                    ) : undefined
                                }
                                leftExtra={
                                    permissions && (
                                        <div className="relative">
                                            <button
                                                type="button"
                                                onClick={() => setPermOpen((v) => !v)}
                                                title={t('权限', 'Permissions')}
                                                aria-label={t('权限', 'Permissions')}
                                                className={`flex h-8 items-center gap-1.5 rounded-xl px-2 text-xs transition-colors hover:bg-bg-muted ${
                                                    permOpen ? 'text-brand' : 'text-text-muted hover:text-text-primary'
                                                }`}
                                            >
                                                <ShieldCheck size={15} />
                                                <span className="hidden md:inline">
                                                    {permissions.mode === 'allowlist'
                                                        ? t('帮我批准', 'Auto-approve')
                                                        : t('请求批准', 'Ask first')}
                                                </span>
                                            </button>
                                            {permOpen && (
                                                <div className="absolute bottom-10 left-0 z-30 w-64 rounded-2xl border border-border bg-bg-elevated p-2 shadow-md shadow-zinc-900/10">
                                                    <div className="px-2 py-1.5 text-xs font-medium text-text-secondary">
                                                        {t('应如何批准操作？', 'How should actions be approved?')}
                                                    </div>
                                                    {(
                                                        [
                                                            {
                                                                mode: 'ask' as PermissionMode,
                                                                label: t('请求批准', 'Ask first'),
                                                                desc: t(
                                                                    '只读工具自动执行，其余逐项询问',
                                                                    'Read-only tools run automatically; the rest are denied'
                                                                ),
                                                            },
                                                            {
                                                                mode: 'allowlist' as PermissionMode,
                                                                label: t('帮我批准', 'Auto-approve'),
                                                                desc: t(
                                                                    '允许列表内的工具自动执行',
                                                                    'Tools on the allowlist run automatically'
                                                                ),
                                                            },
                                                        ] satisfies Array<{
                                                            mode: PermissionMode;
                                                            label: string;
                                                            desc: string;
                                                        }>
                                                    ).map((opt) => (
                                                        <button
                                                            key={opt.mode}
                                                            type="button"
                                                            onClick={() => void setPermMode(opt.mode)}
                                                            className="flex w-full items-start gap-2 rounded-xl px-2 py-1.5 text-left transition-colors hover:bg-bg-muted"
                                                        >
                                                            <span className="min-w-0 flex-1">
                                                                <span className="block text-xs font-medium text-text-primary">
                                                                    {opt.label}
                                                                </span>
                                                                <span className="block text-[11px] text-text-muted">
                                                                    {opt.desc}
                                                                </span>
                                                            </span>
                                                            {permissions.mode === opt.mode && (
                                                                <CheckCircle2
                                                                    size={14}
                                                                    className="mt-0.5 shrink-0 text-success"
                                                                />
                                                            )}
                                                        </button>
                                                    ))}
                                                    <div className="px-2 py-1 text-[11px] text-text-muted">
                                                        {t(
                                                            '工具列表在右侧“权限”面板调整',
                                                            'Adjust tools in the Permissions rail'
                                                        )}
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    )
                                }
                                params={
                                    <div className="space-y-3">
                                        <div>
                                            <div className="text-xs font-medium text-text-secondary">
                                                {t('模型', 'Model')}
                                            </div>
                                            {modelCandidates.length > 0 ? (
                                                <select
                                                    value={modelPick}
                                                    onChange={(e) => setModelPick(e.target.value)}
                                                    aria-label={t('模型', 'Model')}
                                                    className="mt-1 w-full rounded-lg border border-border bg-bg px-3 py-1.5 text-sm outline-none focus:border-brand"
                                                >
                                                    <option value="">
                                                        {modelDefault
                                                            ? t('默认：', 'Default: ') + modelDefault
                                                            : t('默认（策略链）', 'default (policy chain)')}
                                                    </option>
                                                    {modelCandidates.map((id) => (
                                                        <option key={id} value={id}>
                                                            {id}
                                                        </option>
                                                    ))}
                                                </select>
                                            ) : (
                                                <input
                                                    value={modelPick}
                                                    onChange={(e) => setModelPick(e.target.value)}
                                                    placeholder={
                                                        modelDefault ?? t('默认（策略链）', 'default (policy chain)')
                                                    }
                                                    className="mt-1 w-full rounded-lg border border-border bg-bg px-3 py-1.5 text-sm outline-none focus:border-brand"
                                                />
                                            )}
                                        </div>
                                        <div>
                                            <div className="text-xs font-medium text-text-secondary">
                                                {t('环境模板', 'Environment template')}
                                            </div>
                                            <div className="mt-1 rounded-lgbg-bg-muted px-3 py-2 text-xs text-text-secondary">
                                                <div>{repo?.environment || t('未配置', 'not configured')}</div>
                                                {repo?.setupCommand && (
                                                    <div className="mt-1 font-mono text-[11px] text-text-muted">
                                                        {repo.setupCommand}
                                                    </div>
                                                )}
                                            </div>
                                            {repo?.setupCommand && (
                                                <button
                                                    type="button"
                                                    disabled={setupBusy}
                                                    onClick={() => {
                                                        setSetupBusy(true);
                                                        api.runSetup(repo.id)
                                                            .catch(() => {})
                                                            .finally(() => setSetupBusy(false));
                                                    }}
                                                    className="mt-2 rounded-lg border border-border px-3 py-1 text-xs transition-colors hover:bg-bg-muted disabled:opacity-40"
                                                >
                                                    {setupBusy
                                                        ? t('运行中…', 'Running…')
                                                        : t('运行 setup', 'Run setup')}
                                                </button>
                                            )}
                                        </div>
                                    </div>
                                }
                            />
                        </div>
                    </div>
                    {paletteOpen && (
                        <CommandPalette
                            commands={commands}
                            onClose={() => setPaletteOpen(false)}
                            onSelect={(cmd) => {
                                setInput(cmd.prompt);
                                setPaletteOpen(false);
                            }}
                        />
                    )}
                </div>

                {/* Spec §11 summary sidebar — wraps the legacy panels as
                    children; the file list itself moved into SummaryPane. */}
                {showSummary && (
                    <aside className="min-h-0 lg:h-full">
                        <div className="h-full overflow-hidden rounded-[10px] border border-border bg-bg-elevated">
                            <SummaryPane
                                prUrl={session?.prUrl}
                                changes={shownChanges}
                                onOpenFile={(path) => void openFileTab(path)}
                                onHide={toggleSummary}
                            >
                                {/* #229: PR flow entry */}
                                <div className="rounded-[10px] border border-border bg-bg p-3">
                                    {session?.prUrl ? (
                                        <a
                                            href={session.prUrl}
                                            target="_blank"
                                            rel="noreferrer"
                                            className="mt-3 flex items-center justify-center gap-1.5 rounded-lg bg-success/10 px-3 py-1.5 text-xs font-medium text-success transition-colors hover:bg-success/20"
                                        >
                                            <GitPullRequest size={13} />
                                            {t('查看 PR', 'View PR')}
                                        </a>
                                    ) : (
                                        <button
                                            type="button"
                                            onClick={openPrDialog}
                                            disabled={running || shownChanges.length === 0}
                                            className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-lg bg-brand/10 px-3 py-1.5 text-xs font-medium text-brand transition-colors hover:bg-brand/20 disabled:opacity-40"
                                        >
                                            <GitPullRequest size={13} />
                                            {t('创建 PR', 'Create PR')}
                                        </button>
                                    )}
                                </div>

                                {/* #229: checkpoints (prompt snapshots) with verify/rollback */}
                                <div className="rounded-[10px] border border-border bg-bg-elevated p-4">
                                    <h2 className="flex items-center gap-2 text-sm font-medium">
                                        <History size={15} className="text-brand" />
                                        {t('检查点', 'Checkpoints')}
                                        <span className="rounded-lg bg-bg-muted px-2 py-0.5 text-xs text-text-muted">
                                            {session?.checkpoints?.length ?? 0}
                                        </span>
                                        <button
                                            type="button"
                                            onClick={() => void exportTranscript()}
                                            disabled={exporting || !session?.kernelSessionId}
                                            title={t('导出会话记录 (Markdown)', 'Export session transcript (Markdown)')}
                                            className="ml-auto rounded-lg p-1 opacity-60 transition-opacity hover:opacity-100 disabled:opacity-30"
                                        >
                                            <FileDown size={15} />
                                        </button>
                                    </h2>
                                    <div className="mt-3 space-y-2">
                                        {(session?.checkpoints ?? []).length === 0 && (
                                            <div className="text-xs text-text-muted">
                                                {t(
                                                    '每次发送指令时自动创建检查点。',
                                                    'A checkpoint is created at every prompt.'
                                                )}
                                            </div>
                                        )}
                                        {[...(session?.checkpoints ?? [])].reverse().map((cp) => (
                                            <div key={cp.messageUuid} className="rounded-lg bg-bg-muted px-2.5 py-2">
                                                <div className="flex items-center gap-1.5">
                                                    {cp.verified && (
                                                        <span
                                                            className={`shrink-0 ${cp.verified.ok ? 'text-success' : 'text-error'}`}
                                                            title={cp.verified.output}
                                                        >
                                                            {cp.verified.ok ? (
                                                                <CheckCircle2 size={12} />
                                                            ) : (
                                                                <XCircle size={12} />
                                                            )}
                                                        </span>
                                                    )}
                                                    <span
                                                        className="min-w-0 flex-1 truncate text-xs text-text-secondary"
                                                        title={cp.label}
                                                    >
                                                        {cp.label}
                                                    </span>
                                                </div>
                                                <div className="mt-1.5 flex gap-1.5">
                                                    <button
                                                        type="button"
                                                        onClick={() => void verifyCheckpoint(cp.messageUuid)}
                                                        disabled={cpBusy !== null || running}
                                                        className="rounded-lg bg-bg px-2 py-1 text-[11px] text-text-secondary transition-colors hover:text-text-primary disabled:opacity-40"
                                                    >
                                                        {cpBusy === cp.messageUuid
                                                            ? t('验证中…', 'Verifying…')
                                                            : t('验证', 'Verify')}
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={() =>
                                                            setRollbackTarget({
                                                                sessionId,
                                                                messageUuid: cp.messageUuid,
                                                                label: cp.label,
                                                                hash: location.hash,
                                                            })
                                                        }
                                                        disabled={cpBusy !== null || running}
                                                        className="flex items-center gap-1 rounded-lg bg-bg px-2 py-1 text-[11px] text-text-secondary transition-colors hover:text-error disabled:opacity-40"
                                                    >
                                                        <RotateCcw size={11} />
                                                        {t('回滚', 'Rollback')}
                                                    </button>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                </div>

                                <div className="rounded-[10px] border border-border bg-bg-elevated p-4">
                                    <h2 className="flex items-center gap-2 text-sm font-medium">
                                        <ShieldCheck size={15} className="text-brand" />
                                        {t('权限', 'Permissions')}
                                    </h2>
                                    <div className="mt-3 flex gap-2">
                                        <button
                                            type="button"
                                            onClick={() =>
                                                void updatePermissions(
                                                    'allowlist',
                                                    permissions?.allowedTools ?? ['Read', 'Glob', 'Grep']
                                                )
                                            }
                                            className={`flex-1 rounded-lgpx-3 py-1.5 text-xs transition-colors ${
                                                permissions?.mode === 'allowlist'
                                                    ? 'bg-brand/15 text-brand'
                                                    : 'bg-bg-muted text-text-secondary'
                                            }`}
                                        >
                                            {t('允许列表', 'Allowlist')}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() =>
                                                void updatePermissions('ask', permissions?.allowedTools ?? [])
                                            }
                                            className={`flex-1 rounded-lgpx-3 py-1.5 text-xs transition-colors ${
                                                permissions?.mode === 'ask'
                                                    ? 'bg-brand/15 text-brand'
                                                    : 'bg-bg-muted text-text-secondary'
                                            }`}
                                        >
                                            {t('每次确认', 'Ask every time')}
                                        </button>
                                    </div>
                                    {/* #237: permission-tier hint — what the current tier lets the kernel do. */}
                                    <p className="mt-2 text-xs leading-relaxed text-text-muted">
                                        {permissions?.mode === 'ask'
                                            ? t(
                                                  '当前层级：每次确认 — 只读工具直接放行，写操作被拒绝并在会话中提示。',
                                                  'Current tier: ask — read-only tools run, writes are denied and surfaced in-session.'
                                              )
                                            : permissions?.allowedTools.every((x) =>
                                                    ['Read', 'Glob', 'Grep'].includes(x)
                                                )
                                              ? t(
                                                    '当前层级：只读 — 会话无法修改文件；勾选 Edit / Write / Bash 授予写入。',
                                                    'Current tier: read-only — the session cannot modify files; check Edit / Write / Bash to grant writes.'
                                                )
                                              : t(
                                                    '当前层级：允许列表 — 勾选的工具可执行，其余一律拒绝。',
                                                    'Current tier: allowlist — checked tools run, everything else is denied.'
                                                )}
                                    </p>
                                    <div className="mt-3 space-y-1">
                                        {TOOL_CHOICES.map((tool) => {
                                            const active = permissions?.allowedTools.includes(tool) ?? false;
                                            return (
                                                <button
                                                    key={tool}
                                                    type="button"
                                                    onClick={() => void toggleTool(tool)}
                                                    className={`flex w-full items-center gap-2 rounded-lgpx-2.5 py-1.5 text-xs transition-colors ${
                                                        active
                                                            ? 'bg-success/10 text-success'
                                                            : 'text-text-muted hover:bg-bg-muted'
                                                    }`}
                                                >
                                                    <span
                                                        className={`h-1.5 w-1.5 rounded-full ${active ? 'bg-success' : 'bg-border'}`}
                                                    />
                                                    {tool}
                                                </button>
                                            );
                                        })}
                                    </div>
                                    <p className="mt-2 text-[11px] leading-relaxed text-text-muted">
                                        {t(
                                            '“每次确认”模式下仅允许只读工具；写操作会被内核拒绝并在会话中提示。',
                                            '"Ask every time" allows read-only tools only; writes are denied by the kernel and surfaced in the session.'
                                        )}
                                    </p>
                                </div>
                            </SummaryPane>
                        </div>
                    </aside>
                )}
                {/* Spec §12 workspace tabs pane */}
                {showTabs && (
                    <aside className="min-h-0 lg:h-full">
                        <div className="h-full overflow-hidden rounded-[10px] border border-border bg-bg-elevated">
                            <TabsPane
                                tabs={tabs}
                                activeTabId={activeTabId}
                                changedFiles={shownChanges.map((f) => f.path)}
                                onActivate={setActiveTabId}
                                onClose={closeTab}
                                onNewBlank={newBlankTab}
                                onHide={toggleTabs}
                                onOpenFile={(path) => void openFileTab(path)}
                                onOpenComments={(path) => void openDiff(path)}
                            />
                        </div>
                    </aside>
                )}
            </div>

            {/* #229: diff viewer overlay */}
            {diffView && (
                <div
                    role="dialog"
                    aria-modal="true"
                    className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
                    onClick={() => setDiffView(null)}
                    onKeyDown={(e) => {
                        if (e.key === 'Escape') setDiffView(null);
                    }}
                >
                    <div
                        role="dialog"
                        aria-modal="true"
                        className="flex max-h-[85vh] w-full max-w-3xl flex-col rounded-[12px] border border-border bg-bg-elevated shadow-overlay"
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => e.stopPropagation()}
                    >
                        <div className="flex items-center gap-2 border-b border-border px-4 py-3">
                            <FileDiff size={15} className="text-brand" />
                            <span className="min-w-0 flex-1 truncate font-mono text-sm">{diffView.path}</span>
                            <button
                                type="button"
                                onClick={() => setDiffView(null)}
                                className="rounded-lgp-1 text-text-muted transition-colors hover:bg-bg-muted hover:text-text-primary"
                            >
                                <X size={16} />
                            </button>
                        </div>
                        <div className="min-h-0 flex-1 overflow-auto p-4">
                            {diffView.loading ? (
                                <div className="flex items-center gap-2 text-sm text-text-muted">
                                    <Loader2 size={14} className="animate-spin" />
                                    {t('加载 diff…', 'Loading diff…')}
                                </div>
                            ) : diffView.text ? (
                                <pre className="whitespace-pre-wrap break-all font-mono text-xs leading-relaxed">
                                    {diffView.text.split('\n').map((line, i) => {
                                        const lineNo = i + 1;
                                        const lineComments = diffComments.filter((c) => c.line === lineNo);
                                        const clickable =
                                            !diffView.loading &&
                                            (line.startsWith('+') || line.startsWith('-')) &&
                                            !line.startsWith('+++') &&
                                            !line.startsWith('---');
                                        return (
                                            <span key={i} className="block">
                                                {clickable ? (
                                                    <button
                                                        type="button"
                                                        tabIndex={0}
                                                        onClick={() => setCommentLine(lineNo)}
                                                        onKeyDown={(e) => {
                                                            if (e.key === 'Enter') setCommentLine(lineNo);
                                                        }}
                                                        className={`block w-full text-left font-mono rounded cursor-pointer hover:outline hover:outline-brand/40 ${
                                                            line.startsWith('+') && !line.startsWith('+++')
                                                                ? 'bg-success/10 text-success'
                                                                : line.startsWith('-') && !line.startsWith('---')
                                                                  ? 'bg-error/10 text-error'
                                                                  : line.startsWith('@@')
                                                                    ? 'text-brand'
                                                                    : 'text-text-secondary'
                                                        } ${commentLine === lineNo ? 'outline outline-brand' : ''}`}
                                                    >
                                                        {line || ' '}
                                                    </button>
                                                ) : (
                                                    <span
                                                        className={`block font-mono rounded ${
                                                            line.startsWith('+') && !line.startsWith('+++')
                                                                ? 'bg-success/10 text-success'
                                                                : line.startsWith('-') && !line.startsWith('---')
                                                                  ? 'bg-error/10 text-error'
                                                                  : line.startsWith('@@')
                                                                    ? 'text-brand'
                                                                    : 'text-text-secondary'
                                                        }`}
                                                    >
                                                        {line || ' '}
                                                    </span>
                                                )}
                                                {lineComments.map((c) => (
                                                    <span
                                                        key={c.id}
                                                        className="my-0.5 block rounded-lg border border-brand/30 bg-brand/5 px-2 py-1 font-sans text-xs text-text-secondary"
                                                    >
                                                        {c.text}
                                                    </span>
                                                ))}
                                            </span>
                                        );
                                    })}
                                </pre>
                            ) : (
                                <div className="text-sm text-text-muted">{t('无 diff 内容', 'No diff content')}</div>
                            )}
                        </div>
                        {/* #237: inline comment composer — click a +/- diff line to anchor. */}
                        <div className="border-t border-border px-4 py-3">
                            {commentLine === null ? (
                                <div className="text-xs text-text-muted">
                                    {t(
                                        '点击 diff 中的 +/- 行可添加行内评论',
                                        'Click a +/- diff line to anchor an inline comment'
                                    )}
                                </div>
                            ) : (
                                <div className="flex items-center gap-2">
                                    <span className="shrink-0 rounded-lg bg-bg-muted px-2 py-1 font-mono text-xs text-text-muted">
                                        L{commentLine}
                                    </span>
                                    <input
                                        value={commentText}
                                        onChange={(e) => setCommentText(e.target.value)}
                                        onKeyDown={(e) => {
                                            if (e.key === 'Enter') void submitComment();
                                        }}
                                        placeholder={t('评论内容…', 'Comment…')}
                                        className="min-w-0 flex-1 rounded-lg border border-border bg-bg px-3 py-1.5 text-sm outline-none focus:border-brand"
                                        autoFocus
                                    />
                                    <button
                                        type="button"
                                        onClick={() => void submitComment()}
                                        disabled={commentBusy || !commentText.trim()}
                                        className="flex shrink-0 items-center gap-1 rounded-lgbg-brand px-3 py-1.5 text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                                    >
                                        {commentBusy ? <Loader2 size={13} className="animate-spin" /> : null}
                                        {t('添加', 'Add')}
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => setCommentLine(null)}
                                        className="rounded-lgp-1 text-text-muted transition-colors hover:bg-bg-muted hover:text-text-primary"
                                    >
                                        <X size={14} />
                                    </button>
                                </div>
                            )}
                        </div>
                    </div>
                </div>
            )}

            {/* #229: PR dialog */}
            {prOpen && (
                <div
                    role="dialog"
                    aria-modal="true"
                    className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
                    onClick={() => !prBusy && setPrOpen(false)}
                    onKeyDown={(e) => {
                        if (e.key === 'Escape' && !prBusy) setPrOpen(false);
                    }}
                >
                    <div
                        role="dialog"
                        aria-modal="true"
                        className="w-full max-w-lg rounded-[12px] border border-border bg-bg-elevated p-5 shadow-overlay"
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => e.stopPropagation()}
                    >
                        <h2 className="flex items-center gap-2 text-base font-semibold">
                            <GitPullRequest size={17} className="text-brand" />
                            {t('创建 Pull Request', 'Create Pull Request')}
                        </h2>
                        <p className="mt-1 text-xs text-text-muted">
                            {t(
                                '将当前工作区改动提交到新分支并创建 PR。',
                                'Commit current worktree changes to a new branch and open a PR.'
                            )}
                        </p>
                        <input
                            value={prTitle}
                            onChange={(e) => setPrTitle(e.target.value)}
                            placeholder={t('PR 标题', 'PR title')}
                            className="mt-4 w-full rounded-lg border border-border bg-bg px-3 py-2 text-sm outline-none focus:border-brand"
                        />
                        <textarea
                            value={prBody}
                            onChange={(e) => setPrBody(e.target.value)}
                            placeholder={t('PR 描述（可选）', 'PR description (optional)')}
                            rows={4}
                            className="mt-2 w-full resize-none rounded-lg border border-border bg-bg px-3 py-2 text-sm outline-none focus:border-brand"
                        />
                        <div className="mt-4 flex justify-end gap-2">
                            <button
                                type="button"
                                onClick={() => setPrOpen(false)}
                                disabled={prBusy}
                                className="rounded-lgbg-bg-muted px-4 py-1.5 text-sm text-text-secondary transition-colors hover:text-text-primary disabled:opacity-40"
                            >
                                {t('取消', 'Cancel')}
                            </button>
                            <button
                                type="button"
                                onClick={() => void submitPr()}
                                disabled={prBusy || !prTitle.trim()}
                                className="flex items-center gap-1.5 rounded-lgbg-brand px-4 py-1.5 text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                            >
                                {prBusy && <Loader2 size={13} className="animate-spin" />}
                                {t('创建', 'Create')}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
