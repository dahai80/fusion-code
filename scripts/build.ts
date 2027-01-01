import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const pkg = (await Bun.file(
	new URL("../package.json", import.meta.url),
).json()) as {
	name: string;
	version: string;
};

const args = process.argv.slice(2);
const compile = args.includes("--compile");
const dev = args.includes("--dev");
// --node-bundle: emit a plain JS ESM bundle that runs under a system node
// (used to package the CLI as a kernel.js rawfile for the HarmonyOS HAP,
// where the kernel is booted in-process via fork + node::Start).
const nodeBundle = args.includes("--node-bundle");

// P1-30: fullExperimentalFeatures — regenerated from the 90 unique feature('X')
// call sites in src/. `--feature-set=dev-full` now flips ALL flags the bundle
// references, so dead-code-eliminated experimental paths actually compile in.
// Keep this list in sync: re-run `grep -rhoE "feature\(\"[A-Z_]+\"\)" src/ | sort -u`
// when adding new feature() gates. Sorted alphabetically for stable diffs.
// P1-4 (audit R10): kept in sync by scripts/check-feature-flags.ts (CI gate).
const fullExperimentalFeatures = [
	"TEAMMEM",
	"ABLATION_BASELINE",
	"AGENT_MEMORY_SNAPSHOT",
	"AGENT_TRIGGERS",
	"ANTI_DISTILLATION_CC",
	"AUTO_THEME",
	"AWAY_SUMMARY",
	"BASH_CLASSIFIER",
	"BG_SESSIONS",
	"BREAK_CACHE_COMMAND",
	// BRIDGE_MODE dropped: remote-control subsystem (bridgeMain.ts) removed at
	// 0.2.0 release (784815b); 19 feature("BRIDGE_MODE") gates wrap the dead
	// import at cli.tsx:239 / main.tsx:5652. Force-enabling it in dev-full made
	// the import non-DCE'd → unresolved → build:dev:full broken. Keep it off
	// everywhere (already off by default) so dev-full compiles. If remote-
	// control is reintroduced, restore the flag AND the bridgeMain module.
	"BUDDY",
	"BUILTIN_EXPLORE_PLAN_AGENTS",
	"BYOC_ENVIRONMENT_RUNNER",
	"CACHED_MICROCOMPACT",
	"CAPABILITY_MANIFEST",
	"CCR_AUTO_CONNECT",
	"CCR_MIRROR",
	"CHICAGO_MCP",
	"COMMIT_ATTRIBUTION",
	"COMPACTION_REMINDERS",
	"CONNECTOR_TEXT",
	"CONTEXT_COLLAPSE",
	"COORDINATOR_MODE",
	"COWORKER_TYPE_TELEMETRY",
	"DIRECT_CONNECT",
	"DUMP_CONFIG",
	"DUMP_SYSTEM_PROMPT",
	"EXPERIMENTAL_SKILL_SEARCH",
	"EXTRACT_MEMORIES",
	"FORK_SUBAGENT",
	"HARD_FAIL",
	"HISTORY_PICKER",
	"HISTORY_SNIP",
	"HOOK_PROMPTS",
	"IS_LIBC_GLIBC",
	"IS_LIBC_MUSL",
	"KAIROS",
	"KAIROS_BRIEF",
	"KAIROS_CHANNELS",
	"KAIROS_GITHUB_WEBHOOKS",
	"KAIROS_PUSH_NOTIFICATION",
	"LLM_ADAPTER_SEAM",
	"MCP_RICH_OUTPUT",
	"MCP_SKILLS",
	"MEMORY_SHAPE_TELEMETRY",
	"MESSAGE_ACTIONS",
	"MONITOR_TOOL",
	"NATIVE_CLIPBOARD_IMAGE",
	"NEW_INIT",
	"OVERFLOW_TEST_TOOL",
	"PERFETTO_TRACING",
	"POWERSHELL_AUTO_MODE",
	"PROACTIVE",
	"PROMPT_CACHE_BREAK_DETECTION",
	"QUICK_SEARCH",
	"REACTIVE_COMPACT",
	"REVIEW_ARTIFACT",
	"RUN_SKILL_GENERATOR",
	"SELF_HOSTED_RUNNER",
	"SESSION_SKILLS",
	"SHOT_STATS",
	"SKILL_IMPROVEMENT",
	"SLOW_OPERATION_LOGGING",
	"STREAMLINED_OUTPUT",
	"TEMPLATES",
	"TELEMETRY",
	"TERMINAL_PANEL",
	"TOKEN_BUDGET",
	"TRANSCRIPT_CLASSIFIER",
	"TREE_SITTER_BASH",
	"TREE_SITTER_BASH_SHADOW",
	"UDS_INBOX",
	"ULTRAPLAN",
	"ULTRATHINK",
	"UNATTENDED_RETRY",
	"VERIFICATION_AGENT",
	"VOICE_MODE",
	"WEB_BROWSER_TOOL",
	"WORKFLOW_SCRIPTS",
] as const;

function runCommand(cmd: string[]): string | null {
	const proc = Bun.spawnSync({
		cmd,
		cwd: process.cwd(),
		stdout: "pipe",
		stderr: "pipe",
	});

	if (proc.exitCode !== 0) {
		return null;
	}

	return new TextDecoder().decode(proc.stdout).trim() || null;
}

function getDevVersion(baseVersion: string): string {
	const timestamp = new Date().toISOString();
	const date = timestamp.slice(0, 10).replaceAll("-", "");
	const time = timestamp.slice(11, 19).replaceAll(":", "");
	const sha =
		runCommand(["git", "rev-parse", "--short=8", "HEAD"]) ?? "unknown";
	return `${baseVersion}-dev.${date}.t${time}.sha${sha}`;
}

function getVersionChangelog(): string {
	return (
		runCommand(["git", "log", "--format=%h %s", "-20"]) ??
		"Local development build"
	);
}

const defaultFeatures = ["VOICE_MODE", "WORKFLOW_SCRIPTS"]; // P0-3 graduation (#531): workflow runtime in the default build
const featureSet = new Set(defaultFeatures);
// Release automation: --target=<bun-target> cross-compiles for another
// platform (e.g. bun-darwin-x64 from an arm64 runner). Default "bun" = host
// target, byte-identical to the previous behavior.
let compileTarget = "bun";
for (let i = 0; i < args.length; i += 1) {
	const arg = args[i];
	if (arg === "--feature-set" && args[i + 1]) {
		if (args[i + 1] === "dev-full") {
			for (const feature of fullExperimentalFeatures) {
				featureSet.add(feature);
			}
		}
		i += 1;
		continue;
	}
	if (arg === "--feature-set=dev-full") {
		for (const feature of fullExperimentalFeatures) {
			featureSet.add(feature);
		}
		continue;
	}
	if (arg === "--feature" && args[i + 1]) {
		const feature = args[i + 1];
		if (feature) featureSet.add(feature);
		i += 1;
		continue;
	}
	if (arg.startsWith("--feature=")) {
		featureSet.add(arg.slice("--feature=".length));
	}
	if (arg.startsWith("--target=")) {
		compileTarget = arg.slice("--target=".length);
	}
}
const features = [...featureSet];

const targetSuffix =
	compileTarget !== "bun" ? `-${compileTarget.replace(/^bun-/, "")}` : "";
const outfile = nodeBundle
	? "./dist/kernel-bundle.mjs"
	: compile
		? dev
			? `./dist/fusion-code-dev${targetSuffix}`
			: `./dist/fusion-code${targetSuffix}`
		: dev
			? "./fusion-code-dev"
			: "./fusion-code";
const buildTime = new Date().toISOString();
const version = dev ? getDevVersion(pkg.version) : pkg.version;

const outDir = dirname(outfile);
if (outDir !== ".") {
	mkdirSync(outDir, { recursive: true });
}

// @pondwader/socks5-server was dropped during div-anthropic dep slim. The
// vendored sandbox-runtime socks-proxy.js lazy-imports it; externalizing keeps
// the build from hard-failing when the vendored file is present, and the lazy
// import + fail-open path throws a clear error if the SOCKS proxy feature is
// ever invoked without the dep. syntax-highlight libs (highlight.js +
// cli-highlight) stay BUNDLED so the compiled binary keeps code highlighting
// (user requirement: "还是要保留代码高亮，否则开发者不会用的").
const externals = [
	"@ant/*",
	"audio-capture-napi",
	"image-processor-napi",
	"modifiers-napi",
	"url-handler-napi",
	"@pondwader/socks5-server",
];

const defines = {
	"process.env.USER_TYPE": JSON.stringify("external"),
	"process.env.FUSION_CODE_FORCE_FULL_LOGO": JSON.stringify("true"),
	// NODE_ENV must be defined for BOTH modes: without a production define the
	// bundler keeps react.development.js, and every JSX element then allocates
	// a _debugStack Error + _debugTask + _store + _debugInfo that the ink tree
	// retains — measured ~2-3MB/turn live-heap growth in interactive sessions
	// (~500MB/h fleet-wide). Release builds previously ran React in dev mode.
	"process.env.NODE_ENV": JSON.stringify(dev ? "development" : "production"),
	...(dev
		? {
				"process.env.FUSION_CODE_EXPERIMENTAL_BUILD": JSON.stringify("true"),
			}
		: {}),
	"process.env.FUSION_CODE_VERIFY_PLAN": JSON.stringify("false"),
	"MACRO.VERSION": JSON.stringify(version),
	"MACRO.BUILD_TIME": JSON.stringify(buildTime),
	"MACRO.PACKAGE_URL": JSON.stringify(pkg.name),
	"MACRO.NATIVE_PACKAGE_URL": "undefined",
	"MACRO.FEEDBACK_CHANNEL": JSON.stringify("github"),
	"MACRO.ISSUES_EXPLAINER": JSON.stringify(
		"This reconstructed source snapshot excludes internal upstream issue-routing metadata.",
	),
	"MACRO.VERSION_CHANGELOG": JSON.stringify(
		dev ? getVersionChangelog() : "https://github.com/fusion-mlxs/fusion-code",
	),
} as const;

// --bytecode precompiles JS to V8/JSC bytecode embedded in the binary.
// Speeds cold start (~100-300ms) but nearly DOUBLES binary size (+72M: 71M→143M).
// Default OFF: binary-size priority over cold-start speed (fusion-code is a
// long-session REPL, cold start happens once). Opt back in with
// FUSION_CODE_BYTECODE=1 for the fast-start build. See memory: binary-size-reduce.
const useBytecode = ["1", "true", "yes"].includes(
	(process.env.FUSION_CODE_BYTECODE ?? "").toLowerCase(),
);

// --smol bakes Bun's low-memory JSC mode into the binary: the GC runs more
// often and the heap watermark stays far lower. Long REPL sessions otherwise
// pin 2-4GB RSS as JSC never returns freed 32MB bmalloc blocks to the OS —
// RSS sits at the historical high-water mark (measured 4.4GB after ~12h vs
// ~800MB with lighter churn). The CLI spends most wall time awaiting the LLM,
// so the throughput cost is negligible. Opt out with FUSION_CODE_NO_SMOL=1.
const useSmol = !["1", "true", "yes"].includes(
	(process.env.FUSION_CODE_NO_SMOL ?? "").toLowerCase(),
);

const cmd = ["bun", "build", "./src/entrypoints/cli.tsx"];
if (!nodeBundle) {
	// --compile embeds the Bun runtime; the node-target kernel bundle is a
	// plain .mjs meant to run under the in-process libnode on OHOS.
	cmd.push("--compile");
}
cmd.push(
	"--target",
	nodeBundle ? "node" : compileTarget,
	"--format",
	"esm",
	"--outfile",
	outfile,
	"--minify",
	"--packages",
	"bundle",
	"--conditions",
	"bun",
);
if (useBytecode) {
	cmd.push("--bytecode");
}

if (compile && useSmol && !nodeBundle) {
	cmd.push("--smol");
}

for (const external of externals) {
	cmd.push("--external", external);
}

for (const feature of features) {
	cmd.push(`--feature=${feature}`);
}

for (const [key, value] of Object.entries(defines)) {
	cmd.push("--define", `${key}=${value}`);
}

const proc = Bun.spawnSync({
	cmd,
	cwd: process.cwd(),
	stdout: "inherit",
	stderr: "inherit",
	env: {
		...process.env,
		// Bun's JSX transform picks jsxDEV vs jsx from the build process's own
		// NODE_ENV (--define cannot change the transform). A dev-NODE_ENV build
		// emits jsxDEV(type, props, key, isStaticChildren, source, self) calls,
		// which crash against the production runtime when NODE_ENV is later
		// defined as production for the bundle. Keep both in lockstep.
		NODE_ENV: dev ? "development" : "production",
	},
});

if (proc.exitCode !== 0) {
	process.exit(proc.exitCode ?? 1);
}

if (existsSync(outfile)) {
	chmodSync(outfile, 0o755);
}

// Debrand pass: remove residual upstream-brand strings that survive bundling.
// Two sources:
// 1. node_modules/playwright-core embeds CLAUDECODE / CLAUDE_CODE_AGENT_RULE_DISABLED
//    agent-detection env names and a ".claude/skills" install path. Patched in
//    place (idempotent) so the bundle never picks them up. A fresh `bun install`
//    restores the originals, so this runs on every build.
// 2. The Bun runtime embedded by --compile carries its own brand strings
//    (agent-mode detection, docs filename, native-modules list). These are
//    patched in the OUTPUT binary with same-length replacements (offsets and
//    sizes stay valid), then re-signed ad-hoc on macOS so arm64 launches.
const brandReplacements: Array<[string, string]> = [
	["CLAUDE_CODE_AGENT_RULE_DISABLED", "FUSION_CODE_AGENT_RULE_DISABLED"],
	["CLAUDECODE", "FUSIONCODE"],
	["claude", "fusion"],
	["CLAUDE", "FUSION"],
	["Claude", "Fusion"],
];

const playwrightFiles = [
	"node_modules/playwright-core/lib/coreBundle.js",
	"node_modules/playwright-core/lib/tools/cli-client/program.js",
];
for (const file of playwrightFiles) {
	if (!existsSync(file)) continue;
	const src = await Bun.file(file).text();
	let patched = src;
	for (const [from, to] of brandReplacements)
		patched = patched.split(from).join(to);
	patched = patched.split('".claude", "skills"').join('".fusion", "skills"');
	if (patched !== src) {
		await Bun.write(file, patched);
		console.log(`Debranded ${file}`);
	}
}

if (existsSync(outfile) && !dev && !nodeBundle) {
	const buf = Buffer.from(await Bun.file(outfile).arrayBuffer());
	let mutated = false;
	for (const [from, to] of brandReplacements) {
		if (from.length !== to.length) continue;
		const fromBytes = Buffer.from(from, "utf8");
		const toBytes = Buffer.from(to, "utf8");
		let idx = buf.indexOf(fromBytes);
		while (idx !== -1) {
			toBytes.copy(buf, idx);
			mutated = true;
			idx = buf.indexOf(fromBytes, idx + fromBytes.length);
		}
	}
	if (mutated) {
		await Bun.write(outfile, buf);
		chmodSync(outfile, 0o755);
		if (process.platform === "darwin") {
			const sign = Bun.spawnSync(["codesign", "-f", "-s", "-", outfile]);
			if (sign.exitCode !== 0) {
				console.error("codesign failed; binary may not launch on arm64");
				process.exit(sign.exitCode ?? 1);
			}
		} else if (compileTarget.startsWith("bun-darwin")) {
			// A darwin binary byte-patched on a non-darwin host keeps its stale
			// embedded signature: the kernel SIGKILLs it at exec (issue #599).
			// ldid -S rewrites the ad-hoc CodeDirectory over the current bytes;
			// the arm64 kernel accepts the result (verified: executes fine).
			const ldid = Bun.spawnSync(["ldid", "-S", outfile]);
			if (ldid.exitCode !== 0) {
				console.error(
					"ldid re-sign failed; patched darwin binary will be SIGKILLed on macOS (issue #599)",
				);
				process.exit(ldid.exitCode ?? 1);
			}
			console.log(`Re-signed ${outfile} with ldid`);
		}
		console.log(`Debranded ${outfile}`);
	}
}

console.log(`Built ${outfile}`);
