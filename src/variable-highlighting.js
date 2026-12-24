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
 * @param {Array<{path:string,offset:number}>} [visibilityIncludes] Additional ordered sources, including mod scripts.
 * @returns {{int:Array<{start:number,end:number}>,string:Array<{start:number,end:number}>}} Ranges grouped by primitive type.
 */
function findTypedVariableRanges(sourceText, parsed, tokens, workspaceVariableEntries = new Map(), globalCatalog = [], visibilityIncludes = []) {
	const includes = parseIncludeDirectives(sourceText).concat(visibilityIncludes || []);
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

/**
 * Finds declarations whose names are never referenced as visible symbols in the document.
 * Variable declarations are resolved through the same lexical-scope rules as normal analysis;
 * workspace `#define` declarations are checked by excluding their own directive-name tokens.
 *
 * @param {string} sourceText Complete document text.
 * @param {import("./models").ParsedSource} parsed Parsed document snapshot.
 * @param {{includeGlobalVariables?:boolean,usedGlobalNames?:Set<string>}} [options] Mod-wide global usage context.
 * @returns {{variables:Array<{start:number,end:number}>,constants:Array<{start:number,end:number}>}} Unused declaration ranges.
 */
function findUnusedSymbolRanges(_sourceText, parsed, options = {}) {
	/** @type {Array<{start:number,end:number}>} */
	const variableRanges = [];
	/** @type {Array<{start:number,end:number}>} */
	const constantRanges = [];
	/** @type {import("./models").Token[]} */
	const tokens = parsed.tokens || [];
	/** @type {import("./models").VariableDeclaration[]} */
	const variableDeclarations = [];
	/** @type {Map<string, import("./models").VariableDeclaration[]>} */
	const variableDeclarationsByName = new Map();
	/** @type {Set<number>} */
	const variableDeclarationOffsets = new Set();
	/** @type {Set<import("./models").VariableDeclaration>} */
	const usedDeclarations = new Set();
	for (const declarations of (parsed.variables || new Map()).values()) {
		for (const declaration of declarations) {
			if (!declaration.token) continue;
			variableDeclarations.push(declaration);
			variableDeclarationOffsets.add(declaration.token.start);
			if (!variableDeclarationsByName.has(declaration.name)) variableDeclarationsByName.set(declaration.name, []);
			variableDeclarationsByName.get(declaration.name).push(declaration);
		}
	}
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (token.type !== "identifier" || variableDeclarationOffsets.has(token.start) ||
			[".", "->"].includes(tokens[index - 1]?.value)) continue;
		for (const declaration of variableDeclarationsByName.get(token.value) || []) {
			if (resolveVariable(parsed.variables, token.value, token.start) !== declaration) continue;
			usedDeclarations.add(declaration);
			break;
		}
	}
	for (const declaration of variableDeclarations) {
		const isGlobal = Boolean(declaration.scope && declaration.scope.depth === 0);
		if (isGlobal) {
			if (!options.includeGlobalVariables || (options.usedGlobalNames || new Set()).has(declaration.name)) continue;
			variableRanges.push({ start: declaration.token.start, end: declaration.token.end });
			continue;
		}
		if (usedDeclarations.has(declaration)) continue;
		variableRanges.push({ start: declaration.token.start, end: declaration.token.end });
	}

	// Script-level constants can be consumed by the game engine without source references.
	// Keep the result property for the decoration provider API, but do not mark #define names.
	return { variables: variableRanges, constants: constantRanges };
}

module.exports = { findTypedVariableRanges, findUnusedSymbolRanges };
