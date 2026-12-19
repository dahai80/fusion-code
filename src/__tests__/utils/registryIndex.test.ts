import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    defaultRegistryUrl,
    fetchRegistryIndex,
    fetchRegistryIndexForInstall,
} from "../../utils/plugins/registryIndex.js";

const ORIGINAL_REGISTRY = process.env.FUSION_CODE_PLUGIN_REGISTRY_URL;
const ORIGINAL_CACHE = process.env.FUSION_CODE_REGISTRY_CACHE_DIR;
const ORIGINAL_OFFLINE = process.env.FUSION_OFFLINE;
let cacheDir: string;

beforeEach(() => {
    cacheDir = mkdtempSync(join(tmpdir(), "registry-index-test-"));
    process.env.FUSION_CODE_REGISTRY_CACHE_DIR = cacheDir;
    delete process.env.FUSION_OFFLINE;
});

afterEach(() => {
	if (ORIGINAL_REGISTRY === undefined) delete process.env.FUSION_CODE_PLUGIN_REGISTRY_URL;
	else process.env.FUSION_CODE_PLUGIN_REGISTRY_URL = ORIGINAL_REGISTRY;
    if (ORIGINAL_CACHE === undefined) delete process.env.FUSION_CODE_REGISTRY_CACHE_DIR;
    else process.env.FUSION_CODE_REGISTRY_CACHE_DIR = ORIGINAL_CACHE;
    if (ORIGINAL_OFFLINE === undefined) delete process.env.FUSION_OFFLINE;
    else process.env.FUSION_OFFLINE = ORIGINAL_OFFLINE;
    rmSync(cacheDir, { recursive: true, force: true });
});

describe("defaultRegistryUrl (P0-3 supply-chain)", () => {
	it("returns the official https registry when no override", () => {
		delete process.env.FUSION_CODE_PLUGIN_REGISTRY_URL;
		const url = defaultRegistryUrl();
		expect(url).toBe(
			"https://raw.githubusercontent.com/dahai80/fusion-plugins-ecosystem/main/registry/registry.json",
		);
	});

	it("accepts an https override", () => {
		process.env.FUSION_CODE_PLUGIN_REGISTRY_URL =
			"https://example.com/registry.json";
		expect(defaultRegistryUrl()).toBe("https://example.com/registry.json");
	});

	it("accepts a loopback http override (local testing)", () => {
		process.env.FUSION_CODE_PLUGIN_REGISTRY_URL =
			"http://localhost:8080/registry.json";
		expect(defaultRegistryUrl()).toBe("http://localhost:8080/registry.json");
	});

	it("accepts a 127.0.0.1 loopback http override", () => {
		process.env.FUSION_CODE_PLUGIN_REGISTRY_URL =
			"http://127.0.0.1:8080/registry.json";
		expect(defaultRegistryUrl()).toBe("http://127.0.0.1:8080/registry.json");
	});

	it("rejects a non-loopback plaintext http override", () => {
		process.env.FUSION_CODE_PLUGIN_REGISTRY_URL =
			"http://evil.example.com/registry.json";
		expect(() => defaultRegistryUrl()).toThrow(/HTTPS/);
	});

	it("rejects a plaintext http IP override (non-loopback)", () => {
		process.env.FUSION_CODE_PLUGIN_REGISTRY_URL =
			"http://10.0.0.1/registry.json";
		expect(() => defaultRegistryUrl()).toThrow(/HTTPS/);
	});
});

describe("install-safe registry acquisition", () => {
    it("rejects an unavailable registry when no cache exists", async () => {
        const server = Bun.serve({
            port: 0,
            fetch: () => new Response("missing", { status: 404 }),
        });
        try {
            await expect(
                fetchRegistryIndexForInstall(
                    `http://127.0.0.1:${server.port}/registry.json`,
                ),
            ).rejects.toThrow();
        } finally {
            server.stop(true);
        }
    });

    it("rejects offline installation without a valid cache", async () => {
        process.env.FUSION_OFFLINE = "1";
        await expect(fetchRegistryIndexForInstall()).rejects.toThrow(/offline|cache/i);
    });

    it("rejects malformed remote data instead of returning an empty index", async () => {
        const server = Bun.serve({
            port: 0,
            fetch: () => Response.json({ schemaVersion: 0, plugins: "bad" }),
        });
        try {
            await expect(
                fetchRegistryIndexForInstall(
                    `http://127.0.0.1:${server.port}/registry.json`,
                ),
            ).rejects.toThrow(/registry|invalid/i);
        } finally {
            server.stop(true);
        }
    });

    it("uses a valid cached registry while offline", async () => {
        const server = Bun.serve({
            port: 0,
            fetch: () =>
                Response.json({
                    schemaVersion: 0,
                    plugins: [
                        {
                            name: "cached-plugin",
                            source: {
                                type: "github",
                                repo: "dahai80/cached-plugin",
                                sha: "0123456789abcdef0123456789abcdef01234567",
                            },
                        },
                    ],
                }),
        });
        const url = `http://127.0.0.1:${server.port}/registry.json`;
        try {
            await fetchRegistryIndexForInstall(url);
        } finally {
            server.stop(true);
        }
        process.env.FUSION_OFFLINE = "1";
        const cached = await fetchRegistryIndexForInstall(url);
        expect(cached.plugins[0].name).toBe("cached-plugin");
    });

    it("keeps discovery best-effort with stale cache and empty fallback", async () => {
        process.env.FUSION_OFFLINE = "1";
        const empty = await fetchRegistryIndex();
        expect(empty).toEqual({ schemaVersion: 0, plugins: [] });
    });
});
