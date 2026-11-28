"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const functionCatalog = require("../data/functions.json");
const constantCatalog = require("../data/constants.json");
const { parseSyntax } = require("../src/parser");
const { analyzeDocument, isConstantVisible } = require("../src/analyzer");
const { WorkspaceIndex, createConstantMap } = require("../src/workspace-index");
const { parseDocument } = require("../src/document-model");

const vscode = {
	DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
	Position: class Position { constructor(line, character) { this.line = line; this.character = character; } },
	Range: class Range { constructor(start, end) { this.start = start; this.end = end; } },
	Diagnostic: class Diagnostic { constructor(range, message, severity) { this.range = range; this.message = message; this.severity = severity; } },
	workspace: { getConfiguration() { return { get(key, fallback) {
		const values = {
			enabled: true,
			severity: "Warning",
			checkFunctionArity: false,
			checkArgumentTypes: false,
			checkAssignments: false,
			checkConstantInitializers: false,
			checkFunctionNameCollisions: false,
			checkForLoopIntDeclarations: false,
			checkForLoopSeparators: false,
			checkControlSyntax: false,
			checkEmptyAssignments: false,
			checkRepeatedAssignmentOperators: false,
			checkDuplicateDeclarations: false,
			checkSemicolons: false,
			checkDefineSyntax: false,
			checkArrayDeclarations: false,
			checkFunctionDeclarations: false,
			checkUnknownTypes: false,
			checkRepeatedDeclarationTypes: false,
			checkStringAdditionTypes: false,
			checkUnknownVariables: true,
			strictUnknownFunctions: false
		};
		return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : fallback;
	} }; } }
};

const trainsSource = "maps/script/TrainsTactDeclares.lgc";
const trainsUri = { fsPath: `/game/${trainsSource}`, toString: () => `file:///game/${trainsSource}` };
const trainsText = "#define ARR_LENGTH 16\n#define ATT_MEDIUM_DESANT 61\n";
const trainsParsed = parseSyntax(trainsText, trainsUri, () => trainsSource);
const arrLength = trainsParsed.constants.get("ARR_LENGTH");
const mediumDesant = trainsParsed.constants.get("ATT_MEDIUM_DESANT");
assert.strictEqual(arrLength.source, trainsSource, "workspace #define metadata must retain its actual source file");
assert.strictEqual(mediumDesant.source, trainsSource, "all definitions from a script must retain the same source path");

const workspaceConstants = new Map(trainsParsed.constants);
const functions = new Map(functionCatalog.map(item => [item.name, item]));
function makeDocument(text, uri) {
	return {
		uri,
		getText: () => text,
		positionAt(offset) {
			const before = text.slice(0, offset);
			const line = before.split("\n").length - 1;
			return new vscode.Position(line, offset - before.lastIndexOf("\n") - 1);
		}
	};
}
function run(source) {
	const uri = { fsPath: "/game/l20/l20.lgc", toString: () => "file:///game/l20/l20.lgc" };
	const parsed = parseSyntax(source, uri, () => "l20/l20.lgc");
	const constants = createConstantMap(parsed, constantCatalog, workspaceConstants);
	const diagnostics = analyzeDocument(vscode, makeDocument(source, uri), parsed, functions, constants);
	return { parsed, constants, diagnostics };
}

const includedSource = [
	'#include "maps\\script\\TrainsTactDeclares.lgc"',
	"void CheckTrainConstants() {",
	"	int count;",
	"	count = ARR_LENGTH + ATT_MEDIUM_DESANT;",
	"}"
].join("\n");
const included = run(includedSource);
assert(included.constants.has("ARR_LENGTH") && included.constants.has("ATT_MEDIUM_DESANT"),
	"constants from an explicitly included TrainsTactDeclares source must enter the document constant map");
assert(isConstantVisible(arrLength, included.parsed, [{ path: trainsSource, offset: 0 }], includedSource.length),
	"a direct include must make the source-tagged macro visible");
assert(!included.diagnostics.some(item => item.code === "lgc.unknownVariable" &&
	(item.message.includes("ARR_LENGTH") || item.message.includes("ATT_MEDIUM_DESANT"))),
	"ARR_LENGTH and ATT_MEDIUM_DESANT must not be reported as unknown in a map that includes TrainsTactDeclares");

const excludedSource = [
	"void CheckTrainConstants() {",
	"	int count;",
	"	count = ARR_LENGTH + ATT_MEDIUM_DESANT;",
	"}"
].join("\n");
const excluded = run(excludedSource);
assert(!excluded.constants.has("ARR_LENGTH") && !excluded.constants.has("ATT_MEDIUM_DESANT"),
	"a workspace macro source must not enter the constant map without its include");
assert(excluded.diagnostics.filter(item => item.code === "lgc.unknownVariable" &&
	(item.message.includes("ARR_LENGTH") || item.message.includes("ATT_MEDIUM_DESANT"))).length === 2,
	"macros from a source that is not included must remain unknown");


// A macro tested by #ifdef is guaranteed to be defined inside its positive branch,
// even when it is supplied by the game build and absent from the source catalog.
const peacefulFactionSource = [
	"OrderPeaceful(int a)",
	"{",
	"#ifdef FACTIONS_PEACEFUL",
	"  return (FACTIONS_PEACEFUL>>a)&1;",
	"#endif",
	"  return a==2;",
	"}"
].join("\n");
const peacefulFaction = run(peacefulFactionSource);
assert(!peacefulFaction.diagnostics.some(item => item.code === "lgc.unknownVariable" &&
	item.message.includes("FACTIONS_PEACEFUL")),
	"a macro guarded by #ifdef must not be reported as unknown inside the guarded block");

const unguardedFactionSource = "int CheckFaction() { return FACTIONS_PEACEFUL; }";
const unguardedFaction = run(unguardedFactionSource);
assert(unguardedFaction.diagnostics.some(item => item.code === "lgc.unknownVariable" &&
	item.message.includes("FACTIONS_PEACEFUL")),
	"an unknown external macro must still be reported outside its #ifdef block");

const inverseFactionSource = [
	"int CheckFaction() {",
	"#ifndef FACTIONS_PEACEFUL",
	"  return FACTIONS_PEACEFUL;",
	"#else",
	"  return FACTIONS_PEACEFUL;",
	"#endif",
	"}"
].join("\n");
const inverseFaction = run(inverseFactionSource);
assert.strictEqual(inverseFaction.diagnostics.filter(item => item.code === "lgc.unknownVariable" &&
	item.message.includes("FACTIONS_PEACEFUL")).length, 1,
	"#ifndef must not assume a macro exists in its first branch, but its #else branch guarantees it exists");

const nestedFactionSource = [
	"int CheckNestedFaction() {",
	"#ifdef OUTER_FEATURE",
	"  #ifdef FACTIONS_PEACEFUL",
	"    return (FACTIONS_PEACEFUL>>1)&1;",
	"  #endif",
	"#endif",
	"  return 0;",
	"}"
].join("\n");
const nestedFaction = run(nestedFactionSource);
assert(!nestedFaction.diagnostics.some(item => item.code === "lgc.unknownVariable" &&
	item.message.includes("FACTIONS_PEACEFUL")),
	"nested positive #ifdef guards must expose their tested macros in the nested block");


const definedExpressionSource = [
	"int CheckDefinedExpression() {",
	"#if defined(FACTIONS_PEACEFUL)",
	"  return FACTIONS_PEACEFUL;",
	"#endif",
	"  return 0;",
	"}"
].join("\n");
const definedExpression = run(definedExpressionSource);
assert(!definedExpression.diagnostics.some(item => item.code === "lgc.unknownVariable" &&
	item.message.includes("FACTIONS_PEACEFUL")),
	"#if defined(NAME) must expose the tested macro inside its positive branch");

const commentedGuardSource = [
	"/*",
	"#ifdef FACTIONS_PEACEFUL",
	"*/",
	"int CheckCommentedGuard() { return FACTIONS_PEACEFUL; }"
].join("\n");
const commentedGuard = run(commentedGuardSource);
assert(commentedGuard.diagnostics.some(item => item.code === "lgc.unknownVariable" &&
	item.message.includes("FACTIONS_PEACEFUL")),
	"an #ifdef-looking line inside a block comment must not make a macro visible");


// Reproduce the editor scenario where the open level is the workspace root but its
// maps/script include lives in a parent game folder that workspace.findFiles cannot see.
(async () => {
	const gameRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lgc-include-visibility-"));
	const levelRoot = path.join(gameRoot, "l17");
	const scriptRoot = path.join(gameRoot, "maps", "script");
	fs.mkdirSync(levelRoot, { recursive: true });
	fs.mkdirSync(scriptRoot, { recursive: true });
	const mapPath = path.join(levelRoot, "l17.lgc");
	const includePath = path.join(scriptRoot, "trainstactdeclares.lgc");
	const mapSource = [
		'#include "maps\\script\\TrainsTactDeclares.lgc"',
		"int start_trains[]=             { ATT_MEDIUM_DESANT, ATT_MEDIUM_DESANT, ATT_KAMIKAZE_UNIT, ATT_LIGHT_MORTAIR, ATT_LIGHT_MORTAIR, -1};",
		"int start_trains_task[]=        { ATA_STAND0, ATA_STAND1, ATA_STAND2, ATA_PATROL0, ATA_PATROL1, ATA_PATROL2, ATA_PATROL3, ATA_PATROL4, ATA_PATROL5, 0};",
		"int train_capacity = ARR_LENGTH;"
	].join("\n");
	const includeSource = [
		"#define ARR_LENGTH 16",
		"#define ATT_MEDIUM_DESANT 61",
		"#define ATT_KAMIKAZE_UNIT 46",
		"#define ATT_LIGHT_MORTAIR 10",
		"#define ATA_STAND0 0",
		"#define ATA_STAND1 1",
		"#define ATA_STAND2 2",
		"#define ATA_PATROL0 20",
		"#define ATA_PATROL1 21",
		"#define ATA_PATROL2 22",
		"#define ATA_PATROL3 23",
		"#define ATA_PATROL4 24",
		"#define ATA_PATROL5 25"
	].join("\n");
	fs.writeFileSync(mapPath, mapSource);
	fs.writeFileSync(includePath, includeSource);
	const makeUri = filePath => ({
		fsPath: filePath,
		toString: () => `file://${filePath.replace(/\\/g, "/")}`
	});
	const mapUri = makeUri(mapPath);
	const workspaceApi = {
		workspaceFolders: [{ uri: makeUri(levelRoot) }],
		textDocuments: [],
		getConfiguration() { return { get(_key, fallback) { return fallback; } }; },
		async findFiles() { return [mapUri]; },
		asRelativePath(uri) { return path.relative(levelRoot, uri.fsPath).split(path.sep).join("/"); },
		fs: { async readFile(uri) { return fs.promises.readFile(uri.fsPath); } }
	};
	const indexVscode = {
		workspace: workspaceApi,
		Uri: { file: makeUri }
	};
	const index = new WorkspaceIndex(indexVscode, functionCatalog, constantCatalog,
		(text, uri, getRelativePath) => parseDocument(text, uri, getRelativePath, functionCatalog));
	try {
		await index.refresh();
		const parsed = parseDocument(mapSource, mapUri, () => "l17/l17.lgc", functionCatalog);
		const indexedMap = index.makeConstantMap(parsed);
		const expectedNames = [
			"ARR_LENGTH", "ATT_MEDIUM_DESANT", "ATT_KAMIKAZE_UNIT", "ATT_LIGHT_MORTAIR",
			"ATA_STAND0", "ATA_STAND1", "ATA_STAND2",
			"ATA_PATROL0", "ATA_PATROL1", "ATA_PATROL2", "ATA_PATROL3", "ATA_PATROL4", "ATA_PATROL5"
		];
		for (const name of expectedNames) {
			assert(indexedMap.has(name), `included library constant '${name}' must be indexed even when outside the workspace folder`);
			assert.strictEqual(indexedMap.get(name).source.toLowerCase(), "maps/script/trainstactdeclares.lgc",
				`'${name}' must retain its include source`);
		}
		const document = makeDocument(mapSource, mapUri);
		const functions = new Map(functionCatalog.map(item => [item.name, item]));
		const diagnostics = analyzeDocument(vscode, document, parsed, functions, indexedMap,
			index.workspaceFunctionEntries, functionCatalog, index.workspaceVariableEntries);
		const unknownConstants = diagnostics.filter(item => item.code === "lgc.unknownVariable" &&
			expectedNames.some(name => item.message.includes(`'${name}'`)));
		assert.deepStrictEqual(unknownConstants, [],
			"the exact l17 start_trains initializers must not report included constants as unknown");

		const withoutIncludeSource = mapSource.replace(/^#include[^\n]*\n/, "");
		const withoutIncludeParsed = parseDocument(withoutIncludeSource, mapUri, () => "l17/l17.lgc", functionCatalog);
		const withoutIncludeMap = index.makeConstantMap(withoutIncludeParsed);
		assert(!withoutIncludeMap.has("ARR_LENGTH") && !withoutIncludeMap.has("ATT_MEDIUM_DESANT") && !withoutIncludeMap.has("ATA_STAND0"),
			"TrainsTactDeclares constants must remain unavailable when their include is removed");
	} finally {
		fs.rmSync(gameRoot, { recursive: true, force: true });
	}
})().then(() => {
	console.log("LGC workspace constant source-visibility smoke tests passed.");
}).catch(error => {
	console.error(error);
	process.exitCode = 1;
});
