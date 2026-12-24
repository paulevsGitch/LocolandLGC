"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { parseSyntax } = require("../src/parser");
const { analyzeDocument } = require("../src/analyzer");
const { tokenize } = require("../src/lexer");
const { WorkspaceIndex } = require("../src/workspace-index");
const { findUnusedSymbolRanges } = require("../src/variable-highlighting");
const { FORBIDDEN_MOD_FUNCTIONS, modIdToDefine } = require("../src/mod-support");

class Position {
	constructor(line, character) { this.line = line; this.character = character; }
}
class Range {
	constructor(start, end) { this.start = start; this.end = end; }
}
class Diagnostic {
	constructor(range, message, severity) { this.range = range; this.message = message; this.severity = severity; }
}

const vscode = {
	Position,
	Range,
	Diagnostic,
	DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
	workspace: { getConfiguration() { return { get(_key, fallback) { return fallback; } }; } }
};

function makeUri(filePath) {
	return {
		fsPath: filePath,
		path: filePath,
		toString() { return `file://${filePath.replace(/\\/g, "/")}`; }
	};
}

function makeDocument(source, filePath) {
	const lines = source.split(/\r?\n/);
	return {
		uri: makeUri(filePath),
		languageId: "lgc",
		getText() { return source; },
		lineAt(line) { return { text: lines[line] || "" }; },
		positionAt(offset) {
			const before = source.slice(0, offset);
			const line = (before.match(/\n/g) || []).length;
			return new Position(line, offset - before.lastIndexOf("\n") - 1);
		},
		offsetAt(position) {
			let offset = 0;
			for (let line = 0; line < position.line; line++) offset += (lines[line] || "").length + 1;
			return offset + position.character;
		}
	};
}

function listLgcFiles(directory) {
	/** @type {string[]} */
	const result = [];
	const visit = current => {
		for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
			const fullPath = path.join(current, entry.name);
			if (entry.isDirectory()) visit(fullPath);
			else if (entry.isFile() && path.extname(entry.name).toLowerCase() === ".lgc") result.push(fullPath);
		}
	};
	visit(directory);
	return result;
}

async function createIndex(workspaceRoot) {
	const files = listLgcFiles(workspaceRoot).map(makeUri);
	const mockVscode = {
		Uri: { file: makeUri },
		workspace: {
			textDocuments: [],
			workspaceFolders: [{ uri: makeUri(workspaceRoot) }],
			getConfiguration() { return { get(_key, fallback) { return fallback; } }; },
			async findFiles() { return files; },
			asRelativePath(uri) { return path.relative(workspaceRoot, uri.fsPath).replace(/\\/g, "/"); },
			fs: { async readFile(uri) { return fs.promises.readFile(uri.fsPath); } }
		}
	};
	const index = new WorkspaceIndex(mockVscode, [], [], (text, uri, relative) =>
		parseSyntax(text, uri, relative));
	await index.refresh();
	return index;
}

function analyzeIndexed(index, uri) {
	const key = path.resolve(uri.fsPath).toLowerCase();
	const record = index.workspaceFileRecords.get(key);
	assert(record, `Expected indexed record for ${uri.fsPath}`);
	const parsed = record.parsed;
	const document = makeDocument(record.text, uri.fsPath);
	const modInfo = index.getModScriptInfo(uri);
	return analyzeDocument(
		vscode,
		document,
		parsed,
		index.makeFunctionMap(parsed, uri),
		index.makeConstantMap(parsed, uri),
		index.workspaceFunctionEntries,
		[],
		index.workspaceVariableEntries,
		index.getVisibleIncludePaths(uri),
		{
			modInfo,
			modScriptIncludes: index.getModScriptIncludes(uri),
			modIncludeCycles: index.getModIncludeCycles(uri),
			modDependencies: index.getModDependencyInfo(uri),
			inheritedIncludes: index.collectInheritedIncludeContextForUri(uri),
			nestedIncludes: index.getNestedIncludesByOffset(uri)
		}
	);
}

async function testManifestLoadingAndCycles(root) {
	const allScriptsMod = path.join(root, "all-scripts");
	const allScriptsDirectory = path.join(allScriptsMod, "scripts");
	fs.mkdirSync(allScriptsDirectory, { recursive: true });
	fs.writeFileSync(path.join(allScriptsMod, "mod.json"), JSON.stringify({ id: "all-scripts" }, null, 2));
	fs.writeFileSync(path.join(allScriptsDirectory, "a.lgc"), '#include "z.lgc"\nvoid A() { Z(); }');
	fs.writeFileSync(path.join(allScriptsDirectory, "b.lgc"), "void B() {}");
	fs.writeFileSync(path.join(allScriptsDirectory, "z.lgc"), "void Z() {}");

	const legacyMod = path.join(root, "legacy-mod");
	const legacyScripts = path.join(legacyMod, "scripts");
	fs.mkdirSync(legacyScripts, { recursive: true });
	fs.writeFileSync(path.join(legacyMod, "mod.ini"), "[mod]\nname=Legacy");
	fs.writeFileSync(path.join(legacyScripts, "b.lgc"), "void LegacyB() {}");
	fs.writeFileSync(path.join(legacyScripts, "a.lgc"), "void LegacyA() {}");

	const cycleMod = path.join(root, "cycle-mod");
	const cycleScripts = path.join(cycleMod, "scripts");
	fs.mkdirSync(cycleScripts, { recursive: true });
	fs.writeFileSync(path.join(cycleMod, "mod.json"), JSON.stringify({ scripts: ["a.lgc"] }));
	fs.writeFileSync(path.join(cycleScripts, "a.lgc"), '#include "b.lgc"\nvoid CycleA() {}');
	fs.writeFileSync(path.join(cycleScripts, "b.lgc"), '#include "a.lgc"\nvoid CycleB() {}');

	const invalidIncludeMod = path.join(root, "invalid-include-mod");
	const invalidIncludeScripts = path.join(invalidIncludeMod, "scripts");
	const standardScripts = path.join(root, "game", "maps", "script");
	fs.mkdirSync(invalidIncludeScripts, { recursive: true });
	fs.mkdirSync(standardScripts, { recursive: true });
	fs.writeFileSync(path.join(invalidIncludeMod, "mod.json"), JSON.stringify({ scripts: ["main.lgc"] }));
	fs.writeFileSync(path.join(standardScripts, "engine.lgc"), "void EngineHelper() {}");
	fs.writeFileSync(path.join(invalidIncludeScripts, "main.lgc"), '#include "basefunctions.lgc"\n#include "../../game/maps/script/engine.lgc"\nvoid Main() {}');

	const index = await createIndex(root);
	try {
		const allRecord = [...index.modScriptRecords.values()].find(record => record.modDirectory === allScriptsMod);
		assert(allRecord, "a mod.json without scripts must still be recognised as a mod");
		assert.deepStrictEqual(allRecord.scripts.map(script => script.name), ["z.lgc", "a.lgc", "b.lgc"],
			"without a scripts array, all scripts load alphabetically with included dependencies before importers");
		const aUri = makeUri(path.join(allScriptsDirectory, "a.lgc"));
		assert(index.makeFunctionMap(index.workspaceFileRecords.get(aUri.fsPath.toLowerCase()).parsed, aUri).has("Z"),
			"a script with no explicit manifest list must see its same-mod include dependency");

		const legacyRecord = [...index.modScriptRecords.values()].find(record => record.modDirectory === legacyMod);
		assert(legacyRecord && legacyRecord.legacyIni, "mod.ini must identify a legacy mod root");
		assert.deepStrictEqual(legacyRecord.scripts.map(script => script.name), ["a.lgc", "b.lgc"],
			"mod.ini scripts must always load alphabetically");

		const cycleAUri = makeUri(path.join(cycleScripts, "a.lgc"));
		const cycleDiagnostics = analyzeIndexed(index, cycleAUri);
		assert(cycleDiagnostics.some(item => item.code === "lgc.modIncludeCycle" && item.severity === vscode.DiagnosticSeverity.Error),
			"cyclic same-mod includes must be reported as errors");
		const invalidIncludeUri = makeUri(path.join(invalidIncludeScripts, "main.lgc"));
		const invalidIncludeDiagnostics = analyzeIndexed(index, invalidIncludeUri);
		assert.strictEqual(invalidIncludeDiagnostics.filter(item => item.code === "lgc.modIncludeOutsideScripts" && item.severity === vscode.DiagnosticSeverity.Error).length, 2,
			"mod scripts must reject both resolved outside includes and unresolved standard include names");
	} finally {
		index.dispose();
	}
}

async function testDependenciesAndForbiddenFunctions(root) {
	const appRoot = path.join(root, "mods", "my-mod");
	const appScripts = path.join(appRoot, "scripts");
	const dependencyRoot = path.join(root, "mods", "required-lib");
	const dependencyScripts = path.join(dependencyRoot, "scripts");
	const optionalRoot = path.join(root, "mods", "optional-lib");
	const optionalScripts = path.join(optionalRoot, "scripts");
	fs.mkdirSync(appScripts, { recursive: true });
	fs.mkdirSync(dependencyScripts, { recursive: true });
	fs.mkdirSync(optionalScripts, { recursive: true });
	fs.writeFileSync(path.join(appRoot, "mod.json"), JSON.stringify({
		scripts: ["main.lgc"],
		depends: ["required-lib >= 1.2", "missing-lib >= 1.0"],
		optional: ["optional-lib", "ghost"]
	}, null, 2));
	fs.writeFileSync(path.join(appScripts, "main.lgc"), [
		"void TestDependencies() {",
		"\trequired-lib::LibraryCall(1);",
		"\tint local_copy; local_copy = required-lib::LibraryGlobal;",
		"\t#ifdef OPTIONAL_LIB",
		"\toptional-lib::OptionalCall();",
		"\t#endif",
		"\toptional-lib::OptionalCall();",
		"\t#ifdef GHOST",
		"\tghost::MissingCall();",
		"\t#endif",
		"\tundeclared-mod::SomeCall();",
		"\trequired-lib::GetKey();",
		"\tGetKey();",
		"}"
	].join("\n"));
	fs.writeFileSync(path.join(dependencyRoot, "mod.json"), JSON.stringify({ scripts: ["api.lgc"] }));
	fs.writeFileSync(path.join(dependencyScripts, "api.lgc"), "int LibraryGlobal;\nvoid LibraryCall(int value) {}\nvoid GetKey() {}");
	fs.writeFileSync(path.join(optionalRoot, "mod.json"), JSON.stringify({ scripts: ["api.lgc"] }));
	fs.writeFileSync(path.join(optionalScripts, "api.lgc"), "void OptionalCall() {}");

	const index = await createIndex(path.join(root, "mods"));
	try {
		const mainUri = makeUri(path.join(appScripts, "main.lgc"));
		const dependencyInfo = index.getModDependencyInfo(mainUri);
		assert(dependencyInfo, "mod dependency context must be available");
		assert(dependencyInfo.dependencies.find(item => item.id === "required-lib")?.exists,
			"required sibling mods must be loaded and indexed");
		assert(dependencyInfo.dependencies.find(item => item.id === "required-lib")?.functions.has("LibraryCall"),
			"function definitions from required dependencies must be indexed");
		assert(dependencyInfo.dependencies.find(item => item.id === "required-lib")?.variables.has("LibraryGlobal"),
			"global variables from required dependencies must be indexed for namespace access");
		assert(dependencyInfo.missingRequired.includes("missing-lib"),
			"missing required sibling mod ids must be collected for the manifest diagnostic");
		assert.strictEqual(modIdToDefine("optional-lib"), "OPTIONAL_LIB",
			"optional dependency ids must map to their #ifdef identifier");

		const diagnostics = analyzeIndexed(index, mainUri);
		assert(!diagnostics.some(item => item.code === "lgc.unknownModFunction" && item.message.includes("LibraryCall")),
			"namespaced function calls into a required mod must resolve");
		assert(diagnostics.some(item => item.code === "lgc.optionalModCallNotGuarded"),
			"optional dependency calls outside #ifdef MOD_ID must be errors");
		assert(!diagnostics.some(item => item.code === "lgc.optionalModCallNotGuarded" && item.message.includes("ghost")),
			"a missing optional dependency call is valid when guarded by #ifdef MOD_ID");
		assert(diagnostics.some(item => item.code === "lgc.modDependencyNotDeclared" && item.message.includes("undeclared-mod")),
			"namespaced calls must refer to a declared required or optional dependency");
		assert.strictEqual(diagnostics.filter(item => item.code === "lgc.forbiddenModFunction" && item.message.includes("GetKey")).length, 1,
			"direct restricted engine API calls must be rejected without treating a qualified dependency function as the engine API");
		assert.strictEqual(diagnostics.filter(item => item.code === "lgc.missingModDependency" && item.message.includes("missing-lib")).length, 1,
			"each missing required dependency must be reported once in the calling script");
		assert(!diagnostics.some(item => item.code === "lgc.unknownVariable"),
			"the mod-id and exported global variable in namespace access must not be interpreted as unknown local values");
		assert(!diagnostics.some(item => item.code === "lgc.unknownModVariable"),
			"a declared dependency global variable must resolve without false-positive diagnostics");
	} finally {
		index.dispose();
	}
}


async function testExternAndReservedIdentifiers(root) {
	const modRoot = path.join(root, "reserved-identifiers");
	const scripts = path.join(modRoot, "scripts");
	fs.mkdirSync(scripts, { recursive: true });
	fs.writeFileSync(path.join(modRoot, "mod.json"), JSON.stringify({ scripts: ["main.lgc"] }));
	fs.writeFileSync(path.join(scripts, "main.lgc"), [
		"extern Beep() 999;",
		"int mod_value;",
		"MOD_Helper() {}",
		"void Local(int MOD_parameter) { int mod_local; }"
	].join("\n"));
	const index = await createIndex(root);
	try {
		const uri = makeUri(path.join(scripts, "main.lgc"));
		const diagnostics = analyzeIndexed(index, uri);
		assert(diagnostics.some(item => item.code === "lgc.modExternNotAllowed"),
			"extern function declarations must be rejected in mod scripts");
		assert(diagnostics.some(item => item.code === "lgc.reservedModSymbolName" && item.message.includes("mod_value")),
			"global declarations beginning with mod_ must be rejected in mod scripts");
		assert(diagnostics.some(item => item.code === "lgc.reservedModSymbolName" && item.message.includes("MOD_Helper")),
			"function declarations beginning with MOD_ must also be rejected in mod scripts");
		assert(diagnostics.some(item => item.code === "lgc.reservedModSymbolName" && item.message.includes("mod_local")),
			"local variable declarations beginning with mod_ must also be rejected in mod scripts");
		assert(diagnostics.some(item => item.code === "lgc.reservedModSymbolName" && item.message.includes("MOD_parameter")),
			"function parameters beginning with MOD_ must also be rejected in mod scripts");
	} finally {
		index.dispose();
	}
}

async function testUnusedModGlobals(root) {
	const modRoot = path.join(root, "unused-mod");
	const scripts = path.join(modRoot, "scripts");
	fs.mkdirSync(scripts, { recursive: true });
	fs.writeFileSync(path.join(modRoot, "mod.json"), JSON.stringify({ scripts: ["main.lgc", "helper.lgc"] }));
	fs.writeFileSync(path.join(scripts, "main.lgc"), [
		"int used_by_helper;",
		"int unused_global;",
		"int unused_array[4];",
		"int hidden_by_local;",
		"void Main() { int used_local; int unused_local; used_local = 1; }"
	].join("\n"));
	fs.writeFileSync(path.join(scripts, "helper.lgc"), "void Helper() { int hidden_by_local; hidden_by_local = 1; used_by_helper = 2; }");

	const index = await createIndex(root);
	try {
		const mainUri = makeUri(path.join(scripts, "main.lgc"));
		const record = index.workspaceFileRecords.get(mainUri.fsPath.toLowerCase());
		const usedGlobals = index.getUsedModGlobalNames(mainUri);
		assert(usedGlobals.has("used_by_helper"), "global reads in a later mod script must mark the declaration as used");
		assert(!usedGlobals.has("unused_global"), "an unreferenced mod global must remain unused");
		assert(!usedGlobals.has("hidden_by_local"), "a local variable shadow must not count as a use of the mod global");
		const unused = findUnusedSymbolRanges(record.text, record.parsed, {
			includeGlobalVariables: true,
			usedGlobalNames: usedGlobals
		});
		const unusedNames = unused.variables.map(range => record.text.slice(range.start, range.end));
		assert(unusedNames.includes("unused_global"), "unused mod globals must be eligible for grey highlighting");
		assert(unusedNames.includes("unused_array"), "unused mod global arrays must be eligible for grey highlighting");
		assert(unusedNames.includes("hidden_by_local"), "a shadowed mod global must be eligible for grey highlighting");
		assert(unusedNames.includes("unused_local"), "unused local variables must remain eligible for grey highlighting");
		assert(!unusedNames.includes("used_by_helper"), "globals used by other mod scripts must not be greyed");
		assert(!unusedNames.includes("used_local"), "locally referenced variables must not be greyed");
	} finally {
		index.dispose();
	}
}

function testLanguageSemantics() {
	const source = [
		"string label;",
		"void Test() {",
		"\tfor (int i = 0; i < 5; i++) { label = \"a\" + 5; }",
		"}"
	].join("\n");
	const uri = makeUri(path.join(os.tmpdir(), "lgc-0.3.0-language-regression.lgc"));
	const parsed = parseSyntax(source, uri, () => "test.lgc");
	const functions = new Map(parsed.functions.map(fn => [fn.name, fn]));
	const constants = new Map(parsed.constants);
	const diagnostics = analyzeDocument(vscode, makeDocument(source, uri.fsPath), parsed, functions, constants,
		new Map(), [], new Map());
	assert(!diagnostics.some(item => item.code === "lgc.forLoopIntDeclaration" || item.code === "lgc.nonConstantInitializer"),
		"typed declarations in for-loop initializers must be accepted");
	assert(!diagnostics.some(item => item.code === "lgc.stringIntegerAddition" || item.code === "lgc.assignmentTypeMismatch"),
		"string-plus-number expressions must be valid without itoa conversion");
	const expectedForbiddenFunctions = [
		"GetKey", "GetInputX", "GetInputY", "GetInputState", "GetScreenInputX", "GetScreenInputY",
		"MouseScreenX", "MouseScreenY", "MenuNVidUnderCursor", "MenuNDirUnderCursor", "MenuLClick",
		"MenuRClick", "SetMouseClick", "GetScrollType", "ScreenX", "ScreenY", "ToScreenX", "ToScreenY",
		"IsPlayMusic", "IsPlayMovie", "GetEffectState", "GetString", "GetReg", "SetReg", "DelReg",
		"GetDefaultRegPath", "FOpen", "FCreate", "FRead", "FWrite", "FEof", "FClose", "Load", "Save",
		"SaveDemo", "MenuLoad", "Exec", "Exit", "GetNetInfo", "Send", "Receive", "SetNet", "GetNetKey",
		"GetNetInputState", "ModCount", "ModName", "ModState"
	];
	assert.deepStrictEqual([...FORBIDDEN_MOD_FUNCTIONS].sort(), expectedForbiddenFunctions.sort(),
		"the mod sandbox list must match all 47 restricted engine functions exactly");
}

async function run() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lgc-0.3.0-mods-"));
	try {
		await testManifestLoadingAndCycles(root);
		await testDependenciesAndForbiddenFunctions(root);
		await testExternAndReservedIdentifiers(root);
		await testUnusedModGlobals(root);
		testLanguageSemantics();
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

run().then(() => {
	console.log("LGC 0.3.0 mod loading, dependency, sandbox, highlighting and language regressions passed.");
}).catch(error => {
	console.error(error);
	process.exitCode = 1;
});
