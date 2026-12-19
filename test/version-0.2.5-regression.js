"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { parseSyntax } = require("../src/parser");
const { analyzeDocument, isCompileTimeConstant } = require("../src/analyzer");
const { tokenize } = require("../src/lexer");
const {
	CompletionProvider,
	preprocessorDirectiveCompletions,
	modScriptIncludeCompletions
} = require("../src/providers");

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
			return new vscode.Position(line, offset - before.lastIndexOf("\n") - 1);
		},
		offsetAt(position) {
			let offset = 0;
			for (let line = 0; line < position.line; line++) offset += lines[line].length + 1;
			return offset + position.character;
		}
	};
}

function analyze(source, catalogue = []) {
	const filePath = path.join(os.tmpdir(), "lgc-0.2.5-regression.lgc");
	const uri = makeUri(filePath);
	const parsed = parseSyntax(source, uri, () => "lgc-0.2.5-regression.lgc");
	const functions = new Map(catalogue.map(item => [item.name, item]));
	for (const fn of parsed.functions) functions.set(fn.name, fn);
	const constants = new Map(parsed.constants);
	const diagnostics = analyzeDocument(vscode, makeDocument(source, filePath), parsed, functions, constants,
		new Map(), catalogue, new Map());
	return { parsed, functions, constants, diagnostics };
}

// A semicolon cannot terminate an expression immediately before an operator.
const getModVid = {
	name: "GetModVid",
	returnType: "int",
	params: [{ name: "item_id", type: "string", optional: false }],
	source: "OpenLocoland",
	category: "OpenLocoland API",
	description: "Returns the VID index for a mod item string ID."
};
let result = analyze([
	"void UseModItem() {",
	"\tint glowing_flower_light_end_vid;",
	'\tglowing_flower_light_end_vid; = GetModVid("glowing_flowers_light_end");',
	"}"
].join("\n"), [getModVid]);
assert(result.diagnostics.some(item => item.code === "lgc.semicolonInsideExpression" && item.severity === vscode.DiagnosticSeverity.Error),
	"a semicolon before an assignment operator must be reported as an error");
assert(!analyze('void UseModItem() { int vid; vid = GetModVid("glowing_flowers_light_end"); }', [getModVid])
	.diagnostics.some(item => item.code === "lgc.semicolonInsideExpression"),
	"ordinary completed statements and assignments must remain valid");
assert(!analyze("void Loop() { int i; for (i = 0; i < 10; i++) { i = i + 1; } }")
	.diagnostics.some(item => item.code === "lgc.semicolonInsideExpression"),
	"semicolons separating for-loop clauses must not be reported");
assert(analyze('void Use(int collected_count) { Log("+" itoa(collected_count)); }')
	.diagnostics.some(item => item.code === "lgc.missingStringConcatenation"),
	"a string literal followed by an expression without '+' must be reported");
assert(!analyze('void Use(int collected_count) { Log("+" + itoa(collected_count)); }')
	.diagnostics.some(item => item.code === "lgc.missingStringConcatenation"),
	"explicit string concatenation with '+' must remain valid");

// An integer scalar cannot be indexed, while an array or pointer parameter can.
result = analyze("int a; void Use() { a[5] = 10; }");
assert(result.diagnostics.some(item => item.code === "lgc.indexingNonArrayVariable" && item.severity === vscode.DiagnosticSeverity.Error),
	"indexing an int scalar must be reported as an error");
assert(!analyze("int a[10]; void Use() { a[5] = 10; }").diagnostics.some(item => item.code === "lgc.indexingNonArrayVariable"),
	"indexing a declared array must remain valid");
assert(!analyze("void Use(int *a) { a[5] = 10; }").diagnostics.some(item => item.code === "lgc.indexingNonArrayVariable"),
	"indexing a pointer parameter must remain valid");

// Defines after leading blank lines retain their replacement values and work as array dimensions.
const macroSource = "\n\n#define COUNT 8\nint data[COUNT];\nvoid Use() { int local[COUNT]; }";
result = analyze(macroSource);
const count = result.parsed.constants.get("COUNT");
assert(count && count.value === "8", "a #define after blank lines must retain its replacement value");
assert(isCompileTimeConstant(result.parsed.variables.get("data")[0].arraySizeTokens, result.constants,
	new Set(), result.parsed.variables), "a preprocessor constant must be accepted as an array size after blank lines");
assert(!result.diagnostics.some(item => item.code === "lgc.nonConstantArraySize"),
	"a #define constant must be accepted as an array size in later file and function blocks");

// A line beginning with # offers only the supported preprocessor directives.
class MockCompletionItem {
	constructor(label, kind) { this.label = label; this.kind = kind; }
}
class MockCompletionList {
	constructor(items, isIncomplete) { this.items = items; this.isIncomplete = isIncomplete; }
}
const completionVscode = {
	Position: vscode.Position,
	Range: vscode.Range,
	CompletionItem: MockCompletionItem,
	CompletionList: MockCompletionList,
	CompletionItemKind: { Keyword: 14, File: 17 }
};
const hashCompletions = preprocessorDirectiveCompletions(completionVscode, "#", 0, 1);
assert.deepStrictEqual(hashCompletions.items.map(item => item.label), ["define", "include"],
	"a bare preprocessor hash must offer only define and include");
const includeWordCompletions = preprocessorDirectiveCompletions(completionVscode, "#inc", 0, 4);
assert.deepStrictEqual(includeWordCompletions.items.map(item => item.label), ["include"],
	"directive completion must filter to the typed preprocessor keyword");

// Include completion within a mod scripts folder suggests sibling LGC scripts only.
const modRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lgc-0.2.5-mod-completion-"));
const scriptsDirectory = path.join(modRoot, "scripts");
fs.mkdirSync(scriptsDirectory, { recursive: true });
const currentScript = path.join(scriptsDirectory, "main.lgc");
fs.writeFileSync(currentScript, "#include \"other", "utf8");
fs.writeFileSync(path.join(scriptsDirectory, "other.lgc"), "", "utf8");
fs.writeFileSync(path.join(scriptsDirectory, "other_tools.lgc"), "", "utf8");
fs.writeFileSync(path.join(scriptsDirectory, "readme.txt"), "", "utf8");
const includeLine = '#include "other';
const includeDocument = makeDocument(includeLine, currentScript);
const includeItems = modScriptIncludeCompletions(completionVscode, includeDocument,
	new vscode.Position(0, includeLine.length), includeLine);
assert.deepStrictEqual(includeItems.items.map(item => item.label), ["other.lgc", "other_tools.lgc"],
	"mod include completion must suggest matching sibling .lgc scripts and exclude the current file/non-LGC files");
const unquotedIncludeLine = "#include ";
const unquotedIncludeItems = modScriptIncludeCompletions(completionVscode, includeDocument,
	new vscode.Position(0, unquotedIncludeLine.length), unquotedIncludeLine);
assert.strictEqual(unquotedIncludeItems.items[0].insertText, "\"other.lgc\"",
	"include completion must add quotes when the user has not opened an include path yet");
const preprocessorProvider = new CompletionProvider(completionVscode, {
	get() { throw new Error("preprocessor completion must not need the parsed-document cache"); }
});
const providerDirectiveItems = preprocessorProvider.provideCompletionItems(
	makeDocument("#", currentScript), new vscode.Position(0, 1));
assert.deepStrictEqual(providerDirectiveItems.items.map(item => item.label), ["define", "include"],
	"the completion provider must short-circuit normal symbol suggestions on preprocessor lines");
fs.rmSync(modRoot, { recursive: true, force: true });

console.log("LGC 0.2.5 syntax, preprocessor, array-index and mod-script completion regressions passed.");
