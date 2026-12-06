"use strict";
/** @type {typeof import("vscode")} */
const VSCODE = require("vscode");
/** @type {import("./models").FunctionCatalogueEntry[]} */
const FUNCTION_CATALOG = require("../data/functions.json");
/** @type {import("./models").ConstantCatalogueEntry[]} */
const CONSTANT_CATALOG = require("../data/constants.json");
/** @type {typeof import("./document-model")} */
const { parseDocument } = require("./document-model");
/** @type {typeof import("./analyzer")} */
const {
	analyzeDocument, expressionType, inferFunctionReturnTypes, isCompileTimeConstant,
	isConstantVisible, parseIncludeDirectives
} = require("./analyzer");
/** @type {typeof import("./document-cache")} */
const { DocumentCacheStore } = require("./document-cache");
/** @type {typeof import("./workspace-index")} */
const { WorkspaceIndex, createFunctionMap, createConstantMap } = require("./workspace-index");
/** @type {typeof import("./providers")} */
const {
	FormattingProvider, CompletionProvider, HoverProvider, SignatureHelpProvider,
	DefinitionProvider, WorkspaceSymbolProvider, RenameProvider, CodeActionProvider
} = require("./providers");
/** @type {typeof import("./lexer")} */
const { tokenize } = require("./lexer");
/** @type {typeof import("./parser")} */
const {
	parseSyntax, resolveVariable, parseVariables, splitTokenArguments
} = require("./parser");
/** @type {typeof import("./formatter")} */
const { formatLgcText } = require("./formatter");
/** @type {typeof import("./refactor")} */
const { findVariableAt, variableReferenceTokens, renameVariableEdits, codeActionsForDiagnostics } = require("./refactor");
/** @type {typeof import("./define-highlighting")} */
const { collectDefinedNames, findDefinedIdentifierRanges } = require("./define-highlighting");
/** @type {typeof import("./variable-highlighting")} */
const { findTypedVariableRanges, findUnusedSymbolRanges } = require("./variable-highlighting");
/** @type {Array<import("./models").GlobalVariableCatalogueEntry>} */
const GLOBAL_VARIABLE_CATALOG = require("../data/global-variables.json");
/**
 * Runtime resources owned by the activated VS Code extension.
 * @typedef {object} ExtensionState
 * @property {import("./workspace-index").WorkspaceIndex} workspaceIndex Workspace symbol index.
 * @property {import("./document-cache").DocumentCacheStore} documentCache Parsed-document cache.
 * @property {import("vscode").DiagnosticCollection} diagnosticCollection Published diagnostics.
 * @property {Map<string, ReturnType<typeof setTimeout>>} diagnosticTimers Pending diagnostic refresh timers.
 * @property {import("vscode").TextEditorDecorationType} defineDecoration Bold-blue constant decoration.
 * @property {import("vscode").TextEditorDecorationType} intVariableDecoration Color decoration for int variables.
 * @property {import("vscode").TextEditorDecorationType} stringVariableDecoration Color decoration for string variables.
 * @property {import("vscode").TextEditorDecorationType} unusedSymbolDecoration Pale decoration for unused variables and constants.
 */
/** @type {ExtensionState|undefined} */
let activeState;
/** @type {Map<string, import("./models").LgcFunction[]>} */
let workspaceFunctionEntriesForTests = new Map();
/** @type {Map<string, import("./models").VariableDeclaration[]>} */
let workspaceVariableEntriesForTests = new Map();

/** Refreshes static-analysis diagnostics for every currently open LGC document.
 * @param {ExtensionState} state Active extension resources and workspace index.
 * @returns {void} This function publishes diagnostics and decorations.
 */
function refreshOpenDiagnostics(state) {
	for (const document of VSCODE.workspace.textDocuments) {
		if (document.languageId === "lgc") updateDiagnostics(state, document);
	}
	refreshVisibleDefineHighlights(state);
}

/**
 * Applies the standard blue, bold decoration to names known as #define or engine constants.
 * @param {*} state Active extension state.
 * @param {*} editor VS Code text editor.
 
 * @returns {void} Publishes diagnostics or updates editor decorations.
 */
function updateDefineHighlights(state, editor) {
	if (!state || !state.defineDecoration || !editor) return;
	const document = editor.document;
	if (document.languageId !== "lgc") {
		editor.setDecorations(state.defineDecoration, []);
		if (state.intVariableDecoration) editor.setDecorations(state.intVariableDecoration, []);
		if (state.stringVariableDecoration) editor.setDecorations(state.stringVariableDecoration, []);
		if (state.unusedSymbolDecoration) editor.setDecorations(state.unusedSymbolDecoration, []);
		return;
	}
	const text = document.getText();
	const cached = state.documentCache.get(document);
	const includes = parseIncludeDirectives(text);
	const visibleWorkspaceConstants = new Map();
	const indexedConstants = state.workspaceIndex.workspaceConstantEntries || state.workspaceIndex.workspaceConstants;
	for (const [name, indexedItems] of indexedConstants) {
		const items = Array.isArray(indexedItems) ? indexedItems : [indexedItems];
		for (const constant of items) {
			if (isConstantVisible(constant, cached.parsedSource, includes, text.length)) visibleWorkspaceConstants.set(name, constant);
		}
	}
	const names = collectDefinedNames(text, CONSTANT_CATALOG, visibleWorkspaceConstants);
	const ranges = findDefinedIdentifierRanges(tokenize(text), names).map(range =>
		new VSCODE.Range(document.positionAt(range.start), document.positionAt(range.end))
	);
	editor.setDecorations(state.defineDecoration, ranges);
	const typedRanges = findTypedVariableRanges(
		text, cached.parsedSource, tokenize(text), state.workspaceIndex.workspaceVariableEntries, GLOBAL_VARIABLE_CATALOG
	);
	const toRanges = values => values.map(item =>
		new VSCODE.Range(document.positionAt(item.start), document.positionAt(item.end)));
	if (state.intVariableDecoration) editor.setDecorations(state.intVariableDecoration, toRanges(typedRanges.int));
	if (state.stringVariableDecoration) editor.setDecorations(state.stringVariableDecoration, toRanges(typedRanges.string));
	/** @type {{variables:Array<{start:number,end:number}>,constants:Array<{start:number,end:number}>}} */
	const unusedRanges = findUnusedSymbolRanges(text, cached.parsedSource);
	/** @type {import("vscode").Range[]} */
	const unused = [...unusedRanges.variables, ...unusedRanges.constants].map(range =>
		new VSCODE.Range(document.positionAt(range.start), document.positionAt(range.end)));
	if (state.unusedSymbolDecoration) editor.setDecorations(state.unusedSymbolDecoration, unused);
}

/** Refreshes define highlighting in all currently visible text editors.
 * @param {ExtensionState} state Active extension resources and workspace index.
 * @returns {void} This function updates editor decorations.
 */
function refreshVisibleDefineHighlights(state) {
	if (!state) return;
	for (const editor of VSCODE.window.visibleTextEditors) updateDefineHighlights(state, editor);
}

/** Runs semantic analysis and publishes diagnostics for one open LGC document. 
 * @param {ExtensionState} state Active extension resources and workspace services.
 * @param {import("vscode").TextDocument} document Open LGC document to parse and analyse.
 * @returns {void} Publishes diagnostics or updates editor decorations.
 */
function updateDiagnostics(state, document) {
	if (!state || document.languageId !== "lgc") return;
	const cachedDocument = state.documentCache.get(document);
	const diagnostics = analyzeDocument(
		VSCODE,
		document,
		cachedDocument.parsedSource,
		cachedDocument.functionsMap.get(),
		cachedDocument.constantsMap.get(),
		state.workspaceIndex.workspaceFunctionEntries,
		FUNCTION_CATALOG,
		state.workspaceIndex.workspaceVariableEntries
	);
	state.diagnosticCollection.set(document.uri, diagnostics);
}

/**
 * Activates the LGC extension and registers language providers, diagnostics and commands.
 * The parser, index, document cache and providers remain independent modules; this function
 * is the composition root that connects them to the VS Code extension host.
 * @param {*} context VS Code extension context and subscription owner.
 
 * @returns {void} Publishes diagnostics or updates editor decorations.
 */
function activate(context) {
	/**
	 * @param {string} text Complete LGC source text.
	 * @param {import("vscode").Uri} uri Source document URI.
	 * @param {(uri: import("vscode").Uri) => string} getRelativePath Converts a source URI to a workspace-relative path.
	 * @returns {import("./models").ParsedSource} Parsed syntax and semantic declarations.
	 */
	const parseForWorkspace = (text, uri, getRelativePath) =>
		parseDocument(text, uri, getRelativePath, FUNCTION_CATALOG);
	const workspaceIndex = new WorkspaceIndex(VSCODE, FUNCTION_CATALOG, CONSTANT_CATALOG, parseForWorkspace);
	const documentCache = new DocumentCacheStore(parseForWorkspace, workspaceIndex, VSCODE);
	const diagnosticCollection = VSCODE.languages.createDiagnosticCollection("lgc");
	const colorConfig = VSCODE.workspace.getConfiguration("lgc.colors");
	const defineDecoration = VSCODE.window.createTextEditorDecorationType({ fontWeight: "bold", color: "#569CD6" });
	const intVariableDecoration = VSCODE.window.createTextEditorDecorationType({
		color: colorConfig.get("intVariable", "#9CDCFE")
	});
	const stringVariableDecoration = VSCODE.window.createTextEditorDecorationType({
		color: colorConfig.get("stringVariable", "#CE9178")
	});
	/** @type {import("vscode").TextEditorDecorationType} */
	const unusedSymbolDecoration = VSCODE.window.createTextEditorDecorationType({
		color: "#808080",
		opacity: "0.65"
	});
	const diagnosticTimers = new Map();
	activeState = {
		workspaceIndex, documentCache, diagnosticCollection, diagnosticTimers,
		defineDecoration, intVariableDecoration, stringVariableDecoration, unusedSymbolDecoration
	};
	context.subscriptions.push(diagnosticCollection, defineDecoration, intVariableDecoration, stringVariableDecoration, unusedSymbolDecoration);
	const selector = { language: "lgc", scheme: "file" };
	context.subscriptions.push(
		VSCODE.languages.registerDocumentFormattingEditProvider(selector, new FormattingProvider(VSCODE)),
		VSCODE.languages.registerDocumentRangeFormattingEditProvider(selector, new FormattingProvider(VSCODE)),
		VSCODE.languages.registerCompletionItemProvider(selector, new CompletionProvider(VSCODE, documentCache), ".", "#"),
		VSCODE.languages.registerHoverProvider(selector, new HoverProvider(VSCODE, documentCache)),
		VSCODE.languages.registerSignatureHelpProvider(selector, new SignatureHelpProvider(VSCODE, documentCache), "(", ","),
		VSCODE.languages.registerDefinitionProvider(selector, new DefinitionProvider(VSCODE, workspaceIndex)),
		VSCODE.languages.registerWorkspaceSymbolProvider(new WorkspaceSymbolProvider(VSCODE, workspaceIndex)),
		VSCODE.languages.registerRenameProvider(selector, new RenameProvider(VSCODE, documentCache, FUNCTION_CATALOG, CONSTANT_CATALOG)),
		VSCODE.languages.registerCodeActionsProvider(
			selector,
			new CodeActionProvider(VSCODE, parseForWorkspace),
			{ providedCodeActionKinds: [VSCODE.CodeActionKind.QuickFix] }
		)
	);
	context.subscriptions.push(VSCODE.workspace.onDidOpenTextDocument(document => {
		if (document.languageId !== "lgc") return;
		updateDiagnostics(activeState, document);
		refreshVisibleDefineHighlights(activeState);
		workspaceIndex.scheduleRefresh(() => refreshOpenDiagnostics(activeState));
	}));
	context.subscriptions.push(VSCODE.workspace.onDidChangeTextDocument(event => {
		const document = event.document;
		if (document.languageId !== "lgc") return;
		const key = document.uri.toString();
		const existingTimer = diagnosticTimers.get(key);
		if (existingTimer) clearTimeout(existingTimer);
		const timer = setTimeout(() => {
			diagnosticTimers.delete(key);
			updateDiagnostics(activeState, document);
		}, 200);
		diagnosticTimers.set(key, timer);
		for (const editor of VSCODE.window.visibleTextEditors) {
			if (editor.document.uri.toString() === key) updateDefineHighlights(activeState, editor);
		}
	}));
	context.subscriptions.push(VSCODE.workspace.onDidSaveTextDocument(document => {
		if (document.languageId !== "lgc") return;
		updateDiagnostics(activeState, document);
		refreshVisibleDefineHighlights(activeState);
		workspaceIndex.scheduleRefresh(() => refreshOpenDiagnostics(activeState));
	}));
	context.subscriptions.push(VSCODE.workspace.onDidCloseTextDocument(document => {
		if (document.languageId !== "lgc") return;
		const key = document.uri.toString();
		const timer = diagnosticTimers.get(key);
		if (timer) clearTimeout(timer);
		diagnosticTimers.delete(key);
		documentCache.delete(document.uri);
		diagnosticCollection.delete(document.uri);
	}));
	context.subscriptions.push(VSCODE.window.onDidChangeActiveTextEditor(editor => {
		if (editor) updateDefineHighlights(activeState, editor);
	}));
	context.subscriptions.push(VSCODE.workspace.onDidChangeConfiguration(event => {
		if (!event.affectsConfiguration("lgc.colors")) return;
		const config = VSCODE.workspace.getConfiguration("lgc.colors");
		activeState.intVariableDecoration.dispose();
		activeState.stringVariableDecoration.dispose();
		activeState.intVariableDecoration = VSCODE.window.createTextEditorDecorationType({
			color: config.get("intVariable", "#9CDCFE")
		});
		activeState.stringVariableDecoration = VSCODE.window.createTextEditorDecorationType({
			color: config.get("stringVariable", "#CE9178")
		});
		context.subscriptions.push(activeState.intVariableDecoration, activeState.stringVariableDecoration);
		refreshVisibleDefineHighlights(activeState);
	}));
	const fileWatcher = VSCODE.workspace.createFileSystemWatcher("**/*.lgc");
	context.subscriptions.push(
		fileWatcher,
		fileWatcher.onDidCreate(() => workspaceIndex.scheduleRefresh(() => refreshOpenDiagnostics(activeState))),
		fileWatcher.onDidChange(() => workspaceIndex.scheduleRefresh(() => refreshOpenDiagnostics(activeState))),
		fileWatcher.onDidDelete(() => workspaceIndex.scheduleRefresh(() => refreshOpenDiagnostics(activeState)))
	);
	context.subscriptions.push(VSCODE.commands.registerCommand("lgc.formatDocument", () => {
		const editor = VSCODE.window.activeTextEditor;
		if (!editor || editor.document.languageId !== "lgc") {
			VSCODE.window.showInformationMessage("Open an .lgc file to format it.");
			return;
		}
		return VSCODE.commands.executeCommand("editor.action.formatDocument");
	}));
	context.subscriptions.push(VSCODE.commands.registerCommand("lgc.analyzeCurrentFile", () => {
		const editor = VSCODE.window.activeTextEditor;
		if (!editor || editor.document.languageId !== "lgc") {
			VSCODE.window.showInformationMessage("Open an .lgc file to analyze it.");
			return;
		}
		updateDiagnostics(activeState, editor.document);
		const diagnostics = diagnosticCollection.get(editor.document.uri) || [];
		VSCODE.window.showInformationMessage(`LGC analysis completed: ${diagnostics.length} diagnostic(s).`);
	}));
	context.subscriptions.push(VSCODE.commands.registerCommand("lgc.renameVariable", () => {
		const editor = VSCODE.window.activeTextEditor;
		if (!editor || editor.document.languageId !== "lgc") {
			VSCODE.window.showInformationMessage("Open an .lgc file and place the cursor on a variable to rename it.");
			return;
		}
		return VSCODE.commands.executeCommand("editor.action.rename");
	}));
	workspaceIndex.refresh().then(() => refreshOpenDiagnostics(activeState)).catch(() => undefined);
	refreshOpenDiagnostics(activeState);
}

/** Cancels pending work and releases document/workspace caches on extension shutdown. 
 * @returns {void} Publishes diagnostics or updates editor decorations.
 */
function deactivate() {
	if (!activeState) return;
	for (const timer of activeState.diagnosticTimers.values()) clearTimeout(timer);
	activeState.diagnosticTimers.clear();
	activeState.workspaceIndex.dispose();
	activeState.documentCache.clear();
	activeState = undefined;
}

/** Test helper that parses source using the same semantic pipeline as the extension. 
 * @param {string} text Complete LGC source text.
 * @param {import("vscode").Uri | null} uri Optional source URI for visibility and navigation metadata.
 * @returns {import("./models").ParsedSource} Parsed syntax and semantic declarations.
 */
function parseSource(text, uri) {
	return parseDocument(text, uri, value => value && value.fsPath ? value.fsPath : String(value), FUNCTION_CATALOG);
}

/** Test helper for creating the merged engine/workspace/current-document function map. 
 * @param {import("vscode").TextDocument | null} _document Current document; retained for the test helper API.
 * @param {import("./models").ParsedSource} parsed Parsed declarations to merge into a lookup map.
 * @returns {Map<string, import("./models").LgcFunction>} Engine, included-script and local function lookup.
 */
function makeFunctionMap(_document, parsed) {
	const workspaceFunctions = activeState ? activeState.workspaceIndex.workspaceFunctions : new Map();
	return createFunctionMap(parsed, FUNCTION_CATALOG, workspaceFunctions);
}

/** Test helper for creating the merged constant map. 
 * @param {import("./models").ParsedSource} parsed Parsed declarations to merge into a lookup map.
 * @returns {Map<string, import("./models").LgcConstant>} Engine and workspace constant lookup.
 */
function makeConstantMap(parsed) {
	const workspaceConstants = activeState
		? (activeState.workspaceIndex.workspaceConstantEntries || activeState.workspaceIndex.workspaceConstants)
		: new Map();
	return createConstantMap(parsed, CONSTANT_CATALOG, workspaceConstants);
}

/** Test adapter that runs diagnostics without requiring an activated VS Code extension host. 
 * @param {import("vscode").TextDocument} document Open LGC document to parse and analyse.
 * @param {import("./models").ParsedSource} parsed Parsed declarations to merge into a lookup map.
 * @param {Map<string, import("./models").LgcFunction>} functions Resolved function signatures for analysis.
 * @param {Map<string, import("./models").LgcConstant>} constants Resolved constant and macro values.
 * @returns {import("vscode").Diagnostic[]} Diagnostics produced for the supplied document.
 */
function analyzeForTests(document, parsed, functions, constants) {
	const entries = activeState ? activeState.workspaceIndex.workspaceFunctionEntries : workspaceFunctionEntriesForTests;
	const variableEntries = activeState ? activeState.workspaceIndex.workspaceVariableEntries : workspaceVariableEntriesForTests;
	return analyzeDocument(VSCODE, document, parsed, functions, constants, entries, FUNCTION_CATALOG, variableEntries);
}

/** Injects workspace function declarations for regression tests. 
 * @param {Map<string, import("./models").LgcFunction[]>} entries Function declarations grouped by name for workspace-collision tests.
 * @returns {void} Publishes diagnostics or updates editor decorations.
 */
function setWorkspaceFunctionEntriesForTests(entries) { workspaceFunctionEntriesForTests = entries || new Map(); }
/** Injects workspace global declarations for regression tests. 
 * @param {Map<string, object[]>} entries File-scope variable entries grouped by name for visibility tests.
 * @returns {void} Publishes diagnostics or updates editor decorations.
 */
function setWorkspaceVariableEntriesForTests(entries) { workspaceVariableEntriesForTests = entries || new Map(); }
/** Test adapter for the non-constant-initializer Quick Fix provider. 
 * @param {import("vscode").TextDocument} document Open LGC document to parse and analyse.
 * @param {import("vscode").CodeActionContext} context Diagnostics and selection context supplied by VS Code.
 * @returns {import("vscode").CodeAction[]} Quick fixes available for the current diagnostics.
 */
function codeActionsForTests(document, context) {
	return codeActionsForDiagnostics(VSCODE, document, context, (text, uri) => parseSource(text, uri));
}

module.exports = {
	activate,
	deactivate,
	__test: {
		tokenize,
		parseSource,
		parseSyntax,
		makeFunctionMap,
		makeConstantMap,
		analyzeDocument: analyzeForTests,
		expressionType,
		resolveVariable,
		parseVariables,
		inferFunctionReturnTypes,
		splitTokenArguments,
		formatLgcText,
		isCompileTimeConstant,
		findVariableAt,
		variableReferenceTokens,
		renameVariableEdits: (document, parsed, position, newName) => renameVariableEdits(VSCODE, document, parsed, position, newName),
		codeActionsForDiagnostics: codeActionsForTests,
		setWorkspaceFunctionEntriesForTests,
		setWorkspaceVariableEntriesForTests,
		updateDiagnostics: document => updateDiagnostics(activeState, document),
		updateDefineHighlights: editor => updateDefineHighlights(activeState, editor),
		findTypedVariableRanges
	}
};
