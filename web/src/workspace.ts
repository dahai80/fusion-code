import { API_BASE } from './api';

type Discovery =
    | { kind: 'checking' | 'guest' | 'denied' | 'unavailable' }
    | { kind: 'ready'; organization: string; ids: string[] };

export function isIdentifier(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && !/[\s\p{C}]/u.test(value);
}

type DiscoveryRequest = (url: string, options: RequestInit) => Promise<Response>;

export function workspaceDiscovery(publish: (state: Discovery) => void, request: DiscoveryRequest = fetch) {
    let active: AbortController | undefined;
    let organization: string | undefined;

    function cancel() {
        active?.abort();
        active = undefined;
    }

    return {
        cancel,
        clear() {
            cancel();
            publish({ kind: 'checking' });
        },
        async refresh(clear = true) {
            cancel();
            const run = new AbortController();
            active = run;
            if (clear) publish({ kind: 'checking' });
            let state: Discovery = { kind: 'unavailable' };
            const timeout = setTimeout(() => run.abort(), 5000);
            try {
                const response = await request(`${API_BASE}/api/organization/workspaces`, {
                    cache: 'no-store',
                    signal: run.signal,
                });
                if (response.status === 401) state = { kind: 'guest' };
                if (response.status === 403) state = { kind: 'denied' };
                if (response.status === 200) {
                    const data = await response.json();
                    const ids = data?.workspace_ids;
                    if (
                        data?.schema === 'workspaces.v1' &&
                        isIdentifier(data.organization_id) &&
                        Array.isArray(ids) &&
                        ids.length > 0 &&
                        ids.every(isIdentifier) &&
                        new Set(ids).size === ids.length
                    ) {
                        state =
                            organization && organization !== data.organization_id
                                ? { kind: 'denied' }
                                : { kind: 'ready', organization: data.organization_id, ids };
                    }
                }
            } catch {
                // Publish a generic status, never a response body or an exception with request details.
            } finally {
                clearTimeout(timeout);
            }
            if (active !== run) return;
            active = undefined;
            if (run.signal.aborted) state = { kind: 'unavailable' };
            if (state.kind === 'ready') organization = state.organization;
            if (state.kind !== 'ready') console.info(`Organization discovery: ${state.kind}`);
            publish(state);
        },
    };
}

export type WorkspaceDiscoveryState = Discovery;
export type RepositoryDiscoveryState =
    | { kind: 'checking' | 'guest' | 'denied' | 'unavailable' }
    | { kind: 'ready'; ids: string[] };

function isRepositoryId(id: unknown): id is string {
    return typeof id === 'string' && id.length >= 1 && id.length <= 128 && !/[^A-Za-z0-9_-]/u.test(id);
}

export function repositoryDiscovery(
    publish: (state: RepositoryDiscoveryState) => void,
    request: DiscoveryRequest = fetch
) {
    let active: AbortController | undefined;
    function cancel() {
        active?.abort();
        active = undefined;
    }

    return {
        cancel,
        async refresh(organization: string, workspace: string) {
            cancel();
            const run = new AbortController();
            active = run;
            let state: RepositoryDiscoveryState = { kind: 'unavailable' };
            const timeout = setTimeout(() => run.abort(), 5000);
            try {
                const response = await request(
                    `${API_BASE}/api/organization/repositories?workspace_id=${encodeURIComponent(workspace)}`,
                    {
                        cache: 'no-store',
                        signal: run.signal,
                    }
                );
                if (response.status === 401) state = { kind: 'guest' };
                if (response.status === 403) state = { kind: 'denied' };
                if (response.status === 200) {
                    const data = await response.json();
                    const ids = data?.repository_ids;
                    if (
                        data?.schema === 'repositories.v1' &&
                        data.organization_id === organization &&
                        data.workspace_id === workspace &&
                        Object.keys(data).length === 4 &&
                        Array.isArray(ids) &&
                        ids.every(isRepositoryId) &&
                        new Set(ids).size === ids.length
                    )
                        state = { kind: 'ready', ids };
                }
            } catch {
                // Report the generic state without propagating payloads or request details.
            } finally {
                clearTimeout(timeout);
            }
            if (active !== run) return;
            active = undefined;
            if (run.signal.aborted) state = { kind: 'unavailable' };
            if (state.kind !== 'ready') console.info(`Repository discovery: ${state.kind}`);
            publish(state);
        },
    };
}
