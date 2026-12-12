"use strict";

/** @type {typeof import("./syntax-checks")} */
const { preprocessorLines } = require("./syntax-checks");
/** @type {typeof import("./language-constants")} */
const { KEYWORDS, CONTROL_WORDS } = require("./language-constants");

/**
 * Finds the function or file scope which owns a source offset.
 * C-style labels are scoped to one function; labels outside a function share file scope.
 *
 * @param {import("./models").ParsedSource} parsed Parsed document snapshot.
 * @param {number} offset Source offset to resolve.
 * @returns {object|null} Owning function, or `null` for file scope.
 */
function labelScopeAt(parsed, offset) {
	return (parsed.functions || []).find(fn => fn.bodyOpenOffset !== null && fn.bodyOpenOffset !== undefined &&
		offset > fn.bodyOpenOffset &&
		(fn.bodyCloseOffset === null || fn.bodyCloseOffset === undefined || offset < fn.bodyCloseOffset)) || null;
}

/**
 * Finds labels declared with `name:` and the function (or file) scope that owns them.
 * C-style labels are scoped to one function; labels outside a function share file scope.
 *
 * @param {string} sourceText Complete LGC source text.
 * @param {import("./models").ParsedSource} parsed Parsed document snapshot.
 * @returns {Array<{name:string,token:import("./models").Token,scope:object|null}>} Label declarations.
 */
function collectLabelDeclarations(sourceText, parsed) {
	const tokens = parsed.tokens || [];
	const ignoredLines = preprocessorLines(tokens, sourceText);
	/** @type {Array<{name:string,token:import("./models").Token,scope:object|null}>} */
	const declarations = [];

	for (let index = 0; index < tokens.length - 1; index++) {
		const token = tokens[index];
		if (token.type !== "identifier" || tokens[index + 1].value !== ":" || ignoredLines.has(token.line)) continue;
		if (["case", "default"].includes(token.value)) continue;

		const lineStart = sourceText.lastIndexOf("\n", token.start - 1) + 1;
		const prefix = sourceText.slice(lineStart, token.start).trim();
		const previous = tokens[index - 1] ? tokens[index - 1].value : "";
		if (prefix && ![";", "{", "}"].includes(previous)) continue;

		declarations.push({ name: token.value, token, scope: labelScopeAt(parsed, token.start) });
	}

	return declarations;
}

/**
 * Collects identifier tokens used as `goto` targets, preserving their function scope.
 * Comments and preprocessor lines are ignored by the lexer and preprocessor filter.
 *
 * @param {string} sourceText Complete LGC source text.
 * @param {import("./models").ParsedSource} parsed Parsed document snapshot.
 * @returns {Array<{name:string,token:import("./models").Token,scope:object|null}>} Goto target references.
 */
function collectGotoReferences(sourceText, parsed) {
	const tokens = parsed.tokens || [];
	const ignoredLines = preprocessorLines(tokens, sourceText);
	/** @type {Array<{name:string,token:import("./models").Token,scope:object|null}>} */
	const references = [];
	for (let index = 0; index < tokens.length - 1; index++) {
		const token = tokens[index];
		if (token.type !== "identifier" || token.value !== "goto" || ignoredLines.has(token.line)) continue;
		const target = tokens[index + 1];
		if (!target || target.type !== "identifier" || ignoredLines.has(target.line)) continue;
		references.push({ name: target.value, token: target, scope: labelScopeAt(parsed, token.start) });
	}
	return references;
}

/**
 * Resolves a label declaration from either its declaration token or a matching `goto` target.
 *
 * @param {string} sourceText Complete LGC source text.
 * @param {import("./models").ParsedSource} parsed Parsed document snapshot.
 * @param {string} name Label spelling under the cursor.
 * @param {number} offset Cursor token start offset.
 * @returns {{name:string,token:import("./models").Token,scope:object|null}|null} Matching label declaration.
 */
function findLabelAt(sourceText, parsed, name, offset) {
	const declarations = collectLabelDeclarations(sourceText, parsed);
	const declaration = declarations.find(item => item.name === name && item.token.start === offset);
	if (declaration) return declaration;
	const reference = collectGotoReferences(sourceText, parsed).find(item =>
		item.name === name && item.token.start === offset);
	if (!reference) return null;
	return declarations.find(item => item.name === name && item.scope === reference.scope) || null;
}

/**
 * Finds whether the cursor is on a `goto` target, including targets that do not resolve.
 * This prevents a broken label reference from falling through to a same-named variable.
 *
 * @param {string} sourceText Complete LGC source text.
 * @param {import("./models").ParsedSource} parsed Parsed document snapshot.
 * @param {number} offset Source offset of the selected identifier.
 * @returns {boolean} True when the selected token is the target of a goto statement.
 */
function isGotoTargetAt(sourceText, parsed, offset) {
	return collectGotoReferences(sourceText, parsed).some(item => item.token.start === offset);
}

/**
 * Returns all declaration and reference ranges which should use the bright label colour.
 *
 * @param {string} sourceText Complete LGC source text.
 * @param {import("./models").ParsedSource} parsed Parsed document snapshot.
 * @returns {Array<{start:number,end:number}>} Label declaration and goto target ranges.
 */
function findLabelHighlightRanges(sourceText, parsed) {
	const ranges = new Map();
	for (const item of [...collectLabelDeclarations(sourceText, parsed), ...collectGotoReferences(sourceText, parsed)]) {
		ranges.set(item.token.start, { start: item.token.start, end: item.token.end });
	}
	return [...ranges.values()];
}

/**
 * Finds every `goto` keyword so it can receive the reference blue used as the label colour base.
 *
 * @param {import("./models").ParsedSource} parsed Parsed document snapshot.
 * @returns {Array<{start:number,end:number}>} Goto keyword ranges.
 */
function findGotoKeywordRanges(parsed) {
	const tokens = parsed.tokens || [];
	const ignoredLines = preprocessorLines(tokens, parsed.text || "");
	return tokens.filter(token => token.type === "identifier" && token.value === "goto" && !ignoredLines.has(token.line))
		.map(token => ({ start: token.start, end: token.end }));
}

/**
 * Finds `goto` targets which do not resolve to a label in the same function or file scope.
 *
 * @param {string} sourceText Complete LGC source text.
 * @param {import("./models").ParsedSource} parsed Parsed document snapshot.
 * @returns {import("./models").Token[]} Unresolved goto target identifiers.
 */
function findMissingGotoTargets(sourceText, parsed) {
	const declarations = collectLabelDeclarations(sourceText, parsed);
	const references = collectGotoReferences(sourceText, parsed);
	return references
		.filter(reference => !declarations.some(declaration =>
			declaration.name === reference.name && declaration.scope === reference.scope))
		.map(reference => reference.token);
}

/**
 * Finds labels which have no incoming `goto` from their owning function or file scope.
 *
 * @param {string} sourceText Complete LGC source text.
 * @param {import("./models").ParsedSource} parsed Parsed document snapshot.
 * @returns {Array<{start:number,end:number}>} Label-name ranges to render in pale grey.
 */
function findUnusedLabelRanges(sourceText, parsed) {
	const declarations = collectLabelDeclarations(sourceText, parsed);
	const references = collectGotoReferences(sourceText, parsed);
	return declarations
		.filter(item => !references.some(reference =>
			reference.name === item.name && reference.scope === item.scope))
		.map(item => ({ start: item.token.start, end: item.token.end }));
}

/**
 * Creates a rename edit for one label and every goto target bound to it in the same function.
 *
 * @param {*} vscode VS Code API namespace.
 * @param {import("./models").ParsedSource} parsed Parsed document snapshot.
 * @param {string} sourceText Complete LGC source text.
 * @param {*} document Current text document.
 * @param {*} position Cursor position on the label declaration or goto target.
 * @param {string} newName Requested label spelling.
 * @returns {*} VS Code workspace edit containing the label and target replacements.
 * @throws {Error} When the selected label cannot be resolved or the new name is invalid.
 */
function renameLabelEdits(vscode, parsed, sourceText, document, position, newName) {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(newName) || KEYWORDS.includes(newName) || CONTROL_WORDS.has(newName)) {
		throw new Error("The new name must be a valid LGC identifier and must not be a keyword.");
	}
	const range = document.getWordRangeAtPosition(position, /[A-Za-z_]\w*/);
	if (!range) throw new Error("Place the cursor on a label declaration or goto target to rename it.");
	const name = document.getText(range);
	const declaration = findLabelAt(sourceText, parsed, name, document.offsetAt(range.start));
	if (!declaration) throw new Error("The selected identifier is not a label in the current function or file scope.");
	if (newName !== name && collectLabelDeclarations(sourceText, parsed).some(item =>
		item.name === newName && item.scope === declaration.scope)) {
		throw new Error(`A label named '${newName}' already exists in this scope.`);
	}

	const tokens = [declaration.token, ...collectGotoReferences(sourceText, parsed)
		.filter(item => item.name === name && item.scope === declaration.scope).map(item => item.token)];
	const edit = new vscode.WorkspaceEdit();
	for (const token of tokens) {
		edit.replace(document.uri,
			new vscode.Range(document.positionAt(token.start), document.positionAt(token.end)), newName);
	}
	return edit;
}

module.exports = {
	labelScopeAt,
	collectLabelDeclarations,
	collectGotoReferences,
	findLabelAt,
	isGotoTargetAt,
	findLabelHighlightRanges,
	findGotoKeywordRanges,
	findMissingGotoTargets,
	findUnusedLabelRanges,
	renameLabelEdits
};
