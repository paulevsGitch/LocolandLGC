"use strict";

/** @type {typeof import("./lexer")} */
const { tokenize } = require("./lexer");
/** @type {typeof import("path")} */
const path = require("path");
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
 * Returns parsed snapshots for every .lgc file in the mod's scripts directory.
 * Manifest-listed files retain their declared order; unlisted helper files follow them.
 * The active document snapshot replaces its indexed version so unsaved edits are respected.
 * @param {*} workspaceIndex Current workspace declaration index.
 * @param {object} modInfo Mod metadata returned by `getModScriptInfo`.
 * @param {*} activeDocument Document where F2 was invoked.
 * @param {import("./models").ParsedSource} activeParsed Current parsed document.
 * @returns {Array<{key:string,uri:*,text:string,parsed:import("./models").ParsedSource,isModScript:boolean}>} Mod source snapshots.
 */
function getModScriptSnapshots(workspaceIndex, modInfo, activeDocument, activeParsed) {
	/** @type {string|undefined} */
	const activePath = activeDocument && activeDocument.uri && (activeDocument.uri.fsPath || activeDocument.uri.path);
	/** @type {string|null} */
	const activeKey = activePath ? path.resolve(activePath).toLowerCase() : null;
	/** @type {Array<{key:string,uri:*,text:string,parsed:import("./models").ParsedSource}>} */
	const snapshots = [];
	/** @type {Set<string>} */
	const added = new Set();
	/** @type {Map<string,*>} */
	const openDocuments = new Map();
	for (const document of workspaceIndex.vscode?.workspace?.textDocuments || []) {
		/** @type {string|undefined} */
		const openPath = document.uri && (document.uri.fsPath || document.uri.path);
		if (openPath) openDocuments.set(path.resolve(openPath).toLowerCase(), document);
	}
	/**
	 * Adds a live snapshot when the document is open; otherwise it uses the indexed source.
	 * @param {string} key Canonical lower-case path.
	 * @param {*} uri Source URI.
	 * @param {string} text Source text.
	 * @param {import("./models").ParsedSource} parsed Parsed source model.
	 * @param {boolean} [isModScript=true] Whether declarations in this file are eligible as mod declarations.
	 * @returns {void} Appends one snapshot when it has not been added already.
	 */
	const addSnapshot = (key, uri, text, parsed, isModScript = true) => {
		if (!key || !uri || !parsed || added.has(key)) return;
		added.add(key);
		snapshots.push({ key, uri, text: String(text || ""), parsed, isModScript });
	};
	/**
	 * Selects the freshest parsed source for an indexed or opened mod script.
	 * @param {string} key Canonical lower-case path.
	 * @param {*} indexed Indexed workspace file record.
	 * @returns {{uri:*,text:string,parsed:import("./models").ParsedSource}|null} Fresh source snapshot.
	 */
	const freshRecord = (key, indexed) => {
		/** @type {*} */
		const openDocument = openDocuments.get(key);
		if (!openDocument) return indexed || null;
		if (activeKey === key) {
			return { uri: activeDocument.uri, text: activeDocument.getText(), parsed: activeParsed };
		}
		/** @type {string} */
		const text = openDocument.getText();
		/** @type {import("./models").ParsedSource} */
		const parsed = workspaceIndex.parseDocument(text, openDocument.uri,
			uri => workspaceIndex.vscode.workspace.asRelativePath(uri, false));
		return { uri: openDocument.uri, text, parsed };
	};

	// Manifest-listed files retain their game load order at the start of the snapshot list.
	for (const script of modInfo?.scripts || []) {
		/** @type {string} */
		const key = script.canonicalPath || path.resolve(script.path).toLowerCase();
		/** @type {{uri:*,text:string,parsed:import("./models").ParsedSource}|null} */
		const record = freshRecord(key, workspaceIndex.workspaceFileRecords.get(key));
		if (record) addSnapshot(key, record.uri, record.text, record.parsed);
	}

	// Every .lgc inside the mod's scripts folder is a mod script for refactoring, including
	// helper files that have not yet been added to the manifest. They are appended after the
	// declared list because they are not part of the engine's ordered load sequence.
	/** @type {string} */
	const scriptsRoot = path.resolve(modInfo.scriptsDirectory).toLowerCase();
	for (const [key, indexed] of workspaceIndex.workspaceFileRecords) {
		/** @type {string|undefined} */
		const filePath = indexed.uri && (indexed.uri.fsPath || indexed.uri.path);
		if (!filePath || path.extname(filePath).toLowerCase() !== ".lgc") continue;
		/** @type {string} */
		const relative = path.relative(scriptsRoot, path.resolve(filePath).toLowerCase());
		if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || added.has(key)) continue;
		/** @type {{uri:*,text:string,parsed:import("./models").ParsedSource}|null} */
		const record = freshRecord(key, indexed);
		if (record) addSnapshot(key, record.uri, record.text, record.parsed);
	}
	if (activeKey && !added.has(activeKey) && activePath && path.extname(activePath).toLowerCase() === ".lgc") {
		/** @type {string} */
		const modRoot = path.resolve(modInfo.modDirectory).toLowerCase();
		/** @type {string} */
		const relative = path.relative(modRoot, path.resolve(activePath).toLowerCase());
		if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
			/** @type {string} */
			const scriptsRelative = path.relative(scriptsRoot, path.resolve(activePath).toLowerCase());
			/** @type {boolean} */
			const isModScript = scriptsRelative !== ".." && !scriptsRelative.startsWith(`..${path.sep}`) && !path.isAbsolute(scriptsRelative);
			addSnapshot(activeKey, activeDocument.uri, activeDocument.getText(), activeParsed, isModScript);
		}
	}
	return snapshots;
}

/**
 * Resolves the unique file-scope variable declaration with the requested name in the mod.
 * Duplicate global declarations are considered ambiguous and cannot be safely refactored.
 * @param {Array<object>} snapshots Ordered mod script snapshots.
 * @param {string} name Variable identifier.
 * @returns {{snapshot:object,declaration:import("./models").VariableDeclaration}|null} Target declaration.
 */
function findModGlobalVariableDeclaration(snapshots, name) {
	/** @type {Array<{snapshot:object,declaration:import("./models").VariableDeclaration}>} */
	const declarations = [];
	for (const snapshot of snapshots) {
		if (snapshot.isModScript === false) continue;
		for (const declaration of snapshot.parsed.variables.get(name) || []) {
			if (declaration.scope && declaration.scope.depth === 0 && !declaration.isParameter) {
				declarations.push({ snapshot, declaration });
			}
		}
	}
	if (declarations.length > 1) {
		throw new Error(`The global variable '${name}' is declared more than once in this mod and cannot be renamed safely.`);
	}
	return declarations[0] || null;
}

/**
 * Returns whether one token can refer to a mod-wide global variable instead of another symbol.
 * Local bindings, function names/calls, labels and preprocessor directives are excluded.
 * @param {object} snapshot Mod script source snapshot.
 * @param {number} tokenIndex Index in the parsed token stream.
 * @param {string} name Target variable name.
 * @param {{snapshot:object,declaration:import("./models").VariableDeclaration}} target Resolved declaration.
 * @returns {boolean} Whether the token is a reference to the global variable.
 */
function isModGlobalVariableReference(snapshot, tokenIndex, name, target) {
	/** @type {import("./models").Token[]} */
	const tokens = snapshot.parsed.tokens || [];
	/** @type {import("./models").Token|undefined} */
	const token = tokens[tokenIndex];
	if (!token || token.type !== "identifier" || token.value !== name) return false;
	/** @type {import("./models").Token|undefined} */
	const previous = tokens[tokenIndex - 1];
	/** @type {import("./models").Token|undefined} */
	const next = tokens[tokenIndex + 1];
	if (next && (next.value === "(" || next.value === ":")) return false;
	if (previous && (previous.value === "goto" || previous.value === "." || previous.value === "->")) return false;
	if ((snapshot.parsed.declarationPositions || new Set()).has(token.start)) return false;
	if ((snapshot.parsed.functions || []).some(fn => fn.offset === token.start)) return false;
	/** @type {string} */
	const line = (snapshot.text.split(/\r?\n/)[token.line] || "").trimStart();
	if (line.startsWith("#")) return false;
	if (snapshot.parsed.constants && snapshot.parsed.constants.has(name)) return false;

	/** @type {import("./models").VariableDeclaration[]} */
	const declarations = snapshot.parsed.variables.get(name) || [];
	/** @type {import("./models").VariableDeclaration|undefined} */
	const declarationAtToken = declarations.find(item => item.token && item.token.start === token.start);
	if (declarationAtToken) {
		return snapshot.key === target.snapshot.key && declarationAtToken === target.declaration;
	}
	/** @type {import("./models").VariableDeclaration|null} */
	const binding = resolveVariable(snapshot.parsed.variables, name, token.start);
	if (binding) {
		return snapshot.key === target.snapshot.key && binding === target.declaration;
	}
	return true;
}

/**
 * Creates a workspace edit for a mod-wide global variable and all unshadowed references.
 * Renaming is available from any manifest script, regardless of the declaration order.
 * @param {*} vscode VS Code API namespace.
 * @param {*} workspaceIndex Workspace declaration index.
 * @param {object} modInfo Mod metadata.
 * @param {Array<object>} snapshots Manifest-ordered mod script snapshots.
 * @param {string} name Existing symbol name.
 * @param {string} newName Requested identifier.
 * @returns {*} Workspace edit spanning every affected mod script.
 */
function renameModGlobalVariableEdits(vscode, workspaceIndex, modInfo, snapshots, name, newName) {
	validateRenameName(newName);
	const target = findModGlobalVariableDeclaration(snapshots, name);
	if (!target) throw new Error(`No mod-wide global variable named '${name}' was found.`);
	if (newName !== name) {
		for (const snapshot of snapshots) {
			if ((snapshot.parsed.variables.get(newName) || []).length ||
				(snapshot.parsed.functions || []).some(fn => fn.name === newName) ||
				snapshot.parsed.constants?.has(newName)) {
				throw new Error(`The name '${newName}' is already used in this mod.`);
			}
		}
		if (isReservedEngineName(newName, workspaceIndex.functionCatalog || [], workspaceIndex.constantCatalog || [])) {
			throw new Error(`The name '${newName}' is reserved by the engine.`);
		}
	}

	/** @type {*} */
	const edit = new vscode.WorkspaceEdit();
	for (const snapshot of snapshots) {
		/** @type {import("./models").Token[]} */
		const tokens = snapshot.parsed.tokens || [];
		for (let index = 0; index < tokens.length; index++) {
			if (!isModGlobalVariableReference(snapshot, index, name, target)) continue;
			/** @type {import("./models").Token} */
			const token = tokens[index];
			/** @type {{line:number,character:number}} */
			const start = sourcePositionAt(snapshot.text, token.start);
			/** @type {{line:number,character:number}} */
			const end = sourcePositionAt(snapshot.text, token.end);
			edit.replace(snapshot.uri,
				new vscode.Range(new vscode.Position(start.line, start.character), new vscode.Position(end.line, end.character)), newName);
		}
	}
	return edit;
}

/**
 * Returns whether a token is a function declaration, call or right-hand alias in a #define.
 * @param {object} snapshot Mod script snapshot.
 * @param {number} tokenIndex Parsed token index.
 * @param {string} name Function identifier.
 * @returns {boolean} Whether the token refers to the function.
 */
function isModFunctionReference(snapshot, tokenIndex, name) {
	/** @type {import("./models").Token[]} */
	const tokens = snapshot.parsed.tokens || [];
	/** @type {import("./models").Token|undefined} */
	const token = tokens[tokenIndex];
	if (!token || token.type !== "identifier" || token.value !== name) return false;
	if ((snapshot.parsed.declarationPositions || new Set()).has(token.start) ||
		(snapshot.parsed.functions || []).some(fn => fn.offset === token.start)) return true;
	if (tokens[tokenIndex + 1]?.value === "(") return true;
	/** @type {import("./models").Token[]} */
	const lineTokens = tokens.filter(item => item.line === token.line);
	/** @type {number} */
	const defineIndex = lineTokens.findIndex(item => item.value === "define");
	if (defineIndex >= 0) {
		/** @type {number} */
		const localIndex = lineTokens.findIndex(item => item.start === token.start);
		return localIndex > defineIndex + 1;
	}
	return false;
}

/**
 * Resolves a unique user-defined mod function from a declaration, call or macro alias.
 * @param {Array<object>} snapshots Manifest-ordered mod script snapshots.
 * @param {string} name Function identifier.
 * @returns {{snapshot:object,fn:object}|null} Resolved function definition.
 */
function findModFunctionDeclaration(snapshots, name) {
	/** @type {Array<{snapshot:object,fn:object}>} */
	const declarations = [];
	for (const snapshot of snapshots) {
		if (snapshot.isModScript === false) continue;
		for (const fn of snapshot.parsed.functions || []) {
			if (fn.name === name && !fn.external && fn.bodyOpenOffset !== null && fn.bodyOpenOffset !== undefined) {
				declarations.push({ snapshot, fn });
			}
		}
	}
	if (declarations.length > 1) {
		throw new Error(`The function '${name}' is defined more than once in this mod and cannot be renamed safely.`);
	}
	return declarations[0] || null;
}

/**
 * Creates a workspace edit for a mod-wide function definition and its calls/aliases.
 * @param {*} vscode VS Code API namespace.
 * @param {*} workspaceIndex Workspace declaration index.
 * @param {Array<object>} snapshots Manifest-ordered mod script snapshots.
 * @param {string} name Existing function name.
 * @param {string} newName Requested identifier.
 * @returns {*} Workspace edit spanning every affected mod script.
 */
function renameModFunctionEdits(vscode, workspaceIndex, snapshots, name, newName) {
	validateRenameName(newName);
	const target = findModFunctionDeclaration(snapshots, name);
	if (!target) throw new Error(`No user-defined mod function named '${name}' was found.`);
	if (newName !== name) {
		for (const snapshot of snapshots) {
			if ((snapshot.parsed.functions || []).some(fn => fn.name === newName) ||
				(snapshot.parsed.variables.get(newName) || []).length || snapshot.parsed.constants?.has(newName)) {
				throw new Error(`The name '${newName}' is already used in this mod.`);
			}
		}
		if (isReservedEngineName(newName, workspaceIndex.functionCatalog || [], workspaceIndex.constantCatalog || [])) {
			throw new Error(`The name '${newName}' is reserved by the engine.`);
		}
	}

	/** @type {*} */
	const edit = new vscode.WorkspaceEdit();
	for (const snapshot of snapshots) {
		/** @type {import("./models").Token[]} */
		const tokens = snapshot.parsed.tokens || [];
		for (let index = 0; index < tokens.length; index++) {
			if (!isModFunctionReference(snapshot, index, name)) continue;
			/** @type {import("./models").Token} */
			const token = tokens[index];
			/** @type {{line:number,character:number}} */
			const start = sourcePositionAt(snapshot.text, token.start);
			/** @type {{line:number,character:number}} */
			const end = sourcePositionAt(snapshot.text, token.end);
			edit.replace(snapshot.uri,
				new vscode.Range(new vscode.Position(start.line, start.character), new vscode.Position(end.line, end.character)), newName);
		}
	}
	return edit;
}

/**
 * Converts a UTF-16 source offset into a zero-based line and character position.
 * @param {string} text Full source text.
 * @param {number} offset Source offset.
 * @returns {{line:number,character:number}} Zero-based position.
 */
function sourcePositionAt(text, offset) {
	/** @type {string} */
	const before = text.slice(0, offset);
	/** @type {number} */
	const line = (before.match(/\n/g) || []).length;
	return { line, character: before.length - before.lastIndexOf("\n") - 1 };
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
	getModScriptSnapshots, findModGlobalVariableDeclaration, isModGlobalVariableReference,
	renameModGlobalVariableEdits, findModFunctionDeclaration, isModFunctionReference, renameModFunctionEdits,
	codeActionsForDiagnostics
};
