import type {
    Checkpoint,
    DiffComment,
    FileChange,
    HistoryMessage,
    ModelInfo,
    PermissionMode,
    RepoRecord,
    SessionEvent,
    SessionPermissions,
    UsageSummary,
    WebSession,
    WorkflowCommand,
} from '../shared/types';

// Same-origin REST client. Behind the gateway the module is served at
// /shell/fusion-code/ and the proxy strips that prefix before hitting the
// backend — absolute '/api/...' paths would bypass it and 404 at the gateway.
// API_BASE resolves the module prefix from the current path (embedded:
// '/shell/fusion-code', standalone: ''); Vite dev proxies '/api' + '/health'.
export const API_BASE = (() => {
    if (typeof location === 'undefined') return '';
    const m = location.pathname.match(/^(\/shell\/[^/]+)\//);
    return m ? m[1] : '';
})();

export type SessionDetail = {
    session: WebSession;
    running: boolean;
    events: SessionEvent[];
    history: HistoryMessage[];
    changes: FileChange[];
};

export type Branch = { name: string; current: boolean };

// P2.3: reviewer workbench types (server/web/server/reviews.ts shapes).
export type FindingState = 'open' | 'resolved' | 'dismissed';

export type WorkbenchFinding = {
    file: string;
    line: number | null;
    severity: string;
    title: string;
    fix: string;
    state: FindingState;
};

export type ReviewRun = {
    id: string;
    preset: string;
    cwd: string;
    at: string;
    findings: WorkbenchFinding[];
};

async function get<T>(path: string): Promise<T> {
    const res = await fetch(`${API_BASE}${path}`, { headers: { accept: 'application/json' } });
    if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `${res.status} ${res.statusText}`);
    }
    return (await res.json()) as T;
}

async function post<T>(path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${API_BASE}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
    });
    if (!res.ok) {
        const payload = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error ?? `${res.status} ${res.statusText}`);
    }
    return (await res.json()) as T;
}

async function del<T>(path: string): Promise<T> {
    const res = await fetch(`${API_BASE}${path}`, { method: 'DELETE' });
    if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `${res.status} ${res.statusText}`);
    }
    return (await res.json()) as T;
}

async function patch<T>(path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${API_BASE}${path}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
    });
    if (!res.ok) {
        const payload = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error ?? `${res.status} ${res.statusText}`);
    }
    return (await res.json()) as T;
}

export const api = {
    listRepos: () => get<{ repos: RepoRecord[] }>('/api/repos'),
    connectRepo: (input: { name?: string; path?: string; gitUrl?: string; environment?: string }) =>
        post<{ repo: RepoRecord }>('/api/repos', input),
    getRepo: (id: string) => get<{ repo: RepoRecord; branches: Branch[]; current: string }>(`/api/repos/${id}`),
    repoBranches: (id: string) => get<{ branches: Branch[]; current: string }>(`/api/repos/${id}/branches`),
    repoChanges: (id: string) => get<{ files: FileChange[] }>(`/api/repos/${id}/changes`),
    removeRepo: (id: string) => del<{ ok: boolean }>(`/api/repos/${id}`),
    updateRepo: (
        id: string,
        patchInput: { name?: string; testCommand?: string; environment?: string; setupCommand?: string }
    ) => patch<{ repo: RepoRecord }>(`/api/repos/${id}`, patchInput),
    // v2 environment templates: run the repo's setup command on demand.
    runSetup: (id: string) => post<{ ok: boolean; output: string; repo: RepoRecord }>(`/api/repos/${id}/setup`),

    // Global default permissions applied to new sessions (settings page).
    getDefaultPermissions: () => get<{ permissions: SessionPermissions }>('/api/permissions/default'),
    setDefaultPermissions: (mode: PermissionMode, allowedTools: string[]) =>
        post<{ permissions: SessionPermissions }>('/api/permissions/default', { mode, allowedTools }),

    listSessions: () => get<{ sessions: WebSession[] }>('/api/sessions'),
    createSession: (input: {
        title: string;
        repoId: string;
        branch: string;
        environment?: string;
        isolateWorktree?: boolean;
        model?: string;
    }) => post<{ session: WebSession }>('/api/sessions', input),

    // #240: model capability surface — effective default + override constraints.
    modelInfo: () => get<ModelInfo>('/api/models'),
    getSession: (id: string) => get<SessionDetail>(`/api/sessions/${id}`),
    setPermissions: (id: string, mode: PermissionMode, allowedTools: string[]) =>
        post<{ permissions: SessionPermissions }>(`/api/sessions/${id}/permissions`, { mode, allowedTools }),
    startRun: (id: string, message: string, model?: string) =>
        post<{ ok: boolean }>(`/api/sessions/${id}/run`, model ? { message, model } : { message }),
    // FCS-1 (issue #228): composer stop control.
    cancelRun: (id: string) => post<{ ok: boolean }>(`/api/sessions/${id}/cancel`),

    // #229: diff viewer + checkpoint verify/rollback + PR flow.
    fileDiff: (id: string, filePath: string) =>
        get<{ path: string; diff: string }>(`/api/sessions/${id}/diff?path=${encodeURIComponent(filePath)}`),
    verifyCheckpoint: (id: string, messageUuid: string) =>
        post<{ ok: boolean; output: string; checkpoint: Checkpoint }>(
            `/api/sessions/${id}/checkpoints/${encodeURIComponent(messageUuid)}/verify`
        ),
    rollbackCheckpoint: (id: string, messageUuid: string) =>
        post<{ ok: boolean }>(`/api/sessions/${id}/checkpoints/${encodeURIComponent(messageUuid)}/rollback`),
    createPr: (id: string, input: { title: string; body?: string }) =>
        post<{ ok: boolean; url: string; branch: string }>(`/api/sessions/${id}/pr`, input),

    // Issue #241: command palette + transcript export.
    listCommands: () => get<{ commands: WorkflowCommand[] }>('/api/commands'),
    exportTranscript: async (id: string): Promise<void> => {
        const res = await fetch(`${API_BASE}/api/sessions/${id}/export`);
        if (!res.ok) throw new Error(`export failed: ${res.status}`);
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `session-${id.slice(0, 8)}.md`;
        a.click();
        URL.revokeObjectURL(url);
    },

    // #237: inline diff comments.
    listDiffComments: (id: string) => get<{ comments: DiffComment[] }>(`/api/sessions/${id}/comments`),
    addDiffComment: (id: string, input: { path: string; line: number; text: string }) =>
        post<{ comment: DiffComment }>(`/api/sessions/${id}/comments`, input),

    // #230: usage view.
    usage: () => get<UsageSummary>('/api/usage'),

    // P2.3: review workbench.
    listReviews: () => get<{ runs: ReviewRun[] }>('/api/reviews'),
    setFindingState: (id: string, index: number, state: FindingState) =>
        post<{ ok: boolean }>(`/api/reviews/${id}/findings/state`, { index, state }),
    getFindingDiff: (id: string, index: number) => get<{ diff: string }>(`/api/reviews/${id}/diff?index=${index}`),
    exportReview: (id: string, prNumber?: number) =>
        post<{ ok: boolean; url?: string }>(`/api/reviews/${id}/export`, { prNumber }),

    // P2-2 (epic #531): batch-parallel workbench.
    listBatches: () => get<{ batches: BatchSummary[] }>('/api/batches'),
    getBatch: (id: string) => get<{ batch: Batch }>(`/api/batches/${id}`),
    createBatch: (input: {
        repoId: string;
        title: string;
        tasks: Array<{ title: string; message: string }>;
        maxParallel?: number;
    }) => post<{ batch: Batch }>('/api/batches', input),
    cancelBatch: (id: string) => post<{ ok: boolean }>(`/api/batches/${id}/cancel`),
};

// P2-2 (epic #531): batch-parallel workbench types (server/web/server/batches.ts shapes).
export type BatchTaskState = 'pending' | 'running' | 'done' | 'failed' | 'cancelled';

export type BatchTask = {
    id: string;
    sessionId: string;
    title: string;
    message: string;
    state: BatchTaskState;
    error?: string;
    // Populated by GET /api/batches/:id from the session's live status.
    sessionStatus?: string;
};

export type BatchSummary = {
    id: string;
    repoId: string;
    title: string;
    createdAt: string;
    maxParallel: number;
    counts: Record<BatchTaskState, number>;
};

export type Batch = Omit<BatchSummary, 'counts'> & { tasks: BatchTask[] };

// Session WS: live event stream with automatic reconnect + backlog replay.
export function connectSessionWs(
    sessionId: string,
    onEvent: (event: SessionEvent) => void,
    onStatus?: (running: boolean) => void
): () => void {
    let ws: WebSocket | null = null;
    let closed = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let seenSeq = 0;

    const connect = () => {
        if (closed) return;
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        ws = new WebSocket(`${proto}//${location.host}${API_BASE}/ws/${sessionId}`);
        ws.onmessage = (raw) => {
            try {
                const msg = JSON.parse(String(raw.data)) as {
                    type: string;
                    event?: SessionEvent;
                    running?: boolean;
                    error?: string;
                };
                if (msg.type === 'event' && msg.event) {
                    if (msg.event.seq > seenSeq) {
                        seenSeq = msg.event.seq;
                        onEvent(msg.event);
                    }
                } else if (msg.type === 'hello') {
                    onStatus?.(msg.running === true);
                } else if (msg.type === 'pong') {
                    onStatus?.(msg.running === true);
                } else if (msg.type === 'error') {
                    console.error('[fusion-code-web] ws error:', msg.error);
                }
            } catch (err) {
                console.error('[fusion-code-web] ws parse failed:', err);
            }
        };
        ws.onclose = () => {
            if (!closed) {
                retryTimer = setTimeout(connect, 2000);
            }
        };
        ws.onerror = () => {
            console.warn('[fusion-code-web] ws error, reconnecting');
        };
    };
    connect();

    return () => {
        closed = true;
        if (retryTimer) clearTimeout(retryTimer);
        ws?.close();
    };
}

export function wsSend(sessionId: string, message: string): void {
    // Lazy: message() reaches the server through the REST run endpoint so a
    // send never races a reconnecting socket.
    void api.startRun(sessionId, message).catch((err) => {
        console.error('[fusion-code-web] send failed:', err);
    });
}
