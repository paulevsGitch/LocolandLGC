"use strict";

/** @type {typeof import("./parser")} */
const { resolveVariable } = require("./parser");
/** @type {typeof import("./header-symbols")} */
const { isAlwaysAvailableSource } = require("./header-symbols");
/** @type {typeof import("./analyzer")} */
const { parseIncludeDirectives, isFunctionSourceIncluded } = require("./analyzer");

/**
 * Finds visible typed-variable identifier ranges for editor decorations.
 * Local declarations win over file-scope names; included globals are available only
 * after their include directive, while standard-header globals are always visible.
 * @param {string} sourceText Complete document text.
 * @param {import("./models").ParsedSource} parsed Parsed document snapshot.
 * @param {import("./models").Token[]} tokens Tokenized document.
 * @param {Map<string, object[]>} workspaceVariableEntries Indexed global declarations.
 * @param {Array<import("./models").GlobalVariableCatalogueEntry>} globalCatalog Standard globals.
 * @returns {{int:Array<{start:number,end:number}>,string:Array<{start:number,end:number}>}} Ranges grouped by primitive type.
 */
function findTypedVariableRanges(sourceText, parsed, tokens, workspaceVariableEntries = new Map(), globalCatalog = []) {
	const includes = parseIncludeDirectives(sourceText);
	const globalByName = new Map(globalCatalog.map(item => [item.name, item]));
	const result = { int: [], string: [] };
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (token.type !== "identifier" || tokens[index + 1]?.value === "(" ||
			tokens[index - 1]?.value === "." || tokens[index - 1]?.value === "->") continue;
		const declarations = parsed.variables.get(token.value) || [];
		const ownDeclaration = declarations.find(entry => entry.token && entry.token.start === token.start);
		const resolved = ownDeclaration || resolveVariable(parsed.variables, token.value, token.start);
		let type = resolved && resolved.type;
		if (!type) {
			const global = globalByName.get(token.value);
			if (global) type = global.type;
		}
		if (!type) {
			const workspaceEntry = (workspaceVariableEntries.get(token.value) || []).find(entry =>
				isAlwaysAvailableSource(entry.source) || isFunctionSourceIncluded(entry.source, includes, token.start));
			if (workspaceEntry) type = workspaceEntry.type;
		}
		if (type === "int" || type === "string") result[type].push({ start: token.start, end: token.end });
	}
	return result;
}

module.exports = { findTypedVariableRanges };
