import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const previewRegistryPlugin = mock(async (_name: string) => ({
    type: "text" as const,
    value: "fixture preview",
}));
const installRegistryPlugin = mock(async (_name: string, _scope: string) => ({
    type: "text" as const,
    value: "fixture installed",
}));
const installPlugin = mock(async (_name: string, _scope: string) => undefined);
mock.module("../../commands/plugins/registry.js", () => ({
    previewRegistryPlugin,
    installRegistryPlugin,
}));
mock.module("../../services/plugins/index.js", () => ({
    installPlugin,
    VALID_INSTALLABLE_SCOPES: ["user", "project", "local"],
    VALID_UPDATE_SCOPES: ["user", "project", "local"],
}));
mock.module("../../services/analytics/index.js", () => ({
    logEvent: mock(() => undefined),
}));

const exit = mock((_code?: number): never => undefined as never);
const consoleLog = mock((..._args: unknown[]) => undefined);

// cliError terminates the real process; emulate that so code after a failed
// validation cannot run under test. cliOk sits at the end of success paths,
// so recording without throwing is enough there.
mock.module("../../cli/exit.js", () => ({
    cliError: (message?: string) => {
        if (message) console.error(message);
        exit(1);
        throw new Error(`cliError exit: ${message ?? ""}`);
    },
    cliOk: (message?: string) => {
        if (message) consoleLog(message);
        return exit(0);
    },
}));

import {
    pluginDiscoverHandler,
    pluginInstallHandler,
    pluginPreviewHandler,
} from "../../cli/handlers/plugins.js";
import { discoverPlugins } from "../../commands/plugins/discover.js";

let tempDir: string;
let server: ReturnType<typeof Bun.serve>;

beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "fusion-registry-cli-"));
    process.env.FUSION_CODE_CONFIG_DIR = tempDir;
    server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
            return Response.json({
                version: 1,
                plugins: [
                    {
                        name: "fixture-plugin",
                        description: "Pinned fixture plugin",
                        version: "1.0.0",
                        source: {
                            type: "archive",
                            url: "https://example.com/plugin.tgz",
                            sha256: "a".repeat(64),
                        },
                    },
                ],
            });
        },
    });
    process.env.FUSION_CODE_PLUGIN_REGISTRY_URL = `http://127.0.0.1:${server.port}/registry.json`;
    previewRegistryPlugin.mockClear();
    installRegistryPlugin.mockClear();
    installPlugin.mockClear();
    exit.mockClear();
    consoleLog.mockClear();
});

afterEach(async () => {
    server.stop(true);
    await rm(tempDir, { recursive: true, force: true });
    delete process.env.FUSION_CODE_CONFIG_DIR;
    delete process.env.FUSION_CODE_PLUGIN_REGISTRY_URL;
});

describe("registry plugin CLI", () => {
    it("discovers plugins through the real registry and exits zero", async () => {
        await pluginDiscoverHandler("fixture");
        const result = await discoverPlugins({ query: "fixture", source: "all" });
        expect(result.value).toContain("fixture-plugin");
        expect(consoleLog).toHaveBeenCalled();
        expect(exit).toHaveBeenCalledWith(0);
    });

    it("previews the exact named registry plugin", async () => {
        await pluginPreviewHandler("fixture-plugin");
        expect(previewRegistryPlugin).toHaveBeenCalledWith("fixture-plugin");
        expect(consoleLog).toHaveBeenCalledWith("fixture preview");
        expect(exit).toHaveBeenCalledWith(0);
    });

    it("routes only --registry installs to the registry service", async () => {
        await pluginInstallHandler("fixture-plugin", {
            registry: true,
            scope: "project",
        });
        await pluginInstallHandler("legacy@marketplace", { scope: "user" });
        expect(installRegistryPlugin).toHaveBeenCalledWith("fixture-plugin", "project");
        expect(installPlugin).toHaveBeenCalledWith("legacy@marketplace", "user");
        expect(installRegistryPlugin).toHaveBeenCalledTimes(1);
        expect(exit).toHaveBeenNthCalledWith(1, 0);
    });

    it("rejects invalid scopes and unsupported cowork mode nonzero", async () => {
        await pluginInstallHandler("fixture-plugin", {
            registry: true,
            scope: "invalid",
        }).catch(() => undefined);
        await pluginInstallHandler("fixture-plugin", {
            registry: true,
            cowork: true,
        }).catch(() => undefined);
        expect(installRegistryPlugin).not.toHaveBeenCalled();
        expect(exit).toHaveBeenCalledTimes(2);
        expect(exit).toHaveBeenNthCalledWith(1, 1);
        expect(exit).toHaveBeenNthCalledWith(2, 1);
    });

    it("returns nonzero instead of success when registry resolution fails", async () => {
        previewRegistryPlugin.mockRejectedValueOnce(new Error("Registry unavailable"));
        await pluginPreviewHandler("fixture-plugin").catch(() => undefined);
        expect(exit).toHaveBeenCalledWith(1);
    });
});
