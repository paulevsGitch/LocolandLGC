"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { tokenize } = require("../src/lexer");
const { parseSyntax, resolveVariable } = require("../src/parser");
const {
	findVariableAt, variableReferenceTokens, renameDefineEdits, renameFunctionEdits
} = require("../src/refactor");
const { formatLgcText } = require("../src/formatter");
const { Lazy } = require("../src/lazy");
const { WorkspaceIndex } = require("../src/workspace-index");
const { parseDocument } = require("../src/document-model");
const { collectFunctionAliases, findFunctionAliasRanges } = require("../src/define-highlighting");

class MockPosition {
	constructor(line, character) { this.line = line; this.character = character; }
}
class MockRange {
	constructor(start, end) { this.start = start; this.end = end; }
}
class MockWorkspaceEdit {
	constructor() { this.entries = []; }
	replace(uri, range, text) { this.entries.push({ uri, range, text }); }
}
const renameVscode = { Position: MockPosition, Range: MockRange, WorkspaceEdit: MockWorkspaceEdit };
function makeDocument(text) {
	const uri = { toString: () => "file:///rename.lgc" };
	const document = {
		uri,
		getText(range) {
			if (!range) return text;
			return text.slice(this.offsetAt(range.start), this.offsetAt(range.end));
		},
		positionAt(offset) {
			const before = text.slice(0, offset);
			const line = before.split("\n").length - 1;
			return new MockPosition(line, offset - before.lastIndexOf("\n") - 1);
		},
		offsetAt(position) {
			const lines = text.split("\n");
			let offset = 0;
			for (let line = 0; line < position.line; line++) offset += lines[line].length + 1;
			return offset + position.character;
		},
		getWordRangeAtPosition(position, pattern = /[A-Za-z_]\w*/) {
			const line = text.split("\n")[position.line] || "";
			const match = [...line.matchAll(new RegExp(pattern.source, "g"))].find(item =>
				position.character >= item.index && position.character <= item.index + item[0].length);
			if (!match) return null;
			return new MockRange(new MockPosition(position.line, match.index), new MockPosition(position.line, match.index + match[0].length));
		}
	};
	return document;
}

const source = [
	"void ScopeTest() {",
	"    int value;",
	"    value = 1;",
	"    { string value; value = \"inner\"; }",
	"    value = 2;",
	"}"
].join("\n");
const parsed = parseSyntax(source, { toString: () => "file:///scope.lgc" });
const outer = findVariableAt(parsed, "value", source.indexOf("value;"));
const innerOffset = source.indexOf("value;", source.indexOf("value;") + 1);
const inner = findVariableAt(parsed, "value", innerOffset);
assert(outer && inner && outer !== inner, "the parser must create distinct symbols for shadowed declarations");
assert.strictEqual(resolveVariable(parsed.variables, "value", source.indexOf("value = 2")).type, "int");
assert.strictEqual(variableReferenceTokens(parsed, outer).length, 3, "rename references must stay bound to the outer variable");
assert.strictEqual(variableReferenceTokens(parsed, inner).length, 2, "rename references must stay bound to the inner variable");

const lexical = 'string text = "brace } // content"; /* comment { */ int n = 1;';
assert(tokenize(lexical).some(token => token.type === "string" && token.value === '"brace } // content"'));
assert.strictEqual(formatLgcText(formatLgcText(source)), formatLgcText(source), "formatter output must be idempotent");


const macroSource = "#define RAILS 10\nvoid UseRails() { int value; value = RAILS; }";
const macroParsed = parseSyntax(macroSource);
const macroDocument = makeDocument(macroSource);
const macroOffset = macroSource.indexOf("RAILS") + 1;
const macroPosition = macroDocument.positionAt(macroOffset);
const macroEdit = renameDefineEdits(renameVscode, macroParsed, macroDocument, macroPosition, "TRACKS");
assert.strictEqual(macroEdit.entries.length, 2,
	"renaming a local #define must update the declaration and every identifier reference");
assert(macroEdit.entries.every(entry => entry.text === "TRACKS"), "all macro rename replacements must use the requested name");

const functionSource = "Helper(int value) { return value; }\nvoid Caller() { Helper(1); }";
const functionParsed = parseSyntax(functionSource);
const functionDocument = makeDocument(functionSource);
const functionOffset = functionSource.lastIndexOf("Helper") + 1;
const functionEdit = renameFunctionEdits(renameVscode, functionParsed, functionDocument,
	functionDocument.positionAt(functionOffset), "RenamedHelper");
assert.strictEqual(functionEdit.entries.length, 2,
	"renaming a user-defined function must update its declaration and call sites in the current file");
assert.throws(() => renameFunctionEdits(renameVscode, functionParsed, functionDocument,
	functionDocument.positionAt(functionOffset), "Sin", [{ name: "Sin" }], []),
	"standard engine function names must not be used as rename targets");
assert.throws(() => renameDefineEdits(renameVscode, macroParsed, macroDocument, macroPosition,
	"MAX", [], [{ name: "MAX" }]), "standard engine constant names must not be used as rename targets");

let calls = 0;
const lazy = new Lazy(() => ++calls);
assert.strictEqual(lazy.get(), 1);
assert.strictEqual(lazy.get(), 1);
assert.strictEqual(calls, 1, "lazy symbol maps must be evaluated once per snapshot");

async function verifyWorkspaceIndex() {
	const fileA = { toString: () => "file:///a.lgc" };
	const fileB = { toString: () => "file:///b.lgc" };
	const files = new Map([
		[fileA.toString(), Buffer.from("#define SHARED_CONST 7\nint sharedGlobal;\nvoid SharedName() {}")],
		[fileB.toString(), Buffer.from("void SharedName() {}")]
	]);
	const vscode = {
		workspace: {
			textDocuments: [],
			getConfiguration() { return { get(_name, fallback) { return fallback; } }; },
			async findFiles() { return [fileA, fileB]; },
			fs: { async readFile(uri) { return files.get(uri.toString()); } },
			asRelativePath(uri) { return uri.toString(); }
		}
	};
	const index = new WorkspaceIndex(vscode, [], [], (text, uri, relative) =>
		parseDocument(text, uri, relative, []));
	await index.refresh();
	assert.strictEqual(index.workspaceFunctionEntries.get("SharedName").length, 2,
		"workspace indexing must preserve every same-name function declaration for collision analysis");
	assert(index.workspaceFunctions.has("SharedName"), "workspace index must retain a lookup-friendly function map");
	const indexedVariable = index.workspaceVariableEntries.get("sharedGlobal")[0];
	assert.strictEqual(indexedVariable.uri, fileA,
		"Indexed global variables must retain their source URI for Go To Definition");
	assert.deepStrictEqual(indexedVariable.position, { line: 1, character: 4 },
		"Indexed global variables must retain their declaration position");
	const indexedConstant = index.workspaceConstantEntries.get("SHARED_CONST")[0];
	assert.strictEqual(indexedConstant.uri, fileA,
		"Indexed #define constants must retain their source URI for Go To Definition");
	assert.deepStrictEqual(indexedConstant.position, { line: 0, character: 8 },
		"Indexed #define constants must retain their declaration position");
	index.dispose();
}

async function verifyInheritedFunctionAliases() {
	const rootDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "locoland-lgc-include-test-"));
	try {
		const sourceFiles = {
			"main.lgc": [
				'#include "common.lgc"',
				"#define ROOT_ALIAS TargetFunction",
				'#include "parent.lgc"'
			].join("\n"),
			"common.lgc": "#define HEADER_ALIAS TargetFunction",
			"parent.lgc": [
				"#define PARENT_ALIAS ROOT_ALIAS",
				'#include "child.lgc"',
				"#define LATE_ALIAS TargetFunction"
			].join("\n"),
			"child.lgc": "void ChildCaller() { PARENT_ALIAS(); ROOT_ALIAS(); HEADER_ALIAS(); LATE_ALIAS(); }"
		};
		const uris = new Map();
		for (const [fileName, text] of Object.entries(sourceFiles)) {
			const fsPath = path.join(rootDirectory, fileName);
			fs.writeFileSync(fsPath, text, "utf8");
			uris.set(fileName, {
				fsPath,
				path: fsPath,
				toString() { return `file://${fsPath.replace(/\\/g, "/")}`; }
			});
		}
		const workspaceUri = { fsPath: rootDirectory, path: rootDirectory };
		const vscode = {
			workspace: {
				textDocuments: [],
				workspaceFolders: [{ uri: workspaceUri }],
				getConfiguration() { return { get(_name, fallback) { return fallback; } }; },
				async findFiles() { return [...uris.values()]; },
				async asRelativePath(uri) { return path.relative(rootDirectory, uri.fsPath).replace(/\\/g, "/"); },
				fs: { async readFile(uri) { return fs.promises.readFile(uri.fsPath); } }
			},
			Uri: { file(fsPath) {
				return { fsPath, path: fsPath, toString() { return `file://${fsPath.replace(/\\/g, "/")}`; } };
			} }
		};
		const index = new WorkspaceIndex(vscode, [], [], (text, uri, relative) =>
			parseDocument(text, uri, relative, []));
		await index.refresh();
		const inheritedDefines = index.getInheritedDefines(uris.get("child.lgc"));
		assert(inheritedDefines.has("ROOT_ALIAS"),
			"a child script must inherit a macro defined in its parent before the parent includes it");
		assert(inheritedDefines.has("PARENT_ALIAS"),
			"a child script must inherit macros defined directly in its immediate parent before its include");
		assert(inheritedDefines.has("HEADER_ALIAS"),
			"a child script must inherit macros imported into its parent by earlier nested includes");
		assert(!inheritedDefines.has("LATE_ALIAS"),
			"a child script must not inherit macros defined in its parent after the include directive");

		const childText = sourceFiles["child.lgc"];
		const aliases = collectFunctionAliases(childText, new Map([ ["TargetFunction", {}] ]), inheritedDefines);
		for (const name of ["ROOT_ALIAS", "PARENT_ALIAS", "HEADER_ALIAS"]) {
			assert.strictEqual(aliases.get(name)?.target, "TargetFunction",
				`the inherited alias '${name}' must resolve to its function in the child script`);
		}
		assert(!aliases.has("LATE_ALIAS"), "macros declared after a parent include must not be classified as visible function aliases");
		const aliasRanges = findFunctionAliasRanges(tokenize(childText), aliases);
		for (const name of ["ROOT_ALIAS", "PARENT_ALIAS", "HEADER_ALIAS"]) {
			const callOffset = childText.indexOf(name);
			assert(aliasRanges.some(range => range.start === callOffset),
				`the inherited function alias '${name}' must receive function highlighting in the child file`);
		}
		index.dispose();
	} finally {
		fs.rmSync(rootDirectory, { recursive: true, force: true });
	}
}

verifyWorkspaceIndex().then(verifyInheritedFunctionAliases).then(() => {
	console.log("Modular refactor smoke tests passed.");
}).catch(error => {
	console.error(error);
	process.exitCode = 1;
});
