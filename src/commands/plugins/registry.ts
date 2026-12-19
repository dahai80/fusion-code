import chalk from "chalk";
import { installResolvedPlugin } from "../../utils/plugins/pluginInstallationHelpers.js";
import { resolveRegistryPlugin } from "../../utils/plugins/registryInstall.js";
import { logForDebugging } from "../../utils/debug.js";

export type RegistryInstallScope = "user" | "project" | "local";

export function parseRegistryInstallArgs(args: string): {
    name: string;
    scope: RegistryInstallScope;
} {
    const tokens = args.trim().split(/\s+/).filter(Boolean);
    let scope: RegistryInstallScope = "user";
    const names: string[] = [];
    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index];
        if (token === "--scope") {
            index += 1;
            scope = parseScope(tokens[index]);
            continue;
        }
        if (token.startsWith("--scope=")) {
            scope = parseScope(token.slice("--scope=".length));
            continue;
        }
        names.push(token);
    }
    if (names.length !== 1) {
        throw new Error("Usage: /plugins install <name> [--scope=user|project|local]");
    }
    return { name: names[0], scope };
}

export async function previewRegistryPlugin(
    name: string,
): Promise<{ type: "text"; value: string }> {
    const { entry, pluginId } = await resolveRegistryPlugin(name);
    const source = typeof entry.source === "string"
        ? entry.source
        : JSON.stringify(entry.source);
    const lines = [
        chalk.bold.cyan(pluginId),
        `  ${chalk.bold("Version:")} ${entry.version ?? "unspecified"}`,
        `  ${chalk.bold("Description:")} ${entry.description ?? "none"}`,
        `  ${chalk.bold("Source:")} ${source}`,
        `  ${chalk.bold("Declared commands:")} ${formatList(entry.commands)}`,
        `  ${chalk.bold("Declared agents:")} ${formatList(entry.agents)}`,
        `  ${chalk.bold("Declared MCP servers:")} ${formatList(entry.mcpServers)}`,
        chalk.yellow(
            "  Registry declarations are untrusted. The downloaded manifest is validated when loaded in a fresh process.",
        ),
    ];
    logForDebugging(`[registry] previewed ${pluginId}`);
    return { type: "text", value: lines.join("\n") };
}

export async function installRegistryPlugin(
    name: string,
    scope: RegistryInstallScope,
): Promise<{ type: "text"; value: string }> {
    const { entry, pluginId } = await resolveRegistryPlugin(name);
    const result = await installResolvedPlugin({ pluginId, entry, scope });
    if (result.ok !== true) {
        const failure = result as { reason: string; message?: string };
        throw new Error(
            `Registry installation failed for ${pluginId}: ${failure.message ?? failure.reason}`,
        );
    }
    logForDebugging(`[registry] installed ${pluginId} at ${scope} scope`);
    return {
        type: "text",
        value: `Installed ${pluginId} at ${scope} scope. Reload plugins or start a new process before use.`,
    };
}

function parseScope(value: string | undefined): RegistryInstallScope {
    if (value === "user" || value === "project" || value === "local") {
        return value;
    }
    throw new Error("Invalid scope; expected user, project, or local");
}

function formatList(value: unknown): string {
    if (Array.isArray(value)) return value.length ? value.join(", ") : "none";
    if (value && typeof value === "object") {
        const keys = Object.keys(value);
        return keys.length ? keys.join(", ") : "none";
    }
    if (typeof value === "string" && value) return value;
    return "none";
}
