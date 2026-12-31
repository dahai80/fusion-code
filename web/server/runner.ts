import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type {
    FileChange,
    HistoryMessage,
    RepoRecord,
    SessionEvent,
    SessionEventBody,
    WebSession,
} from '../shared/types';
import { dataDir, log, logWarn } from './config';
import { fileChanges } from './gitRepo';
import { resolveSessionModel } from './modelPolicy';
import {
    addCheckpoint,
    addTurnUsage,
    getPermissions,
    getRepo,
    getSession,
    getSessionByKernelId,
    listSessions,
    setSessionKernelId,
    upsertSession,
} from './store';

// Kernel orchestration. One run per session at a time; runs are owned by the
// SERVER (keyed by session id), so a browser disconnect does NOT kill a run —
// events buffer in a per-session ring and replay on WS reconnect.

const MAX_BUFFERED_EVENTS = 1000;

// Session events are appended to <dataDir>/events/<sessionId>.jsonl so a
// server restart can replay the conversation instead of showing an empty
// pane (the in-memory ring dies with the process).
function eventsPath(sessionId: string): string {
    return join(dataDir(), 'events', `${sessionId}.jsonl`);
}

function loadPersistedEvents(sessionId: string): { buffer: SessionEvent[]; seq: number } {
    try {
        const raw = readFileSync(eventsPath(sessionId), 'utf-8').trim();
        if (!raw) return { buffer: [], seq: 0 };
        const lines = raw.split('\n');
        const buffer = lines.slice(-MAX_BUFFERED_EVENTS).map((line) => JSON.parse(line) as SessionEvent);
        const seq = buffer.length > 0 ? (buffer[buffer.length - 1].seq ?? 0) : 0;
        return { buffer, seq };
    } catch {
        return { buffer: [], seq: 0 };
    }
}

function persistEvent(sessionId: string, event: SessionEvent): void {
    try {
        mkdirSync(join(dataDir(), 'events'), { recursive: true });
        appendFileSync(eventsPath(sessionId), `${JSON.stringify(event)}\n`);
    } catch (err) {
        logWarn(`event persist failed: session=${sessionId} — ${err}`);
    }
}

type RunUsage = { inputTokens: number; outputTokens: number; costUsd: number; turns: number; skillCalls: number };

type RunState = {
    proc: ReturnType<typeof Bun.spawn> | null;
    buffer: SessionEvent[];
    subscribers: Set<(event: SessionEvent) => void>;
    seq: number;
    startedAt: number;
    usage: RunUsage;
    // Resolves when the run's full lifecycle (kernel exit + all post-run
    // bookkeeping: stats, file changes, checkpoint sync, status update) has
    // completed. Shutdown awaits these so nothing is lost mid-write.
    done: Promise<void> | null;
};

const runs = new Map<string, RunState>();

// Session ids are unstable across the first run: a session starts as
// "pending:<uuid>" and is renamed to the kernel session id when the kernel
// reports it. Normalize every lookup through the store so buffers, runs and
// subscribers keyed before the rename stay reachable after it.
function resolveSessionId(sessionId: string): string {
    return getSession(sessionId)?.id ?? getSessionByKernelId(sessionId)?.id ?? sessionId;
}

export function runState(sessionId: string): RunState {
    const key = resolveSessionId(sessionId);
    let state = runs.get(key);
    if (!state) {
        const persisted = loadPersistedEvents(key);
        state = {
            proc: null,
            buffer: persisted.buffer,
            subscribers: new Set(),
            seq: persisted.seq,
            startedAt: 0,
            usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0, skillCalls: 0 },
            done: null,
        };
        runs.set(key, state);
    }
    return state;
}

export function isRunning(sessionId: string): boolean {
    return (runs.get(sessionId)?.proc ?? null) !== null;
}

// FCS-1 (issue #228): the composer's running-state send button becomes a
// stop control — kill the kernel proc and surface the interruption as a
// turn_error so the drain loop does not emit a second "exited without a
// result" event. No-op when nothing is running.
export function cancelRun(sessionId: string): { ok: boolean; error?: string } {
    const key = resolveSessionId(sessionId);
    const state = runs.get(key);
    if (!state?.proc) return { ok: false, error: 'no active run for this session' };
    log(`run cancelled: session=${key}`);
    emit(key, { kind: 'turn_error', text: 'run cancelled by user' });
    state.proc.kill();
    return { ok: true };
}

// Server shutdown: kill every live kernel proc and wait for each run's full
// lifecycle to finish (post-run bookkeeping included) before the caller
// exits the process. Without this a restart orphans the child (ppid 1) — it
// keeps burning tokens with its output piped into a dead server,
// unrecoverable. The wait is bounded so a wedged run cannot block shutdown.
export async function killAllRuns(reason: string): Promise<number> {
    const doneWaits: Promise<void>[] = [];
    for (const [sessionId, state] of runs) {
        if (!state.proc) continue;
        log(`run terminated on shutdown: session=${sessionId} reason=${reason}`);
        state.proc.kill();
        if (state.done) {
            doneWaits.push(state.done);
        }
    }
    if (doneWaits.length > 0) {
        const SHUTDOWN_DRAIN_TIMEOUT_MS = 5000;
        await Promise.race([
            Promise.all(doneWaits),
            new Promise<void>((resolve) =>
                setTimeout(() => {
                    logWarn(
                        `shutdown drain timed out after ${SHUTDOWN_DRAIN_TIMEOUT_MS}ms — ${doneWaits.length} run(s) may have unfinished bookkeeping`,
                    );
                    resolve();
                }, SHUTDOWN_DRAIN_TIMEOUT_MS),
            ),
        ]);
    }
    return doneWaits.length;
}

function emit(sessionId: string, event: SessionEventBody): void {
    const state = runState(sessionId);
    const full = { ...event, seq: ++state.seq } as SessionEvent;
    state.buffer.push(full);
    persistEvent(resolveSessionId(sessionId), full);
    if (state.buffer.length > MAX_BUFFERED_EVENTS) {
        state.buffer.splice(0, state.buffer.length - MAX_BUFFERED_EVENTS);
    }
    for (const sub of state.subscribers) {
        try {
            sub(full);
        } catch (err) {
            logWarn(`subscriber push failed: ${err}`);
        }
    }
}

export function subscribe(sessionId: string, fn: (event: SessionEvent) => void): () => void {
    const state = runState(sessionId);
    state.subscribers.add(fn);
    return () => state.subscribers.delete(fn);
}

export function bufferedEvents(sessionId: string): SessionEvent[] {
    return [...runState(sessionId).buffer];
}

// Command prefix for the kernel. FUSION_CODE_WEB_KERNEL_BIN may be a full
// command ("bun path/to/mock.ts") — split on spaces for argv-safe spawn.
function kernelCommand(): string[] {
    const envBin = process.env.FUSION_CODE_WEB_KERNEL_BIN;
    if (envBin) return envBin.split(/\s+/).filter(Boolean);
    const webDir = import.meta.dir;
    const candidates = [
        resolve(webDir, '../../fusion-code'),
        resolve(webDir, '../../fusion-code-dev'),
        resolve(process.cwd(), 'fusion-code'),
        resolve(process.cwd(), 'fusion-code-dev'),
    ];
    for (const c of candidates) {
        if (existsSync(c)) {
            return [c];
        }
    }
    return ['fusion-code'];
}

// Turn the kernel's stream-json tool_use/tool_result payloads into compact
// display strings.
function toolDisplay(input: Record<string, unknown> | undefined): string {
    if (!input) return '';
    const cmd = input.command ?? input.file_path ?? input.pattern ?? input.url ?? input.path;
    return typeof cmd === 'string' ? cmd : JSON.stringify(input).slice(0, 200);
}

function resultText(content: unknown): string {
    if (typeof content === 'string') return content.slice(0, 2000);
    if (Array.isArray(content)) {
        return content
            .map((block) => {
                if (typeof block === 'string') return block;
                if (block && typeof block === 'object' && 'text' in block) {
                    return String((block as { text: unknown }).text);
                }
                return '';
            })
            .filter(Boolean)
            .join('\n')
            .slice(0, 2000);
    }
    return '';
}

export type StartRunInput = {
    sessionId: string;
    message: string;
    model?: string;
};

export type StartRunResult = { ok: boolean; error?: string; alreadyRunning?: boolean };

// #234 P1: spawn-time environment hygiene. The web server process may be
// started bare (`bun run server/index.ts`) without the supervisor env file —
// then spawned kernel processes have no FUSION_BASE_URL / auth token and the
// LLM call fails mid-turn with an opaque 403. Resolve auth from an optional
// env file (the same one start.sh sources) plus process.env, and fail fast
// BEFORE spawn with a structured error when auth is still missing.

function webEnvFile(): string {
    return process.env.FUSION_CODE_WEB_ENV_FILE ?? join(homedir(), '.fusion-code', 'web.env');
}

// Parse KEY=VALUE lines (ignores comments/blank lines, strips one pair of
// surrounding quotes). Malformed lines are skipped, not fatal.
function parseEnvFile(path: string): Record<string, string> {
    const out: Record<string, string> = {};
    let raw = '';
    try {
        raw = readFileSync(path, 'utf-8');
    } catch {
        return out; // no env file — process.env only
    }
    for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq <= 0) continue;
        const key = trimmed.slice(0, eq).trim();
        let value = trimmed.slice(eq + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        if (key) out[key] = value;
    }
    return out;
}

// Merged env for spawned kernel processes: server process env first, then the
// env file ON TOP (deliberate web env config wins — #236: supervisor-style
// ambient FUSION_AUTH_TOKEN/FUSION_BASE_URL in the server process env used to
// clobber the env file values and the spawned CLI died at LLM auth with 403),
// then the checkpointing opt-in.
export function kernelSpawnEnv(model?: string): Record<string, string> {
    const env = {
        ...process.env,
        ...parseEnvFile(webEnvFile()),
        FUSION_CODE_ENABLE_SDK_FILE_CHECKPOINTING: '1',
    } as Record<string, string>;
    // #240: a policy-resolved session model wins over both the inherited
    // process env and the env file — it is the deliberate per-run choice.
    if (model) env.FUSION_MODEL = model;
    return env;
}

// Names the auth pieces missing from the resolved env — empty = spawn-safe.
export function missingAuthEnv(env: Record<string, string>): string[] {
    const missing: string[] = [];
    if (!env.FUSION_BASE_URL) missing.push('FUSION_BASE_URL');
    if (!env.FUSION_AUTH_TOKEN && !env.FUSION_CLIENT_KEY) {
        missing.push('FUSION_AUTH_TOKEN (or FUSION_CLIENT_KEY)');
    }
    return missing;
}

// #234 P1: pre-spawn sanity checks — deleted workdir or missing binary used
// to surface as a raw ENOENT with no structured event.
export function precheckSpawn(repoPath: string, kernelCmd: string[]): string | null {
    try {
        if (!existsSync(repoPath) || !statSync(repoPath).isDirectory()) {
            return `cwd check failed: repo worktree missing or not a directory: ${repoPath} — reconnect the repo on /repos or restore the directory`;
        }
    } catch {
        return `cwd check failed: repo worktree missing: ${repoPath} — reconnect the repo on /repos or restore the directory`;
    }
    const bin = kernelCmd[0] ?? '';
    if (bin.includes('/') && !existsSync(bin)) {
        return `binary check failed: kernel binary not found: ${bin} — set FUSION_CODE_WEB_KERNEL_BIN or build ./fusion-code`;
    }
    const missing = missingAuthEnv(kernelSpawnEnv());
    if (missing.length > 0) {
        return `auth-env check failed: kernel auth env missing: ${missing.join(', ')} — set them for the web server process or in ${webEnvFile()}`;
    }
    return null;
}

// #237 GUI parity: isolated-worktree sessions run the kernel in a dedicated
// git worktree under <configDir>/worktrees/<sessionId> instead of the repo
// worktree, so the session's edits never touch the repo checkout directly.
export function sessionCwd(session: WebSession, repo: RepoRecord): string {
    return session.worktreePath ?? repo.path;
}

function ensureWorktree(session: WebSession, repo: RepoRecord): string | null {
    if (session.worktreePath && existsSync(session.worktreePath)) return session.worktreePath;
    if (!session.isolateWorktree) return null;
    // Path matters: the kernel's permission engine treats <configDir> as a
    // dangerous directory but whitelists the structural path
    // <configDir>/worktrees/... — so isolated worktrees must live there or
    // every kernel write inside them is denied as a sensitive file.
    const configDir = process.env.FUSION_CODE_CONFIG_DIR ?? join(homedir(), '.fusion-code');
    const wt = join(configDir, 'worktrees', session.id);
    const branch = `fusion-code/web-${session.id.slice(0, 8)}`;
    const git = (args: string[]) => Bun.spawnSync(['git', ...args], { cwd: repo.path, stdout: 'pipe', stderr: 'pipe' });
    let res = git(['worktree', 'add', wt, '-b', branch]);
    if (res.exitCode !== 0) {
        // Branch already exists from an earlier partial attempt — reuse it.
        res = git(['worktree', 'add', wt, branch]);
    }
    if (res.exitCode !== 0) {
        logWarn(`worktree create failed for ${session.id}: ${res.stderr.toString().slice(0, 300)}`);
        return null;
    }
    session.worktreePath = wt;
    upsertSession(session);
    log(`worktree created: session=${session.id} path=${wt} branch=${branch}`);
    return wt;
}

// Best-effort worktree cleanup when the owning session goes away.
export function cleanupSessionWorktree(session: WebSession, repo: RepoRecord): void {
    if (!session.worktreePath) return;
    try {
        const res = Bun.spawnSync(['git', 'worktree', 'remove', '--force', session.worktreePath], {
            cwd: repo.path,
            stdout: 'pipe',
            stderr: 'pipe',
        });
        log(`worktree removed: session=${session.id} exit=${res.exitCode}`);
    } catch (err) {
        logWarn(`worktree remove failed for ${session.id}: ${err}`);
    }
    session.worktreePath = undefined;
    upsertSession(session);
}

function failSpawn(sessionId: string, session: WebSession, reason: string): StartRunResult {
    session.status = 'error';
    session.errorText = reason;
    session.updatedAt = Date.now();
    upsertSession(session);
    emit(sessionId, { kind: 'turn_error', text: reason });
    logWarn(`spawn precheck failed: session=${sessionId} reason=${reason}`);
    return { ok: false, error: reason };
}

// #231: first-run prompt for design-handoff sessions — the design files are
// the source of truth, delivered once as inline context before the user's
// instruction. Exported for tests.
export function buildDesignPrompt(context: NonNullable<WebSession['designContext']>, message: string): string {
    const parts: string[] = [
        `[Design handoff from fusion-design] Component: ${context.component}`,
        '',
        'The following design files are the source of truth for this task. Implement them in this repo:',
        '',
    ];
    for (const file of context.files) {
        parts.push(`--- FILE: ${file.name} (${file.language}${file.truncated ? ', truncated' : ''}) ---`);
        parts.push(file.content);
        parts.push('--- END FILE ---');
        parts.push('');
    }
    parts.push('User instruction:');
    parts.push(message);
    return parts.join('\n');
}

export async function startRun(input: StartRunInput): Promise<StartRunResult> {
    const { sessionId, message } = input;
    const session = getSession(sessionId);
    if (!session) return { ok: false, error: 'session not found' };
    const repo = getRepo(session.repoId);
    if (!repo) return { ok: false, error: 'repo not found' };
    if (isRunning(sessionId))
        return { ok: false, error: 'a run is already active for this session', alreadyRunning: true };

    // #234 P1: fail fast with a structured turn_error instead of a raw
    // ENOENT mid-turn. #237: isolated-worktree sessions resolve their cwd to
    // the dedicated worktree (created lazily on the first run).
    if (session.isolateWorktree) {
        const wt = ensureWorktree(session, repo);
        if (!wt)
            return failSpawn(
                sessionId,
                session,
                `worktree check failed: could not create isolated worktree for repo ${repo.path} — check the repo's git state`
            );
    }
    const cwd = sessionCwd(session, repo);
    const kernelCmd = kernelCommand();
    const precheckError = precheckSpawn(cwd, kernelCmd);
    if (precheckError) return failSpawn(sessionId, session, precheckError);

    const perms = getPermissions(sessionId);
    const kernelSessionId = session.kernelSessionId;

    // #231: design handoff — the first run of a design session gets the
    // design files inlined as context (delivered once, then designPending
    // clears so follow-up turns stay lean).
    let prompt = message;
    if (session.designPending && session.designContext && !kernelSessionId) {
        prompt = buildDesignPrompt(session.designContext, message);
        session.designPending = false;
        upsertSession(session);
        log(`design context delivered: session=${sessionId} component=${session.designContext.component}`);
    }

    // #240: resolve the effective model through the policy chain
    // (explicit pick > module override > platform preference > manifest
    // suggested_model). An explicit pick violating allowlist/privacy
    // rejects the run; the resolution otherwise falls through to the
    // kernel's own FUSION_MODEL default.
    const explicitModel = input.model ?? session.modelOverride;
    const modelResolution = await resolveSessionModel(explicitModel);
    if (modelResolution.error) {
        return { ok: false, error: modelResolution.error };
    }
    const model = modelResolution.model;
    if (model) {
        log(`run model: session=${sessionId} model=${model} source=${modelResolution.source}`);
    }

    const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose'];
    if (kernelSessionId) {
        args.push('--resume', kernelSessionId);
    }
    if (model) {
        args.push('--model', model);
    }
    if (perms.mode === 'allowlist' && perms.allowedTools.length > 0) {
        args.push('--allowedTools', perms.allowedTools.join(','));
    } else {
        // ask mode: read-only tools only; anything else gets denied by the
        // kernel and surfaces as a tool_result error the user can act on.
        args.push('--allowedTools', 'Read,Glob,Grep');
    }

    session.status = 'running';
    session.updatedAt = Date.now();
    upsertSession(session);

    log(`run start: session=${sessionId} kernel=${kernelCmd.join(' ')} args=${JSON.stringify(args)}`);
    emit(sessionId, { kind: 'turn_started', text: message });

    const state = runState(sessionId);
    state.startedAt = Date.now();
    state.usage = { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0, skillCalls: 0 };

    const spawnAttempt = (() => {
        try {
            return {
                proc: Bun.spawn([...kernelCmd, ...args], {
                    stdout: 'pipe',
                    stderr: 'pipe',
                    cwd,
                    env: kernelSpawnEnv(model),
                }),
            } as const;
        } catch (err) {
            // Prechecks cover the known cases; this catches anything that
            // still slips through (permissions, exec format, ...).
            return { err } as const;
        }
    })();
    if ('err' in spawnAttempt) {
        return failSpawn(sessionId, session, `kernel spawn failed: ${spawnAttempt.err}`);
    }
    const proc = spawnAttempt.proc;
    state.proc = proc;

    // Drain stderr continuously — verbose kernel writes enough diagnostics to
    // fill the OS pipe buffer (~64KB) and deadlock stdout otherwise.
    const stderrReader = proc.stderr.getReader();
    const stderrDecoder = new TextDecoder();
    void (async () => {
        try {
            while (true) {
                const { done, value } = await stderrReader.read();
                if (done) break;
                for (const line of stderrDecoder.decode(value, { stream: true }).split('\n')) {
                    if (line.trim()) logWarn(`kernel stderr: ${line.slice(0, 300)}`);
                }
            }
        } catch {
            /* proc exited */
        }
    })();

    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const startedAt = state.startedAt;

    // Track the run's full lifecycle so shutdown can wait for bookkeeping.
    const exited = proc.exited;
    const runLifetime = (async () => {
        try {
            while (true) {
                // Race each read against proc exit: a killed kernel can leave
                // grandchildren (spawned Bash children) holding the stdout fd,
                // so EOF may never arrive. Exit is authoritative once the proc
                // is dead — stop reading and finish the run's bookkeeping.
                const race = await Promise.race([
                    reader.read(),
                    exited.then(() => null),
                ]);
                if (race === null) {
                    void reader.cancel().catch(() => {});
                    break;
                }
                const { done, value } = race;
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() ?? '';
                for (const line of lines) {
                    if (!line.trim()) continue;
                    handleKernelLine(sessionId, line);
                }
            }
            if (buffer.trim()) handleKernelLine(sessionId, buffer);
        } catch (err) {
            logWarn(`kernel stdout read failed: ${err}`);
        }

        const exitCode = await exited;
        state.proc = null;
        const durationMs = Date.now() - startedAt;
        const runUsage = state.usage;
        log(
            `run end: session=${sessionId} exit=${exitCode} duration=${durationMs}ms turns=${runUsage.turns} tokens_in=${runUsage.inputTokens} tokens_out=${runUsage.outputTokens} cost_usd=${runUsage.costUsd.toFixed(4)} skill_calls=${runUsage.skillCalls}`
        );
        emit(sessionId, {
            kind: 'run_stats',
            inputTokens: runUsage.inputTokens,
            outputTokens: runUsage.outputTokens,
            costUsd: runUsage.costUsd,
            turns: runUsage.turns,
            skillCalls: runUsage.skillCalls,
            durationMs,
        });

        const sawResult = state.buffer.some((e) => e.kind === 'turn_completed' || e.kind === 'turn_error');
        if (!sawResult) {
            emit(sessionId, {
                kind: 'turn_error',
                text: exitCode === 0 ? 'kernel exited without a result' : `kernel exited with code ${exitCode}`,
            });
        }

        // Post-turn file changes — the C2 right rail feed.
        try {
            const changes: FileChange[] = await fileChanges(cwd);
            emit(sessionId, { kind: 'file_changes', files: changes });
        } catch (err) {
            logWarn(`fileChanges after run failed: ${err}`);
        }

        // #229: sync checkpoints from the kernel transcript after each turn.
        try {
            syncCheckpointsFromTranscript(sessionId, cwd);
        } catch (err) {
            logWarn(`checkpoint sync after run failed: ${err}`);
        }

        // Idle LAST — after all post-turn events are buffered, so a client that
        // observes status=idle always already sees the complete event set.
        const fresh = getSession(sessionId);
        if (fresh) {
            fresh.status = exitCode === 0 ? 'idle' : 'error';
            fresh.updatedAt = Date.now();
            upsertSession(fresh);
        }
    })();
    // Swallow rejection (reader errors are already logged) — done only gates
    // shutdown ordering, it must never reject through killAllRuns.
    state.done = runLifetime.then(
        () => undefined,
        () => undefined,
    );

    return { ok: true };
}

function handleKernelLine(sessionId: string, line: string): void {
    let msg: Record<string, unknown>;
    try {
        msg = JSON.parse(line);
    } catch {
        logWarn(`unparseable kernel line: ${line.slice(0, 200)}`);
        return;
    }
    const type = msg.type as string;
    if (type === 'system' && msg.subtype === 'init') {
        const kernelId = msg.session_id as string | undefined;
        if (kernelId) setSessionKernelId(sessionId, kernelId);
        return;
    }
    if (type === 'assistant') {
        const message = msg.message as { content?: unknown[] } | undefined;
        const content = Array.isArray(message?.content) ? (message?.content as Record<string, unknown>[]) : [];
        for (const block of content) {
            if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
                emit(sessionId, { kind: 'assistant_text', text: block.text.slice(0, 4000) });
            }
            if (block.type === 'tool_use') {
                const toolName = String(block.name ?? 'tool');
                if (toolName === 'Skill' || toolName === 'DiscoverSkills') {
                    runState(sessionId).usage.skillCalls += 1;
                }
                emit(sessionId, {
                    kind: 'tool_use',
                    toolName,
                    input: toolDisplay(block.input as Record<string, unknown> | undefined),
                });
            }
        }
        return;
    }
    if (type === 'user') {
        // tool_result blocks come back as user messages in stream-json.
        const message = msg.message as { content?: unknown } | undefined;
        const content = message?.content;
        const blocks = Array.isArray(content) ? (content as Record<string, unknown>[]) : [];
        let promptText = '';
        for (const block of blocks) {
            if (block.type === 'tool_result') {
                emit(sessionId, {
                    kind: 'tool_result',
                    toolName: String(block.toolUseResult ?? '') || 'tool',
                    content: resultText(block.content),
                    isError: block.is_error === true,
                });
            }
            if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
                promptText = block.text;
            }
        }
        // #229: a user text message = a prompt turn; the kernel snapshots
        // the worktree at prompt submit, so its uuid addresses a checkpoint.
        if (promptText && typeof msg.uuid === 'string') {
            addCheckpoint(sessionId, {
                messageUuid: msg.uuid,
                label: promptText.slice(0, 80),
                createdAt: Date.now(),
            });
        }
        return;
    }
    if (type === 'result') {
        const isError = msg.is_error === true;
        emit(sessionId, {
            kind: isError ? 'turn_error' : 'turn_completed',
            ...(isError
                ? { text: resultText(msg.result) || 'turn failed' }
                : {
                      is_error: false,
                      duration_ms: Number(msg.duration_ms) || 0,
                      num_turns: Number(msg.num_turns) || 0,
                  }),
        } as SessionEventBody);
        // #230: record per-turn usage for the /usage view. The kernel result
        // usage is cumulative for the run, so latest-wins mirrors the totals.
        const usage = msg.usage as { input_tokens?: number; output_tokens?: number } | undefined;
        const turnUsage = {
            inputTokens: Number(usage?.input_tokens) || 0,
            outputTokens: Number(usage?.output_tokens) || 0,
            costUsd: Number(msg.total_cost_usd) || 0,
            turns: Number(msg.num_turns) || 0,
            skillCalls: runState(sessionId).usage.skillCalls,
        };
        addTurnUsage(sessionId, {
            at: Date.now(),
            inputTokens: turnUsage.inputTokens,
            outputTokens: turnUsage.outputTokens,
            costUsd: turnUsage.costUsd,
            durationMs: Number(msg.duration_ms) || 0,
            model: typeof msg.model === 'string' ? msg.model : undefined,
        });
        const runSt = runState(sessionId);
        runSt.usage = turnUsage;
    }
}

import { readdirSync } from 'node:fs';
// Light transcript reader for session history display (no kernel spawn).
// Walks the session JSONL and extracts user text / assistant text + tool
// names. Uses the CLI's own projects dir layout (~/.fusion-code/projects).
import { homedir } from 'node:os';

function projectsDir(): string {
    return process.env.FUSION_CODE_CONFIG_DIR
        ? join(process.env.FUSION_CODE_CONFIG_DIR, 'projects')
        : join(homedir(), '.fusion-code', 'projects');
}

export function findSessionFile(sessionId: string, repoPath: string): string | undefined {
    // Project dir slug mirrors the CLI's cwd-slug scheme: path with / and
    // other separators replaced by '-'.
    const slug = repoPath.replace(/[^a-zA-Z0-9]/g, '-');
    const projectDir = join(projectsDir(), slug);
    const direct = join(projectDir, `${sessionId}.jsonl`);
    if (existsSync(direct)) return direct;
    // Fallback: search all project dirs for the session file.
    try {
        for (const entry of readdirSync(projectsDir())) {
            const candidate = join(projectsDir(), entry, `${sessionId}.jsonl`);
            try {
                if (statSync(candidate).size > 0) return candidate;
            } catch {
                /* keep looking */
            }
        }
    } catch {
        /* projects dir missing */
    }
    return undefined;
}

export function readHistory(sessionId: string, repoPath: string, limit = 200): HistoryMessage[] {
    const file = findSessionFile(sessionId, repoPath);
    if (!file) return [];
    const out: HistoryMessage[] = [];
    try {
        const lines = readFileSync(file, 'utf-8').split('\n');
        for (const line of lines) {
            if (!line.trim()) continue;
            let entry: Record<string, unknown>;
            try {
                entry = JSON.parse(line);
            } catch {
                continue;
            }
            if (entry.type !== 'user' && entry.type !== 'assistant') continue;
            if (entry.isSidechain === true) continue;
            const message = entry.message as { content?: unknown } | undefined;
            const blocks = Array.isArray(message?.content) ? (message?.content as Record<string, unknown>[]) : [];
            if (entry.type === 'user') {
                // Real transcripts carry prompt text as a plain string
                // content; skip tool_result-only block entries.
                const text =
                    typeof message?.content === 'string'
                        ? message.content.trim()
                        : blocks
                              .filter((b) => b.type === 'text' && typeof b.text === 'string')
                              .map((b) => b.text as string)
                              .join('\n')
                              .trim();
                if (text) out.push({ role: 'user', text: text.slice(0, 2000) });
            } else {
                const text = blocks
                    .filter((b) => b.type === 'text' && typeof b.text === 'string')
                    .map((b) => b.text as string)
                    .join('\n')
                    .trim();
                const toolNames = blocks.filter((b) => b.type === 'tool_use').map((b) => String(b.name ?? ''));
                if (text || toolNames.length > 0) {
                    out.push({ role: 'assistant', text: text.slice(0, 2000), toolNames });
                }
            }
            if (out.length >= limit) break;
        }
    } catch (err) {
        logWarn(`readHistory failed for ${sessionId}: ${err}`);
    }
    return out;
}

// Issue #241: render the full session transcript as a markdown export
// (downloaded from the session page). Read-only walk of the kernel JSONL —
// no kernel spawn.
export function readTranscriptMarkdown(sessionId: string, repoPath: string): string | undefined {
    const file = findSessionFile(sessionId, repoPath);
    if (!file) return undefined;
    const history = readHistory(sessionId, repoPath, 100000);
    if (history.length === 0) return undefined;
    const lines: string[] = [`# Session transcript — ${sessionId}`, ''];
    for (const msg of history) {
        if (msg.role === 'user') {
            lines.push('## User', '', msg.text, '');
        } else {
            lines.push('## Assistant', '');
            if (msg.toolNames.length > 0) {
                lines.push(`_tools: ${msg.toolNames.join(', ')}_`, '');
            }
            if (msg.text) lines.push(msg.text, '');
        }
    }
    return lines.join('\n');
}

// #229: real kernels do not echo the prompt text as a user message in
// stream-json — the authoritative prompt uuids live in the session JSONL.
// Sync checkpoints from the transcript at run end (stream-json capture stays
// as the fast path; addCheckpoint dedups by uuid).
export function syncCheckpointsFromTranscript(sessionId: string, repoPath: string): void {
    const session = getSession(sessionId);
    if (!session?.kernelSessionId) return;
    const file = findSessionFile(session.kernelSessionId, repoPath);
    if (!file) return;
    let added = 0;
    try {
        for (const line of readFileSync(file, 'utf-8').split('\n')) {
            if (!line.trim()) continue;
            let entry: Record<string, unknown>;
            try {
                entry = JSON.parse(line);
            } catch {
                continue;
            }
            if (entry.type !== 'user' || entry.isSidechain === true) continue;
            const message = entry.message as { content?: unknown } | undefined;
            // Real transcripts carry prompt text as a plain string content;
            // mock/stream-json transcripts use block arrays. Handle both.
            let text = '';
            if (typeof message?.content === 'string') {
                text = message.content.trim();
            } else if (Array.isArray(message?.content)) {
                text = (message?.content as Record<string, unknown>[])
                    .filter((b) => b.type === 'text' && typeof b.text === 'string')
                    .map((b) => b.text as string)
                    .join('\n')
                    .trim();
            }
            if (text && typeof entry.uuid === 'string') {
                addCheckpoint(sessionId, {
                    messageUuid: entry.uuid,
                    label: text.slice(0, 80),
                    createdAt: Date.now(),
                });
                added += 1;
            }
        }
        if (added > 0) log(`checkpoints synced from transcript: session=${sessionId} count=${added}`);
    } catch (err) {
        logWarn(`syncCheckpoints failed for ${sessionId}: ${err}`);
    }
}

// #229: checkpoint rollback — kernel --rewind-files restores the worktree to
// the state snapshot at the given user message (standalone op, no prompt).
export async function rollbackToCheckpoint(
    sessionId: string,
    messageUuid: string
): Promise<{ ok: boolean; error?: string }> {
    const session = getSession(sessionId);
    if (!session) return { ok: false, error: 'session not found' };
    if (!session.kernelSessionId) return { ok: false, error: 'session has no kernel run yet' };
    if (isRunning(sessionId)) return { ok: false, error: 'a run is active; wait for it to finish' };
    const repo = getRepo(session.repoId);
    if (!repo) return { ok: false, error: 'repo not found' };
    const kernelCmd = kernelCommand();
    const args = ['--resume', session.kernelSessionId, '--rewind-files', messageUuid];
    const cwd = sessionCwd(session, repo);
    log(`rollback: session=${sessionId} checkpoint=${messageUuid}`);
    const proc = Bun.spawn([...kernelCmd, ...args], {
        stdout: 'pipe',
        stderr: 'pipe',
        cwd,
        env: kernelSpawnEnv(),
    });
    const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
    ]);
    if (exitCode !== 0) {
        logWarn(`rollback failed: exit=${exitCode} stderr=${stderr.slice(0, 300)}`);
        return { ok: false, error: stderr.trim().slice(0, 500) || `kernel exited with code ${exitCode}` };
    }
    log(`rollback done: ${stdout.trim().slice(0, 200)}`);
    // Fresh worktree state after rollback — the Changes rail must re-render.
    try {
        const changes: FileChange[] = await fileChanges(cwd);
        emit(sessionId, { kind: 'file_changes', files: changes });
    } catch (err) {
        logWarn(`fileChanges after rollback failed: ${err}`);
    }
    return { ok: true };
}

// ---- Crash recovery (startup reconciliation) ----

/**
 * Parse `ps -eo pid,ppid,command` output and return the pids of orphaned
 * kernel processes: ppid 1 (parent dead) + our kernel binary +
 * stream-json output format (the web server's spawn signature, so an
 * interactive CLI session is never touched).
 */
export function parseOrphanedKernelPids(
    psOutput: string,
    kernelBinary: string,
    selfPid: number,
): number[] {
    const pids: number[] = [];
    for (const line of psOutput.split('\n')) {
        const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
        if (!m) continue;
        const pid = Number(m[1]);
        const ppid = m[2];
        const command = m[3];
        if (pid === selfPid) continue;
        if (ppid !== '1') continue;
        if (!command.includes(kernelBinary)) continue;
        if (!command.includes('--output-format stream-json')) continue;
        pids.push(pid);
    }
    return pids;
}

/**
 * Called once at server startup, before the listener opens. After a crash
 * (kill -9, segfault) nothing cleaned up: kernel children were orphaned with
 * ppid 1 and still burn tokens, and sessions the dead server had marked
 * 'running' stay stuck in store.json forever. Recover both:
 * 1. every persisted 'running' session becomes 'error' with an explicit
 *    turn_error event in its event log — the UI shows the run never finished
 *    instead of spinning forever;
 * 2. orphaned kernel processes are terminated.
 */
export function reconcileAfterRestart(): { recoveredSessions: number; killedOrphans: number } {
    let recoveredSessions = 0;
    for (const session of listSessions()) {
        if (session.status !== 'running') continue;
        session.status = 'error';
        session.updatedAt = Date.now();
        upsertSession(session);
        emit(session.id, {
            kind: 'turn_error',
            text: 'server restarted mid-run — the previous run did not finish; send a new message to continue',
        });
        logWarn(`recovered stale running session: ${session.id}`);
        recoveredSessions += 1;
    }

    let killedOrphans = 0;
    try {
        const ps = Bun.spawnSync(['/bin/ps', '-eo', 'pid,ppid,command']);
        if (ps.exitCode === 0) {
            const kernelBinary = kernelCommand()[0];
            const pids = parseOrphanedKernelPids(
                ps.stdout.toString(),
                kernelBinary,
                process.pid,
            );
            for (const pid of pids) {
                try {
                    process.kill(pid, 'SIGTERM');
                    logWarn(`killed orphaned kernel proc: pid=${pid}`);
                    killedOrphans += 1;
                } catch (err) {
                    logWarn(`failed to kill orphaned kernel proc pid=${pid}: ${err}`);
                }
            }
        } else {
            logWarn(`orphan scan skipped: ps exited ${ps.exitCode}`);
        }
    } catch (err) {
        logWarn(`orphan scan failed: ${err}`);
    }

    if (recoveredSessions > 0 || killedOrphans > 0) {
        log(`restart reconciliation: recovered=${recoveredSessions} orphansKilled=${killedOrphans}`);
    }
    return { recoveredSessions, killedOrphans };
}
