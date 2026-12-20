"use strict";

/** @type {typeof import("fs")} */
const fs = require("fs");
/** @type {typeof import("path")} */
const path = require("path");

/** @type {typeof import("./formatter")} */
const { formatLgcText } = require("./formatter");
/** @type {typeof import("./parser")} */
const { resolveVariable } = require("./parser");
/** @type {typeof import("./label-highlighting")} */
const { findLabelAt, isGotoTargetAt, renameLabelEdits } = require("./label-highlighting");
/** @type {typeof import("./models")} */
const { ActiveFunctionCall } = require("./models");
/** @type {typeof import("./language-constants")} */
const { KEYWORDS } = require("./language-constants");
/** @type {typeof import("./lexer")} */
const { tokenize } = require("./lexer");
/** @type {typeof import("./refactor")} */
const {
	renameVariableEdits, renameDefineEdits, renameFunctionEdits,
	getModScriptSnapshots, findModGlobalVariableDeclaration, isModGlobalVariableReference,
	findModFunctionDeclaration, isModFunctionReference, renameModGlobalVariableEdits, renameModFunctionEdits,
	codeActionsForDiagnostics, findVariableAt
} = require("./refactor");
/** @type {typeof import("./analyzer")} */
const { parseIncludeDirectives, isFunctionSourceIncluded, isConstantVisible } = require("./analyzer");
/** @type {typeof import("./header-symbols")} */
const { isAlwaysAvailableSource } = require("./header-symbols");
/** @type {typeof import("./mod-script-decoration")} */
const { getModScriptContext } = require("./mod-script-decoration");
/** @type {Array<import("./models").GlobalVariableCatalogueEntry>} */
const GLOBAL_VARIABLE_CATALOG = require("../data/global-variables.json");

/**
 * Builds English Markdown documentation for a function's signature and known metadata.
 * Unknown return types are omitted rather than presented as established facts.
 * @param {import("./models").LgcFunction} fn Function entry to document.
 * @returns {string} Markdown suitable for hover and completion documentation.
 */
function markdownForFunction(fn) {
	const lines = [`**\`${fn.signature || `${fn.name}()`}\`**`, "", fn.description || "LGC function."];
	if (fn.returnType && fn.returnType !== "unknown") lines.push("", `**Returns:** \`${fn.returnType}\``);
	if (fn.returnTypeSource) lines.push("**Return type note:** inferred from consistent return statements in the workspace script.");
	if (fn.source) lines.push("", `**Source:** \`${fn.source}\`${fn.id !== null && fn.id !== undefined ? ` (engine function ID ${fn.id})` : ""}`);
	if (fn.params && fn.params.length) {
		lines.push("", "**Parameters:**");
		for (const param of fn.params) {
			lines.push(`- \`${param.name}\` (\`${param.type}\`)${param.optional ? ` — optional, default \`${param.default}\`` : ""}`);
		}
	}
	return lines.join("\n");
}

/**
 * Creates an IntelliSense completion item with a call snippet and API documentation.
 * Required parameters become snippet placeholders; optional parameters are left out
 * of the inserted call but remain visible in the displayed signature.
 * @param {*} vscode VS Code API namespace.
 * @param {import("./models").LgcFunction} fn Function entry.
 * @returns {*} VS Code `CompletionItem`.
 */
function completionForFunction(vscode, fn) {
	const item = new vscode.CompletionItem(fn.name, vscode.CompletionItemKind.Function);
	item.detail = fn.signature || `${fn.name}()`;
	item.documentation = new vscode.MarkdownString(markdownForFunction(fn));
	const requiredParams = (fn.params || []).filter(param => !param.optional);
	item.insertText = requiredParams.length === 0
		? new vscode.SnippetString(`${fn.name}()`)
		: new vscode.SnippetString(`${fn.name}(${requiredParams.map((param, index) => `\${${index + 1}:${param.name}}`).join(", ")})`);
	item.sortText = fn.category === "Workspace function" ? `0_${fn.name}` :
		fn.category === "Engine API" ? `1_${fn.name}` : `2_${fn.name}`;
	return item;
}

/**
 * Returns the identifier range immediately before the cursor on its current line.
 * @param {*} vscode VS Code API namespace.
 * @param {*} document VS Code text document.
 * @param {*} position Cursor position.
 * @returns {*} VS Code `Range`, or `null` when no identifier precedes the cursor.
 */
function wordRangeAt(vscode, document, position) {
	const line = document.lineAt(position.line).text;
	const before = line.slice(0, position.character);
	const match = before.match(/[A-Za-z_]\w*$/);
	if (!match) return null;
	return new vscode.Range(position.line, position.character - match[0].length, position.line, position.character);
}

/**
 * Resolves the function call surrounding a cursor and counts the active argument.
 * Nested parentheses and array brackets are ignored when counting top-level commas.
 * @param {*} vscode VS Code API namespace.
 * @param {*} document Text document containing the call.
 * @param {*} position Cursor position inside the call.
 * @param {Map<string, import("./models").LgcFunction>} functions Merged function signatures.
 * @returns {import("./models").ActiveFunctionCall|null} Active call and argument index.
 */
function currentFunctionAt(vscode, document, position, functions) {
	const before = document.getText(new vscode.Range(new vscode.Position(0, 0), position));
	const tokens = tokenize(before);
	const stack = [];
	for (let i = 0; i < tokens.length; i++) {
		if (tokens[i].value === "(") stack.push(i);
		else if (tokens[i].value === ")" && stack.length) stack.pop();
	}
	if (!stack.length) return null;
	const openIndex = stack[stack.length - 1];
	const nameToken = tokens[openIndex - 1];
	if (!nameToken || nameToken.type !== "identifier") return null;
	const fn = functions.get(nameToken.value);
	if (!fn) return null;

	let activeParameter = 0;
	let paren = 0;
	let bracket = 0;
	for (let i = openIndex + 1; i < tokens.length; i++) {
		const value = tokens[i].value;
		if (value === "(") paren++;
		else if (value === ")") { if (paren === 0) break; paren--; }
		else if (value === "[") bracket++;
		else if (value === "]") bracket--;
		else if (value === "," && paren === 0 && bracket === 0) activeParameter++;
	}
	return new ActiveFunctionCall(fn, activeParameter);
}

/**
 * Converts a stored line/character position or numeric source offset into a VS Code position.
 * If only an offset exists, the matching open document is used when available.
 * @param {*} vscode VS Code API namespace.
 * @param {*} uri Source document URI.
 * @param {import("./models").SourcePosition|number} position Stored position or source offset.
 * @returns {*} VS Code `Position`; `(0, 0)` is used when the document is not open.
 */
function documentPositionFromOffset(vscode, uri, position) {
	if (position && typeof position.line === "number" && typeof position.character === "number") {
		return new vscode.Position(position.line, position.character);
	}
	const document = vscode.workspace.textDocuments.find(doc => doc.uri.toString() === uri.toString());
	return document ? document.positionAt(typeof position === "number" ? position : 0) : new vscode.Position(0, 0);
}

/**
 * Resolves every formatter option from the document and current editor preferences.
 * @param {*} vscode VS Code API namespace.
 * @param {*} document LGC text document.
 * @param {*} formattingOptions VS Code editor formatting options.
 * @returns {import("./formatter").FormatterOptions} Normalised formatter configuration.
 */
function formatOptionsFor(vscode, document, formattingOptions) {
	const config = vscode.workspace.getConfiguration("lgc.format", document.uri);
	const style = config.get("indentStyle", "editor");
	const size = config.get("indentSize", 0);
	return {
		indentStyle: style === "editor" ? (formattingOptions && formattingOptions.insertSpaces === false ? "tabs" : "spaces") : style,
		indentSize: size > 0 ? size : (formattingOptions && formattingOptions.tabSize ? formattingOptions.tabSize : 4),
		braceStyle: config.get("braceStyle", "sameLine"),
		spaceBeforeParens: config.get("spaceBeforeParens", "control"),
		spaceInsideParentheses: config.get("spaceInsideParentheses", false),
		spaceInsideBrackets: config.get("spaceInsideBrackets", false),
		spaceAroundOperators: config.get("spaceAroundOperators", true),
		spaceAfterComma: config.get("spaceAfterComma", true),
		spaceBeforeColon: config.get("spaceBeforeColon", true),
		spaceAfterColon: config.get("spaceAfterColon", true),
		blankLinesBetweenFunctions: config.get("blankLinesBetweenFunctions", 1),
		preserveBlankLines: config.get("preserveBlankLines", true),
		maxBlankLines: config.get("maxBlankLines", 1),
		indentCaseLabels: config.get("indentCaseLabels", false),
		keepEmptyBlocksSingleLine: config.get("keepEmptyBlocksSingleLine", true),
		insertFinalNewline: config.get("insertFinalNewline", true)
	};
}

/** VS Code document- and range-formatting provider for LGC files. */
class FormattingProvider {
	/** @param {*} vscode VS Code API namespace. */
	constructor(vscode) { this.vscode = vscode; }
	/**
	 * Formats a complete document using workspace settings and editor indentation preferences.
	 * @param {*} document LGC text document.
	 * @param {*} formattingOptions VS Code editor formatting options.
	 * @returns {Array<*>} A replacement edit, or an empty array when the text is unchanged.
	 */
	provideDocumentFormattingEdits(document, formattingOptions) {
		const source = document.getText();
		const formatted = formatLgcText(source, formatOptionsFor(this.vscode, document, formattingOptions));
		if (formatted === source) return [];
		return [this.vscode.TextEdit.replace(
			new this.vscode.Range(document.positionAt(0), document.positionAt(source.length)), formatted)];
	}
	/**
	 * Formats only the selected source range with the same options as whole-document formatting.
	 * @param {*} document LGC text document.
	 * @param {*} range Selected range to format.
	 * @param {*} formattingOptions VS Code editor formatting options.
	 * @returns {Array<*>} A range replacement edit, or an empty array when unchanged.
	 */
	provideDocumentRangeFormattingEdits(document, range, formattingOptions) {
		const source = document.getText(range);
		const options = formatOptionsFor(this.vscode, document, formattingOptions);
		// A selection is not the end of the document; do not inject the document's final newline.
		options.insertFinalNewline = false;
		const formatted = formatLgcText(source, options);
		if (formatted === source) return [];
		return [this.vscode.TextEdit.replace(range, formatted)];
	}
}

/**
 * Creates directive completion items when the cursor is in a preprocessor directive name.
 * Only the two supported LGC directives are offered.
 *
 * @param {*} vscode VS Code API namespace.
 * @param {string} prefix Text before the cursor on the current line.
 * @param {number} line Current zero-based line.
 * @param {number} character Cursor character on the line.
 * @returns {*|null} Completion list for `#define`/`#include`, or `null` outside directive names.
 */
function preprocessorDirectiveCompletions(vscode, prefix, line, character) {
	/** @type {RegExpMatchArray|null} */
	const match = String(prefix || "").match(/^[ \t]*#[ \t]*([A-Za-z_]*)$/);
	if (!match) return null;
	/** @type {string} */
	const directivePrefix = match[1].toLowerCase();
	/** @type {number} */
	const start = prefix.length - match[1].length;
	/** @type {*} */
	const range = new vscode.Range(new vscode.Position(line, start), new vscode.Position(line, character));
	/** @type {Array<*>} */
	const items = ["define", "include"]
		.filter(name => !directivePrefix || name.startsWith(directivePrefix))
		.map(name => {
			const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Keyword);
			item.range = range;
			item.insertText = name;
			item.sortText = `0_${name}`;
			return item;
		});
	return new vscode.CompletionList(items, false);
}

/**
 * Creates filename completion items for non-mod LGC scripts. Mod scripts are deliberately
 * excluded because the engine loads them in mod.json order rather than through #include.
 *
 * @param {*} vscode VS Code API namespace.
 * @param {*} document Current LGC document.
 * @param {*} position Cursor position.
 * @param {string} linePrefix Current line text before the cursor.
 * @param {*} [workspaceIndex] Workspace index supplying standard game script paths.
 * @returns {*|null} File completion list for an include argument, or `null` outside one.
 */
function modScriptIncludeCompletions(vscode, document, position, linePrefix, workspaceIndex = null) {
	/** @type {RegExpMatchArray|null} */
	const includeMatch = String(linePrefix || "").match(/^([ \t]*#[ \t]*include[ \t]*)(["<]?)([^">]*)$/i);
	if (!includeMatch) return null;
	/** @type {string|undefined} */
	const scriptPath = document.uri && document.uri.fsPath;
	if (!scriptPath) return new vscode.CompletionList([], false);
	const currentModContext = getModScriptContext(scriptPath);
	const isCurrentModScript = Boolean(currentModContext && fs.existsSync(currentModContext.manifestPath));
	/** @type {string} */
	const scriptDirectory = path.dirname(scriptPath);
	/** @type {string} */
	const requestedPrefix = includeMatch[3].toLowerCase();
	/** @type {number} */
	const start = includeMatch[1].length + includeMatch[2].length;
	/** @type {*} */
	const range = new vscode.Range(new vscode.Position(position.line, start), position);
	/** @type {Map<string,{path:string,detail:string}>} */
	const candidates = new Map();
	if (!isCurrentModScript) {
		try {
			const entries = fs.readdirSync(scriptDirectory, { withFileTypes: true });
			for (const entry of entries) {
				if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".lgc")) continue;
				const candidatePath = path.join(scriptDirectory, entry.name);
				if (path.resolve(candidatePath).toLowerCase() === path.resolve(scriptPath).toLowerCase()) continue;
				const modContext = getModScriptContext(candidatePath);
				if (modContext && fs.existsSync(modContext.manifestPath)) continue;
				const includePath = path.relative(scriptDirectory, candidatePath).replace(/\\/g, "/");
				candidates.set(includePath.toLowerCase(), { path: includePath, detail: "LGC script in the current folder" });
			}
		} catch (_error) {
			// Workspace-indexed game scripts may still be offered if the current folder is unreadable.
		}
	}
	for (const record of workspaceIndex?.workspaceFileRecords?.values?.() || []) {
		const source = String(record.source || "").replace(/\\/g, "/");
		const candidatePath = record.uri && (record.uri.fsPath || record.uri.path);
		if (!candidatePath || !/(?:^|\/)maps\/script\//i.test(source)) continue;
		const modContext = getModScriptContext(candidatePath);
		if (modContext && fs.existsSync(modContext.manifestPath)) continue;
		if (path.resolve(candidatePath).toLowerCase() === path.resolve(scriptPath).toLowerCase()) continue;
		const includePath = path.relative(scriptDirectory, candidatePath).replace(/\\/g, "/");
		candidates.set(includePath.toLowerCase(), { path: includePath, detail: "Standard Locoland game script" });
	}
	/** @type {Array<*>} */
	const items = [...candidates.values()]
		.filter(entry => !requestedPrefix || entry.path.toLowerCase().startsWith(requestedPrefix))
		.sort((left, right) => left.path.toLowerCase() < right.path.toLowerCase() ? -1 : left.path.toLowerCase() > right.path.toLowerCase() ? 1 : 0)
		.map(entry => {
			const item = new vscode.CompletionItem(entry.path, vscode.CompletionItemKind.File);
			item.detail = entry.detail;
			item.insertText = includeMatch[2] ? entry.path : `"${entry.path}"`;
			item.range = range;
			item.sortText = `0_${entry.path.toLowerCase()}`;
			return item;
		});
	return new vscode.CompletionList(items, false);
}

/** Completion provider for contextual variables, engine APIs, helper functions and constants. */
class CompletionProvider {
	/** @param {*} vscode VS Code API namespace. @param {*} documentCache Parsed-document cache. */
	constructor(vscode, documentCache) { this.vscode = vscode; this.documentCache = documentCache; }
	/**
	 * Provides context-ranked completion candidates. Local bindings precede current-script symbols,
	 * included-script globals follow, and standard-header globals/constants appear last.
	 * @param {*} document LGC text document.
	 * @param {*} position Cursor position.
	 * @returns {*} VS Code completion list.
	 */
	provideCompletionItems(document, position) {
		const vscode = this.vscode;
		const lineText = document.lineAt(position.line).text;
		const linePrefix = lineText.slice(0, position.character);
		const includeCompletions = modScriptIncludeCompletions(vscode, document, position, linePrefix,
			this.documentCache.workspaceIndex);
		if (includeCompletions) return includeCompletions;
		const directiveCompletions = preprocessorDirectiveCompletions(vscode, linePrefix, position.line, position.character);
		if (directiveCompletions) return directiveCompletions;
		if (/^[ \t]*#/.test(linePrefix)) return new vscode.CompletionList([], false);
		const cached = this.documentCache.get(document);
		const parsed = cached.parsedSource;
		const functions = cached.functionsMap.get();
		const constants = cached.constantsMap.get();
		const prefixRange = wordRangeAt(vscode, document, position);
		const prefix = prefixRange ? document.getText(prefixRange) : "";
		const offset = document.offsetAt(position);
		const sourceText = document.getText();
		const includes = parseIncludeDirectives(sourceText).concat(
			this.documentCache.workspaceIndex?.getVisibleIncludePaths?.(document.uri) || []);
		const workspaceIndex = this.documentCache.workspaceIndex;
		const items = [];
		const addedVariables = new Set();
		const addedConstants = new Set();
		const addVariable = (name, type, isArray, priority, description = "") => {
			if (addedVariables.has(name) || (prefix && !name.toLowerCase().startsWith(prefix.toLowerCase()))) return;
			addedVariables.add(name);
			const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Variable);
			item.detail = `${type}${isArray ? "[]" : ""} variable`;
			if (description) item.documentation = new vscode.MarkdownString(description);
			item.sortText = `${priority}_${name}`;
			items.push(item);
		};
		const addConstant = (constant, priority) => {
			if (!constant || !constant.name || addedConstants.has(constant.name) ||
				(prefix && !constant.name.toLowerCase().startsWith(prefix.toLowerCase()))) return;
			addedConstants.add(constant.name);
			const item = new vscode.CompletionItem(constant.name, vscode.CompletionItemKind.Constant);
			item.detail = constant.value ? `LGC constant = ${constant.value}` : "LGC constant";
			item.documentation = new vscode.MarkdownString(constant.description || "Game-script constant.");
			item.sortText = `${priority}_${constant.name}`;
			items.push(item);
		};

		// Local variables and parameters are ranked above the current file's globals.
		for (const name of parsed.variables.keys()) {
			const variable = resolveVariable(parsed.variables, name, offset);
			if (!variable) continue;
			const local = variable.isLocal || (variable.scope && variable.scope.depth > 0);
			addVariable(name, variable.type, variable.isArray, local ? "0" : "1", variable.description || "");
		}
		for (const [name, constant] of parsed.constants || []) addConstant(constant, "1");

		// Variables and #defines from other workspace files are suggested only after an include.
		if (workspaceIndex) {
			for (const [name, entries] of workspaceIndex.workspaceVariableEntries) {
				const entry = entries.find(candidate => isAlwaysAvailableSource(candidate.source) ||
					isFunctionSourceIncluded(candidate.source, includes, offset));
				if (entry) addVariable(name, entry.type || "unknown", Boolean(entry.isArray), "2", entry.description || entry.declaration?.description || "");
			}
			const indexedConstants = workspaceIndex.workspaceConstantEntries || workspaceIndex.workspaceConstants;
			for (const indexedItems of indexedConstants.values()) {
				const items = Array.isArray(indexedItems) ? indexedItems : [indexedItems];
				for (const constant of items) {
					if (isAlwaysAvailableSource(constant.source) || isFunctionSourceIncluded(constant.source, includes, offset)) {
						addConstant(constant, "2");
					}
				}
			}
		}
		for (const variable of GLOBAL_VARIABLE_CATALOG) {
			addVariable(variable.name, variable.type, Boolean(variable.isArray), "3", variable.description || "");
		}
		for (const constant of constants.values()) {
			if (isConstantVisible(constant, parsed, includes, offset)) addConstant(constant, "4");
		}
		for (const fn of functions.values()) {
			if (!prefix || fn.name.toLowerCase().startsWith(prefix.toLowerCase())) {
				const item = completionForFunction(vscode, fn);
				item.sortText = `${fn.category === "Workspace function" ? "2" : "5"}_${fn.name}`;
				items.push(item);
			}
		}
		if (!prefix) {
			for (const keyword of KEYWORDS) {
				const item = new vscode.CompletionItem(keyword, vscode.CompletionItemKind.Keyword);
				item.sortText = `9_${keyword}`;
				items.push(item);
			}
		}
		return new vscode.CompletionList(items, false);
	}
}

/** Hover provider for variables, function signatures and constants. */
class HoverProvider {
	/** @param {*} vscode VS Code API namespace. @param {*} documentCache Parsed-document cache. */
	constructor(vscode, documentCache) { this.vscode = vscode; this.documentCache = documentCache; }
	/**
	 * Shows lexical variable types or English function/constant documentation.
	 * Variable bindings are resolved at the cursor offset, so shadowed names show the right type.
	 * @param {*} document LGC text document.
	 * @param {*} position Hover position.
	 * @returns {*} VS Code `Hover`, or `null` when no known symbol is under the cursor.
	 */
	provideHover(document, position) {
		const vscode = this.vscode;
		const range = document.getWordRangeAtPosition(position, /[A-Za-z_]\w*/);
		if (!range) return null;
		const name = document.getText(range);
		const cached = this.documentCache.get(document);
		const variable = resolveVariable(cached.parsedSource.variables, name, document.offsetAt(position));
		if (variable) return new vscode.Hover(new vscode.MarkdownString(
			`**\`${name}\`**\n\nType: \`${variable.type}\`${variable.description ? `\n\n${variable.description}` : ""}`), range);
		const fn = cached.functionsMap.get().get(name);
		if (fn) return new vscode.Hover(new vscode.MarkdownString(markdownForFunction(fn)), range);
		const includes = parseIncludeDirectives(document.getText()).concat(
			this.documentCache.workspaceIndex.getVisibleIncludePaths?.(document.uri) || []);
		const workspaceEntries = this.documentCache.workspaceIndex.workspaceVariableEntries.get(name) || [];
		const workspaceVariable = workspaceEntries.find(entry => isAlwaysAvailableSource(entry.source) ||
			isFunctionSourceIncluded(entry.source, includes, document.offsetAt(position)));
		if (workspaceVariable) {
			const description = workspaceVariable.description || workspaceVariable.declaration?.description || "";
			return new vscode.Hover(new vscode.MarkdownString(
				`**\`${name}\`**\n\nType: \`${workspaceVariable.type || "unknown"}\`${description ? `\n\n${description}` : ""}`), range);
		}
		const constant = cached.constantsMap.get().get(name);
		if (constant && isConstantVisible(constant, cached.parsedSource, includes, document.offsetAt(position))) {
			return new vscode.Hover(new vscode.MarkdownString(
				`**\`${name}\`**\n\n${constant.description || "LGC constant."}` +
				`${constant.value ? `\n\n**Value:** \`${constant.value}\`` : ""}` +
				`\n\n**Source:** \`${constant.source || "workspace"}\``), range);
		}
		return null;
	}
}

/** Signature-help provider for active LGC function calls. */
class SignatureHelpProvider {
	/** @param {*} vscode VS Code API namespace. @param {*} documentCache Parsed-document cache. */
	constructor(vscode, documentCache) { this.vscode = vscode; this.documentCache = documentCache; }
	/**
	 * Shows the active function signature and parameter at the cursor.
	 * @param {*} document LGC text document.
	 * @param {*} position Cursor position inside an argument list.
	 * @returns {*} VS Code `SignatureHelp`, or `null` outside a known function call.
	 */
	provideSignatureHelp(document, position) {
		const vscode = this.vscode;
		const functions = this.documentCache.get(document).functionsMap.get();
		const active = currentFunctionAt(vscode, document, position, functions);
		if (!active) return null;
		const info = new vscode.SignatureInformation(active.fn.signature || `${active.fn.name}()`, active.fn.description || "");
		info.parameters = (active.fn.params || []).map(param => new vscode.ParameterInformation(
			`${param.type} ${param.name}${param.optional ? ` = ${param.default}` : ""}`, ""));
		const help = new vscode.SignatureHelp();
		help.signatures = [info];
		help.activeSignature = 0;
		help.activeParameter = Math.min(active.activeParameter, Math.max(0, info.parameters.length - 1));
		return help;
	}
}

/** Definition provider for labels, variables, constants and workspace functions. */
class DefinitionProvider {
	/** @param {*} vscode VS Code API namespace. @param {*} workspaceIndex Workspace declaration index.
	 * @param {*} [documentCache] Parsed-document cache used for lexical and source-local declarations.
	 */
	constructor(vscode, workspaceIndex, documentCache = null) {
		this.vscode = vscode;
		this.workspaceIndex = workspaceIndex;
		this.documentCache = documentCache;
	}
	/** Resolves a symbol reference to the source location of its declaration.
	 * Local declarations take priority, followed by included workspace sources and functions.
	 * @param {import("vscode").TextDocument} document Document containing the requested symbol.
	 * @param {import("vscode").Position} position Cursor position used to resolve the symbol or call.
	 * @returns {import("vscode").Definition | null} Definition location, or `null` when no source definition is available.
	 */
	provideDefinition(document, position) {
		const vscode = this.vscode;
		const range = document.getWordRangeAtPosition(position, /[A-Za-z_]\w*/);
		if (!range) return null;
		const name = document.getText(range);
		const offset = document.offsetAt(range.start);
		const sourceText = document.getText();
		const parsed = this.documentCache ? this.documentCache.get(document).parsedSource : null;
		/**
		 * @param {*} uri Definition source URI.
		 * @param {import("./models").SourcePosition|number} sourcePosition Declaration position or offset.
		 * @returns {import("vscode").Location|null} Location for a source-backed declaration.
		 */
		const location = (uri, sourcePosition) => uri && sourcePosition !== undefined
			? new vscode.Location(uri, documentPositionFromOffset(vscode, uri, sourcePosition)) : null;

		if (parsed) {
			const label = findLabelAt(sourceText, parsed, name, offset);
			if (label) return new vscode.Location(document.uri, document.positionAt(label.token.start));
			if (isGotoTargetAt(sourceText, parsed, offset)) return null;

			const variable = findVariableAt(parsed, name, offset);
			if (variable && variable.token) {
				return new vscode.Location(document.uri, document.positionAt(variable.token.start));
			}
			const constant = parsed.constants.get(name);
			if (constant && constant.nameToken) {
				return new vscode.Location(document.uri, document.positionAt(constant.nameToken.start));
			}
			const localFunction = (parsed.functions || []).find(item =>
				item.name === name && item.bodyOpenOffset !== null && item.bodyOpenOffset !== undefined);
			if (localFunction) {
				return new vscode.Location(document.uri, documentPositionFromOffset(vscode, document.uri, localFunction.position || localFunction.offset));
			}
		}

		const includes = parseIncludeDirectives(sourceText).concat(
			this.workspaceIndex.getVisibleIncludePaths?.(document.uri) || []);
		const indexedVariables = this.workspaceIndex.workspaceVariableEntries.get(name) || [];
		const visibleVariable = indexedVariables.find(item => item && (isAlwaysAvailableSource(item.source) ||
			isFunctionSourceIncluded(item.source, includes, offset)));
		if (visibleVariable && visibleVariable.uri && visibleVariable.position !== undefined) {
			const target = location(visibleVariable.uri, visibleVariable.position);
			if (target) return target;
		}

		const indexedConstants = this.workspaceIndex.workspaceConstantEntries.get(name) || [];
		const visibleConstant = indexedConstants.find(item => item && (isAlwaysAvailableSource(item.source) ||
			isFunctionSourceIncluded(item.source, includes, offset)));
		if (visibleConstant && visibleConstant.uri && visibleConstant.position !== undefined) {
			const target = location(visibleConstant.uri, visibleConstant.position);
			if (target) return target;
		}

		const visibleFunctions = parsed && this.workspaceIndex.makeFunctionMap
			? this.workspaceIndex.makeFunctionMap?.(parsed, document.uri)
			: this.workspaceIndex.workspaceFunctions;
		const fn = visibleFunctions.get(name);
		if (fn && fn.uri && fn.position !== undefined) return location(fn.uri, fn.position);
		return null;
	}
}

/** Exposes indexed workspace functions to VS Code's symbol search. */
class WorkspaceSymbolProvider {
	/** @param {*} vscode VS Code API namespace. @param {*} workspaceIndex Workspace declaration index. */
	constructor(vscode, workspaceIndex) { this.vscode = vscode; this.workspaceIndex = workspaceIndex; }
	/** Returns workspace function symbols matching the supplied name query. 
 * @param {string} query Case-insensitive workspace-symbol search text.
 * @returns {import("vscode").SymbolInformation[]} Matching indexed function symbols.
 */
	provideWorkspaceSymbols(query) {
		const vscode = this.vscode;
		const symbols = [];
		for (const fn of this.workspaceIndex.workspaceFunctions.values()) {
			if ((!query || fn.name.toLowerCase().includes(query.toLowerCase())) && fn.uri && fn.position !== undefined) {
				symbols.push(new vscode.SymbolInformation(fn.name, vscode.SymbolKind.Function, fn.category || "LGC",
					new vscode.Location(fn.uri, documentPositionFromOffset(vscode, fn.uri, fn.position))));
			}
		}
		return symbols;
	}
}

/** F2 rename provider for local symbols and mod-wide functions/global variables. */
class RenameProvider {
	/** @param {*} vscode VS Code API namespace. @param {*} documentCache Parsed-document cache.
	 * @param {Array<object>} functionCatalog Engine function entries. @param {Array<object>} constantCatalog Engine constants.
	 * @param {*} [workspaceIndex=null] Workspace index providing ordered mod script declarations.
	 */
	constructor(vscode, documentCache, functionCatalog = [], constantCatalog = [], workspaceIndex = null) {
		this.vscode = vscode;
		this.documentCache = documentCache;
		this.functionCatalog = functionCatalog;
		this.constantCatalog = constantCatalog;
		this.workspaceIndex = workspaceIndex;
	}

	/**
	 * Builds the mod-wide source context for the current document and parsed snapshot.
	 * @param {*} document LGC document.
	 * @param {import("./models").ParsedSource} parsed Current document parse.
	 * @returns {{info:object,snapshots:Array<object>,current:object|null}|null} Mod context.
	 */
	getModRenameContext(document, parsed) {
		if (!this.workspaceIndex) return null;
		const info = this.workspaceIndex.getModScriptInfo(document.uri);
		if (!info) return null;
		const snapshots = getModScriptSnapshots(this.workspaceIndex, info, document, parsed);
		const filePath = document.uri && (document.uri.fsPath || document.uri.path);
		const key = filePath ? path.resolve(filePath).toLowerCase() : null;
		return { info, snapshots, current: snapshots.find(item => item.key === key) || null };
	}

	/**
	 * Returns the parsed token selected by the editor word range.
	 * @param {object|null} snapshot Current source snapshot.
	 * @param {number} offset Source offset.
	 * @returns {{token:object,index:number}|null} Selected identifier token.
	 */
	getSelectedToken(snapshot, offset) {
		if (!snapshot) return null;
		const tokens = snapshot.parsed.tokens || [];
		const index = tokens.findIndex(token => token.start === offset);
		return index >= 0 ? { token: tokens[index], index } : null;
	}

	/**
	 * Resolves whether the selected identifier is a mod-wide global variable or function.
	 * Local lexical bindings take precedence over mod symbols with the same spelling.
	 * @param {*} document Current document.
	 * @param {import("./models").ParsedSource} parsed Current parsed source.
	 * @param {string} name Selected identifier spelling.
	 * @param {number} offset Selected token offset.
	 * @returns {{kind:"variable"|"function",context:object,target:object}|null} Resolved mod symbol.
	 */
	resolveModSymbol(document, parsed, name, offset) {
		const context = this.getModRenameContext(document, parsed);
		if (!context || !context.current) return null;
		const local = findVariableAt(parsed, name, offset);
		if (local && local.scope && local.scope.depth > 0) return null;
		const selected = this.getSelectedToken(context.current, offset);
		if (!selected || selected.token.type !== "identifier" || selected.token.value !== name) return null;

		const variableTarget = findModGlobalVariableDeclaration(context.snapshots, name);
		if (variableTarget && isModGlobalVariableReference(context.current, selected.index, name, variableTarget)) {
			return { kind: "variable", context, target: variableTarget };
		}
		const functionTarget = findModFunctionDeclaration(context.snapshots, name);
		if (functionTarget && isModFunctionReference(context.current, selected.index, name)) {
			return { kind: "function", context, target: functionTarget };
		}
		return null;
	}

	/**
	 * Resolves a selected variable, label, user macro or user function before renaming.
	 * Standard engine catalogue symbols are intentionally non-renameable.
	 * @param {*} document LGC text document.
	 * @param {*} position Cursor position.
	 * @returns {{range: *, placeholder: string}} Rename range and current spelling.
	 * @throws {Error} When the selected identifier is not a user-owned symbol.
	 */
	prepareRename(document, position) {
		const vscode = this.vscode;
		const range = document.getWordRangeAtPosition(position, /[A-Za-z_]\w*/);
		if (!range) throw new Error("Place the cursor on a variable, label, #define constant or user-defined function to rename it.");
		const cached = this.documentCache.get(document);
		const name = document.getText(range);
		const offset = document.offsetAt(range.start);
		const parsed = cached.parsedSource;
		const sourceText = document.getText();
		if (findLabelAt(sourceText, parsed, name, offset)) return { range, placeholder: name };

		const modSymbol = this.resolveModSymbol(document, parsed, name, offset);
		if (modSymbol) return { range, placeholder: name };

		if (findVariableAt(parsed, name, offset)) return { range, placeholder: name };
		if (this.constantCatalog.some(item => item.name === name)) {
			throw new Error("Standard engine constants cannot be renamed.");
		}
		const defineToken = parsed.tokens.find((token, index) => token.value === name && parsed.tokens[index - 1]?.value === "define");
		if (defineToken && parsed.constants.has(name)) return { range, placeholder: name };
		if (this.functionCatalog.some(item => item.name === name)) {
			throw new Error("Standard engine functions cannot be renamed.");
		}
		if ((parsed.functions || []).some(fn => fn.name === name && !fn.external && fn.bodyOpenOffset !== null)) {
			return { range, placeholder: name };
		}
		throw new Error("Only variables, parameters, labels, local #define constants and user-defined functions can be renamed in the current file or mod.");
	}

	/**
	 * Builds a rename edit for the selected user-owned symbol. Mod-wide functions and global
	 * variables are replaced across every .lgc file in the mod's scripts directory; local symbols remain lexical.
	 * @param {*} document LGC text document.
	 * @param {*} position Cursor position.
	 * @param {string} newName New identifier spelling.
	 * @returns {*} VS Code workspace edit.
	 */
	provideRenameEdits(document, position, newName) {
		const cached = this.documentCache.get(document);
		const parsed = cached.parsedSource;
		const range = document.getWordRangeAtPosition(position, /[A-Za-z_]\w*/);
		if (!range) return null;
		const name = document.getText(range);
		const offset = document.offsetAt(range.start);
		const sourceText = document.getText();
		if (findLabelAt(sourceText, parsed, name, offset)) {
			return renameLabelEdits(this.vscode, parsed, sourceText, document, position, newName);
		}

		const modSymbol = this.resolveModSymbol(document, parsed, name, offset);
		if (modSymbol?.kind === "variable") {
			return renameModGlobalVariableEdits(this.vscode, this.workspaceIndex,
				modSymbol.context.info, modSymbol.context.snapshots, name, newName);
		}
		if (modSymbol?.kind === "function") {
			return renameModFunctionEdits(this.vscode, this.workspaceIndex,
				modSymbol.context.snapshots, name, newName);
		}
		if (findVariableAt(parsed, name, offset)) return renameVariableEdits(this.vscode, document, parsed, position, newName);
		const isEngineFunction = this.functionCatalog.some(item => item.name === name);
		if (isEngineFunction) throw new Error("Standard engine functions cannot be renamed.");
		const isEngineConstant = this.constantCatalog.some(item => item.name === name);
		if (isEngineConstant) throw new Error("Standard engine constants cannot be renamed.");
		const defineToken = parsed.tokens.find((token, index) => token.value === name && parsed.tokens[index - 1]?.value === "define");
		if (defineToken && parsed.constants.has(name)) {
			return renameDefineEdits(this.vscode, parsed, document, position, newName, this.functionCatalog, this.constantCatalog);
		}
		return renameFunctionEdits(this.vscode, parsed, document, position, newName, this.functionCatalog, this.constantCatalog);
	}
}

/** Quick Fix provider for splitting runtime-dependent variable initializers. */
/** Quick Fix provider for runtime-dependent variable initializers. */
class CodeActionProvider {
	/** @param {*} vscode VS Code API namespace. @param {Function} parseDocument LGC parser callback. */
	constructor(vscode, parseDocument) { this.vscode = vscode; this.parseDocument = parseDocument; }
	/** Provides fixes associated with the current document diagnostics. 
 * @param {import("vscode").TextDocument} document Document containing the requested symbol.
 * @param {import("vscode").Range} _range Requested selection range; unused because fixes target complete diagnostics.
 * @param {import("vscode").CodeActionContext} context Diagnostics and selection context supplied by VS Code.
 * @returns {import("vscode").CodeAction[]} Applicable Quick Fix actions for the selected diagnostics.
 */
	provideCodeActions(document, _range, context) {
		return codeActionsForDiagnostics(this.vscode, document, context, this.parseDocument);
	}
}

module.exports = {
	markdownForFunction, completionForFunction, wordRangeAt, currentFunctionAt, documentPositionFromOffset,
	formatOptionsFor, FormattingProvider, CompletionProvider, HoverProvider, SignatureHelpProvider,
	DefinitionProvider, WorkspaceSymbolProvider, RenameProvider, CodeActionProvider,
	preprocessorDirectiveCompletions, modScriptIncludeCompletions
};
