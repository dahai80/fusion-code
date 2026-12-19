import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const GIT_SHA = "0123456789abcdef0123456789abcdef01234567";
const installCalls: Array<{
    pluginId: string;
    scope: string;
}> = [];
let installResult: unknown = { ok: true, closure: [], depNote: "" };

mock.module("../../utils/plugins/pluginInstallationHelpers.js", () => ({
    installResolvedPlugin: mock(async (args: { pluginId: string; scope: string }) => {
        installCalls.push(args);
        if (installResult instanceof Error) throw installResult;
        return installResult;
    }),
}));

const {
    installRegistryPlugin,
    parseRegistryInstallArgs,
    previewRegistryPlugin,
} = await import("../../commands/plugins/registry.js");

const originalRegistry = process.env.FUSION_CODE_PLUGIN_REGISTRY_URL;
const originalCache = process.env.FUSION_CODE_REGISTRY_CACHE_DIR;
let cacheDir: string;

beforeEach(() => {
    installCalls.length = 0;
    installResult = { ok: true, closure: [], depNote: "" };
    cacheDir = mkdtempSync(join(tmpdir(), "registry-command-test-"));
    process.env.FUSION_CODE_REGISTRY_CACHE_DIR = cacheDir;
    delete process.env.FUSION_OFFLINE;
});

afterEach(() => {
    if (originalRegistry === undefined) delete process.env.FUSION_CODE_PLUGIN_REGISTRY_URL;
    else process.env.FUSION_CODE_PLUGIN_REGISTRY_URL = originalRegistry;
    if (originalCache === undefined) delete process.env.FUSION_CODE_REGISTRY_CACHE_DIR;
    else process.env.FUSION_CODE_REGISTRY_CACHE_DIR = originalCache;
    rmSync(cacheDir, { recursive: true, force: true });
});

function serveEntry(entry: unknown): Bun.Server<undefined> {
    const server = Bun.serve({
        port: 0,
        fetch: () => Response.json({ schemaVersion: 0, plugins: [entry] }),
    });
    process.env.FUSION_CODE_PLUGIN_REGISTRY_URL =
        `http://127.0.0.1:${server.port}/registry.json`;
    return server;
}

describe("registry command parsing", () => {
    it("defaults to user scope and accepts project scope forms", () => {
        expect(parseRegistryInstallArgs("registry-smoke")).toEqual({
            name: "registry-smoke",
            scope: "user",
        });
        expect(parseRegistryInstallArgs("registry-smoke --scope=project")).toEqual({
            name: "registry-smoke",
            scope: "project",
        });
        expect(parseRegistryInstallArgs("registry-smoke --scope local")).toEqual({
            name: "registry-smoke",
            scope: "local",
        });
    });

    it("rejects missing names and malformed scopes", () => {
        expect(() => parseRegistryInstallArgs("")).toThrow(/name|usage/i);
        expect(() =>
            parseRegistryInstallArgs("registry-smoke --scope=global"),
        ).toThrow(/scope/);
    });
});

describe("registry preview and installation", () => {
    it("shows declared metadata, canonical pin, and trust warning without installing", async () => {
        const server = serveEntry({
            name: "registry-smoke",
            version: "1.0.0",
            description: "Safe registry fixture",
            commands: ["./commands/registry-smoke.md"],
            source: {
                type: "github",
                repo: "dahai80/registry-smoke",
                sha: GIT_SHA,
            },
        });
        try {
            const result = await previewRegistryPlugin("registry-smoke");
            expect(result.value).toContain("registry-smoke@fusion-plugins-ecosystem");
            expect(result.value).toContain(GIT_SHA);
            expect(result.value).toContain("untrusted");
            expect(result.value).toContain("commands");
            expect(installCalls).toHaveLength(0);
        } finally {
            server.stop(true);
        }
    });

    it("uses the canonical installer and reports scope and plugin ID", async () => {
        const server = serveEntry({
            name: "registry-smoke",
            source: {
                type: "github",
                repo: "dahai80/registry-smoke",
                sha: GIT_SHA,
            },
        });
        try {
            const result = await installRegistryPlugin("registry-smoke", "project");
            expect(
                installCalls.map(({ pluginId, scope }) => ({ pluginId, scope })),
            ).toEqual([
                {
                    pluginId: "registry-smoke@fusion-plugins-ecosystem",
                    scope: "project",
                },
            ]);
            expect(result.value).toContain("registry-smoke@fusion-plugins-ecosystem");
            expect(result.value).toContain("project");
            expect(result.value).toContain("new process");
        } finally {
            server.stop(true);
        }
    });

    it("rejects unpinned input before invoking the installer", async () => {
        const server = serveEntry({
            name: "registry-smoke",
            source: { type: "github", repo: "dahai80/registry-smoke" },
        });
        try {
            await expect(
                installRegistryPlugin("registry-smoke", "user"),
            ).rejects.toThrow(/sha/i);
            expect(installCalls).toHaveLength(0);
        } finally {
            server.stop(true);
        }
    });

    it("does not turn canonical installer errors into success", async () => {
        installResult = new Error("payload verification failed");
        const server = serveEntry({
            name: "registry-smoke",
            source: {
                type: "github",
                repo: "dahai80/registry-smoke",
                sha: GIT_SHA,
            },
        });
        try {
            await expect(
                installRegistryPlugin("registry-smoke", "user"),
            ).rejects.toThrow("payload verification failed");
        } finally {
            server.stop(true);
        }
    });
});
