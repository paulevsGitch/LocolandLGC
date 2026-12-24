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
const {
	collectDefinedNames, findDefinedIdentifierRanges, collectFunctionAliases, findFunctionAliasRanges, findModFunctionRanges
} = require("./define-highlighting");
/** @type {typeof import("./variable-highlighting")} */
const { findTypedVariableRanges, findUnusedSymbolRanges } = require("./variable-highlighting");
/** @type {typeof import("./mod-script-decoration")} */
const { ModScriptDecorationProvider } = require("./mod-script-decoration");
/** @type {typeof import("./mod-script-rename")} */
const { createModScriptFileRenameEdit } = require("./mod-script-rename");
/** @type {typeof import("./mod-support")} */
const { findModDependencyRanges } = require("./mod-support");
/** @type {typeof import("./label-highlighting")} */
const {
	findLabelHighlightRanges, findGotoKeywordRanges, findUnusedLabelRanges
} = require("./label-highlighting");
/** @type {Array<import("./models").GlobalVariableCatalogueEntry>} */
const GLOBAL_VARIABLE_CATALOG = require("../data/global-variables.json");
/**
 * Runtime resources owned by the activated VS Code extension.
 * @typedef {object} ExtensionState
 * @property {import("./workspace-index").WorkspaceIndex} workspaceIndex Workspace symbol index.
 * @property {import("./document-cache").DocumentCacheStore} documentCache Parsed-document cache.
 * @property {import("vscode").DiagnosticCollection} diagnosticCollection Published diagnostics.
 * @property {Map<string, ReturnType<typeof setTimeout>>} diagnosticTimers Pending diagnostic refresh timers.
 * @property {import("vscode").TextEditorDecorationType} defineDecoration Configured bold decoration for constants.
 * @property {import("vscode").TextEditorDecorationType} functionAliasDecoration Function foreground for catalogue functions and #define aliases.
 * @property {import("vscode").TextEditorDecorationType} modFunctionDecoration Warm foreground for MapInit and MapLoop mod entry points.
 * @property {import("vscode").TextEditorDecorationType} intVariableDecoration Color decoration for int variables.
 * @property {import("vscode").TextEditorDecorationType} stringVariableDecoration Color decoration for string variables.
 * @property {import("vscode").TextEditorDecorationType} unusedSymbolDecoration Pale decoration for unused variables and constants.
 * @property {import("vscode").TextEditorDecorationType} gotoDecoration Configured decoration for goto keywords.
 * @property {import("vscode").TextEditorDecorationType} labelDecoration Configured bright decoration for label declarations and goto targets.
 * @property {import("vscode").TextEditorDecorationType} unusedLabelDecoration Grey decoration for labels without incoming goto statements.
 */
/** @type {ExtensionState|undefined} */
let activeState;
/** @type {Map<string, import("./models").LgcFunction[]>} */
let workspaceFunctionEntriesForTests = new Map();
/** @type {Map<string, import("./models").VariableDeclaration[]>} */
let workspaceVariableEntriesForTests = new Map();

/**
 * Creates every semantic colour decoration from the user's `lgc.colors` settings.
 * @param {import("vscode").WorkspaceConfiguration} config LGC colour configuration.
 * @returns {Pick<ExtensionState, "defineDecoration"|"functionAliasDecoration"|"modFunctionDecoration"|"intVariableDecoration"|"stringVariableDecoration"|"unusedSymbolDecoration"|"gotoDecoration"|"labelDecoration"|"unusedLabelDecoration">} Configured decoration instances.
 */
function createColorDecorations(config) {
	return {
		defineDecoration: VSCODE.window.createTextEditorDecorationType({
			fontWeight: "bold",
			color: config.get("defineConstant")
		}),
		functionAliasDecoration: VSCODE.window.createTextEditorDecorationType({
			color: config.get("functionAlias")
		}),
		modFunctionDecoration: VSCODE.window.createTextEditorDecorationType({
			color: config.get("modFunction"),
			fontWeight: "bold"
		}),
		intVariableDecoration: VSCODE.window.createTextEditorDecorationType({
			color: config.get("intVariable")
		}),
		stringVariableDecoration: VSCODE.window.createTextEditorDecorationType({
			color: config.get("stringVariable")
		}),
		unusedSymbolDecoration: VSCODE.window.createTextEditorDecorationType({
			color: config.get("unusedSymbol"),
			opacity: "0.65"
		}),
		gotoDecoration: VSCODE.window.createTextEditorDecorationType({
			color: config.get("goto")
		}),
		labelDecoration: VSCODE.window.createTextEditorDecorationType({
			color: config.get("label"),
			fontWeight: "bold"
		}),
		unusedLabelDecoration: VSCODE.window.createTextEditorDecorationType({
			color: config.get("unusedLabel"),
			opacity: "0.65"
		})
	};
}

/**
 * Disposes all current semantic colour decorations before they are recreated.
 * @param {ExtensionState} state Active extension state holding the old decorations.
 * @returns {void} Releases the old decoration instances.
 */
function disposeColorDecorations(state) {
	state.defineDecoration.dispose();
	state.functionAliasDecoration.dispose();
	state.modFunctionDecoration.dispose();
	state.intVariableDecoration.dispose();
	state.stringVariableDecoration.dispose();
	state.unusedSymbolDecoration.dispose();
	state.gotoDecoration.dispose();
	state.labelDecoration.dispose();
	state.unusedLabelDecoration.dispose();
}

/** Refreshes static-analysis diagnostics for every currently open LGC document.
 * @param {ExtensionState} state Active extension resources and workspace index.
 * @returns {void} This function publishes diagnostics and decorations.
 */
function refreshOpenDiagnostics(state) {
	for (const document of VSCODE.workspace.textDocuments) {
		if (document.languageId === "lgc") updateDiagnostics(state, document);
	}
	updateModManifestDiagnostics(state);
	refreshVisibleDefineHighlights(state);
}

/**
 * Publishes mod-level diagnostics for missing required dependencies and deprecated mod.ini files.
 * These diagnostics are stored on manifest URIs even though JSON/INI are not LGC language documents.
 * @param {ExtensionState} state Active extension state and diagnostic collection.
 * @returns {void} Updates all known mod manifest diagnostics.
 */
function updateModManifestDiagnostics(state) {
	if (!state || !state.workspaceIndex) return;
	/** @type {Set<string>} */
	const currentManifestKeys = new Set();
	for (const record of state.workspaceIndex.modScriptRecords.values()) {
		const uri = VSCODE.Uri.file(record.manifestPath);
		const key = uri.toString();
		currentManifestKeys.add(key);
		/** @type {import("vscode").Diagnostic[]} */
		const diagnostics = [];
		if (record.legacyIni) {
			const message = "mod.ini is deprecated. Migrate this mod to mod.json using the official mod_convert.py script.";
			diagnostics.push(new VSCODE.Diagnostic(
				new VSCODE.Range(new VSCODE.Position(0, 0), new VSCODE.Position(0, 1)),
				message,
				VSCODE.DiagnosticSeverity.Warning
			));
		} else if (!record.manifestValid) {
			diagnostics.push(new VSCODE.Diagnostic(
				new VSCODE.Range(new VSCODE.Position(0, 0), new VSCODE.Position(0, 1)),
				"Unable to parse mod.json. Check the JSON syntax before relying on its script or dependency order.",
				VSCODE.DiagnosticSeverity.Error
			));
		} else {
			const dependencyInfo = state.workspaceIndex.getModDependencyInfo(record.manifestPath);
			for (const dependencyId of dependencyInfo?.missingRequired || []) {
				const ranges = findModDependencyRanges(record.manifestText, "depends", dependencyId);
				const selectedRanges = ranges.length ? ranges : [{ start: 0, end: Math.min(1, record.manifestText.length) }];
				for (const range of selectedRanges) {
					const before = record.manifestText.slice(0, range.start);
					const throughEnd = record.manifestText.slice(0, range.end);
					const startLine = (before.match(/\n/g) || []).length;
					const startCharacter = before.length - before.lastIndexOf("\n") - 1;
					const endLine = (throughEnd.match(/\n/g) || []).length;
					const endCharacter = throughEnd.length - throughEnd.lastIndexOf("\n") - 1;
					diagnostics.push(new VSCODE.Diagnostic(
						new VSCODE.Range(new VSCODE.Position(startLine, startCharacter), new VSCODE.Position(endLine, endCharacter)),
						`Required mod dependency '${dependencyId}' was not found as a sibling mod directory.`,
						VSCODE.DiagnosticSeverity.Error
					));
				}
			}
		}
		state.diagnosticCollection.set(uri, diagnostics);
	}
	for (const previousKey of state.modManifestDiagnosticUris || []) {
		if (currentManifestKeys.has(previousKey)) continue;
		state.diagnosticCollection.delete(VSCODE.Uri.parse(previousKey));
	}
	state.modManifestDiagnosticUris = currentManifestKeys;
}

/**
 * Applies constant decorations and function foregrounds to known names and function aliases.
 * @param {*} state Active extension state.
 * @param {*} editor VS Code text editor.
 
 * @returns {void} Publishes diagnostics or updates editor decorations.
 */
function updateDefineHighlights(state, editor) {
	if (!state || !state.defineDecoration || !editor) return;
	const document = editor.document;
	if (document.languageId !== "lgc") {
		editor.setDecorations(state.defineDecoration, []);
		if (state.functionAliasDecoration) editor.setDecorations(state.functionAliasDecoration, []);
		if (state.modFunctionDecoration) editor.setDecorations(state.modFunctionDecoration, []);
		if (state.intVariableDecoration) editor.setDecorations(state.intVariableDecoration, []);
		if (state.stringVariableDecoration) editor.setDecorations(state.stringVariableDecoration, []);
		if (state.unusedSymbolDecoration) editor.setDecorations(state.unusedSymbolDecoration, []);
		if (state.gotoDecoration) editor.setDecorations(state.gotoDecoration, []);
		if (state.labelDecoration) editor.setDecorations(state.labelDecoration, []);
		if (state.unusedLabelDecoration) editor.setDecorations(state.unusedLabelDecoration, []);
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
	// A child script inherits object-like defines from every parent which includes it.
	// These are not direct includes of the child, so resolve the preprocessor environment
	// at each parent include site through the workspace index before classifying aliases.
	if (typeof state.workspaceIndex.getInheritedDefines === "function") {
		for (const [name, constant] of state.workspaceIndex.getInheritedDefines(document.uri)) {
			if (!cached.parsedSource.constants.has(name)) visibleWorkspaceConstants.set(name, constant);
		}
	}
	const tokens = tokenize(text);
	const functions = state.workspaceIndex.makeFunctionMap(cached.parsedSource, document.uri);
	const availableDefines = new Map(visibleWorkspaceConstants);
	for (const [name, constant] of cached.parsedSource.constants) availableDefines.set(name, constant);
	const functionAliases = collectFunctionAliases(text, functions, availableDefines);
	const names = collectDefinedNames(text, CONSTANT_CATALOG, visibleWorkspaceConstants);
	for (const alias of functionAliases.keys()) names.delete(alias);
	const toRanges = values => values.map(item =>
		new VSCODE.Range(document.positionAt(item.start), document.positionAt(item.end)));
	const ranges = findDefinedIdentifierRanges(tokens, names).map(range =>
		new VSCODE.Range(document.positionAt(range.start), document.positionAt(range.end))
	);
	editor.setDecorations(state.defineDecoration, ranges);
	const visibleModFunctions = state.workspaceIndex.getVisibleModFunctionNames(document.uri);
	for (const fn of cached.parsedSource.functions || []) {
		if ((fn.name === "MapInit" || fn.name === "MapLoop") && fn.bodyOpenOffset !== null && fn.bodyOpenOffset !== undefined &&
			state.workspaceIndex.getModScriptInfo(document.uri)?.isModScript) {
			visibleModFunctions.add(fn.name);
		}
	}
	const regularFunctionAliases = new Map(functionAliases);
	for (const name of visibleModFunctions) regularFunctionAliases.delete(name);
	if (state.functionAliasDecoration) editor.setDecorations(state.functionAliasDecoration, toRanges(findFunctionAliasRanges(tokens, regularFunctionAliases)));
	if (state.modFunctionDecoration) editor.setDecorations(state.modFunctionDecoration, toRanges(findModFunctionRanges(tokens, visibleModFunctions)));
	const typedRanges = findTypedVariableRanges(
		text, cached.parsedSource, tokens, state.workspaceIndex.workspaceVariableEntries, GLOBAL_VARIABLE_CATALOG,
		state.workspaceIndex.getVisibleIncludePaths(document.uri)
	);
	if (state.intVariableDecoration) editor.setDecorations(state.intVariableDecoration, toRanges(typedRanges.int));
	if (state.stringVariableDecoration) editor.setDecorations(state.stringVariableDecoration, toRanges(typedRanges.string));
	/** @type {{variables:Array<{start:number,end:number}>,constants:Array<{start:number,end:number}>}} */
	const currentModInfo = state.workspaceIndex.getModScriptInfo(document.uri);
	const unusedRanges = findUnusedSymbolRanges(text, cached.parsedSource, {
		includeGlobalVariables: Boolean(currentModInfo && currentModInfo.isModScript),
		usedGlobalNames: currentModInfo && currentModInfo.isModScript
			? state.workspaceIndex.getUsedModGlobalNames(document.uri)
			: new Set()
	});
	/** @type {import("vscode").Range[]} */
	const unused = [...unusedRanges.variables, ...unusedRanges.constants].map(range =>
		new VSCODE.Range(document.positionAt(range.start), document.positionAt(range.end)));
	if (state.unusedSymbolDecoration) editor.setDecorations(state.unusedSymbolDecoration, unused);
	const labelRanges = toRanges(findLabelHighlightRanges(text, cached.parsedSource));
	if (state.labelDecoration) editor.setDecorations(state.labelDecoration, labelRanges);
	const gotoRanges = toRanges(findGotoKeywordRanges(cached.parsedSource));
	if (state.gotoDecoration) editor.setDecorations(state.gotoDecoration, gotoRanges);
	const unusedLabelRanges = findUnusedLabelRanges(text, cached.parsedSource).map(range =>
		new VSCODE.Range(document.positionAt(range.start), document.positionAt(range.end)));
	if (state.unusedLabelDecoration) editor.setDecorations(state.unusedLabelDecoration, unusedLabelRanges);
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
	const visibilityIncludes = state.workspaceIndex.getVisibleIncludePaths(document.uri);
	const includeContext = {
		inheritedIncludes: state.workspaceIndex.collectInheritedIncludeContextForUri(document.uri),
		nestedIncludes: state.workspaceIndex.getNestedIncludesByOffset(document.uri),
		modInfo: state.workspaceIndex.getModScriptInfo(document.uri),
		modScriptIncludes: state.workspaceIndex.getModScriptIncludes(document.uri),
		modIncludeCycles: state.workspaceIndex.getModIncludeCycles(document.uri),
		modDependencies: state.workspaceIndex.getModDependencyInfo(document.uri)
	};
	const diagnostics = analyzeDocument(
		VSCODE,
		document,
		cachedDocument.parsedSource,
		cachedDocument.functionsMap.get(),
		cachedDocument.constantsMap.get(),
		state.workspaceIndex.workspaceFunctionEntries,
		FUNCTION_CATALOG,
		state.workspaceIndex.workspaceVariableEntries,
		visibilityIncludes,
		includeContext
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
	const modScriptDecorationProvider = new ModScriptDecorationProvider(VSCODE);
	const modScriptDecorationRegistration = VSCODE.window.registerFileDecorationProvider(modScriptDecorationProvider);
	const colorDecorations = createColorDecorations(VSCODE.workspace.getConfiguration("lgc.colors"));
	const diagnosticTimers = new Map();
	activeState = {
		workspaceIndex, documentCache, diagnosticCollection, diagnosticTimers,
		modManifestDiagnosticUris: new Set(),
		...colorDecorations
	};
	context.subscriptions.push(diagnosticCollection, modScriptDecorationProvider, modScriptDecorationRegistration, ...Object.values(colorDecorations));
	context.subscriptions.push(VSCODE.workspace.onWillRenameFiles(event => {
		event.waitUntil(createModScriptFileRenameEdit(VSCODE, VSCODE.workspace, event.files));
	}));
	context.subscriptions.push(VSCODE.workspace.onDidRenameFiles(event => {
		for (const file of event.files || []) {
			if (file.oldUri) modScriptDecorationProvider.invalidateScript(file.oldUri);
			if (file.newUri) modScriptDecorationProvider.invalidateScript(file.newUri);
		}
		workspaceIndex.scheduleRefresh(() => refreshOpenDiagnostics(activeState));
	}));
	const selector = { language: "lgc", scheme: "file" };
	context.subscriptions.push(
		VSCODE.languages.registerDocumentFormattingEditProvider(selector, new FormattingProvider(VSCODE)),
		VSCODE.languages.registerDocumentRangeFormattingEditProvider(selector, new FormattingProvider(VSCODE)),
		VSCODE.languages.registerCompletionItemProvider(selector, new CompletionProvider(VSCODE, documentCache), ".", "#", "\"", "/", "\\"),
		VSCODE.languages.registerHoverProvider(selector, new HoverProvider(VSCODE, documentCache)),
		VSCODE.languages.registerSignatureHelpProvider(selector, new SignatureHelpProvider(VSCODE, documentCache), "(", ","),
		VSCODE.languages.registerDefinitionProvider(selector, new DefinitionProvider(VSCODE, workspaceIndex, documentCache)),
		VSCODE.languages.registerWorkspaceSymbolProvider(new WorkspaceSymbolProvider(VSCODE, workspaceIndex)),
		VSCODE.languages.registerRenameProvider(selector, new RenameProvider(VSCODE, documentCache, FUNCTION_CATALOG, CONSTANT_CATALOG, workspaceIndex)),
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
		disposeColorDecorations(activeState);
		const colorDecorations = createColorDecorations(config);
		Object.assign(activeState, colorDecorations);
		context.subscriptions.push(...Object.values(colorDecorations));
		refreshVisibleDefineHighlights(activeState);
	}));
	const fileWatcher = VSCODE.workspace.createFileSystemWatcher("**/*.lgc");
	const refreshWorkspace = uri => {
		modScriptDecorationProvider.invalidateScript(uri);
		workspaceIndex.scheduleRefresh(() => refreshOpenDiagnostics(activeState));
	};
	context.subscriptions.push(
		fileWatcher,
		fileWatcher.onDidCreate(refreshWorkspace),
		fileWatcher.onDidChange(refreshWorkspace),
		fileWatcher.onDidDelete(refreshWorkspace)
	);
	for (const manifestName of ["mod.json", "mod.ini"]) {
		const manifestWatcher = VSCODE.workspace.createFileSystemWatcher(`**/${manifestName}`);
		const refreshManifest = uri => {
			modScriptDecorationProvider.invalidateManifest(uri);
			workspaceIndex.scheduleRefresh(() => refreshOpenDiagnostics(activeState));
		};
		context.subscriptions.push(
			manifestWatcher,
			manifestWatcher.onDidCreate(refreshManifest),
			manifestWatcher.onDidChange(refreshManifest),
			manifestWatcher.onDidDelete(refreshManifest)
		);
	}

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
			VSCODE.window.showInformationMessage("Open an .lgc file and place the cursor on a variable, label or user-defined symbol to rename it.");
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
