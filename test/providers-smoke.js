"use strict";

const assert = require("assert");
const { parseSyntax } = require("../src/parser");
const { tokenize } = require("../src/lexer");
const { FormattingProvider, CompletionProvider } = require("../src/providers");
const { findTypedVariableRanges } = require("../src/variable-highlighting");
const globalVariables = require("../data/global-variables.json");

class MockPosition {
	constructor(line, character) { this.line = line; this.character = character; }
}
class MockRange {
	constructor(start, end, endLine, endCharacter) {
		if (arguments.length === 4) {
			this.start = new MockPosition(start, end);
			this.end = new MockPosition(endLine, endCharacter);
		} else {
			this.start = start;
			this.end = end;
		}
	}
}
class MockCompletionItem {
	constructor(label, kind) { this.label = label; this.kind = kind; }
}
class MockMarkdownString {
	constructor(value) { this.value = value; }
}
class MockSnippetString {
	constructor(value) { this.value = value; }
}
class MockCompletionList {
	constructor(items, isIncomplete) { this.items = items; this.isIncomplete = isIncomplete; }
}

const formattingVscode = {
	workspace: { getConfiguration() { return { get(_key, fallback) { return fallback; } }; } },
	TextEdit: { replace(range, text) { return { range, text }; } }
};
const selectionText = "void Selected(){int value=1;}";
const selectionRange = { start: 0, end: selectionText.length };
const formattingDocument = { uri: {}, getText(range) { return range ? selectionText.slice(range.start, range.end) : selectionText; } };
const rangeEdits = new FormattingProvider(formattingVscode)
	.provideDocumentRangeFormattingEdits(formattingDocument, selectionRange, { insertSpaces: true, tabSize: 4 });
assert.strictEqual(rangeEdits.length, 1, "formatting a selected LGC range must return one replacement edit");
assert.strictEqual(rangeEdits[0].range, selectionRange, "range formatting must not replace text outside the selection");
assert(rangeEdits[0].text.includes("    int value = 1;"), "range formatting must apply the same indentation and spacing settings as document formatting");
assert(!rangeEdits[0].text.endsWith("\n"), "range formatting must not insert a document-final newline inside the selection");

const source = [
	'#include "helper.lgc"',
	"#define SCRIPT_CONST 7",
	"int scriptGlobal;",
	"void LocalFunction(int argument) {",
	"    int localValue;",
	"    localValue = argument;",
	"}"
].join("\n");
const uri = { toString: () => "file:///workspace/main.lgc" };
const parsed = parseSyntax(source, uri);
const offset = source.indexOf("localValue =") + "localValue =".length + 1;
const workspaceVariableEntries = new Map([
	["helperGlobal", [{ name: "helperGlobal", type: "string", isArray: false, source: "helper.lgc" }]],
	["hiddenGlobal", [{ name: "hiddenGlobal", type: "int", isArray: false, source: "hidden.lgc" }]]
]);
const workspaceConstants = new Map([
	["HELPER_CONST", { name: "HELPER_CONST", value: "3", source: "helper.lgc", description: "Helper constant." }],
	["ARR_LENGTH", { name: "ARR_LENGTH", value: "16", source: "maps/script/TrainsTactDeclares.lgc", description: "Train array length." }],
	["ATT_MEDIUM_DESANT", { name: "ATT_MEDIUM_DESANT", value: "61", source: "maps/script/TrainsTactDeclares.lgc", description: "Medium assault unit type." }]
]);
const engineConstant = { name: "ENGINE_CONST", value: "4", source: "export.lgc", description: "Engine constant." };
const functionsMap = new Map();
const constantsMap = new Map([
	["SCRIPT_CONST", parsed.constants.get("SCRIPT_CONST")],
	["HELPER_CONST", workspaceConstants.get("HELPER_CONST")],
	["ARR_LENGTH", workspaceConstants.get("ARR_LENGTH")],
	["ATT_MEDIUM_DESANT", workspaceConstants.get("ATT_MEDIUM_DESANT")],
	["ENGINE_CONST", engineConstant]
]);
const workspaceIndex = { workspaceVariableEntries, workspaceConstants };
const documentCache = {
	workspaceIndex,
	get() {
		return {
			parsedSource: parsed,
			functionsMap: { get: () => functionsMap },
			constantsMap: { get: () => constantsMap }
		};
	}
};
const completionVscode = {
	Range: MockRange,
	Position: MockPosition,
	CompletionItem: MockCompletionItem,
	CompletionItemKind: { Variable: 6, Constant: 21, Function: 3, Keyword: 14 },
	MarkdownString: MockMarkdownString,
	SnippetString: MockSnippetString,
	CompletionList: MockCompletionList
};
const lines = source.split("\n");
const completionDocument = {
	uri,
	getText(range) {
		if (!range) return source;
		const start = this.offsetAt(range.start);
		const end = this.offsetAt(range.end);
		return source.slice(start, end);
	},
	lineAt(line) { return { text: lines[line] || "" }; },
	offsetAt(position) {
		let result = 0;
		for (let line = 0; line < position.line; line++) result += lines[line].length + 1;
		return result + position.character;
	}
};
const line = source.slice(0, offset).split("\n").length - 1;
const character = offset - (source.lastIndexOf("\n", offset - 1) + 1);
const completions = new CompletionProvider(completionVscode, documentCache)
	.provideCompletionItems(completionDocument, new MockPosition(line, character));
const byName = new Map(completions.items.map(item => [item.label, item]));
assert(byName.has("localValue") && byName.get("localValue").sortText.startsWith("0_"),
	"visible local variables must receive the highest variable-completion priority");
assert(byName.has("argument") && byName.get("argument").sortText.startsWith("0_"),
	"function parameters must receive the highest variable-completion priority");
assert(byName.has("scriptGlobal") && byName.get("scriptGlobal").sortText.startsWith("1_"),
	"current-script globals must be ranked after local variables");
assert(byName.has("SCRIPT_CONST") && byName.get("SCRIPT_CONST").sortText.startsWith("1_"),
	"current-script #define constants must be ranked with script-level symbols");
assert(byName.has("helperGlobal") && byName.get("helperGlobal").sortText.startsWith("2_"),
	"symbols from included scripts must be ranked after current-script symbols");
assert(byName.has("HELPER_CONST") && byName.get("HELPER_CONST").sortText.startsWith("2_"),
	"#define constants from included scripts must be ranked after current-script symbols");
assert(!byName.has("hiddenGlobal"), "workspace globals from files not included by the current script must not be suggested");
assert(byName.has("player_x") && byName.get("player_x").sortText.startsWith("3_"),
	"standard-header globals must be ranked after current-script and included symbols");
assert(byName.has("ENGINE_CONST") && byName.get("ENGINE_CONST").sortText.startsWith("4_"),
	"standard engine constants must be ranked after script-level symbols");
assert(!byName.has("ARR_LENGTH") && !byName.has("ATT_MEDIUM_DESANT"),
	"constants from TrainsTactDeclares must not be suggested when the current script does not include that source");

const colorSource = "#define LIMIT 10\nint number;\nstring caption;\nvoid Use() { int local; number = local; caption = \"x\"; }\nplayer_x = number;";
const colorParsed = parseSyntax(colorSource);
const typedRanges = findTypedVariableRanges(colorSource, colorParsed, tokenize(colorSource), new Map(), globalVariables);
const intNames = typedRanges.int.map(range => colorSource.slice(range.start, range.end));
const stringNames = typedRanges.string.map(range => colorSource.slice(range.start, range.end));
assert(intNames.includes("number") && intNames.includes("local") && intNames.includes("player_x"),
	"int declarations, local references and standard-header globals must be recognized for type coloring");
assert(stringNames.includes("caption"), "string declarations and references must be recognized for type coloring");
assert(!intNames.includes("LIMIT") && !stringNames.includes("LIMIT"), "#define constants must retain their separate blue decoration");

console.log("LGC provider smoke tests passed.");
