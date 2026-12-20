"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { parseSyntax } = require("../src/parser");
const { WorkspaceIndex } = require("../src/workspace-index");
const { RenameProvider } = require("../src/providers");
const { createModScriptFileRenameEdit } = require("../src/mod-script-rename");

class Position {
	constructor(line, character) { this.line = line; this.character = character; }
}
class Range {
	constructor(start, end) { this.start = start; this.end = end; }
}
class WorkspaceEdit {
	constructor() { this.entries = []; }
	replace(uri, range, text) { this.entries.push({ uri, range, text }); }
}

const vscode = {
	Position,
	Range,
	WorkspaceEdit,
	Uri: { file(filePath) { return makeUri(filePath); } }
};

function makeUri(filePath) {
	return {
		fsPath: filePath,
		path: filePath,
		toString() { return `file://${filePath.replace(/\\/g, "/")}`; }
	};
}

function makeDocument(text, filePath) {
	const uri = makeUri(filePath);
	const lines = text.split(/\r?\n/);
	return {
		uri,
		languageId: "lgc",
		getText(range) {
			if (!range) return text;
			return text.slice(this.offsetAt(range.start), this.offsetAt(range.end));
		},
		positionAt(offset) {
			const before = text.slice(0, offset);
			const line = (before.match(/\n/g) || []).length;
			return new Position(line, before.length - before.lastIndexOf("\n") - 1);
		},
		offsetAt(position) {
			let offset = 0;
			for (let line = 0; line < position.line; line++) offset += lines[line].length + 1;
			return offset + position.character;
		},
		getWordRangeAtPosition(position, pattern = /[A-Za-z_]\w*/) {
			const line = lines[position.line] || "";
			const matches = [...line.matchAll(new RegExp(pattern.source, "g"))];
			const match = matches.find(item => position.character >= item.index && position.character <= item.index + item[0].length);
			return match ? new Range(new Position(position.line, match.index), new Position(position.line, match.index + match[0].length)) : null;
		}
	};
}

async function run() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lgc-mod-refactor-"));
	try {
		const scriptsDirectory = path.join(root, "scripts");
		fs.mkdirSync(scriptsDirectory, { recursive: true });
		fs.writeFileSync(path.join(root, "mod.json"), JSON.stringify({
			name: "Rename test",
			scripts: ["first.lgc", "second.lgc"]
		}, null, 2), "utf8");

		const firstText = [
			"int shared_value;",
			"#define shared_alias SharedFunction",
			"void SharedFunction() {}",
			"void FirstUse() { shared_value = 1; SharedFunction(); }"
		].join("\n");
		const secondText = [
			"void SecondUse() { shared_value = 2; SharedFunction(); }",
			"void LocalShadow() { int shared_value; shared_value = 3; }"
		].join("\n");
		const helperText = "void HelperUse() { shared_value = 4; SharedFunction(); }";
		const firstPath = path.join(scriptsDirectory, "first.lgc");
		const secondPath = path.join(scriptsDirectory, "second.lgc");
		const helperPath = path.join(scriptsDirectory, "unlisted_helper.lgc");
		fs.writeFileSync(firstPath, firstText, "utf8");
		fs.writeFileSync(secondPath, secondText, "utf8");
		fs.writeFileSync(helperPath, helperText, "utf8");

		const firstDocument = makeDocument(firstText, firstPath);
		const secondDocument = makeDocument(secondText, secondPath);
		const helperDocument = makeDocument(helperText, helperPath);
		const documents = [firstDocument, secondDocument, helperDocument];
		const workspace = {
			textDocuments: documents,
			workspaceFolders: [{ uri: makeUri(root) }],
			getConfiguration() { return { get(_key, fallback) { return fallback; } }; },
			async findFiles() { return documents.map(document => document.uri); },
			asRelativePath(uri) { return path.relative(root, uri.fsPath).replace(/\\/g, "/"); },
			fs: { async readFile(uri) { return fs.promises.readFile(uri.fsPath); } }
		};
		const mockVscode = { ...vscode, workspace };
		const index = new WorkspaceIndex(mockVscode, [], [], (text, uri, relative) =>
			parseSyntax(text, uri, relative));
		await index.refresh();
		const cache = {
			get(document) {
				return { parsedSource: parseSyntax(document.getText(), document.uri, uri => workspace.asRelativePath(uri)) };
			}
		};
		const provider = new RenameProvider(mockVscode, cache, [], [], index);

		const globalUseOffset = secondText.indexOf("shared_value = 2") + 2;
		const globalPosition = secondDocument.positionAt(globalUseOffset);
		assert.strictEqual(provider.prepareRename(secondDocument, globalPosition).placeholder, "shared_value",
			"a mod global variable must be renameable from a different manifest script");
		const globalEdit = provider.provideRenameEdits(secondDocument, globalPosition, "shared_score");
		assert.strictEqual(globalEdit.entries.length, 4,
			"global rename must update its declaration and references across all mod script files, including unlisted helpers");
		assert(globalEdit.entries.every(entry => entry.text === "shared_score"),
			"all mod global variable edits must use the requested name");
		assert(!globalEdit.entries.some(entry => entry.uri.fsPath === secondPath &&
			entry.range.start.line === secondDocument.positionAt(secondText.indexOf("int shared_value")).line),
			"a local variable shadowing the mod global must not be renamed");

		const functionUseOffset = helperText.indexOf("SharedFunction()") + 3;
		const functionPosition = helperDocument.positionAt(functionUseOffset);
		assert.strictEqual(provider.prepareRename(helperDocument, functionPosition).placeholder, "SharedFunction",
			"a mod function must be renameable from any script file inside the scripts directory");
		const functionEdit = provider.provideRenameEdits(helperDocument, functionPosition, "RenamedFunction");
		assert.strictEqual(functionEdit.entries.length, 5,
			"function rename must update the declaration, macro alias and calls in every mod script file");
		assert(functionEdit.entries.every(entry => entry.text === "RenamedFunction"),
			"all function rename edits must use the requested name");

		const manifestText = fs.readFileSync(path.join(root, "mod.json"), "utf8");
		const manifestRanges = require("../src/mod-script-rename")
			.findJsonStringArrayValueRanges(manifestText, "scripts", "first.lgc");
		assert.strictEqual(manifestRanges.length, 1, "the manifest helper must locate the exact script list entry");
		const manifestEdit = await createModScriptFileRenameEdit(mockVscode, workspace, [{
			oldUri: makeUri(firstPath),
			newUri: makeUri(path.join(scriptsDirectory, "renamed_first.lgc"))
		}]);
		assert.strictEqual(manifestEdit.entries.length, 1,
			"renaming a manifest-listed .lgc file inside scripts must update mod.json");
		assert.strictEqual(manifestEdit.entries[0].text, '"renamed_first.lgc"',
			"the replacement must be the new filename including its extension");

		const outsideRename = await createModScriptFileRenameEdit(mockVscode, workspace, [{
			oldUri: makeUri(firstPath),
			newUri: makeUri(path.join(root, "renamed_first.lgc"))
		}]);
		assert.strictEqual(outsideRename.entries.length, 0,
			"moving a script out of the scripts directory must not rewrite a filename-only manifest entry");

		index.dispose();
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
	console.log("LGC mod-wide refactor and mod.json filename synchronization tests passed.");
}

run().catch(error => {
	console.error(error);
	process.exitCode = 1;
});
