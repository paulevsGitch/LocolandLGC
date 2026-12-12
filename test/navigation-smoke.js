"use strict";

const assert = require("assert");
const { parseSyntax } = require("../src/parser");
const {
	findLabelAt, findLabelHighlightRanges, findGotoKeywordRanges, findMissingGotoTargets,
	findUnusedLabelRanges
} = require("../src/label-highlighting");
const { DefinitionProvider, RenameProvider } = require("../src/providers");

class MockPosition {
	constructor(line, character) { this.line = line; this.character = character; }
}
class MockRange {
	constructor(start, end) { this.start = start; this.end = end; }
}
class MockLocation {
	constructor(uri, position) { this.uri = uri; this.range = new MockRange(position, position); }
}
class MockWorkspaceEdit {
	constructor() { this.entries = []; }
	replace(uri, range, text) { this.entries.push({ uri, range, text }); }
}

const vscode = { Position: MockPosition, Range: MockRange, Location: MockLocation, WorkspaceEdit: MockWorkspaceEdit };

function makeDocument(text, uri = { toString: () => "file:///navigation.lgc" }) {
	const lines = text.split("\n");
	return {
		uri,
		version: 1,
		getText(range) {
			if (!range) return text;
			return text.slice(this.offsetAt(range.start), this.offsetAt(range.end));
		},
		positionAt(offset) {
			const before = text.slice(0, offset);
			const line = (before.match(/\n/g) || []).length;
			return new MockPosition(line, before.length - before.lastIndexOf("\n") - 1);
		},
		offsetAt(position) {
			let result = 0;
			for (let line = 0; line < position.line; line++) result += (lines[line] || "").length + 1;
			return result + position.character;
		},
		getWordRangeAtPosition(position, pattern = /[A-Za-z_]\w*/) {
			const line = lines[position.line] || "";
			const regex = new RegExp(pattern.source, "g");
			let match;
			while ((match = regex.exec(line)) !== null) {
				if (position.character >= match.index && position.character < match.index + match[0].length) {
					return new MockRange(
						new MockPosition(position.line, match.index),
						new MockPosition(position.line, match.index + match[0].length)
					);
				}
			}
			return null;
		}
	};
}

function offsetOfNth(source, text, occurrence = 0) {
	let offset = -1;
	let from = 0;
	for (let index = 0; index <= occurrence; index++) {
		offset = source.indexOf(text, from);
		assert.notStrictEqual(offset, -1, `Could not find occurrence ${index} of ${text}`);
		from = offset + text.length;
	}
	return offset;
}

const source = [
	"#define LIMIT 20",
	"void Work() {",
	"\tint value;",
	"\tvalue = LIMIT;",
	"\tgoto Done;",
	"\tUnused:",
	"\tvalue = 2;",
	"\tDone:",
	"\tvalue = 3;",
	"}",
	"void Other() {",
	"\tgoto Done;",
	"\tDone:",
	"}"
].join("\n");
const document = makeDocument(source);
const parsed = parseSyntax(source, document.uri);
const workspaceIndex = {
	workspaceFunctions: new Map(),
	workspaceVariableEntries: new Map(),
	workspaceConstantEntries: new Map()
};
const documentCache = { get() { return { parsedSource: parsed }; } };

const doneDeclarationOffset = offsetOfNth(source, "Done", 1);
const doneReferenceOffset = offsetOfNth(source, "Done", 0);
const doneReference = findLabelAt(source, parsed, "Done", doneReferenceOffset);
assert(doneReference && doneReference.token.start === doneDeclarationOffset,
	"Go To Definition label resolution must bind goto targets to their label declaration");
assert(findLabelAt(source, parsed, "Done", doneDeclarationOffset),
	"A label declaration must resolve to itself for navigation and rename");
const otherGotoOffset = offsetOfNth(source, "Done", 2);
const otherLabelOffset = offsetOfNth(source, "Done", 3);
const otherLabelReference = findLabelAt(source, parsed, "Done", otherGotoOffset);
assert(otherLabelReference && otherLabelReference.token.start === otherLabelOffset,
	"Same-named labels in different functions must resolve independently");
assert.strictEqual(findMissingGotoTargets(source, parsed).length, 0,
	"A goto to a declared label must not produce an unresolved-label diagnostic");
assert(findUnusedLabelRanges(source, parsed).some(range => range.start === source.indexOf("Unused")),
	"Labels without incoming goto statements must remain identifiable as unused");
assert(!findUnusedLabelRanges(source, parsed).some(range => range.start === doneDeclarationOffset),
	"Labels targeted by goto must not be marked unused");
const labelRanges = findLabelHighlightRanges(source, parsed);
assert(labelRanges.some(range => range.start === doneDeclarationOffset) &&
	labelRanges.some(range => range.start === doneReferenceOffset),
	"Label declarations and goto target identifiers must receive the bright label colour");
assert(findGotoKeywordRanges(parsed).some(range => source.slice(range.start, range.end) === "goto"),
	"The goto keyword must have a dedicated base-colour range");

const definitionProvider = new DefinitionProvider(vscode, workspaceIndex, documentCache);
const doneDefinition = definitionProvider.provideDefinition(document, document.positionAt(doneReferenceOffset + 1));
assert(doneDefinition && doneDefinition.uri === document.uri &&
	doneDefinition.range.start.line === document.positionAt(doneDeclarationOffset).line &&
	doneDefinition.range.start.character === document.positionAt(doneDeclarationOffset).character,
	"Go To Definition on goto target must navigate to its label declaration");

const valueUseOffset = offsetOfNth(source, "value", 1);
const valueDeclarationOffset = offsetOfNth(source, "value", 0);
const valueDefinition = definitionProvider.provideDefinition(document, document.positionAt(valueUseOffset + 1));
assert(valueDefinition && valueDefinition.range.start.line === document.positionAt(valueDeclarationOffset).line &&
	valueDefinition.range.start.character === document.positionAt(valueDeclarationOffset).character,
	"Go To Definition on a variable reference must navigate to its declaration");

const limitUseOffset = offsetOfNth(source, "LIMIT", 1);
const limitDeclarationOffset = offsetOfNth(source, "LIMIT", 0);
const limitDefinition = definitionProvider.provideDefinition(document, document.positionAt(limitUseOffset + 1));
assert(limitDefinition && limitDefinition.range.start.line === document.positionAt(limitDeclarationOffset).line &&
	limitDefinition.range.start.character === document.positionAt(limitDeclarationOffset).character,
	"Go To Definition on a local constant must navigate to its #define declaration");

const renameProvider = new RenameProvider(vscode, documentCache);
const preparedRename = renameProvider.prepareRename(document, document.positionAt(doneReferenceOffset + 1));
assert.strictEqual(preparedRename.placeholder, "Done",
	"F2 must be available from a goto target as well as from its declaration");
const renameEdit = renameProvider.provideRenameEdits(document, document.positionAt(doneReferenceOffset + 1), "Finished");
assert.strictEqual(renameEdit.entries.length, 2,
	"Renaming a label must update its declaration and all matching goto references in the same function");
assert(renameEdit.entries.every(entry => entry.text === "Finished"),
	"Every label rename edit must use the requested spelling");
assert(renameEdit.entries.some(entry => entry.range.start.line === document.positionAt(doneDeclarationOffset).line),
	"Label rename must include the declaration token");
const declarationRename = renameProvider.prepareRename(document, document.positionAt(doneDeclarationOffset + 1));
assert.strictEqual(declarationRename.placeholder, "Done",
	"F2 must also be available directly on a label declaration");
assert.throws(() => renameProvider.provideRenameEdits(
	document, document.positionAt(doneReferenceOffset + 1), "Unused"),
"A label cannot be renamed to another label already declared in the same function");

const includeSource = [
	"#include \"common.lgc\"",
	"void IncludedUse() {",
	"\tsharedValue = SHARED_LIMIT;",
	"}"
].join("\n");
const includeDocument = makeDocument(includeSource, { toString: () => "file:///level.lgc" });
const includeParsed = parseSyntax(includeSource, includeDocument.uri);
const commonUri = { toString: () => "file:///common.lgc" };
const includeWorkspaceIndex = {
	workspaceFunctions: new Map(),
	workspaceVariableEntries: new Map([[
		"sharedValue", [{ name: "sharedValue", source: "common.lgc", uri: commonUri, position: { line: 4, character: 2 } }]
	]]),
	workspaceConstantEntries: new Map([[
		"SHARED_LIMIT", [{ name: "SHARED_LIMIT", source: "common.lgc", uri: commonUri, position: { line: 1, character: 8 } }]
	]])
};
const includeProvider = new DefinitionProvider(vscode, includeWorkspaceIndex, {
	get() { return { parsedSource: includeParsed }; }
});
const sharedValueOffset = includeSource.indexOf("sharedValue");
const sharedValueDefinition = includeProvider.provideDefinition(
	includeDocument, includeDocument.positionAt(sharedValueOffset + 1));
assert(sharedValueDefinition && sharedValueDefinition.uri === commonUri &&
	sharedValueDefinition.range.start.line === 4 && sharedValueDefinition.range.start.character === 2,
	"A variable included from another workspace script must navigate to its indexed declaration");
const sharedLimitOffset = includeSource.indexOf("SHARED_LIMIT");
const sharedLimitDefinition = includeProvider.provideDefinition(
	includeDocument, includeDocument.positionAt(sharedLimitOffset + 1));
assert(sharedLimitDefinition && sharedLimitDefinition.uri === commonUri &&
	sharedLimitDefinition.range.start.line === 1 && sharedLimitDefinition.range.start.character === 8,
	"A constant included from another workspace script must navigate to its indexed declaration");

console.log("LGC navigation and label-rename smoke tests passed.");
