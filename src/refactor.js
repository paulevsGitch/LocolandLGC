"use strict";

/** @type {typeof import("./lexer")} */
const { tokenize } = require("./lexer");
/** @type {typeof import("./parser")} */
const { resolveVariable } = require("./parser");
/** @type {typeof import("./language-constants")} */
const { KEYWORDS } = require("./language-constants");

/**
 * Finds the variable declaration selected by a cursor position.
 * The declaration token is checked first; otherwise the nearest visible lexical binding
 * is resolved. Function names, constants and unknown identifiers are not variable targets.
 * @param {import("./models").ParsedSource} parsed Parsed document with lexical variable bindings.
 * @param {string} name Identifier under the cursor.
 * @param {number} offset Cursor source offset.
 * @returns {import("./models").VariableDeclaration|null} Selected declaration, if any.
 */
function findVariableAt(parsed, name, offset) {
	const entries = parsed.variables.get(name) || [];
	const declaration = entries.find(entry => entry.token && entry.token.start === offset);
	return declaration || resolveVariable(parsed.variables, name, offset);
}

/**
 * Returns only tokens that resolve to one exact variable declaration.
 * Same-spelled identifiers bound to a different function or nested block are excluded;
 * this identity check is what makes rename safe in the presence of lexical shadowing.
 * @param {import("./models").ParsedSource} parsed Parsed document.
 * @param {import("./models").VariableDeclaration} declaration Selected declaration.
 * @returns {import("./models").Token[]} Declaration token and its bound references.
 */
function variableReferenceTokens(parsed, declaration) {
	if (!declaration) return [];
	return parsed.tokens.filter(token => {
		if (token.type !== "identifier" || token.value !== declaration.name) return false;
		if (declaration.token && token.start === declaration.token.start) return true;
		return resolveVariable(parsed.variables, token.value, token.start) === declaration;
	});
}

/**
 * Creates a workspace edit that renames one variable and its lexically bound references.
 * The new spelling must be a valid non-keyword identifier and must not collide with another
 * declaration in the same scope or a preprocessor definition in the current document.
 *
 * @param {*} vscode VS Code API namespace.
 * @param {*} document Text document being edited.
 * @param {import("./models").ParsedSource} parsed Parsed snapshot for the document.
 * @param {*} position Cursor position on the variable name.
 * @param {string} newName Requested identifier spelling.
 * @returns {*} VS Code `WorkspaceEdit` containing declaration/reference replacements.
 * @throws {Error} When the symbol cannot be renamed safely or the new name is invalid.
 */
function renameVariableEdits(vscode, document, parsed, position, newName) {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(newName) || KEYWORDS.includes(newName)) {
		throw new Error("The new name must be a valid LGC identifier and must not be a keyword.");
	}
	const range = document.getWordRangeAtPosition(position, /[A-Za-z_]\w*/);
	if (!range) throw new Error("Place the cursor on a variable name to rename it.");
	const name = document.getText(range);
	const declaration = findVariableAt(parsed, name, document.offsetAt(range.start));
	if (!declaration) throw new Error("The symbol at this position is not a variable in the current scope.");
	if (newName !== name) {
		const sameScope = parsed.variables.get(newName) || [];
		if (sameScope.some(entry => entry.scope === declaration.scope && entry !== declaration)) {
			throw new Error(`A variable named '${newName}' already exists in this scope.`);
		}
		if (parsed.constants && parsed.constants.has(newName)) {
			throw new Error(`The name '${newName}' is already used by a preprocessor definition.`);
		}
	}

	const edit = new vscode.WorkspaceEdit();
	for (const token of variableReferenceTokens(parsed, declaration)) {
		edit.replace(document.uri,
			new vscode.Range(document.positionAt(token.start), document.positionAt(token.end)), newName);
	}
	return edit;
}


/**
 * Finds a local #define declaration token for the selected name.
 * @param {import("./models").ParsedSource} parsed Parsed document.
 * @param {string} name Identifier spelling.
 * @returns {import("./models").Token|null} Definition token, if it belongs to this document.
 */
function findDefineToken(parsed, name) {
	const tokens = parsed.tokens || [];
	for (let index = 0; index < tokens.length; index++) {
		if (tokens[index].value === name && tokens[index - 1]?.value === "define") return tokens[index];
	}
	return null;
}

/**
 * Returns whether a name is reserved by the built-in engine function or constant catalogue.
 * @param {string} name Symbol spelling.
 * @param {Array<object>} functionCatalog Engine function entries.
 * @param {Array<object>} constantCatalog Engine constant entries.
 * @returns {boolean} True for a standard API name that must not be renamed.
 */
function isReservedEngineName(name, functionCatalog = [], constantCatalog = []) {
	return functionCatalog.some(item => item.name === name) || constantCatalog.some(item => item.name === name);
}

/**
 * Creates edits for a user-defined macro and all identifier references in the current file.
 * Standard API constants cannot be renamed, and a new name cannot collide with any known symbol.
 * @param {*} vscode VS Code API namespace.
 * @param {import("./models").ParsedSource} parsed Parsed document.
 * @param {*} document Current document.
 * @param {*} position Cursor position.
 * @param {string} newName Requested identifier.
 * @param {Array<object>} [functionCatalog=[]] Engine functions.
 * @param {Array<object>} [constantCatalog=[]] Engine constants.
 * @returns {*} Workspace edit for the macro definition and references.
 */
function renameDefineEdits(vscode, parsed, document, position, newName, functionCatalog = [], constantCatalog = []) {
	validateRenameName(newName);
	const range = document.getWordRangeAtPosition(position, /[A-Za-z_]\w*/);
	if (!range) throw new Error("Place the cursor on a user-defined #define constant to rename it.");
	const name = document.getText(range);
	const definition = findDefineToken(parsed, name);
	if (!definition || !parsed.constants?.has(name)) throw new Error("Only #define constants declared in the current file can be renamed.");
	if (isReservedEngineName(name, functionCatalog, constantCatalog)) throw new Error("Standard engine constants cannot be renamed.");
	if (newName !== name && (parsed.constants.has(newName) || parsed.variables.has(newName) ||
		isReservedEngineName(newName, functionCatalog, constantCatalog))) {
		throw new Error(`The name '${newName}' is already in use.`);
	}
	const edit = new vscode.WorkspaceEdit();
	for (const token of parsed.tokens) {
		if (token.type === "identifier" && token.value === name) {
			edit.replace(document.uri, new vscode.Range(document.positionAt(token.start), document.positionAt(token.end)), newName);
		}
	}
	return edit;
}

/**
 * Creates edits for a user-defined function and its declaration/call sites in the current file.
 * Engine API names and prototypes are deliberately excluded.
 * @param {*} vscode VS Code API namespace.
 * @param {import("./models").ParsedSource} parsed Parsed document.
 * @param {*} document Current document.
 * @param {*} position Cursor position.
 * @param {string} newName Requested identifier.
 * @param {Array<object>} [functionCatalog=[]] Engine functions.
 * @param {Array<object>} [constantCatalog=[]] Engine constants.
 * @returns {*} Workspace edit for the function and local call sites.
 */
function renameFunctionEdits(vscode, parsed, document, position, newName, functionCatalog = [], constantCatalog = []) {
	validateRenameName(newName);
	const range = document.getWordRangeAtPosition(position, /[A-Za-z_]\w*/);
	if (!range) throw new Error("Place the cursor on a user-defined function to rename it.");
	const name = document.getText(range);
	const definitions = (parsed.functions || []).filter(fn => fn.name === name && !fn.external && fn.bodyOpenOffset !== null);
	if (!definitions.length || isReservedEngineName(name, functionCatalog, constantCatalog)) {
		throw new Error("Only user-defined functions in the current file can be renamed. Standard engine functions cannot be renamed.");
	}
	if (newName !== name && ((parsed.functions || []).some(fn => fn.name === newName) ||
		parsed.constants?.has(newName) || parsed.variables?.has(newName) ||
		isReservedEngineName(newName, functionCatalog, constantCatalog))) {
		throw new Error(`The name '${newName}' is already in use.`);
	}
	const declarationOffsets = new Set(definitions.map(fn => fn.offset));
	const edit = new vscode.WorkspaceEdit();
	for (const token of parsed.tokens || []) {
		if (token.type !== "identifier" || token.value !== name) continue;
		if (!declarationOffsets.has(token.start) && parsed.tokens[parsed.tokens.indexOf(token) + 1]?.value !== "(") continue;
		edit.replace(document.uri, new vscode.Range(document.positionAt(token.start), document.positionAt(token.end)), newName);
	}
	return edit;
}

/** @param {string} newName Requested identifier. @returns {void} */
function validateRenameName(newName) {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(newName) || KEYWORDS.includes(newName)) {
		throw new Error("The new name must be a valid LGC identifier and must not be a keyword.");
	}
}

/**
 * Offers a Quick Fix that splits a safe local initializer into declaration and assignment.
 * Only one simple, non-static, non-array declarator is edited; multi-declarator statements,
 * static storage and array initializers are skipped because a mechanical split may alter scope,
 * initialization timing or declaration semantics. The original expression text and EOL style
 * are preserved.
 *
 * @param {*} vscode VS Code API namespace.
 * @param {*} document Document containing the diagnostic.
 * @param {*} context VS Code code-action context.
 * @param {(text: string, uri: *) => import("./models").ParsedSource} parseDocument Parser callback.
 * @returns {Array<*>} Available VS Code Quick Fix actions.
 */
function codeActionsForDiagnostics(vscode, document, context, parseDocument) {
	const requested = (context.diagnostics || []).filter(item =>
		item.code === "lgc.nonConstantInitializer" && item.range && item.range.start);
	if (!requested.length) return [];

	const parsed = parseDocument(document.getText(), document.uri);
	const declarations = [];
	for (const entries of parsed.variables.values()) declarations.push(...entries);
	const actions = [];
	const sourceText = document.getText();

	for (const item of requested) {
		const equalsOffset = document.offsetAt(item.range.start);
		const declaration = declarations.find(entry =>
			entry.initializerEqualsToken && entry.initializerEqualsToken.start === equalsOffset);
		if (!declaration || !declaration.isLocal || declaration.isStatic || declaration.isArray ||
			declaration.declaratorCount !== 1 || !declaration.declarationSemicolonToken ||
			!declaration.initializerTokens.length) continue;

		const expression = sourceText.slice(declaration.initializerStart, declaration.initializerEnd);
		const declarationLine = document.lineAt(document.positionAt(declaration.declarationTypeToken.start).line).text;
		const indent = (declarationLine.match(/^\s*/) || [""])[0];
		const eol = document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
		let removalStart = declaration.initializerEqualsToken.start;
		while (removalStart > 0 && /[ \t]/.test(sourceText[removalStart - 1])) removalStart--;

		const action = new vscode.CodeAction(
			"Split declaration and runtime assignment", vscode.CodeActionKind.QuickFix);
		action.edit = new vscode.WorkspaceEdit();
		action.edit.replace(document.uri,
			new vscode.Range(document.positionAt(removalStart), document.positionAt(declaration.initializerEnd)), "");
		action.edit.insert(document.uri, document.positionAt(declaration.declarationSemicolonToken.end),
			`${eol}${indent}${declaration.name} = ${expression};`);
		action.diagnostics = [item];
		action.isPreferred = true;
		actions.push(action);
	}
	return actions;
}

module.exports = {
	findVariableAt,
	variableReferenceTokens,
	renameVariableEdits,
	findDefineToken,
	isReservedEngineName,
	renameDefineEdits,
	renameFunctionEdits,
	validateRenameName,
	codeActionsForDiagnostics
};
