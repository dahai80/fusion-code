import { describe, expect, it } from "bun:test";
import { RegistryIndexSchema } from "../../utils/plugins/registryIndex.js";
import {
    registryPluginId,
    resolveRegistryEntry,
    toRegistryMarketplaceEntry,
} from "../../utils/plugins/registryInstall.js";

const GIT_SHA = "0123456789abcdef0123456789abcdef01234567";
const ARCHIVE_SHA = "a".repeat(64);

function indexWith(entries: unknown[]) {
    return RegistryIndexSchema.parse({ schemaVersion: 0, plugins: entries });
}

describe("registry install source validation", () => {
    it("normalizes a pinned GitHub source and assigns its registry plugin ID", () => {
        const entry = resolveRegistryEntry(
            indexWith([
                {
                    name: "registry-smoke",
                    version: "1.2.3",
                    description: "Registry fixture",
                    source: {
                        type: "github",
                        repo: "dahai80/registry-smoke",
                        sha: GIT_SHA,
                    },
                },
            ]),
            "registry-smoke",
        );

        expect(toRegistryMarketplaceEntry(entry)).toEqual({
            name: "registry-smoke",
            version: "1.2.3",
            description: "Registry fixture",
            strict: true,
            source: {
                source: "github",
                repo: "dahai80/registry-smoke",
                sha: GIT_SHA,
            },
        });
        expect(registryPluginId(entry)).toBe(
            "registry-smoke@fusion-plugins-ecosystem",
        );
    });

    it("normalizes legacy git sources and requires canonical archive SHA-256", () => {
        const gitEntry = resolveRegistryEntry(
            indexWith([
                {
                    name: "git-fixture",
                    source: {
                        type: "git",
                        url: "https://example.com/git-fixture.git",
                        sha: GIT_SHA,
                    },
                },
            ]),
            "git-fixture",
        );
        expect(toRegistryMarketplaceEntry(gitEntry).source).toEqual({
            source: "url",
            url: "https://example.com/git-fixture.git",
            sha: GIT_SHA,
        });

        const archiveEntry = resolveRegistryEntry(
            indexWith([
                {
                    name: "archive-fixture",
                    source: {
                        type: "archive",
                        url: "https://example.com/archive-fixture.zip",
                        sha256: ARCHIVE_SHA,
                    },
                },
            ]),
            "archive-fixture",
        );
        expect(toRegistryMarketplaceEntry(archiveEntry).source).toEqual({
            source: "archive",
            url: "https://example.com/archive-fixture.zip",
            sha256: ARCHIVE_SHA,
        });
    });

    const invalidEntries: Array<{
        label: string;
        entry: unknown;
        message: RegExp;
    }> = [
        {
            label: "local source",
            entry: { name: "bad-plugin", source: "./local" },
            message: /bad-plugin.*immutable|immutable.*bad-plugin/i,
        },
        {
            label: "directory source",
            entry: {
                name: "bad-plugin",
                source: { type: "directory", path: "/tmp/plugin" },
            },
            message: /bad-plugin.*immutable|immutable.*bad-plugin/i,
        },
        {
            label: "npm source",
            entry: {
                name: "bad-plugin",
                source: { type: "npm", package: "bad-plugin" },
            },
            message: /bad-plugin.*immutable|immutable.*bad-plugin/i,
        },
        {
            label: "pip source",
            entry: {
                name: "bad-plugin",
                source: { type: "pip", package: "bad-plugin" },
            },
            message: /bad-plugin.*immutable|immutable.*bad-plugin/i,
        },
        {
            label: "missing git SHA",
            entry: {
                name: "bad-plugin",
                source: { type: "github", repo: "dahai80/bad-plugin" },
            },
            message: /bad-plugin.*sha|sha.*bad-plugin/i,
        },
        {
            label: "short git SHA",
            entry: {
                name: "bad-plugin",
                source: {
                    type: "github",
                    repo: "dahai80/bad-plugin",
                    sha: "0123456",
                },
            },
            message: /bad-plugin.*sha|sha.*bad-plugin/i,
        },
        {
            label: "uppercase git SHA",
            entry: {
                name: "bad-plugin",
                source: {
                    type: "github",
                    repo: "dahai80/bad-plugin",
                    sha: GIT_SHA.toUpperCase(),
                },
            },
            message: /bad-plugin.*sha|sha.*bad-plugin/i,
        },
        {
            label: "missing archive SHA",
            entry: {
                name: "bad-plugin",
                source: {
                    type: "archive",
                    url: "https://example.com/bad-plugin.zip",
                },
            },
            message: /bad-plugin.*sha256|sha256.*bad-plugin/i,
        },
        {
            label: "top-level-only archive SHA",
            entry: {
                name: "bad-plugin",
                sha256: ARCHIVE_SHA,
                source: {
                    type: "archive",
                    url: "https://example.com/bad-plugin.zip",
                },
            },
            message: /bad-plugin.*source\.sha256|source\.sha256.*bad-plugin/i,
        },
    ];

    for (const { label, entry, message } of invalidEntries) {
        it(`rejects ${label} before installation`, () => {
            expect(() =>
                toRegistryMarketplaceEntry(
                    RegistryIndexSchema.parse({ plugins: [entry] }).plugins[0],
                ),
            ).toThrow(message);
        });
    }

    it("rejects unknown names and ambiguous duplicates", () => {
        const entry = {
            name: "duplicate",
            source: {
                type: "github",
                repo: "dahai80/duplicate",
                sha: GIT_SHA,
            },
        };
        const index = indexWith([entry, entry]);
        expect(() => resolveRegistryEntry(index, "missing")).toThrow(/missing/);
        expect(() => resolveRegistryEntry(index, "duplicate")).toThrow(
            /duplicate.*ambiguous|ambiguous.*duplicate/i,
        );
    });
});
