import { logForDebugging } from "../debug.js";
import type { RegistryEntry, RegistryIndex } from "./registryIndex.js";
import { fetchRegistryIndexForInstall } from "./registryIndex.js";
import {
    PluginMarketplaceEntrySchema,
    type PluginMarketplaceEntry,
    type PluginSource,
} from "./schemas.js";

export const REGISTRY_MARKETPLACE_NAME = "fusion-plugins-ecosystem";
const FULL_GIT_SHA = /^[a-f0-9]{40}$/;
const ARCHIVE_SHA256 = /^[0-9a-f]{64}$/;

export function resolveRegistryEntry(
    index: RegistryIndex,
    name: string,
): RegistryEntry {
    const matches = index.plugins.filter((entry) => entry.name === name);
    if (matches.length === 0) {
        throw new Error(`Registry plugin "${name}" was not found`);
    }
    if (matches.length > 1) {
        throw new Error(
            `Registry plugin "${name}" is ambiguous: ${matches.length} entries share this name`,
        );
    }
    return matches[0];
}

export function registryPluginId(entry: RegistryEntry): string {
    return `${entry.name}@${REGISTRY_MARKETPLACE_NAME}`;
}

export async function resolveRegistryPlugin(name: string): Promise<{
    entry: PluginMarketplaceEntry;
    pluginId: string;
}> {
    const index = await fetchRegistryIndexForInstall();
    const registryEntry = resolveRegistryEntry(index, name);
    return {
        entry: toRegistryMarketplaceEntry(registryEntry),
        pluginId: registryPluginId(registryEntry),
    };
}

export function toRegistryMarketplaceEntry(
    entry: RegistryEntry,
): PluginMarketplaceEntry {
    const source = validatedSource(entry);
    const result = PluginMarketplaceEntrySchema().safeParse({
        name: entry.name,
        version: entry.version,
        description: entry.description,
        category: entry.category,
        source,
    });
    if (!result.success) {
        logForDebugging(
            `[registry] invalid install entry ${entry.name}: ${result.error.message}`,
        );
        throw new Error(
            `Registry plugin "${entry.name}" has invalid immutable source metadata: ${result.error.message}`,
        );
    }
    return result.data;
}

function validatedSource(entry: RegistryEntry): PluginSource {
    const source = entry.source as Record<string, unknown> | undefined;
    if (!source || typeof source !== "object") {
        throw validationError(entry.name, "an immutable remote source");
    }

    if (source.type === "git" || source.type === "github") {
        if (
            typeof source.sha !== "string" ||
            !FULL_GIT_SHA.test(source.sha)
        ) {
            throw validationError(
                entry.name,
                "source.sha to be a full 40-character lowercase commit SHA",
            );
        }
        if (source.type === "github") {
            return {
                source: "github",
                repo: source.repo as string,
                sha: source.sha,
            };
        }
        return {
            source: "url",
            url: source.url as string,
            sha: source.sha,
        };
    }

    if (source.type === "archive") {
        if (
            typeof source.sha256 !== "string" ||
            !ARCHIVE_SHA256.test(source.sha256)
        ) {
            throw validationError(
                entry.name,
                "source.sha256 to be a 64-character lowercase hexadecimal archive SHA-256; top-level sha256 is not accepted",
            );
        }
        return {
            source: "archive",
            url: source.url as string,
            sha256: source.sha256,
            rootDir: source.rootDir as string | undefined,
        };
    }

    throw validationError(
        entry.name,
        "an immutable pinned git, github, git-subdir, or archive source",
    );
}

function validationError(name: string, requirement: string): Error {
    const message = `Registry plugin "${name}" requires ${requirement}`;
    logForDebugging(`[registry] ${message}`);
    return new Error(message);
}
