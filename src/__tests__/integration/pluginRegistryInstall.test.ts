// Integration: explicit registry install through the real installer.
//
// Registry index is served over loopback HTTP (real fetch + cache path).
// The archive download boundary (axios) is mocked with real zip bytes —
// archiveSource is HTTPS-only by design, so loopback plaintext is not an
// option; sha256 verification, extraction, settings writes, installed
// metadata, and fresh plugin loading all run real code.
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

const { zipSync, strToU8 } = await import("fflate");

const MANIFEST = {
	name: "registry-smoke",
	version: "1.0.0",
	description: "Registry smoke fixture",
};

function buildZip(commandBody: string): Buffer {
	return Buffer.from(
		zipSync(
			{
				".fusion-plugin/plugin.json": strToU8(JSON.stringify(MANIFEST)),
				"commands/registry-smoke.md": strToU8(
					`---\ndescription: smoke\n---\n\n${commandBody}`,
				),
			},
			{ level: 6 },
		),
	);
}

const GOOD_ZIP = buildZip("echo registry-smoke-ok");
const OTHER_ZIP = buildZip("echo different-bytes");

let servedZip = GOOD_ZIP;
// Optional side-effect hook fired when the archive download is requested;
// lets a test run code between the enable settings write and the rollback.
let onArchiveFetch: (() => void) | null = null;

mock.module("axios", () => ({
	default: {
		get: mock(async (url: string) => {
			// Registry index requests go through the real loopback server;
			// only the archive download is stubbed with real zip bytes.
			if (url.includes("/registry.json")) {
				const response = await fetch(url);
				return { data: await response.json() };
			}
			onArchiveFetch?.();
			return { data: Readable.from(servedZip) };
		}),
	},
}));

const { createHash } = await import("node:crypto");
const GOOD_SHA = createHash("sha256").update(GOOD_ZIP).digest("hex");
const _OTHER_SHA = createHash("sha256").update(OTHER_ZIP).digest("hex");

const originalEnv: Record<string, string | undefined> = {};
let configDir: string;
let registryCacheDir: string;
let pluginCacheDir: string;
let server: ReturnType<typeof Bun.serve>;

function serveRegistry(entries: unknown[]): void {
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => Response.json({ schemaVersion: 0, plugins: entries }),
	});
	process.env.FUSION_CODE_PLUGIN_REGISTRY_URL = `http://127.0.0.1:${server.port}/registry.json`;
}

const pinnedArchiveEntry = (sha256: string) => ({
	name: "registry-smoke",
	version: "1.0.0",
	description: "Registry smoke fixture",
	source: {
		type: "archive",
		url: "https://fixtures.invalid/registry-smoke.zip",
		sha256,
	},
});

beforeEach(async () => {
	originalEnv.FUSION_CODE_CONFIG_DIR = process.env.FUSION_CODE_CONFIG_DIR;
	originalEnv.FUSION_CODE_PLUGIN_CACHE_DIR =
		process.env.FUSION_CODE_PLUGIN_CACHE_DIR;
	originalEnv.FUSION_CODE_REGISTRY_CACHE_DIR =
		process.env.FUSION_CODE_REGISTRY_CACHE_DIR;
	originalEnv.FUSION_CODE_PLUGIN_REGISTRY_URL =
		process.env.FUSION_CODE_PLUGIN_REGISTRY_URL;
	originalEnv.FUSION_OFFLINE = process.env.FUSION_OFFLINE;

	configDir = await mkdtemp(join(tmpdir(), "registry-int-config-"));
	registryCacheDir = await mkdtemp(join(tmpdir(), "registry-int-cache-"));
	pluginCacheDir = await mkdtemp(join(tmpdir(), "registry-int-plugins-"));
	process.env.FUSION_CODE_CONFIG_DIR = configDir;
	process.env.FUSION_CODE_REGISTRY_CACHE_DIR = registryCacheDir;
	process.env.FUSION_CODE_PLUGIN_CACHE_DIR = pluginCacheDir;
	delete process.env.FUSION_OFFLINE;
	servedZip = GOOD_ZIP;
	// Fresh env per test: drop module-level caches that memoize the previous
	// test's config/plugins state.
	clearInstalledPluginsCache();
	resetSettingsCache();
	serveRegistry([pinnedArchiveEntry(GOOD_SHA)]);
});

afterEach(async () => {
	server?.stop(true);
	for (const [key, value] of Object.entries(originalEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	await rm(configDir, { recursive: true, force: true });
	await rm(registryCacheDir, { recursive: true, force: true });
	await rm(pluginCacheDir, { recursive: true, force: true });
});

const { installRegistryPlugin } = await import(
	"../../commands/plugins/registry.js"
);
const { loadInstalledPluginsV2, clearInstalledPluginsCache } = await import(
	"../../utils/plugins/installedPluginsManager.js"
);
const { getSettingsForSource } = await import(
	"../../utils/settings/settings.js"
);
const { resetSettingsCache } = await import(
	"../../utils/settings/settingsCache.js"
);

const REGISTRY_ID = "registry-smoke@fusion-plugins-ecosystem";

describe("registry plugin installation end to end", () => {
	it("installs a pinned archive plugin with metadata, settings, and a loadable command", async () => {
		const result = await installRegistryPlugin("registry-smoke", "user");
		expect(result.value).toContain(REGISTRY_ID);

		const installed = loadInstalledPluginsV2();
		expect(Object.keys(installed.plugins)).toContain(REGISTRY_ID);
		const installation = installed.plugins[REGISTRY_ID]?.[0];
		expect(installation?.version).toBe("1.0.0");

		const settings = getSettingsForSource("userSettings");
		expect(settings?.enabledPlugins?.[REGISTRY_ID]).toBe(true);

		const commandPath = join(
			installation?.installPath,
			"commands",
			"registry-smoke.md",
		);
		const commandBody = await readFile(commandPath, "utf8");
		expect(commandBody).toContain("registry-smoke-ok");

		// Fresh-process command loading (loadAllPlugins) must resolve the
		// installed plugin from its recorded installed_plugins.json metadata
		// when no marketplace checkout exists (#554) — the marketplace catalog
		// lookup is a stub, so the installed record is the only source of truth.
		const { loadAllPlugins } = await import(
			"../../utils/plugins/pluginLoader.js"
		);
		const loaded = await loadAllPlugins();
		const smoke = [...loaded.enabled, ...loaded.disabled].find(
			(p) => p.name === "registry-smoke",
		);
		expect(smoke).toBeDefined();
		expect(smoke?.enabled).toBe(true);
		expect(smoke?.commandsPath?.includes("registry-smoke")).toBe(true);
	});

	it("refuses archive bytes that do not match source.sha256 without metadata or success", async () => {
		serveRegistry([pinnedArchiveEntry(GOOD_SHA)]);
		servedZip = OTHER_ZIP;
		await expect(
			installRegistryPlugin("registry-smoke", "user"),
		).rejects.toThrow(/sha256|integrity|mismatch/i);

		const installed = loadInstalledPluginsV2();
		expect(Object.keys(installed.plugins)).not.toContain(REGISTRY_ID);
	});

	it("does not leave an enabled settings entry behind when materialization fails", async () => {
		serveRegistry([pinnedArchiveEntry(GOOD_SHA)]);
		servedZip = OTHER_ZIP;
		await expect(
			installRegistryPlugin("registry-smoke", "user"),
		).rejects.toThrow();

		const settings = getSettingsForSource("userSettings");
		expect(settings?.enabledPlugins?.[REGISTRY_ID]).toBeUndefined();
		const settingsFile = await readFile(
			join(configDir, "settings.json"),
			"utf8",
		);
		expect(settingsFile).not.toContain(REGISTRY_ID);
	});

	it("surfaces a rollback settings-write failure instead of failing silently", async () => {
		serveRegistry([pinnedArchiveEntry(GOOD_SHA)]);
		servedZip = OTHER_ZIP;
		// Fail only the rollback write: the enable write happens before
		// materialization, so lock the settings file and its directory from
		// inside the archive-download mock (which runs between the two
		// settings writes). Both locks are needed: a read-only dir alone is
		// bypassed by the non-atomic fallback write to the existing file.
		const { chmodSync } = await import("node:fs");
		const settingsPath = join(configDir, "settings.json");
		onArchiveFetch = () => {
			chmodSync(settingsPath, 0o444);
			chmodSync(configDir, 0o555);
		};
		try {
			await expect(
				installRegistryPlugin("registry-smoke", "user"),
			).rejects.toThrow(/rollback|restore|could not restore/i);
		} finally {
			onArchiveFetch = null;
			chmodSync(configDir, 0o755);
			chmodSync(settingsPath, 0o644);
		}
	});
});
