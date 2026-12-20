"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { parseSyntax } = require("../src/parser");
const { tokenize } = require("../src/lexer");
const { analyzeDocument } = require("../src/analyzer");
const { WorkspaceIndex } = require("../src/workspace-index");
const { findModFunctionRanges } = require("../src/define-highlighting");
const { modScriptIncludeCompletions } = require("../src/providers");

class Position {
	constructor(line, character) { this.line = line; this.character = character; }
}
class Range {
	constructor(start, end) { this.start = start; this.end = end; }
}
class Diagnostic {
	constructor(range, message, severity) { this.range = range; this.message = message; this.severity = severity; }
}
class CompletionItem {
	constructor(label, kind) { this.label = label; this.kind = kind; }
}
class CompletionList {
	constructor(items, isIncomplete) { this.items = items; this.isIncomplete = isIncomplete; }
}

const vscode = {
	Position,
	Range,
	Diagnostic,
	DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
	CompletionItem,
	CompletionList,
	CompletionItemKind: { File: 17 },
	workspace: {
		getConfiguration() { return { get(_key, fallback) { return fallback; } }; }
	}
};

function makeUri(filePath) {
	return {
		fsPath: filePath,
		path: filePath,
		toString() { return `file://${filePath.replace(/\\/g, "/")}`; }
	};
}

function makeDocument(source, filePath) {
	const uri = makeUri(filePath);
	const lines = source.split(/\r?\n/);
	return {
		uri,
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
			for (let index = 0; index < position.line; index++) offset += lines[index].length + 1;
			return offset + position.character;
		}
	};
}

async function run() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lgc-0.2.6-mod-scripts-"));
	try {
		const scriptsDirectory = path.join(root, "scripts");
		const mapsDirectory = path.join(root, "maps");
		fs.mkdirSync(scriptsDirectory, { recursive: true });
		fs.mkdirSync(mapsDirectory, { recursive: true });
		fs.mkdirSync(path.join(mapsDirectory, "script"), { recursive: true });
		fs.writeFileSync(path.join(root, "mod.json"), JSON.stringify({
			scripts: ["first.lgc", "second.lgc", "third.lgc"]
		}, null, 2), "utf8");

		const sourceFiles = {
			"scripts/first.lgc": [
				'#include "second.lgc"',
				"int first_value;",
				"int shared_mod_global;",
				"#define FIRST_CONST 11",
				"#define ORDERED_CONST 11",
				"void FirstFunction() {}",
				"void MapInit() {}",
				"void FirstUse() { LaterFunction(); later_value = LATER_CONST; }"
			].join("\n"),
			"scripts/second.lgc": [
				"int second_value;",
				"int shared_mod_global;",
				"#define SECOND_CONST 22",
				"#define ORDERED_CONST 22",
				"void LaterFunction() { first_value = FIRST_CONST; }",
				"void MapLoop() {}",
				"void SecondUse() { FirstFunction(); }"
			].join("\n"),
			"scripts/third.lgc": [
				"#define ORDERED_CONST 33",
				"void ThirdFunction() { LaterFunction(); second_value = SECOND_CONST; }"
			].join("\n"),
			"maps/script/engine_helper.lgc": "void EngineHelper() {}",
			"maps/map.lgc": [
				'#include "../scripts/first.lgc"',
				"void MapUse() { FirstFunction(); LaterFunction(); ThirdFunction(); first_value = FIRST_CONST; second_value = SECOND_CONST; }"
			].join("\n")
		};
		const uriByName = new Map();
		for (const [relative, text] of Object.entries(sourceFiles)) {
			const filePath = path.join(root, relative.replace(/\//g, path.sep));
			fs.writeFileSync(filePath, text, "utf8");
			uriByName.set(relative, makeUri(filePath));
		}

		const allUris = [...uriByName.values()].reverse();
		const mockVscode = {
			Uri: { file: makeUri },
			workspace: {
				textDocuments: [],
				workspaceFolders: [{ uri: makeUri(root) }],
				getConfiguration() { return { get(_key, fallback) { return fallback; } }; },
				async findFiles() { return allUris; },
				asRelativePath(uri) { return path.relative(root, uri.fsPath).replace(/\\/g, "/"); },
				fs: { async readFile(uri) { return fs.promises.readFile(uri.fsPath); } }
			}
		};
		const index = new WorkspaceIndex(mockVscode, [], [], (text, uri, relative) =>
			parseSyntax(text, uri, relative));
		await index.refresh();

		const firstUri = uriByName.get("scripts/first.lgc");
		const secondUri = uriByName.get("scripts/second.lgc");
		const thirdUri = uriByName.get("scripts/third.lgc");
		const mapUri = uriByName.get("maps/map.lgc");
		const firstRecord = index.workspaceFileRecords.get(firstUri.fsPath.toLowerCase());
		const secondRecord = index.workspaceFileRecords.get(secondUri.fsPath.toLowerCase());
		const thirdRecord = index.workspaceFileRecords.get(thirdUri.fsPath.toLowerCase());
		const mapRecord = index.workspaceFileRecords.get(mapUri.fsPath.toLowerCase());
		assert(firstRecord && secondRecord && thirdRecord && mapRecord,
			"all manifest scripts and the current map must be indexed");
		const mapInitDeclaration = firstRecord.parsed.functions.find(fn => fn.name === "MapInit");
		const mapLoopDeclaration = secondRecord.parsed.functions.find(fn => fn.name === "MapLoop");
		assert(mapInitDeclaration && mapInitDeclaration.description.includes("once when the current map starts"),
			"MapInit must describe its one-time map startup behavior");
		assert(mapLoopDeclaration && mapLoopDeclaration.description.includes("every frame while the current map is running"),
			"MapLoop must describe its per-frame map behavior");

		const firstVisible = index.getModScriptInfo(firstUri);
		const secondVisible = index.getModScriptInfo(secondUri);
		const mapVisible = index.getModScriptInfo(mapUri);
		assert.strictEqual(firstVisible.visibleScripts.length, 0,
			"the first manifest script must not see declarations from later scripts");
		assert.deepStrictEqual(secondVisible.visibleScripts.map(item => item.name), ["first.lgc"],
			"the second manifest script must see only the first script");
		assert.deepStrictEqual(mapVisible.visibleScripts.map(item => item.name), ["first.lgc", "second.lgc", "third.lgc"],
			"a map outside scripts must see every manifest script in manifest order");

		const firstFunctions = index.makeFunctionMap(firstRecord.parsed, firstUri);
		const secondFunctions = index.makeFunctionMap(secondRecord.parsed, secondUri);
		const thirdFunctions = index.makeFunctionMap(thirdRecord.parsed, thirdUri);
		const mapFunctions = index.makeFunctionMap(mapRecord.parsed, mapUri);
		assert(firstFunctions.has("FirstFunction") && !firstFunctions.has("LaterFunction"),
			"the first script must resolve its own functions but not functions from later scripts");
		assert(secondFunctions.has("FirstFunction") && secondFunctions.has("LaterFunction"),
			"the second script must resolve functions from the first script and itself");
		assert(thirdFunctions.has("FirstFunction") && thirdFunctions.has("LaterFunction") && thirdFunctions.has("ThirdFunction"),
			"the third script must resolve all earlier functions and itself");
		assert(mapFunctions.has("FirstFunction") && mapFunctions.has("LaterFunction") && mapFunctions.has("ThirdFunction"),
			"the map must resolve every function loaded by mod.json");

		const firstConstants = index.makeConstantMap(firstRecord.parsed, firstUri);
		const secondConstants = index.makeConstantMap(secondRecord.parsed, secondUri);
		const mapConstants = index.makeConstantMap(mapRecord.parsed, mapUri);
		assert(firstConstants.has("FIRST_CONST") && !firstConstants.has("SECOND_CONST"),
			"the first script must not see defines from a later script");
		assert(secondConstants.has("FIRST_CONST") && secondConstants.has("SECOND_CONST"),
			"the second script must see defines from the first script and itself");
		assert(mapConstants.has("FIRST_CONST") && mapConstants.has("SECOND_CONST"),
			"the map must see defines from all scripts in the manifest");
		assert.strictEqual(firstConstants.get("ORDERED_CONST").value, "11",
			"the first script must retain its own preprocessor value");
		assert.strictEqual(secondConstants.get("ORDERED_CONST").value, "22",
			"a later script must resolve macro overrides in manifest order");
		assert.strictEqual(mapConstants.get("ORDERED_CONST").value, "33",
			"the map must resolve the final macro value in manifest order, regardless of workspace enumeration order");

		const firstIncludes = index.getVisibleIncludePaths(firstUri);
		const secondIncludes = index.getVisibleIncludePaths(secondUri);
		const mapIncludes = index.getVisibleIncludePaths(mapUri);
		assert(!firstIncludes.some(item => item.path.toLowerCase().includes("second.lgc")),
			"the first script's semantic include context must exclude future scripts even when manually included");
		assert(secondIncludes.some(item => item.path.toLowerCase().includes("first.lgc")),
			"the second script's semantic include context must include earlier scripts");
		assert(mapIncludes.some(item => item.path.toLowerCase().includes("third.lgc")),
			"the map's semantic include context must include the complete mod script list");

		const diagnosticDocument = makeDocument(sourceFiles["scripts/first.lgc"], firstUri.fsPath);
		const firstModScriptIncludes = index.getModScriptIncludes(firstUri);
		assert.strictEqual(firstModScriptIncludes.length, 1,
			"a direct include of a later manifest script must be detected as a mod-script include");
		const firstDiagnostics = analyzeDocument(vscode, diagnosticDocument, firstRecord.parsed,
			firstFunctions, firstConstants, index.workspaceFunctionEntries, [], index.workspaceVariableEntries,
			firstIncludes, { modInfo: firstVisible, modScriptIncludes: firstModScriptIncludes });
		assert(firstDiagnostics.some(item => item.code === "lgc.modScriptIncludedByInclude" && item.severity === vscode.DiagnosticSeverity.Warning),
			"including a later mod script must produce a warning instead of making it visible");
		assert(firstDiagnostics.some(item => item.code === "lgc.unknownFunction" && item.message.includes("LaterFunction")),
			"calls from an earlier script to a later script function must be rejected");
		assert(firstDiagnostics.some(item => item.code === "lgc.unknownVariable" && item.message.includes("later_value")),
			"globals from later mod scripts must not be visible in earlier scripts");
		assert(firstDiagnostics.some(item => item.code === "lgc.modGlobalVariableCollision" && item.message.includes("shared_mod_global")),
			"a global declared in multiple mod scripts must be reported as a collision");

		const secondDocument = makeDocument(sourceFiles["scripts/second.lgc"], secondUri.fsPath);
		const secondDiagnostics = analyzeDocument(vscode, secondDocument, secondRecord.parsed,
			secondFunctions, secondConstants, index.workspaceFunctionEntries, [], index.workspaceVariableEntries,
			secondIncludes, { modInfo: secondVisible, modScriptIncludes: [] });
		assert(!secondDiagnostics.some(item => item.code === "lgc.unknownFunction" && item.message.includes("FirstFunction")),
			"a later mod script must not report a function from an earlier script as unknown");
		assert(!secondDiagnostics.some(item => item.code === "lgc.unknownVariable" && item.message.includes("first_value")),
			"a later mod script must be able to use globals from an earlier script");
		assert(!secondDiagnostics.some(item => item.code === "lgc.unknownVariable" && item.message.includes("FIRST_CONST")),
			"a later mod script must be able to use defines from an earlier script");

		const mapDocument = makeDocument(sourceFiles["maps/map.lgc"], mapUri.fsPath);
		const mapIncludesInWorkspace = index.getModScriptIncludes(mapUri);
		assert.strictEqual(mapIncludesInWorkspace.length, 1,
			"an include target inside a mod scripts folder must be identified as a mod script");
		const mapDiagnostics = analyzeDocument(vscode, mapDocument, mapRecord.parsed,
			mapFunctions, mapConstants, index.workspaceFunctionEntries, [], index.workspaceVariableEntries,
			mapIncludes, { modInfo: mapVisible, modScriptIncludes: mapIncludesInWorkspace });
		assert(mapDiagnostics.some(item => item.code === "lgc.modScriptIncludedByInclude" && item.severity === vscode.DiagnosticSeverity.Warning),
			"including a mod script directly must produce a warning to use mod.json");
		assert(!mapDiagnostics.some(item => item.code === "lgc.unknownFunction" &&
			["FirstFunction", "LaterFunction", "ThirdFunction"].some(name => item.message.includes(name))),
			"the map must be able to call functions from every manifest script");
		assert(!mapDiagnostics.some(item => item.code === "lgc.unknownVariable" &&
			["first_value", "second_value", "FIRST_CONST", "SECOND_CONST"].some(name => item.message.includes(name))),
			"the map must be able to use globals and defines from every manifest script");

		const firstText = sourceFiles["scripts/first.lgc"];
		const visibleModFunctions = index.getVisibleModFunctionNames(firstUri);
		const modRanges = findModFunctionRanges(tokenize(firstText), visibleModFunctions);
		assert(modRanges.some(range => firstText.slice(range.start, range.end) === "MapInit"),
			"MapInit declarations must be recognized as special mod functions");
		assert(!visibleModFunctions.has("MapLoop"),
			"the first script must not import a special function declared only by the later second script");
		const secondModFunctions = index.getVisibleModFunctionNames(secondUri);
		assert(secondModFunctions.has("MapInit") && secondModFunctions.has("MapLoop"),
			"a later mod script must recognize special entry points declared earlier and in itself");
		const mapModFunctions = index.getVisibleModFunctionNames(mapUri);
		assert(mapModFunctions.has("MapInit") && mapModFunctions.has("MapLoop"),
			"the map must recognize both special entry points from all loaded mod scripts");

		// A script file under a valid mod scripts folder is not offered as an #include completion.
		const completionVscode = {
			Position,
			Range,
			CompletionItem,
			CompletionList,
			CompletionItemKind: { File: 17 }
		};
		const modIncludeLine = '#include "';
		const modIncludeCompletions = modScriptIncludeCompletions(completionVscode,
			makeDocument(modIncludeLine, firstUri.fsPath), new Position(0, modIncludeLine.length), modIncludeLine, index);
		assert(!modIncludeCompletions.items.some(item => item.label === "second.lgc"),
			"include completion inside a mod scripts folder must not offer other mod scripts");
		assert(modIncludeCompletions.items.some(item => item.label === "../maps/script/engine_helper.lgc"),
			"include completion inside a mod scripts folder must still offer standard game scripts");

		// Non-mod folders still offer local LGC files and standard maps/script sources.
		const ordinaryDirectory = path.join(root, "maps", "ordinary");
		fs.mkdirSync(ordinaryDirectory, { recursive: true });
		const ordinaryFile = path.join(ordinaryDirectory, "map.lgc");
		const siblingFile = path.join(ordinaryDirectory, "helper.lgc");
		fs.writeFileSync(ordinaryFile, "#include ", "utf8");
		fs.writeFileSync(siblingFile, "", "utf8");
		const ordinaryDocument = makeDocument("#include ", ordinaryFile);
		const ordinaryItems = modScriptIncludeCompletions(completionVscode, ordinaryDocument,
			new Position(0, "#include ".length), "#include ", index);
		assert(ordinaryItems.items.some(item => item.label === "helper.lgc"),
			"non-mod include completion must offer LGC files in the current folder");
		assert(ordinaryItems.items.some(item => item.label === "../script/engine_helper.lgc"),
			"non-mod include completion must offer standard game scripts from maps/script");
		assert(!ordinaryItems.items.some(item => item.label.includes("scripts/first.lgc")),
			"non-mod include completion must exclude mod scripts even when they are indexed");

		index.dispose();
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

run().then(() => {
	console.log("LGC 0.2.6 ordered mod-script visibility, collision, include and entry-point regressions passed.");
}).catch(error => {
	console.error(error);
	process.exitCode = 1;
});
