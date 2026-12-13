import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
    FULL_TOOLS,
    MEDIUM_TOOLS,
    CORE_TOOLS,
    getMlxToolFilterForModel,
    parseModelSizeB,
} from "../../utils/mlxToolTiers";

// Tier-spec v1.0.0 conformance suite (evolution plan P3.2). Pins the runtime
// mlxToolTiers behavior to the published table in docs/tier-spec/ — the
// spec, the schema, the JSON instance, and the runtime cannot drift apart.

const DOCS = join(import.meta.dir, "..", "..", "..", "docs", "tier-spec");
const table = JSON.parse(readFileSync(join(DOCS, "tiers.json"), "utf8")) as {
    specVersion: string;
    tiers: Array<{ name: string; maxParamsB: number | null; tools: string[] }>;
};
const schema = JSON.parse(
    readFileSync(join(DOCS, "tiers.schema.json"), "utf8"),
) as Record<string, unknown>;

// Minimal JSON-Schema validator for the subset the tier schema uses
// (no new runtime dependency — the schema is deliberately small).
type SchemaNode = Record<string, unknown>;
function validate(value: unknown, sch: SchemaNode): string[] {
    const errors: string[] = [];
    // Schema scalar fields are JSON Schema primitives — coerce once so the
    // comparisons below stay on concrete types instead of unknown.
    const typeSpec = sch.type;
    const types: string[] = Array.isArray(typeSpec)
        ? typeSpec.map(String)
        : typeSpec !== undefined
          ? [String(typeSpec)]
          : [];
    const actual = Array.isArray(value)
        ? "array"
        : value === null
          ? "null"
          : typeof value;
    if (typeSpec !== undefined && !types.includes(actual)) {
        errors.push(`type: expected ${types.join("|")}, got ${actual}`);
        return errors;
    }
    if (typeof value === "string") {
        const minLength = sch.minLength as number | undefined;
        if (minLength !== undefined && value.length < minLength)
            errors.push(`minLength: ${value.length} < ${minLength}`);
        const pattern = sch.pattern as string | undefined;
        if (pattern !== undefined && !new RegExp(pattern).test(value))
            errors.push(`pattern: ${value} !~ ${pattern}`);
    }
    const exclusiveMinimum = sch.exclusiveMinimum as number | undefined;
    if (typeof value === "number" && exclusiveMinimum !== undefined) {
        if (value <= exclusiveMinimum)
            errors.push(`exclusiveMinimum: ${value} <= ${exclusiveMinimum}`);
    }
    if (Array.isArray(value)) {
        const minItems = sch.minItems as number | undefined;
        if (minItems !== undefined && value.length < minItems)
            errors.push(`minItems: ${value.length} < ${minItems}`);
        if (sch.uniqueItems && new Set(value).size !== value.length)
            errors.push("uniqueItems violated");
        const items = sch.items as SchemaNode | undefined;
        if (items) {
            value.forEach((item, i) => {
                errors.push(
                    ...validate(item, items).map(
                        (e) => `[${i}].${e}`,
                    ),
                );
            });
        }
    }
    if (actual === "object" && sch.type === "object") {
        for (const key of (sch.required as string[] | undefined) ?? []) {
            if (!(key in (value as object)))
                errors.push(`required: missing ${key}`);
        }
        for (const [key, sub] of Object.entries((sch.properties as SchemaNode | undefined) ?? {})) {
            if (key in (value as object)) {
                errors.push(
                    ...validate(
                        (value as Record<string, unknown>)[key],
                        sub as SchemaNode,
                    ).map((e) => `${key}.${e}`),
                );
            }
        }
        if (sch.additionalProperties === false) {
            for (const key of Object.keys(value as object)) {
                if (!(key in ((sch.properties as SchemaNode | undefined) ?? {})))
                    errors.push(`additionalProperties: unexpected ${key}`);
            }
        }
    }
    return errors;
}

describe("tier-spec v1.0.0 conformance (P3.2)", () => {
    test("published tier table passes the JSON schema", () => {
        expect(validate(table, schema)).toEqual([]);
    });

    test("schema rejects a malformed table (bounds, chain fields)", () => {
        const bad = {
            specVersion: "1.0.0",
            tiers: [{ name: "core", maxParamsB: -1, tools: ["Read"] }],
        };
        expect(validate(bad, schema).length).toBeGreaterThan(0);
        const noTools = {
            specVersion: "1.0.0",
            tiers: [{ name: "core", maxParamsB: 2 }],
        };
        expect(validate(noTools, schema).length).toBeGreaterThan(0);
    });

    test("tool sets form a superset chain (core ⊆ medium ⊆ full)", () => {
        for (const tool of CORE_TOOLS) {
            expect(MEDIUM_TOOLS.has(tool)).toBe(true);
        }
        for (const tool of MEDIUM_TOOLS) {
            expect(FULL_TOOLS.has(tool)).toBe(true);
        }
    });

    test("table structure: exactly one unbounded tier, bounds ascending", () => {
        const nulls = table.tiers.filter((t) => t.maxParamsB === null);
        expect(nulls).toHaveLength(1);
        const bounds = table.tiers
            .map((t) => t.maxParamsB)
            .filter((b): b is number => b !== null);
        for (let i = 1; i < bounds.length; i++) {
            const prev = bounds[i - 1];
            const curr = bounds[i];
            if (prev === undefined || curr === undefined) continue;
            expect(curr).toBeGreaterThan(prev);
        }
    });

    test("runtime tier sets match the published table exactly", () => {
        const runtimeSets: Record<string, Set<string>> = {
            core: CORE_TOOLS,
            medium: MEDIUM_TOOLS,
            full: FULL_TOOLS,
        };
        for (const tier of table.tiers) {
            const runtime = runtimeSets[tier.name];
            expect(runtime).toBeDefined();
            expect([...runtime].sort()).toEqual([...tier.tools].sort());
        }
    });

    test("size parsing follows §1 (numeric, decimal, word boundary)", () => {
        expect(parseModelSizeB("qwen2.5-coder-3b-instruct")).toBe(3);
        expect(parseModelSizeB("llama-0.6b")).toBe(0.6);
        expect(parseModelSizeB("qwen2.5-coder-32b-instruct")).toBe(32);
        // #222 regression: "14b" must not substring-match "1b".
        expect(parseModelSizeB("qwen2.5-14b-instruct")).toBe(14);
        // "4bit" has no word boundary after "4b".
        expect(parseModelSizeB("foo-4bit")).toBe(null);
        expect(parseModelSizeB("glm-4.5-air")).toBe(null);
    });

    test("tier selection follows §2 (boundaries + unknown → full)", () => {
        const names = (s: Set<string>) => [...s].sort().join(",");
        const tableBySize = (sizeB: number | null): string => {
            const fallback = table.tiers.find((t) => t.maxParamsB === null);
            if (!fallback) throw new Error("no null-maxParamsB fallback tier");
            let chosen = fallback;
            if (sizeB !== null) {
                for (const t of table.tiers) {
                    if (t.maxParamsB !== null && sizeB <= t.maxParamsB) {
                        chosen = t;
                        break;
                    }
                }
            }
            return [...chosen.tools].sort().join(",");
        };
        for (const id of [
            "llama-0.6b",
            "q-2b",
            "q-2.1b",
            "q-9b",
            "q-9.1b",
            "q-14b",
            "q-32b",
            "glm-4.5-air",
            "foo-4bit",
        ]) {
            const runtime = names(getMlxToolFilterForModel(id));
            const size = parseModelSizeB(id);
            expect(`${id}: ${runtime}`).toBe(`${id}: ${tableBySize(size)}`);
        }
        // Spot-check the boundary semantics directly.
        expect(getMlxToolFilterForModel("q-2b")).toBe(CORE_TOOLS);
        expect(getMlxToolFilterForModel("q-2.1b")).toBe(MEDIUM_TOOLS);
        expect(getMlxToolFilterForModel("q-9b")).toBe(MEDIUM_TOOLS);
        expect(getMlxToolFilterForModel("q-9.1b")).toBe(FULL_TOOLS);
        expect(getMlxToolFilterForModel("glm-4.5-air")).toBe(FULL_TOOLS);
    });
});
