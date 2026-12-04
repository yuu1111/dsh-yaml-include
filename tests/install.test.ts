import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { install, MARKER, patchBundle, VERSION } from "../src/install.js";
import { array, record } from "./assertions.js";

/**
 * The include bundle fragment preserves the parser and write-guard anchors required by the installer.
 */
const include =
	"data = yaml.load(content, { schema: entryListSchema });\nasync _writeFile(config) {}";

/**
 * Every supported boot parser boundary must be represented so incomplete patch plans are rejected.
 */
const boot =
	include +
	"\n" +
	[
		'data = load(readFileSync(filename, "utf8"), { schema: entryListSchema });',
		'source = extension === ".json" ? JSON.parse(content) : yaml.load(content, { schema: entryListSchema });',
		"parsed = yaml.load(content, { schema: userPatchesSchema });",
		"parsed = yaml.load(content, { schema: entryListSchema });",
	].join("\n");

/**
 * Editor patch anchors cover native tag preservation and include-owned edit protection.
 */
const editor =
	'tag: "tag:yaml.org,2002:js",\n					resolve: (value) => value\n				}]\n' +
	'if (!isSeq(document.contents)) throw new Error("Profile patch must be a YAML sequence");\n' +
	"yaml.load(String(document), { schema: entryListSchema })";

/**
 * Installer writes and backups must stay inside a disposable installation, never the real host.
 *
 * @param t - Test lifecycle responsible for verified temporary-root cleanup.
 * @returns Installation paths, exact originals, and isolated mutation helpers.
 */
function fixture(
	t: TestContext,
	{
		hoisted = false,
	}: {
		/**
		 * Sibling dependencies must resolve correctly without assuming a nested installation.
		 */
		hoisted?: boolean;
	} = {},
) {
	// The installer reports canonical long paths, so expectations built from an 8.3 TEMP spelling would never match
	const temp = fs.realpathSync.native(
		mkdtempSync(join(tmpdir(), "dsh-include-install-")),
	);
	const root = fs.realpathSync.native(tmpdir());
	assert.ok(temp.startsWith(root));
	t.after(() => {
		assert.ok(temp.startsWith(root));
		rmSync(temp, { recursive: true, force: true });
		assert.equal(existsSync(temp), false);
	});
	const dshDir = hoisted
		? join(temp, "node_modules", "@deepseek-ai", "dsh")
		: join(temp, "dsh");
	const moduleRoot = hoisted ? temp : dshDir;
	const sourceDir = join(temp, "src");
	const backupDir = join(temp, "backups");
	const originals = new Map<string, string>();
	const put = (path: string, text: string) => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	};
	put(
		join(dshDir, "package.json"),
		JSON.stringify({ name: "@deepseek-ai/dsh", version: VERSION }),
	);
	for (const [name, text] of [
		["dsh-app-boot", boot],
		["cordis-plugin-include", include],
		["dsh-config-editor", editor],
	] as const) {
		const packageDir = join(moduleRoot, "node_modules", "@deepseek-ai", name);
		const path = join(packageDir, "lib", "index.js");
		put(
			join(packageDir, "package.json"),
			JSON.stringify({
				name: `@deepseek-ai/${name}`,
				version: VERSION,
				main: "lib/index.js",
			}),
		);
		put(path, text);
		originals.set(path, text);
	}
	put(join(sourceDir, "native.js"), "export const value = 1\n");
	put(join(sourceDir, "reader.js"), "export const reader = 1\n");
	const options = { dshDir, sourceDir, backupDir };
	const storage = join(
		backupDir,
		createHash("sha256").update(dshDir).digest("hex"),
	);
	return { ...options, options, originals, storage, put };
}

/**
 * Profile consumers have independent dependencies without hoisting every parser to the profile root.
 *
 * @param t - Test lifecycle that removes the isolated host and profile together.
 * @returns Host fixture plus independent consumer-owned parser copies.
 */
function profileFixture(t: TestContext) {
	const f = fixture(t);
	const profileDir = join(f.dshDir, "..", "profile");
	f.put(
		join(profileDir, "package.json"),
		JSON.stringify({ name: "dsh-profile-test", private: true }),
	);
	const consumer = join(
		profileDir,
		"node_modules",
		"@deepseek-ai",
		"dsh-plugin-manager",
	);
	f.put(
		join(consumer, "package.json"),
		JSON.stringify({
			name: "@deepseek-ai/dsh-plugin-manager",
			main: "index.js",
		}),
	);
	f.put(join(consumer, "index.js"), "export {};\n");
	const originals = new Map<string, string>();
	for (const [path, text] of f.originals) {
		const name = dirname(dirname(path)).split(/[\\/]/).at(-1);
		assert.ok(name);
		const target = join(consumer, "node_modules", "@deepseek-ai", name);
		f.put(
			join(target, "package.json"),
			JSON.stringify({
				name: `@deepseek-ai/${name}`,
				version: VERSION,
				main: "lib/index.js",
			}),
		);
		f.put(join(target, "lib", "index.js"), text);
		originals.set(join(target, "lib", "index.js"), text);
	}
	return {
		...f,
		profileDir,
		profileOriginals: originals,
		options: { ...f.options, profileDir },
	};
}

test("profile consumers are planned, patched, reapplied after pristine replacement and restored with the CLI", (t) => {
	const f = profileFixture(t);
	const all = new Map([...f.originals, ...f.profileOriginals]);
	assert.equal(install({ ...f.options, dryRun: true }).changed.length, 18);
	assert.equal(existsSync(f.backupDir), false);
	install({ dshDir: f.dshDir, sourceDir: f.sourceDir, backupDir: f.backupDir });
	assert.equal(install(f.options).changed.length, 9);
	assert.equal(install(f.options).status, "unchanged");
	for (const path of all.keys())
		assert.ok(readFileSync(path, "utf8").startsWith(MARKER));
	for (const [path, text] of f.profileOriginals) {
		f.put(path, text);
		rmSync(join(dirname(path), "dsh-yaml-include"), { recursive: true });
	}
	assert.equal(install(f.options).changed.length, 9);
	const result = spawnSync(
		process.execPath,
		[
			resolve("dist/src/install.js"),
			"--dsh-dir",
			f.dshDir,
			"--profile-dir",
			f.profileDir,
			"--backup-dir",
			f.backupDir,
			"--uninstall",
		],
		{ encoding: "utf8" },
	);
	assert.equal(result.status, 0, result.stderr);
	for (const [path, text] of all) {
		assert.equal(readFileSync(path, "utf8"), text);
		assert.equal(existsSync(join(dirname(path), "dsh-yaml-include")), false);
	}
});

test("profile paths sharing host packages keep one owner and restore once", (t) => {
	const f = fixture(t);
	const profileDir = join(f.dshDir, "..", "profile");
	f.put(join(profileDir, "package.json"), "{}");
	for (const path of f.originals.keys()) {
		const source = dirname(dirname(path));
		const target = join(
			profileDir,
			"node_modules",
			"@deepseek-ai",
			source.split(/[\\/]/).at(-1) ?? "",
		);
		mkdirSync(dirname(target), { recursive: true });
		symlinkSync(source, target, "junction");
	}
	install(f.options);
	const options = { ...f.options, profileDir };
	assert.deepEqual(install({ ...options, dryRun: true }).changed, []);
	assert.equal(install(options).status, "unchanged");
	assert.equal(readdirSync(f.backupDir).length, 1);
	install({ ...options, uninstall: true });
	for (const [path, text] of f.originals)
		assert.equal(readFileSync(path, "utf8"), text);
});

for (const invalid of ["version", "shape"] as const) {
	test(`unsupported profile ${invalid} prevents writes in either scope`, (t) => {
		const f = profileFixture(t);
		const path = [...f.profileOriginals.keys()].at(-1);
		assert.ok(path);
		if (invalid === "version")
			f.put(
				join(dirname(dirname(path)), "package.json"),
				JSON.stringify({
					name: "@deepseek-ai/dsh-config-editor",
					version: "99.0.0",
					main: "lib/index.js",
				}),
			);
		else f.put(path, "unsupported parser");
		assert.throws(
			() => install(f.options),
			invalid === "version" ? /Unsupported profile parser/ : /exactly one/,
		);
		assert.equal(existsSync(f.backupDir), false);
		for (const [target, text] of f.originals)
			assert.equal(readFileSync(target, "utf8"), text);
	});
}

for (const target of ["parser", "helper"] as const) {
	test(`profile ${target} edits block reapply and uninstall without changing either scope`, (t) => {
		const f = profileFixture(t);
		install(f.options);
		const parser = [...f.profileOriginals.keys()][0];
		assert.ok(parser);
		const path =
			target === "parser"
				? parser
				: join(dirname(parser), "dsh-yaml-include", "native.js");
		const changed = `${readFileSync(path, "utf8")}\n// local change`;
		f.put(path, changed);
		const host = [...f.originals.keys()][0];
		assert.ok(host);
		const before = readFileSync(host, "utf8");
		assert.throws(() => install(f.options), /drift/);
		assert.throws(() => install({ ...f.options, uninstall: true }), /drift/);
		assert.equal(readFileSync(path, "utf8"), changed);
		assert.equal(readFileSync(host, "utf8"), before);
	});
}

test("owned profile targets moving entirely to shared host paths are refused", (t) => {
	const f = profileFixture(t);
	install(f.options);
	for (const path of f.profileOriginals.keys()) {
		const target = dirname(dirname(path));
		const name = target.split(/[\\/]/).at(-1);
		const source = [...f.originals.keys()].find((entry) =>
			dirname(dirname(entry)).endsWith(name ?? ""),
		);
		assert.ok(source);
		rmSync(target, { recursive: true });
		symlinkSync(dirname(dirname(source)), target, "junction");
	}
	const host = [...f.originals.keys()][0];
	assert.ok(host);
	const before = readFileSync(host, "utf8");
	assert.throws(() => install(f.options), /backup targets/);
	assert.throws(
		() => install({ ...f.options, uninstall: true }),
		/backup targets/,
	);
	assert.equal(readFileSync(host, "utf8"), before);
});

for (const externalEdit of [false, true])
	test(`profile publication failure rolls back targets and ${externalEdit ? "preserves external manifest edits" : "restores host ownership"}`, (t) => {
		const f = profileFixture(t);
		install({
			dshDir: f.dshDir,
			sourceDir: f.sourceDir,
			backupDir: f.backupDir,
		});
		const manifest = readFileSync(join(f.storage, "manifest.json"), "utf8");
		const before = new Map(
			[...f.originals, ...f.profileOriginals].map(([path]) => [
				path,
				readFileSync(path, "utf8"),
			]),
		);
		for (const path of f.originals.keys()) {
			for (const name of ["native.js", "reader.js"]) {
				const helper = join(dirname(path), "dsh-yaml-include", name);
				before.set(helper, readFileSync(helper, "utf8"));
			}
		}
		f.put(join(f.sourceDir, "native.js"), "export const value = 2\n");
		const destination = join(
			f.backupDir,
			createHash("sha256").update(f.profileDir).digest("hex"),
			"manifest.json",
		);
		const externalManifest = "external manifest edit";
		let edited = false;
		const rename = fs.renameSync;
		const failure = t.mock.method(
			fs,
			"renameSync",
			(source: fs.PathLike, target: fs.PathLike) => {
				if (target === destination)
					throw new Error("profile manifest publication failed");
				rename(source, target);
				if (
					externalEdit &&
					!edited &&
					target === join(f.storage, "manifest.json")
				) {
					edited = true;
					writeFileSync(target, externalManifest);
				}
			},
		);
		syncBuiltinESMExports();
		try {
			assert.throws(
				() => install(f.options),
				/profile manifest publication failed/,
			);
		} finally {
			failure.mock.restore();
			syncBuiltinESMExports();
		}
		for (const [path, text] of before)
			assert.equal(readFileSync(path, "utf8"), text);
		assert.equal(
			readFileSync(join(f.storage, "manifest.json"), "utf8"),
			externalEdit ? externalManifest : manifest,
		);
		assert.equal(existsSync(destination), false);
		for (const path of f.profileOriginals.keys())
			assert.equal(existsSync(join(dirname(path), "dsh-yaml-include")), false);
	});

test("all parser sites retain their filename and schema context", () => {
	const result = patchBundle(boot, "dsh-app-boot");
	assert.equal(result.split("parseYamlWithIncludes(").length - 1, 5);
	for (const expected of [
		"content, this.filename, entryListSchema",
		'readFileSync(filename, "utf8"), filename, entryListSchema',
		"content, filename, entryListSchema",
		"content, file, userPatchesSchema",
		"content, absoluteConfigPath, entryListSchema",
	])
		assert.ok(result.includes(expected));
	assert.ok(
		result.includes("containsYamlInclude(this.content, entryListSchema)"),
	);
	const gui = patchBundle(editor, "dsh-config-editor");
	assert.ok(
		gui.includes("assertEditableIncludeRows(document, entry.options.id)"),
	);
	assert.ok(gui.includes('tag: "!include", resolve: (value) => value'));
	assert.ok(
		gui.includes(
			"parseYamlWithIncludes(String(document), path, entryListSchema)",
		),
	);
});

test("dry run makes no target or backup changes", (t) => {
	const f = fixture(t);
	assert.equal(install({ ...f.options, dryRun: true }).changed.length, 9);
	for (const [path, text] of f.originals)
		assert.equal(readFileSync(path, "utf8"), text);
	assert.equal(existsSync(f.backupDir), false);
});

test("install is repeatable and uninstall restores exact originals and removes helpers", (t) => {
	const f = fixture(t);
	assert.equal(install(f.options).status, "installed");
	assert.equal(install(f.options).status, "unchanged");
	for (const path of f.originals.keys())
		assert.ok(readFileSync(path, "utf8").startsWith(MARKER));
	assert.equal(
		install({ ...f.options, uninstall: true }).status,
		"uninstalled",
	);
	for (const [path, text] of f.originals) {
		assert.equal(readFileSync(path, "utf8"), text);
		assert.equal(existsSync(join(dirname(path), "dsh-yaml-include")), false);
	}
	assert.equal(
		install({ ...f.options, uninstall: true }).status,
		"not-installed",
	);
});

test("helper updates preserve original backups and are reversible", (t) => {
	const f = fixture(t);
	install(f.options);
	const before: unknown = JSON.parse(
		readFileSync(join(f.storage, "manifest.json"), "utf8"),
	);
	f.put(join(f.sourceDir, "native.js"), "export const value = 2\n");
	const result = install(f.options);
	assert.equal(result.changed.length, 3);
	const after: unknown = JSON.parse(
		readFileSync(join(f.storage, "manifest.json"), "utf8"),
	);
	assert.deepEqual(
		array(record(after).files).map((file) => record(file).originalHash),
		array(record(before).files).map((file) => record(file).originalHash),
	);
	install({ ...f.options, uninstall: true });
	for (const [path, text] of f.originals)
		assert.equal(readFileSync(path, "utf8"), text);
});

test("unexpected late parser site rejects the complete plan without partial writes", (t) => {
	const f = fixture(t);
	const path = [...f.originals.keys()].at(-1);
	assert.ok(path);
	f.put(
		path,
		editor.replace(
			"yaml.load(String(document)",
			"yaml.changed(String(document)",
		),
	);
	assert.throws(() => install(f.options), /exactly one/);
	assert.equal(existsSync(f.backupDir), false);
	for (const [target, text] of f.originals)
		if (target !== path) assert.equal(readFileSync(target, "utf8"), text);
});

test("duplicate sites and unmanaged markers are never patched", () => {
	assert.throws(
		() => patchBundle(include + include, "cordis-plugin-include"),
		/exactly one/,
	);
	assert.throws(
		() => patchBundle(MARKER + include, "cordis-plugin-include"),
		/Unmanaged/,
	);
});

test("wrong runtime version is refused before backup creation", (t) => {
	const f = fixture(t);
	f.put(
		join(f.dshDir, "package.json"),
		JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.2.0" }),
	);
	assert.throws(() => install(f.options), /requires/);
	assert.equal(existsSync(f.backupDir), false);
});

test("installed drift rejects updates and uninstall without overwriting user changes", (t) => {
	const f = fixture(t);
	install(f.options);
	const path = [...f.originals.keys()][1];
	assert.ok(path);
	const changed = `${readFileSync(path, "utf8")}\n// local change`;
	f.put(path, changed);
	assert.throws(() => install(f.options), /drift/);
	assert.throws(() => install({ ...f.options, uninstall: true }), /drift/);
	assert.equal(readFileSync(path, "utf8"), changed);
});

test("tampered originals prevent restoration", (t) => {
	const f = fixture(t);
	install(f.options);
	const blob = readdirSync(f.storage).find((name) => name.endsWith(".bin"));
	assert.ok(blob);
	f.put(join(f.storage, blob), "corrupt");
	assert.throws(() => install({ ...f.options, uninstall: true }), /integrity/);
	for (const path of f.originals.keys())
		assert.ok(readFileSync(path, "utf8").startsWith(MARKER));
});

test("active operation lock refuses another installer", (t) => {
	const f = fixture(t);
	const parser = [...f.originals.keys()][0];
	assert.ok(parser);
	const untouched = join(dirname(parser), "dsh-yaml-include");
	mkdirSync(untouched);
	f.put(join(f.storage, "operation.lock"), "other-process");
	assert.throws(() => install(f.options), /EEXIST/);
	assert.equal(existsSync(untouched), true);
	for (const [path, text] of f.originals)
		assert.equal(readFileSync(path, "utf8"), text);
});

test("relocated installations use only relative helper imports", (t) => {
	const f = fixture(t);
	install(f.options);
	for (const path of f.originals.keys()) {
		const text = readFileSync(path, "utf8");
		assert.ok(text.includes('from "./dsh-yaml-include/native.js"'));
		assert.equal(text.includes(f.dshDir), false);
		assert.equal(text.includes(f.sourceDir), false);
		assert.equal(text.includes(f.backupDir), false);
	}
});

for (const hoisted of [false, true])
	test(
		"Node resolution supports " +
			(hoisted ? "hoisted sibling" : "nested") +
			" DSH dependencies",
		(t) => {
			const f = fixture(t, { hoisted });
			assert.equal(install({ ...f.options, dryRun: true }).changed.length, 9);
			assert.equal(install(f.options).status, "installed");
			assert.equal(install(f.options).status, "unchanged");
			const manifest: unknown = JSON.parse(
				readFileSync(join(f.storage, "manifest.json"), "utf8"),
			);
			for (const path of f.originals.keys())
				assert.ok(
					array(record(manifest).files).some(
						(file) => record(file).path === path,
					),
				);
			f.put(join(f.sourceDir, "native.js"), "export const value = 3\n");
			assert.equal(install(f.options).changed.length, 3);
			assert.equal(
				install({ ...f.options, uninstall: true }).status,
				"uninstalled",
			);
			for (const [path, text] of f.originals) {
				assert.equal(readFileSync(path, "utf8"), text);
				assert.equal(
					existsSync(join(dirname(path), "dsh-yaml-include")),
					false,
				);
			}
		},
	);
