import { API_BASE } from './api';

type Discovery =
    | { kind: 'checking' | 'guest' | 'denied' | 'unavailable' }
    | { kind: 'ready'; organization: string; ids: string[] };

export function isIdentifier(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && !/[\s\p{C}]/u.test(value);
}

export function workspaceDiscovery(
    publish: (state: Discovery) => void,
    request: (url: string, options: RequestInit) => Promise<Response> = fetch
) {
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
            try {
                const response = await request(`${API_BASE}/api/organization/workspaces`, {
                    cache: 'no-store',
                    signal: AbortSignal.any([run.signal, AbortSignal.timeout(5000)]),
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
            }
            if (active !== run) return;
            active = undefined;
            if (state.kind === 'ready') organization = state.organization;
            if (state.kind !== 'ready') console.info(`Organization discovery: ${state.kind}`);
            publish(state);
        },
    };
}

export type WorkspaceDiscoveryState = Discovery;
