"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { parseSyntax } = require("../src/parser");
const { analyzeDocument, functionCollisionReason, resolveVisibleFunction } = require("../src/analyzer");
const { WorkspaceIndex, createFunctionMap } = require("../src/workspace-index");
const { DocumentCacheStore } = require("../src/document-cache");

const vscode = {
	DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
	Position: class Position { constructor(line, character) { this.line = line; this.character = character; } },
	Range: class Range { constructor(start, end) { this.start = start; this.end = end; } },
	Diagnostic: class Diagnostic { constructor(range, message, severity) { this.range = range; this.message = message; this.severity = severity; } },
	workspace: {
		getConfiguration() {
			return { get(_key, fallback) { return fallback; } };
		}
	}
};

function makeUri(filePath) {
	return {
		fsPath: filePath,
		path: filePath,
		toString() { return `file://${filePath.replace(/\\/g, "/")}`; }
	};
}

function makeDocument(source, uri) {
	return {
		uri,
		languageId: "lgc",
		getText() { return source; },
		positionAt(offset) {
			const before = source.slice(0, offset);
			const line = (before.match(/\n/g) || []).length;
			return new vscode.Position(line, offset - before.lastIndexOf("\n") - 1);
		}
	};
}

function analyze(source, catalog = []) {
	const uri = makeUri(path.join(os.tmpdir(), "lgc-0.2.4-inline.lgc"));
	const parsed = parseSyntax(source, uri, () => "lgc-0.2.4-inline.lgc");
	const functions = new Map(catalog.map(item => [item.name, item]));
	for (const fn of parsed.functions) functions.set(fn.name, fn);
	const constants = new Map(parsed.constants);
	const diagnostics = analyzeDocument(vscode, makeDocument(source, uri), parsed, functions, constants,
		new Map(), catalog, new Map());
	return { parsed, functions, diagnostics, uri };
}

// A source file with the same basename as the catalogue source is the catalogue function's source.
const sourceCatalogue = [{
	name: "EngineSourceFunction",
	returnType: "int",
	params: [{ name: "value", type: "int", optional: false }],
	source: "export.lgc"
}];
const sourceParsed = parseSyntax("EngineSourceFunction(int value) { return value; }",
	makeUri(path.join(os.tmpdir(), "maps", "script", "export.lgc")), () => "maps/script/export.lgc");
assert.strictEqual(functionCollisionReason(sourceParsed.functions[0], sourceParsed, sourceCatalogue, new Map(), []), null,
	"opening a function implementation whose filename matches the catalogue source must not produce a duplicate-function error");

// An extern declaration is a prototype and its parameter signature overrides catalogue metadata.
const externCatalogue = [{
	name: "ExternOverride",
	returnType: "int",
	params: [{ name: "value", type: "int", optional: false }],
	source: "export.lgc"
}];
const externSource = "extern ExternOverride(string value) 321;\nvoid UseExtern() { ExternOverride(\"valid\"); ExternOverride(5); }";
const externResult = analyze(externSource, externCatalogue);
const externPrototype = externResult.parsed.functions.find(fn => fn.name === "ExternOverride");
assert(externPrototype && externPrototype.external, "extern declarations must be parsed as prototypes");
assert.strictEqual(externResult.functions.get("ExternOverride"), externPrototype,
	"the current extern declaration must replace the predefined catalogue signature");
assert.strictEqual(functionCollisionReason(externPrototype, externResult.parsed, externCatalogue, new Map(), []), null,
	"an extern prototype must not be reported as a duplicate implementation");
assert(externResult.diagnostics.some(item => item.code === "lgc.argumentTypeMismatch" && item.message.includes("ExternOverride")),
	"argument checking must use the extern signature instead of the built-in signature");
assert(!externResult.diagnostics.some(item => item.code === "lgc.functionNameCollision"),
	"a user extern prototype must not produce a function-name collision");
const callToken = externResult.parsed.tokens.find(token => token.value === "ExternOverride" && token.start > externPrototype.offset);
assert.strictEqual(resolveVisibleFunction("ExternOverride", callToken, externResult.parsed, externResult.functions,
	externCatalogue, new Map(), []), externPrototype,
	"function resolution must prefer the visible extern signature");

// Both missing and excess arguments are errors.
const arityCatalogue = [{
	name: "OneArgument",
	returnType: "void",
	params: [{ name: "value", type: "int", optional: false }],
	source: "export.lgc",
	external: true
}];
let result = analyze("void Use() { OneArgument(1, 2); }", arityCatalogue);
const excessArguments = result.diagnostics.find(item => item.code === "lgc.tooManyArguments");
assert(excessArguments && excessArguments.severity === vscode.DiagnosticSeverity.Error,
	"supplying more arguments than a function accepts must be an error");

// String literals cannot be placed next to expressions without an explicit plus operator.
result = analyze('void Use(int collected_count) { Log("+" itoa(collected_count)); }');
assert(result.diagnostics.some(item => item.code === "lgc.missingStringConcatenation" &&
	item.severity === vscode.DiagnosticSeverity.Error),
	"a string literal followed by itoa() without '+' must be an error");
result = analyze('void Use(int collected_count) { Log("+" + itoa(collected_count)); Log("ready"); }');
assert(!result.diagnostics.some(item => item.code === "lgc.missingStringConcatenation"),
	"string arguments and explicit string concatenation must remain valid");

// Array sizes, empty initializers and assignment forms.
const arraySource = [
	"#define FIXED_SIZE 10",
	"int allowed_macro_array[FIXED_SIZE];",
	"int runtime_size;",
	"int runtime_array[runtime_size];",
	"int cells_x;",
	"int cells_y;",
	"int expression_array[cells_x * cells_y];",
	"int empty_unsized[] = {};",
	"int sized_empty[0];",
	"int object_cells[0];",
	"int data[10];",
	"void AssignArrays() { object_cells = int[10]; object_cells = data; }"
].join("\n");
result = analyze(arraySource);
assert(!result.diagnostics.some(item => item.code === "lgc.nonConstantArraySize" && item.message.includes("allowed_macro_array")),
	"array dimensions supplied by #define constants must be accepted");
assert(result.diagnostics.filter(item => item.code === "lgc.nonConstantArraySize").length === 2,
	"array dimensions containing runtime variables or expressions must be rejected");
assert(result.diagnostics.some(item => item.code === "lgc.emptyUnsizedArrayInitializer"),
	"an unsized array with an empty brace initializer must be rejected");
assert(!result.diagnostics.some(item => item.code === "lgc.unsizedArrayWithoutInitializer" && item.message.includes("sized_empty")),
	"an array declared with an explicit size and no initializer must remain valid");
assert(result.diagnostics.some(item => item.code === "lgc.cStyleArrayAssignment"),
	"assigning a C-style typed-array constructor to an existing array must be rejected");
assert.strictEqual(result.diagnostics.filter(item => item.code === "lgc.cStyleArrayAssignment").length, 1,
	"assigning one declared array to another must remain valid");

async function testTransitiveIncludes() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lgc-0.2.4-includes-"));
	const files = {
		"main.lgc": '#include "outer.lgc"\n#include "use.lgc"\nvoid Root() { DeepFunction(1); deep_values[0]; }\n',
		"outer.lgc": '#include "nested.lgc"\n',
		"use.lgc": '#include "nested.lgc"\nvoid Use() { DeepFunction(deep_values[0]); }\n',
		"nested.lgc": '#define DEEP_SIZE 4\nint deep_values[DEEP_SIZE];\nextern IncludedExtern(string value) 456;\nDeepFunction(int value) { return value; }\n',
		"map.lgc": '#include "maps\\Survival\\PerlinNoise.lgc"\n#include "maps\\Survival\\Math.lgc"\n#include "maps\\Survival\\CoreMath.lgc"\nvoid TestMap() { MathHelper(4); CoreMathHelper(5); PerlinHelper(2); }\n',
		"maps/Survival/PerlinNoise.lgc": '#include "maps\\Survival\\Math.lgc"\nPerlinHelper(int value) { return MathHelper(value); }\n',
		"maps/Survival/Math.lgc": '#include "maps\\Survival\\CoreMath.lgc"\n#define MATH_SIZE 5\nMathHelper(int value) { return value; }\n',
		"maps/Survival/CoreMath.lgc": 'CoreMathHelper(int value) { return value; }\n'
	};
	for (const [name, text] of Object.entries(files)) {
		const filePath = path.join(root, name);
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, text, "utf8");
	}
	const workspaceFiles = Object.keys(files).map(name => makeUri(path.join(root, name)));
	const fakeVscode = {
		Uri: { file: filePath => makeUri(filePath) },
		workspace: {
			workspaceFolders: [{ uri: makeUri(root) }],
			textDocuments: [],
			getConfiguration() { return { get(_key, fallback) { return fallback; } }; },
			async findFiles() { return workspaceFiles; },
			fs: { async readFile(uri) { return fs.promises.readFile(uri.fsPath); } },
			asRelativePath(uri) { return path.relative(root, uri.fsPath).replace(/\\/g, "/"); }
		}
	};
	try {
		const includedExternCatalogue = [{
			name: "IncludedExtern",
			returnType: "int",
			params: [{ name: "value", type: "int", optional: false }],
			source: "export.lgc"
		}];
		const index = new WorkspaceIndex(fakeVscode, includedExternCatalogue, [], (text, uri, getRelativePath) =>
			parseSyntax(text, uri, getRelativePath));
		await index.refresh();
		const mainUri = makeUri(path.join(root, "main.lgc"));
		const mainRecord = index.workspaceFileRecords.get(path.resolve(mainUri.fsPath).toLowerCase());
		assert(mainRecord, "the main script must be indexed");
		const mainFunctions = index.makeFunctionMap(mainRecord.parsed, mainUri);
		const mainConstants = index.makeConstantMap(mainRecord.parsed, mainUri);
		assert(mainFunctions.has("DeepFunction"),
			"functions from a file included by an included script must be visible to the root script");
		assert.strictEqual(mainFunctions.get("IncludedExtern").params[0].type, "string",
			"an extern signature from a nested include must override the bundled signature in the including script");
		assert(mainConstants.has("DEEP_SIZE"),
			"defines from a nested include must be visible to the root script");
		assert(index.getVisibleIncludePaths(mainUri).some(item => item.path === "nested.lgc"),
			"the transitive include closure must contain nested include sources");

		const useUri = makeUri(path.join(root, "use.lgc"));
		const useRecord = index.workspaceFileRecords.get(path.resolve(useUri.fsPath).toLowerCase());
		const useFunctions = index.makeFunctionMap(useRecord.parsed, useUri);
		const useConstants = index.makeConstantMap(useRecord.parsed, useUri);
		const inheritedIncludes = index.collectInheritedIncludeContextForUri(useUri);
		const useText = files["use.lgc"];
		const useDiagnostics = analyzeDocument(vscode, makeDocument(useText, useUri), useRecord.parsed,
			useFunctions, useConstants, index.workspaceFunctionEntries, [], index.workspaceVariableEntries,
			index.getVisibleIncludePaths(useUri), { inheritedIncludes });
		const duplicateInclude = useDiagnostics.find(item => item.code === "lgc.duplicateTransitiveInclude");
		assert(duplicateInclude && duplicateInclude.message.includes("outer.lgc"),
			"a nested include already used by an earlier included script must be diagnosed and identify that script");
		assert(!useDiagnostics.some(item => item.code === "lgc.unknownFunction" || item.code === "lgc.unknownVariable"),
			"functions and file-scope variables from nested includes must resolve in the child script context");

		// A map which includes PerlinNoise must inherit Math.lgc through PerlinNoise,
		// and a later direct include of Math.lgc must be reported as a duplicate.
		const mapUri = makeUri(path.join(root, "map.lgc"));
		const mapRecord = index.workspaceFileRecords.get(path.resolve(mapUri.fsPath).toLowerCase());
		const mapFunctions = index.makeFunctionMap(mapRecord.parsed, mapUri);
		const mapConstants = index.makeConstantMap(mapRecord.parsed, mapUri);
		assert(mapFunctions.has("PerlinHelper"),
			"functions from a direct include must be visible to the map script");
		assert(mapFunctions.has("MathHelper"),
			"functions from a recursively included Math.lgc must be visible to the map script");
		assert(mapFunctions.has("CoreMathHelper"),
			"functions from multiple levels of recursive includes must be visible to the map script");
		const nestedGroups = index.getNestedIncludesByOffset(mapUri);
		assert(nestedGroups.some(group => group.includes.some(entry => entry.path.toLowerCase().endsWith("math.lgc") &&
			entry.by.toLowerCase().endsWith("perlinnoise.lgc"))) &&
			nestedGroups.some(group => group.includes.some(entry => entry.path.toLowerCase().endsWith("coremath.lgc") &&
			entry.by.toLowerCase().endsWith("math.lgc"))),
			"the include graph must retain nested edges and the script which introduced each source at every depth");
		const mapText = files["map.lgc"];
		const mapDiagnostics = analyzeDocument(vscode, makeDocument(mapText, mapUri), mapRecord.parsed,
			mapFunctions, mapConstants, index.workspaceFunctionEntries, [], index.workspaceVariableEntries,
			index.getVisibleIncludePaths(mapUri), {
				inheritedIncludes: index.collectInheritedIncludeContextForUri(mapUri),
				nestedIncludes: nestedGroups
			});
		const repeatedIncludes = mapDiagnostics.filter(item => item.code === "lgc.duplicateTransitiveInclude");
		assert.strictEqual(repeatedIncludes.length, 2,
			"direct Math.lgc and CoreMath.lgc includes must both be rejected when already imported recursively");
		assert(repeatedIncludes[0].message.includes("PerlinNoise.lgc") && repeatedIncludes[1].message.includes("Math.lgc"),
			"duplicate include diagnostics must identify the earlier script at the correct recursion depth");
		assert(!mapDiagnostics.some(item => item.code === "lgc.unknownFunction" &&
			(item.message.includes("MathHelper") || item.message.includes("CoreMathHelper") || item.message.includes("PerlinHelper"))),
			"functions from recursive includes must be treated as available callable functions");

		// The editor's real document cache must pass the URI into both symbol-map factories.
		const cacheDocument = makeDocument(mapText, mapUri);
		cacheDocument.version = 1;
		const documentCache = new DocumentCacheStore(
			(text, uri) => parseSyntax(text, uri, () => path.relative(root, uri.fsPath).replace(/\\/g, "/")),
			index,
			{ workspace: { asRelativePath(uri) { return path.relative(root, uri.fsPath).replace(/\\/g, "/"); } } }
		);
		const cachedMap = documentCache.get(cacheDocument);
		assert(cachedMap.functionsMap.get().has("MathHelper"),
			"the document cache must build function maps with the current document URI so recursive includes are visible");
		assert(cachedMap.constantsMap.get().has("MATH_SIZE"),
			"the document cache must build constant maps with the current document URI so recursive includes are visible");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

(async () => {
	await testTransitiveIncludes();
	const setPosition = require("../data/functions.json").find(item => item.name === "SetPosition");
	assert(setPosition && /camera position/i.test(setPosition.description) && /centre of the screen/i.test(setPosition.description),
		"SetPosition documentation must explain that it positions the camera/screen centre in world coordinates");
	console.log("LGC 0.2.4 regression tests passed.");
})().catch(error => {
	console.error(error);
	process.exitCode = 1;
});
