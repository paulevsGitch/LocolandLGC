"use strict";

/** @type {typeof import("fs")} */
const fs = require("fs");
/** @type {typeof import("path")} */
const path = require("path");

/**
 * Finds the string elements of one JSON array property without reserializing the manifest.
 * This preserves comments-like text, indentation, key order and unrelated formatting verbatim.
 *
 * @param {string} text Complete JSON document text.
 * @param {string} propertyName Array property to inspect.
 * @param {string} expectedValue String value to locate.
 * @returns {Array<{start:number,end:number}>} Ranges including the surrounding JSON quotes.
 */
function findJsonStringArrayValueRanges(text, propertyName, expectedValue) {
	/** @type {RegExp} */
	const propertyPattern = /"(?:\\.|[^"\\])*"\s*:\s*\[/g;
	/** @type {RegExpExecArray|null} */
	let propertyMatch;
	while ((propertyMatch = propertyPattern.exec(text)) !== null) {
		/** @type {number} */
		const keyStart = propertyMatch.index;
		/** @type {number} */
		const keyEnd = text.indexOf(":", keyStart);
		/** @type {string|undefined} */
		let key;
		try { key = JSON.parse(text.slice(keyStart, text.indexOf('"', keyStart + 1) + 1)); }
		catch (_error) { continue; }
		if (key !== propertyName) continue;
		/** @type {number} */
		const openBracket = text.indexOf("[", keyEnd);
		if (openBracket < 0) return [];
		/** @type {Array<{start:number,end:number}>} */
		const ranges = [];
		/** @type {number} */
		let cursor = openBracket + 1;
		while (cursor < text.length) {
			while (cursor < text.length && /[\s,]/.test(text[cursor])) cursor++;
			if (cursor >= text.length || text[cursor] === "]") break;
			if (text[cursor] !== '"') {
				// The manifest schema expects strings; tolerate invalid/non-string entries by skipping them.
				while (cursor < text.length && text[cursor] !== "," && text[cursor] !== "]") cursor++;
				continue;
			}
			/** @type {number} */
			const start = cursor;
			cursor++;
			/** @type {boolean} */
			let escaped = false;
			while (cursor < text.length) {
				/** @type {string} */
				const character = text[cursor];
				if (escaped) escaped = false;
				else if (character === "\\") escaped = true;
				else if (character === '"') break;
				cursor++;
			}
			if (cursor >= text.length) break;
			/** @type {number} */
			const end = cursor + 1;
			try {
				if (String(JSON.parse(text.slice(start, end))).toLowerCase() === expectedValue.toLowerCase()) ranges.push({ start, end });
			} catch (_error) {
				// An invalid array string cannot represent a valid script-list entry.
			}
			cursor = end;
		}
		return ranges;
	}
	return [];
}

/**
 * Creates a workspace edit that updates manifest script names for LGC files renamed within
 * the mod's `scripts` directory. Only the matching filename is replaced in `mod.json`.
 *
 * @param {*} vscode VS Code API namespace.
 * @param {*} _workspace VS Code workspace API (reserved for workspace-aware implementations).
 * @param {Array<{oldUri:*,newUri:*}>} files File rename operations.
 * @returns {Promise<*>} Workspace edit containing matching manifest updates.
 */
async function createModScriptFileRenameEdit(vscode, _workspace, files) {
	/** @type {*} */
	const edit = new vscode.WorkspaceEdit();
	for (const file of files || []) {
		/** @type {string|undefined} */
		const oldPath = file.oldUri && (file.oldUri.fsPath || file.oldUri.path);
		/** @type {string|undefined} */
		const newPath = file.newUri && (file.newUri.fsPath || file.newUri.path);
		if (!oldPath || !newPath || path.extname(oldPath).toLowerCase() !== ".lgc" ||
			path.extname(newPath).toLowerCase() !== ".lgc") continue;
		/** @type {string} */
		const oldDirectory = path.resolve(path.dirname(oldPath));
		/** @type {string} */
		const newDirectory = path.resolve(path.dirname(newPath));
		if (oldDirectory.toLowerCase() !== newDirectory.toLowerCase() ||
			path.basename(oldDirectory).toLowerCase() !== "scripts") continue;

		/** @type {string} */
		const modDirectory = path.dirname(oldDirectory);
		/** @type {string} */
		const manifestPath = path.join(modDirectory, "mod.json");
		/** @type {string} */
		let manifestText;
		try { manifestText = await fs.promises.readFile(manifestPath, "utf8"); }
		catch (_error) { continue; }
		/** @type {{scripts?:unknown}|null} */
		let manifest;
		try { manifest = JSON.parse(manifestText); }
		catch (_error) { continue; }
		if (!manifest || !Array.isArray(manifest.scripts)) continue;

		/** @type {string} */
		const oldName = path.basename(oldPath);
		/** @type {string} */
		const newName = path.basename(newPath);
		/** @type {Array<{start:number,end:number}>} */
		const ranges = findJsonStringArrayValueRanges(manifestText, "scripts", oldName);
		if (!ranges.length) continue;
		/** @type {*} */
		const manifestUri = vscode.Uri && typeof vscode.Uri.file === "function"
			? vscode.Uri.file(manifestPath)
			: { fsPath: manifestPath, path: manifestPath, toString: () => `file://${manifestPath.replace(/\\/g, "/")}` };
		for (const range of ranges) {
			/** @type {string} */
			const before = manifestText.slice(0, range.start);
			/** @type {number} */
			const startLine = (before.match(/\n/g) || []).length;
			/** @type {number} */
			const startCharacter = before.length - before.lastIndexOf("\n") - 1;
			/** @type {string} */
			const throughEnd = manifestText.slice(0, range.end);
			/** @type {number} */
			const endLine = (throughEnd.match(/\n/g) || []).length;
			/** @type {number} */
			const endCharacter = throughEnd.length - throughEnd.lastIndexOf("\n") - 1;
			edit.replace(manifestUri,
				new vscode.Range(new vscode.Position(startLine, startCharacter), new vscode.Position(endLine, endCharacter)),
				JSON.stringify(newName));
		}
	}
	return edit;
}

module.exports = {
	findJsonStringArrayValueRanges,
	createModScriptFileRenameEdit
};
