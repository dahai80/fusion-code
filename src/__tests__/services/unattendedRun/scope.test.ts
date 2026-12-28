import { describe, expect, test } from "bun:test";
import {
	findSecrets,
	outOfScopeFiles,
} from "src/services/unattendedRun/scope.js";

const node = {
	id: "n1",
	title: "t",
	scopeGlobs: ["src/**"],
	dependsOn: [],
	acceptanceCommands: ["bun test"],
};

describe("outOfScopeFiles", () => {
	test("files under globs pass", () => {
		expect(outOfScopeFiles(["src/a.ts", "src/deep/b.ts"], node)).toEqual([]);
	});

	test("files outside globs are violations", () => {
		const violations = outOfScopeFiles(["src/a.ts", "docs/x.md"], node);
		expect(violations).toEqual(["docs/x.md"]);
	});

	test("bare glob matches basename anywhere", () => {
		const packageNode = { ...node, scopeGlobs: ["package.json"] };
		expect(outOfScopeFiles(["pkg/package.json"], packageNode)).toEqual([]);
		expect(outOfScopeFiles(["pkg/other.json"], packageNode)).toEqual([
			"pkg/other.json",
		]);
	});

	test("question-mark wildcard", () => {
		const n = { ...node, scopeGlobs: ["src/file?.ts"] };
		expect(outOfScopeFiles(["src/file1.ts"], n)).toEqual([]);
		expect(outOfScopeFiles(["src/file10.ts"], n)).toEqual(["src/file10.ts"]);
	});
});

describe("findSecrets", () => {
	test("added private key block is flagged", () => {
		const hits = findSecrets(
			["@@ -1,2 +1,3 @@", " context", "+-----BEGIN RSA PRIVATE KEY-----"].join(
				"\n",
			),
		);
		expect(hits).toHaveLength(1);
		expect(hits[0].kind).toContain("private key");
	});

	test("added API key is flagged, removed line is not", () => {
		const hits = findSecrets(
			["-sk-abcdefghijklmnop1234", "+sk-abcdefghijklmnop1234"].join("\n"),
		);
		expect(hits).toHaveLength(1);
	});

	test("clean diff has no hits", () => {
		expect(findSecrets("+const x = 42;\n+export default x;")).toEqual([]);
	});

	test("aws and jwt patterns flagged", () => {
		const hits = findSecrets(
			[
				"+id=AKIAIOSFODNN7EXAMPLE",
				"+token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig",
			].join("\n"),
		);
		expect(hits.map((h) => h.kind)).toEqual(["AWS access key id", "JWT"]);
	});
});
