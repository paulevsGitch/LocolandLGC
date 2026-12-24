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
				"void FirstUse() { LaterFunction(); second_value = SECOND_CONST; }"
			].join("\n"),
			"scripts/second.lgc": [
				"int second_value;",
				"int shared_mod_global;",
				"#define SECOND_CONST 22",
				"#define ORDERED_CONST 22",
				"void LaterFunction() { first_value = FIRST_CONST; }",
				"void MapLoop() {}",
				"void SecondUse() { LaterFunction(); }"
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
		assert(mapLoopDeclaration && mapLoopDeclaration.description.includes("once per game step") && mapLoopDeclaration.description.includes("not called while the Escape menu is open"),
			"MapLoop must describe its per-step map behavior and pause while the Escape menu is open");

		const firstVisible = index.getModScriptInfo(firstUri);
		const secondVisible = index.getModScriptInfo(secondUri);
		const mapVisible = index.getModScriptInfo(mapUri);
		assert.deepStrictEqual(firstVisible.visibleScripts.map(item => item.name), ["second.lgc"],
			"a same-mod include must move its dependency before the importing script");
		assert.strictEqual(secondVisible.visibleScripts.length, 0,
			"the included dependency must not see the importer which loads after it");
		assert.deepStrictEqual(mapVisible.visibleScripts.map(item => item.name), ["second.lgc", "first.lgc", "third.lgc"],
			"a map outside scripts must see all scripts in the effective include-aware load order");

		const firstFunctions = index.makeFunctionMap(firstRecord.parsed, firstUri);
		const secondFunctions = index.makeFunctionMap(secondRecord.parsed, secondUri);
		const thirdFunctions = index.makeFunctionMap(thirdRecord.parsed, thirdUri);
		const mapFunctions = index.makeFunctionMap(mapRecord.parsed, mapUri);
		assert(firstFunctions.has("FirstFunction") && firstFunctions.has("LaterFunction"),
			"the importer must resolve functions from its same-mod include dependency");
		assert(secondFunctions.has("LaterFunction") && !secondFunctions.has("FirstFunction"),
			"the included dependency must not resolve symbols from its importer");
		assert(thirdFunctions.has("FirstFunction") && thirdFunctions.has("LaterFunction") && thirdFunctions.has("ThirdFunction"),
			"the third script must resolve all earlier functions and itself");
		assert(mapFunctions.has("FirstFunction") && mapFunctions.has("LaterFunction") && mapFunctions.has("ThirdFunction"),
			"the map must resolve every function loaded by mod.json");

		const firstConstants = index.makeConstantMap(firstRecord.parsed, firstUri);
		const secondConstants = index.makeConstantMap(secondRecord.parsed, secondUri);
		const mapConstants = index.makeConstantMap(mapRecord.parsed, mapUri);
		assert(firstConstants.has("FIRST_CONST") && firstConstants.has("SECOND_CONST"),
			"the importer must resolve defines from its same-mod include dependency");
		assert(!secondConstants.has("FIRST_CONST") && secondConstants.has("SECOND_CONST"),
			"the included dependency must not resolve defines from its importer");
		assert(mapConstants.has("FIRST_CONST") && mapConstants.has("SECOND_CONST"),
			"the map must see defines from all scripts in the manifest");
		assert.strictEqual(firstConstants.get("ORDERED_CONST").value, "11",
			"the first script must retain its own preprocessor value");
		assert.strictEqual(secondConstants.get("ORDERED_CONST").value, "22",
			"the included dependency must retain its own macro value");
		assert.strictEqual(firstConstants.get("ORDERED_CONST").value, "11",
			"the importer must override a macro from the included dependency");
		assert.strictEqual(mapConstants.get("ORDERED_CONST").value, "33",
			"the map must resolve the final macro value in include-aware load order, regardless of workspace enumeration order");

		const firstIncludes = index.getVisibleIncludePaths(firstUri);
		const secondIncludes = index.getVisibleIncludePaths(secondUri);
		const mapIncludes = index.getVisibleIncludePaths(mapUri);
		assert(firstIncludes.some(item => item.path.toLowerCase().includes("second.lgc")),
			"the importer must receive the declarations of the included script as a prior source");
		assert(!secondIncludes.some(item => item.path.toLowerCase().includes("first.lgc")),
			"the included dependency must not receive declarations from the importer");
		assert(mapIncludes.some(item => item.path.toLowerCase().includes("third.lgc")),
			"the map's semantic include context must include the complete mod script list");

		const diagnosticDocument = makeDocument(sourceFiles["scripts/first.lgc"], firstUri.fsPath);
		const firstModScriptIncludes = index.getModScriptIncludes(firstUri);
		assert.strictEqual(firstModScriptIncludes.length, 0,
			"same-mod script includes are valid and establish dependency load order");
		const firstDiagnostics = analyzeDocument(vscode, diagnosticDocument, firstRecord.parsed,
			firstFunctions, firstConstants, index.workspaceFunctionEntries, [], index.workspaceVariableEntries,
			firstIncludes, { modInfo: firstVisible, modScriptIncludes: firstModScriptIncludes });
		assert(!firstDiagnostics.some(item => item.code === "lgc.modIncludeOutsideScripts"),
			"a same-mod include must not be reported as an invalid game-script include");
		assert(!firstDiagnostics.some(item => item.code === "lgc.unknownFunction" && item.message.includes("LaterFunction")),
			"the importer must resolve functions from the same-mod include dependency");
		assert(!firstDiagnostics.some(item => item.code === "lgc.unknownVariable" && item.message.includes("second_value")),
			"the importer must resolve globals from the same-mod include dependency");
		assert(firstDiagnostics.some(item => item.code === "lgc.modGlobalVariableCollision" && item.message.includes("shared_mod_global")),
			"a global declared in multiple mod scripts must be reported as a collision");

		const secondDocument = makeDocument(sourceFiles["scripts/second.lgc"], secondUri.fsPath);
		const secondDiagnostics = analyzeDocument(vscode, secondDocument, secondRecord.parsed,
			secondFunctions, secondConstants, index.workspaceFunctionEntries, [], index.workspaceVariableEntries,
			secondIncludes, { modInfo: secondVisible, modScriptIncludes: [] });
		assert(secondDiagnostics.some(item => item.code === "lgc.unknownFunction" && item.message.includes("FirstFunction")) === false,
			"the included dependency must resolve its own function definitions");
		assert(!secondDiagnostics.some(item => item.code === "lgc.unknownVariable" && item.message.includes("SECOND_CONST")),
			"the included dependency must resolve its own defines");

		const mapDocument = makeDocument(sourceFiles["maps/map.lgc"], mapUri.fsPath);
		const mapIncludesInWorkspace = index.getModScriptIncludes(mapUri);
		assert.strictEqual(mapIncludesInWorkspace.length, 0,
			"a map outside the mod scripts directory has no invalid mod-script include directives");
		const mapDiagnostics = analyzeDocument(vscode, mapDocument, mapRecord.parsed,
			mapFunctions, mapConstants, index.workspaceFunctionEntries, [], index.workspaceVariableEntries,
			mapIncludes, { modInfo: mapVisible, modScriptIncludes: mapIncludesInWorkspace });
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
		assert(visibleModFunctions.has("MapLoop"),
			"the importer must recognize the special function declared by its included dependency");
		const secondModFunctions = index.getVisibleModFunctionNames(secondUri);
		assert(!secondModFunctions.has("MapInit") && secondModFunctions.has("MapLoop"),
			"the included dependency must not import a special entry point from its later importer");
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
	console.log("LGC 0.3.0 include-priority mod-script visibility, collision and entry-point regressions passed.");
}).catch(error => {
	console.error(error);
	process.exitCode = 1;
});
