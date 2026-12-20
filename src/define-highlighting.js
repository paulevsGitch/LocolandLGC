"use strict";

/**
 * Collects names which should receive the bold blue define-constant decoration.
 * @param {string} sourceText Current LGC source.
 * @param {Array<object>} constantCatalog Engine and standard-header constants.
 * @param {Map<string, object>} workspaceConstants Workspace #define map.
 * @returns {Set<string>} Constant and macro names.
 */
function collectDefinedNames(sourceText, constantCatalog = [], workspaceConstants = new Map()) {
	const names = new Set();
	for (const item of constantCatalog) {
		if (item && item.name) names.add(item.name);
	}
	for (const name of workspaceConstants.keys()) names.add(name);
	const pattern = /^[\t ]*#[\t ]*define[\t ]+([A-Za-z_]\w*)/gm;
	let match;
	while ((match = pattern.exec(sourceText)) !== null) names.add(match[1]);
	return names;
}

/**
 * Finds identifier-token source ranges matching a known macro/constant name.
 * @param {Array<{type:string,value:string,start:number,end:number}>} tokens Semantic tokens.
 * @param {Set<string>} names Known macro and constant names.
 * @returns {Array<{start:number,end:number}>} Ranges to render in bold.
 */
function findDefinedIdentifierRanges(tokens, names) {
	const result = [];
	for (const token of tokens) {
		if (token.type === "identifier" && names.has(token.value)) result.push({ start: token.start, end: token.end });
	}
	return result;
}

/**
 * Collects every catalogue/workspace function name and object-like define that resolves to a function.
 * Catalogue functions are always classified as functions, even when their built-in source file is
 * not connected to the current script through an include directive. Function-like macros,
 * expressions, cycles and aliases to unknown names remain ordinary defines.
 * @param {string} sourceText Current LGC source.
 * @param {Map<string, object>|Set<string>|Array<string>} availableFunctions Known function names.
 * @param {Map<string, import("./models").LgcConstant|string>} [availableDefines] Visible defines, including included-file aliases.
 * @returns {Map<string, {target:string,definitionOffset:number|null,targetOffset:number|null}>} Known function names, aliases and their source positions.
 */
function collectFunctionAliases(sourceText, availableFunctions, availableDefines = new Map()) {
	const functionNames = availableFunctions instanceof Map || availableFunctions instanceof Set
		? new Set(availableFunctions.keys ? availableFunctions.keys() : availableFunctions.values())
		: new Set(availableFunctions || []);
	/** @type {Map<string, {target:string,definitionOffset:number|null,targetOffset:number|null}>} */
	const definitions = new Map();
	for (const [name, item] of availableDefines) {
		if (!item || item.params !== null && item.params !== undefined) continue;
		const target = typeof item === "string" ? item.trim() : String(item.value || "").trim();
		if (/^[A-Za-z_]\w*$/.test(target)) {
			definitions.set(name, {
				target,
				definitionOffset: Number.isFinite(item.definitionOffset) ? item.definitionOffset : null,
				targetOffset: null
			});
		}
	}
	const pattern = /^[\t ]*#[\t ]*define[\t ]+([A-Za-z_]\w*)[\t ]+([A-Za-z_]\w*)[\t ]*(?=\/\/|\r?$)/gm;
	let match;
	while ((match = pattern.exec(sourceText)) !== null) {
		const alias = match[1];
		const target = match[2];
		const aliasOffset = match.index + match[0].indexOf(alias);
		const targetSearchOffset = match[0].indexOf(alias) + alias.length;
		const targetOffset = match.index + match[0].indexOf(target, targetSearchOffset);
		definitions.set(alias, { target, definitionOffset: aliasOffset, targetOffset });
	}

	/** @type {Map<string, {target:string,definitionOffset:number|null,targetOffset:number|null}>} */
	const aliases = new Map();
	// Every function from functions.json (and the merged workspace function map) is a function
	// in every script. Do not require its built-in source file to be reachable via #include.
	for (const name of functionNames) {
		aliases.set(name, { target: name, definitionOffset: null, targetOffset: null });
	}
	/**
	 * Resolves object-like aliases until a real function name is reached.
	 * Cyclic and non-function replacements are deliberately left as constants.
	 * @param {string} name Candidate macro replacement.
	 * @param {Set<string>} visited Names already traversed in this chain.
	 * @returns {string|null} Resolved function name, or null when the chain is not a function.
	 */
	function resolveFunctionTarget(name, visited) {
		if (functionNames.has(name)) return name;
		if (visited.has(name)) return null;
		const definition = definitions.get(name);
		if (!definition) return null;
		const nextVisited = new Set(visited);
		nextVisited.add(name);
		return resolveFunctionTarget(definition.target, nextVisited);
	}

	for (const [alias, definition] of definitions) {
		const target = resolveFunctionTarget(definition.target, new Set([alias]));
		if (target) aliases.set(alias, {
			target,
			definitionOffset: definition.definitionOffset,
			targetOffset: definition.targetOffset
		});
	}
	return aliases;
}

/**
 * Finds every identifier occurrence of a known function or function alias for function-colour decoration.
 * @param {Array<{type:string,value:string,start:number,end:number}>} tokens Semantic tokens.
 * @param {Map<string, {target:string,definitionOffset:number|null,targetOffset:number|null}>} aliases Known function names and aliases.
 * @returns {Array<{start:number,end:number}>} Ranges to render with the function foreground.
 */
function findFunctionAliasRanges(tokens, aliases) {
	const ranges = new Map();
	for (const token of tokens) {
		if (token.type === "identifier" && aliases.has(token.value)) {
			ranges.set(`${token.start}:${token.end}`, { start: token.start, end: token.end });
		}
	}
	for (const alias of aliases.values()) {
		if (!Number.isFinite(alias.targetOffset)) continue;
		const targetToken = tokens.find(token => token.type === "identifier" && token.start === alias.targetOffset);
		if (targetToken) ranges.set(`${targetToken.start}:${targetToken.end}`, {
			start: targetToken.start,
			end: targetToken.end
		});
	}
	return [...ranges.values()].sort((left, right) => left.start - right.start);
}

/**
 * Finds occurrences of special mod entry-point functions for their dedicated foreground.
 * Only functions with an implementation in a mod script (or one of its preceding scripts)
 * are treated as entry points; ordinary functions with similar names outside a mod stay normal.
 * @param {Array<{type:string,value:string,start:number,end:number}>} tokens Semantic tokens.
 * @param {Set<string>} visibleModFunctions Special entry points visible in the current mod context.
 * @returns {Array<{start:number,end:number}>} Identifier ranges for `MapInit` and `MapLoop`.
 */
function findModFunctionRanges(tokens, visibleModFunctions = new Set()) {
	const ranges = [];
	for (const token of tokens || []) {
		if (token.type === "identifier" && visibleModFunctions.has(token.value)) {
			ranges.push({ start: token.start, end: token.end });
		}
	}
	return ranges;
}

module.exports = {
	collectDefinedNames,
	findDefinedIdentifierRanges,
	collectFunctionAliases,
	findFunctionAliasRanges,
	findModFunctionRanges
};
