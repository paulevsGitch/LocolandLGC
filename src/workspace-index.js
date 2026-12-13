"use strict";

/** @type {typeof import("fs")} */
const fs = require("fs");
/** @type {typeof import("path")} */
const path = require("path");

/** @type {typeof import("./models")} */
const { LgcFunction, LgcConstant } = require("./models");
/** @type {typeof import("./header-symbols")} */
const { isAlwaysAvailableSource, normalizeLgcSource } = require("./header-symbols");
/** @type {typeof import("./analyzer")} */
const { parseIncludeDirectives, isFunctionSourceIncluded } = require("./analyzer");

/**
 * Converts a UTF-16 source offset into a zero-based line and character position.
 * @param {string} sourceText Complete source text.
 * @param {number} offset Source offset.
 * @returns {{line:number,character:number}} VS Code-compatible source position.
 */
function sourcePositionAt(sourceText, offset) {
	const before = sourceText.slice(0, Math.max(0, offset));
	const line = (before.match(/\n/g) || []).length;
	const lineStart = before.lastIndexOf("\n") + 1;
	return { line, character: before.length - lineStart };
}

/**
 * Resolves a file path using case-insensitive path segments, matching Windows game installs.
 * This also lets tests and tools inspect archives extracted on case-sensitive file systems.
 * @param {string} candidate Candidate absolute or relative file path.
 * @returns {string|null} Existing file path with on-disk casing, or `null` when not found.
 */
function resolveCaseInsensitiveFilePath(candidate) {
	const absolute = path.resolve(candidate);
	try {
		if (fs.statSync(absolute).isFile()) return absolute;
	} catch (_error) {
		// Continue with a case-insensitive segment walk.
	}
	const root = path.parse(absolute).root;
	const segments = absolute.slice(root.length).split(path.sep).filter(Boolean);
	let current = root;
	for (const segment of segments) {
		let names;
		try { names = fs.readdirSync(current); }
		catch (_error) { return null; }
		const actualName = names.find(name => name === segment) ||
			names.find(name => name.toLowerCase() === segment.toLowerCase());
		if (!actualName) return null;
		current = path.join(current, actualName);
	}
	try { return fs.statSync(current).isFile() ? current : null; }
	catch (_error) { return null; }
}

/**
 * Resolves an LGC include relative to its source directory, ancestor game roots and workspace folders.
 * Workspace search results do not necessarily contain game libraries outside the opened folder, so
 * include resolution must be able to read those physical files directly as part of the compilation unit.
 * @param {string} includingFilePath Absolute path of the file containing the include.
 * @param {string} includePath Path written in the `#include` directive.
 * @param {Array<{uri?:{fsPath?:string,path?:string}}>} [workspaceFolders=[]] Workspace roots to try.
 * @returns {string|null} Resolved include file path.
 */
function resolveIncludedFilePath(includingFilePath, includePath, workspaceFolders = []) {
	const requested = String(includePath || "").trim();
	if (!requested) return null;
	if (path.isAbsolute(requested)) return resolveCaseInsensitiveFilePath(requested);
	const nativeInclude = requested.replace(/[\\/]/g, path.sep);
	const bases = [];
	let current = path.dirname(path.resolve(includingFilePath));
	while (current && !bases.includes(current)) {
		bases.push(current);
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
	for (const folder of workspaceFolders || []) {
		const folderPath = folder && folder.uri && (folder.uri.fsPath || folder.uri.path);
		if (folderPath && !bases.includes(folderPath)) bases.push(folderPath);
	}
	for (const base of bases) {
		const resolved = resolveCaseInsensitiveFilePath(path.resolve(base, nativeInclude));
		if (resolved) return resolved;
	}
	return null;
}

/**
 Stops pending workspace indexing and releases its file watcher resources.
 * directory and matches the basename of its bundled catalogue source. Requiring the actual
 * maps/script path prevents a level-local file named `export.lgc` from replacing an API entry.
 * @param {object} declaration Parsed workspace/current-document function.
 * @param {object} catalogEntry Corresponding bundled function catalogue record.
 * @returns {boolean} Whether the declaration is the original standard-library declaration.
 */
function isSameStandardLibraryDeclaration(declaration, catalogEntry) {
	if (!declaration || !catalogEntry || !isAlwaysAvailableSource(catalogEntry.source)) return false;
	const uri = declaration.uri;
	const uriPath = uri && (uri.fsPath || uri.path || uri.toString && uri.toString()) || "";
	const candidates = [declaration.source, uriPath].filter(Boolean).map(value => String(value).replace(/\\/g, "/"));
	const isStandardScriptPath = candidates.some(value => /(?:^|\/)maps\/script\//i.test(value));
	const declarationSource = declaration.source || uriPath;
	return isStandardScriptPath && normalizeLgcSource(declarationSource) === normalizeLgcSource(catalogEntry.source);
}

/**
 * Keeps prepared JSON documentation when a parsed declaration comes from the matching
 * standard-library source. Source comments may use a legacy Cyrillic encoding and must not
 * replace the curated English descriptions bundled with the extension.
 *
 * @param {import("./models").LgcFunction|import("./models").LgcConstant} declaration Parsed standard-library function or constant.
 * @param {import("./models").FunctionCatalogueEntry|import("./models").ConstantCatalogueEntry} catalogEntry Matching bundled catalogue entry.
 * @returns {boolean} Whether the catalogue already provides a usable description.
 */
function hasCatalogueDocumentation(declaration, catalogEntry) {
	return Boolean(declaration && catalogEntry &&
		isSameStandardLibraryDeclaration(declaration, catalogEntry) &&
		typeof catalogEntry.description === "string" && catalogEntry.description.trim());
}

/**
 * Merges an external prototype's declared call signature with the curated engine metadata.
 * The prototype controls parameters and its display signature, while catalogue descriptions,
 * categories and known return-type information remain available to editor features.
 * @param {import("./models").LgcFunction} declaration Parsed extern prototype.
 * @param {import("./models").LgcFunction|null|undefined} catalogueEntry Matching bundled function, when one exists.
 * @returns {import("./models").LgcFunction} Function entry with extern parameters and catalogue documentation.
 */
function mergeExternalFunctionSignature(declaration, catalogueEntry) {
	if (!catalogueEntry) return declaration;
	return new LgcFunction({
		...catalogueEntry,
		...declaration,
		params: declaration.params,
		signature: declaration.signature || catalogueEntry.signature,
		returnType: declaration.returnType && declaration.returnType !== "unknown"
			? declaration.returnType : (catalogueEntry.returnType || "unknown"),
		description: catalogueEntry.description || declaration.description || "",
		category: catalogueEntry.category || declaration.category,
		source: declaration.source && declaration.source !== "current document" ? declaration.source : (catalogueEntry.source || declaration.source)
	});
}

/**
 * Creates the merged function lookup map independently of the VS Code extension host.
 * Bundled API names remain reserved even when a catalogue record lacks optional source metadata.
 * Declarations parsed from the matching real maps/script file may enrich signatures and source
 * metadata, while existing curated catalogue descriptions retain priority. The separate
 * declaration index retains every same-name function so collision analysis is not hidden.
 * @param {import("./models").ParsedSource} parsed Current document parse.
 * @param {Array<object>} [functionCatalog=[]] Bundled function definitions.
 * @param {Map<string, import("./models").LgcFunction>} [workspaceFunctions] Workspace lookup map.
 * @returns {Map<string, import("./models").LgcFunction>} Merged function map.
 */
function createFunctionMap(parsed, functionCatalog = [], workspaceFunctions = new Map(), workspaceFunctionEntries = new Map(), includes = []) {
	const result = new Map();
	const catalogueEntries = Array.isArray(functionCatalog)
		? functionCatalog
		: functionCatalog && typeof functionCatalog.values === "function"
			? [...functionCatalog.values()]
			: [];
	const catalogueByName = new Map();
	for (const item of catalogueEntries) {
		const fn = item instanceof LgcFunction ? item : new LgcFunction(item);
		result.set(fn.name, fn);
		catalogueByName.set(fn.name, fn);
	}
	for (const [name, indexedItems] of workspaceFunctionEntries) {
		const items = Array.isArray(indexedItems) ? indexedItems : [indexedItems];
		const external = items.find(item => item && item.external &&
			(isAlwaysAvailableSource(item.source) || isFunctionSourceIncluded(item.source, includes, Number.MAX_SAFE_INTEGER)));
		if (external) result.set(name, mergeExternalFunctionSignature(external, catalogueByName.get(name)));
	}
	for (const [name, item] of workspaceFunctions) {
		const bundled = catalogueByName.get(name);
		const externalVisible = !item.external || isAlwaysAvailableSource(item.source) ||
			isFunctionSourceIncluded(item.source, includes, Number.MAX_SAFE_INTEGER);
		if (item.external && !externalVisible) continue;
		if (!bundled) {
			if (!result.has(name) || item.external) result.set(name, item);
			continue;
		}
		if (item.external) {
			result.set(name, mergeExternalFunctionSignature(item, bundled));
		} else if (isSameStandardLibraryDeclaration(item, bundled)) {
			if (hasCatalogueDocumentation(item, bundled)) item.description = bundled.description;
			result.set(name, item);
		}
	}
	for (const item of parsed.functions) {
		const bundled = catalogueByName.get(item.name);
		if (!bundled) {
			result.set(item.name, item);
			continue;
		}
		if (item.external) {
			result.set(item.name, mergeExternalFunctionSignature(item, bundled));
		} else if (isSameStandardLibraryDeclaration(item, bundled)) {
			if (hasCatalogueDocumentation(item, bundled)) item.description = bundled.description;
			result.set(item.name, item);
		}
	}
	return result;
}

/**
 * Creates the merged constant lookup map independently of the VS Code extension host.
 * Parsed values and source metadata are retained, but a matching standard catalogue description
 * takes priority over comments extracted from the original source file.
 * @param {import("./models").ParsedSource} parsed Current document parse.
 * @param {Array<object>} [constantCatalog=[]] Bundled engine constants.
 * @param {Map<string, import("./models").LgcConstant|import("./models").LgcConstant[]>} [workspaceConstants] Workspace definitions grouped by name.
 * @returns {Map<string, import("./models").LgcConstant>} Merged constant map.
 */
function createConstantMap(parsed, constantCatalog = [], workspaceConstants = new Map(), visibilityIncludes = []) {
	const result = new Map();
	const catalogueByName = new Map();
	for (const item of constantCatalog) {
		const constant = item instanceof LgcConstant ? item : new LgcConstant(item);
		result.set(constant.name, constant);
		catalogueByName.set(constant.name, constant);
	}
	const includes = parseIncludeDirectives(parsed.text || "").concat(visibilityIncludes || []);
	for (const [name, indexedItems] of workspaceConstants) {
		const items = Array.isArray(indexedItems) ? indexedItems : [indexedItems];
		let visible = null;
		for (const item of items) {
			if (item && (isAlwaysAvailableSource(item.source) ||
				isFunctionSourceIncluded(item.source, includes, Number.MAX_SAFE_INTEGER))) visible = item;
		}
		if (visible) {
			const bundled = catalogueByName.get(name);
			if (hasCatalogueDocumentation(visible, bundled)) visible.description = bundled.description;
			result.set(name, visible);
		}
	}
	for (const [name, item] of parsed.constants) {
		const bundled = catalogueByName.get(name);
		if (hasCatalogueDocumentation(item, bundled)) item.description = bundled.description;
		result.set(name, item);
	}
	return result;
}

/**
 * Owns workspace-wide function, constant and file-scope variable indexes.
 * `workspaceFunctions` and `workspaceConstants` are convenient lookup maps, while the
 * corresponding entry maps retain all declarations and source paths for visibility checks.
 * Refreshes are coalesced so concurrent callers share one indexing operation.
 */
class WorkspaceIndex {
	/**
	 * @param {*} vscode VS Code API namespace.
	 * @param {Array<object>} functionCatalog Bundled engine and helper function definitions.
	 * @param {Array<object>} constantCatalog Bundled constants.
	 * @param {(text: string, uri: *, getRelativePath: Function) => import("./models").ParsedSource} parseDocument Parser pipeline.
	 */
	constructor(vscode, functionCatalog, constantCatalog, parseDocument) {
		this.vscode = vscode;
		this.functionCatalog = functionCatalog;
		this.constantCatalog = constantCatalog;
		this.parseDocument = parseDocument;
		this.workspaceFunctions = new Map();
		this.workspaceFunctionEntries = new Map();
		/** @type {Map<string, import("./models").LgcConstant>} */
		this.workspaceConstants = new Map();
		/** @type {Map<string, import("./models").LgcConstant[]>} */
		this.workspaceConstantEntries = new Map();
		this.workspaceVariableEntries = new Map();
		/** @type {Map<string, {parsed:import("./models").ParsedSource,uri:*,text:string}>} */
		this.workspaceFileRecords = new Map();
		/** @type {Map<string, Array<{sourcePath:string,offset:number}>>} */
		this.workspaceIncludeParents = new Map();
		/** @type {Map<string, Array<{targetPath:string,offset:number,path:string}>>} */
		this.workspaceIncludeGraph = new Map();
		this.version = 0;
		this.engineFunctionNames = new Set(functionCatalog.map(item => item.name));
		this.refreshPromise = undefined;
		this.refreshTimer = undefined;
	}

	/** Merges engine, workspace and current-document functions for language providers. 
 * @param {import("./models").ParsedSource} parsed Current document declarations to merge with the workspace snapshot.
 * @returns {Map<string, import("./models").LgcFunction>} Current function lookup with standard API names reserved.
 */
	makeFunctionMap(parsed, uri) {
		const includes = this.getVisibleIncludePaths(uri);
		return createFunctionMap(parsed, this.functionCatalog, this.workspaceFunctions, this.workspaceFunctionEntries, includes);
	}

	/** Merges engine, workspace and current-document constants for language providers. 
 * @param {import("./models").ParsedSource} parsed Current document declarations to merge with the workspace snapshot.
 * @returns {Map<string, import("./models").LgcConstant>} Current constant lookup including workspace defines.
 */
	makeConstantMap(parsed, uri) {
		const includes = this.getVisibleIncludePaths(uri);
		return createConstantMap(parsed, this.constantCatalog, this.workspaceConstantEntries, includes);
	}

	/**
	 * Collects every macro exported by a file and its included files, in preprocessor order.
	 * This helper deliberately does not inherit definitions from files which include the target.
	 * @param {string} sourcePath Canonical, lower-case path of the file to inspect.
	 * @param {Set<string>} [visited] Canonical paths already traversed in the current include branch.
	 * @returns {Map<string, import("./models").LgcConstant>} Definitions exported by the file.
	 */
	collectFileDefines(sourcePath, visited = new Set()) {
		const canonicalPath = path.resolve(sourcePath).toLowerCase();
		if (visited.has(canonicalPath)) return new Map();
		const record = this.workspaceFileRecords.get(canonicalPath);
		if (!record) return new Map();
		const nextVisited = new Set(visited);
		nextVisited.add(canonicalPath);
		const events = [];
		for (const include of this.workspaceIncludeGraph.get(canonicalPath) || []) {
			events.push({ type: "include", offset: include.offset, targetPath: include.targetPath });
		}
		for (const [name, constant] of record.parsed.constants) {
			const offset = constant.definitionOffset ?? constant.nameToken?.start;
			if (Number.isFinite(offset)) events.push({ type: "define", offset, name, constant });
		}
		events.sort((left, right) => left.offset - right.offset);
		const result = new Map();
		for (const event of events) {
			if (event.type === "include") {
				for (const [name, constant] of this.collectFileDefines(event.targetPath, nextVisited)) {
					result.set(name, constant);
				}
			} else {
				result.set(event.name, event.constant);
			}
		}
		return result;
	}

	/**
	 * Builds the macro environment visible in a file immediately before a given include.
	 * Definitions inherited from ancestor scripts are applied first, followed by earlier
	 * includes and then local definitions, so nearer definitions correctly override parents.
	 * @param {string} sourcePath Canonical, lower-case path of the file to inspect.
	 * @param {number} limit Source offset; only directives and definitions before it are visible.
	 * @param {Set<string>} [visited] Canonical paths already traversed in the current ancestry branch.
	 * @returns {Map<string, import("./models").LgcConstant>} Macro environment at the requested offset.
	 */
	collectDefinesBefore(sourcePath, limit, visited = new Set()) {
		const canonicalPath = path.resolve(sourcePath).toLowerCase();
		if (visited.has(canonicalPath)) return new Map();
		const record = this.workspaceFileRecords.get(canonicalPath);
		if (!record) return new Map();
		const nextVisited = new Set(visited);
		nextVisited.add(canonicalPath);
		const result = new Map();

		for (const parent of this.workspaceIncludeParents.get(canonicalPath) || []) {
			const inherited = this.collectDefinesBefore(parent.sourcePath, parent.offset, nextVisited);
			for (const [name, constant] of inherited) {
				if (!result.has(name)) result.set(name, constant);
			}
		}

		const events = [];
		for (const include of this.workspaceIncludeGraph.get(canonicalPath) || []) {
			events.push({ type: "include", offset: include.offset, targetPath: include.targetPath });
		}
		for (const [name, constant] of record.parsed.constants) {
			const offset = constant.definitionOffset ?? constant.nameToken?.start;
			if (Number.isFinite(offset)) events.push({ type: "define", offset, name, constant });
		}
		events.sort((left, right) => left.offset - right.offset);
		for (const event of events) {
			if (event.offset >= limit) break;
			if (event.type === "include") {
				for (const [name, constant] of this.collectFileDefines(event.targetPath, nextVisited)) {
					result.set(name, constant);
				}
			} else {
				result.set(event.name, event.constant);
			}
		}
		return result;
	}

	/**
	 * Returns macros inherited by a script from files which include it.
	 * A child script receives definitions declared in each parent before the include directive,
	 * including definitions brought into that parent by earlier or nested includes.
	 * @param {{fsPath?:string,path?:string}|{toString():string}} uri URI of the child script.
	 * @returns {Map<string, import("./models").LgcConstant>} Definitions visible at the child's entry point.
	 */
	getInheritedDefines(uri) {
		const filePath = uri && (uri.fsPath || uri.path);
		if (!filePath) return new Map();
		const canonicalPath = path.resolve(filePath).toLowerCase();
		const result = new Map();
		for (const parent of this.workspaceIncludeParents.get(canonicalPath) || []) {
			const inherited = this.collectDefinesBefore(parent.sourcePath, parent.offset, new Set([canonicalPath]));
			for (const [name, constant] of inherited) {
				if (!result.has(name)) result.set(name, constant);
			}
		}
		return result;
	}

	/**
	 * Collects the transitive include closure of a source file in directive order.
	 * The returned paths are used by analysis, completion, hover and symbol resolution.
	 * @param {string} sourcePath Canonical, lower-case path of the file to inspect.
	 * @param {Set<string>} [visited] Canonical paths already traversed.
	 * @param {Array<{path:string,offset:number}>} [result] Accumulated include paths.
	 * @returns {Array<{path:string,offset:number}>} Direct and nested included source paths.
	 */
	collectIncludeClosure(sourcePath, visited = new Set(), result = []) {
		const canonicalPath = path.resolve(sourcePath).toLowerCase();
		if (visited.has(canonicalPath)) return result;
		const nextVisited = new Set(visited);
		nextVisited.add(canonicalPath);
		for (const include of this.workspaceIncludeGraph.get(canonicalPath) || []) {
			result.push({ path: include.path, offset: -1 });
			result.push({ path: include.targetPath, offset: -1 });
			const record = this.workspaceFileRecords.get(include.targetPath);
			if (record && record.source) result.push({ path: record.source, offset: -1 });
			this.collectIncludeClosure(include.targetPath, nextVisited, result);
		}
		return result;
	}

	/**
	 * Returns the transitive includes visible in the current file, including its own nested includes.
	 * @param {{fsPath?:string,path?:string}|{toString():string}} uri Source document URI.
	 * @returns {Array<{path:string,offset:number}>} Include references visible to the document.
	 */
	getIncludeClosure(uri) {
		const filePath = uri && (uri.fsPath || uri.path);
		if (!filePath) return [];
		return this.collectIncludeClosure(path.resolve(filePath).toLowerCase());
	}

	/**
	 * Collects nested include directives for each direct include of the current document.
	 * Each group is attached to the direct directive offset so diagnostics can process the
	 * include tree in source order: a later direct include is rejected when an earlier
	 * direct include already imported the same file at any nested depth.
	 * @param {string} sourcePath Canonical, lower-case path of the included source.
	 * @param {Set<string>} [visited] Canonical paths on the current recursive branch.
	 * @param {Array<{path:string,by:string,resolvedPath:string}>} [result] Accumulated nested include entries.
	 * @returns {Array<{path:string,by:string,resolvedPath:string}>} Nested include directives in depth-first order.
	 */
	collectNestedIncludeContext(sourcePath, visited = new Set(), result = []) {
		const canonicalPath = path.resolve(sourcePath).toLowerCase();
		if (visited.has(canonicalPath)) return result;
		const nextVisited = new Set(visited);
		nextVisited.add(canonicalPath);
		const ownerRecord = this.workspaceFileRecords.get(canonicalPath);
		const ownerName = ownerRecord?.source || path.basename(canonicalPath);
		for (const edge of this.workspaceIncludeGraph.get(canonicalPath) || []) {
			result.push({ path: edge.path, by: ownerName, resolvedPath: edge.targetPath });
			this.collectNestedIncludeContext(edge.targetPath, nextVisited, result);
		}
		return result;
	}

	/**
	 * Returns the recursive include descendants associated with each direct include directive.
	 * The groups preserve source order and do not include the direct target itself.
	 * @param {{fsPath?:string,path?:string}|{toString():string}} uri Source document URI.
	 * @returns {Array<{includeOffset:number,includes:Array<{path:string,by:string,resolvedPath:string}>}>} Nested include groups.
	 */
	getNestedIncludesByOffset(uri) {
		const filePath = uri && (uri.fsPath || uri.path);
		if (!filePath) return [];
		const canonicalPath = path.resolve(filePath).toLowerCase();
		return (this.workspaceIncludeGraph.get(canonicalPath) || []).map(edge => ({
			includeOffset: edge.offset,
			includes: this.collectNestedIncludeContext(edge.targetPath, new Set([canonicalPath]))
		}));
	}

	/**
	 * Collects files already imported by an ancestor before the current file was included.
	 * These entries support diagnostics for redundant includes in nested scripts.
	 * @param {string} sourcePath Canonical, lower-case child path.
	 * @param {Set<string>} [visited] Ancestor paths already inspected.
	 * @param {Array<{path:string,by:string,resolvedPath?:string}>} [result] Accumulated prior includes.
	 * @returns {Array<{path:string,by:string,resolvedPath?:string}>} Includes imported earlier in the parent chain.
	 */
	collectInheritedIncludeContext(sourcePath, visited = new Set(), result = []) {
		const canonicalPath = path.resolve(sourcePath).toLowerCase();
		if (visited.has(canonicalPath)) return result;
		const nextVisited = new Set(visited);
		nextVisited.add(canonicalPath);
		const collectPriorBranch = (ownerPath, offsetLimit, includeStack = new Set()) => {
			const ownerCanonicalPath = path.resolve(ownerPath).toLowerCase();
			if (includeStack.has(ownerCanonicalPath)) return;
			const nextIncludeStack = new Set(includeStack);
			nextIncludeStack.add(ownerCanonicalPath);
			const ownerRecord = this.workspaceFileRecords.get(ownerCanonicalPath);
			const ownerName = ownerRecord?.source || path.basename(ownerCanonicalPath);
			for (const edge of this.workspaceIncludeGraph.get(ownerCanonicalPath) || []) {
				if (edge.offset >= offsetLimit) continue;
				result.push({ path: edge.path, by: ownerName, resolvedPath: edge.targetPath });
				collectPriorBranch(edge.targetPath, Number.MAX_SAFE_INTEGER, nextIncludeStack);
			}
		};
		for (const parent of this.workspaceIncludeParents.get(canonicalPath) || []) {
			collectPriorBranch(parent.sourcePath, parent.offset);
			this.collectInheritedIncludeContext(parent.sourcePath, nextVisited, result);
		}
		return result;
	}

	/**
	 * Merges the current file's transitive includes with sources imported earlier by its parents.
	 * @param {{fsPath?:string,path?:string}|{toString():string}} uri Source document URI.
	 * @returns {Array<{path:string,offset:number}>} Every source visible through the include chain.
	 */
	getVisibleIncludePaths(uri) {
		const result = this.getIncludeClosure(uri);
		for (const entry of this.collectInheritedIncludeContextForUri(uri)) {
			result.push({ path: entry.path, offset: -1 });
			if (entry.resolvedPath) result.push({ path: entry.resolvedPath, offset: -1 });
		}
		return result;
	}

	/**
	 * Returns inherited include entries for a document URI.
	 * @param {{fsPath?:string,path?:string}|{toString():string}} uri Source document URI.
	 * @returns {Array<{path:string,by:string,resolvedPath?:string}>} Earlier includes from the parent chain.
	 */
	collectInheritedIncludeContextForUri(uri) {
		const filePath = uri && (uri.fsPath || uri.path);
		return filePath ? this.collectInheritedIncludeContext(path.resolve(filePath).toLowerCase()) : [];
	}

	/**
	 * Resolves the canonical document path used by the workspace include graph.
	 * @param {{fsPath?:string,path?:string}} uri Source document URI.
	 * @returns {string|null} Canonical path, or `null` when the URI has no file path.
	 */
	canonicalPathForUri(uri) {
		const filePath = uri && (uri.fsPath || uri.path);
		return filePath ? path.resolve(filePath).toLowerCase() : null;
	}

	/**
	 * Rebuilds indexes from workspace `.lgc` files; open unsaved files use in-memory contents.
	 * Only declarations in the root lexical scope are indexed as global variables.
	 * @returns {Promise<void>} Resolves after all readable workspace files have been indexed.
	 */
	async refresh() {
		if (this.refreshPromise) return this.refreshPromise;
		this.refreshPromise = (async () => {
			const limit = this.vscode.workspace.getConfiguration("lgc.analysis")
				.get("maxWorkspaceFiles", 500);
			const files = await this.vscode.workspace.findFiles(
				"**/*.lgc", "**/{node_modules,.git,dist,out}/**", limit
			);
			const nextFunctions = new Map();
			const nextFunctionEntries = new Map();
			const nextConstants = new Map();
			/** @type {Map<string, import("./models").LgcConstant[]>} */
			const nextConstantEntries = new Map();
			const nextVariableEntries = new Map();
			const nextFileRecords = new Map();
			const nextIncludeParents = new Map();
			const nextIncludeGraph = new Map();
			const workspaceFolders = this.vscode.workspace.workspaceFolders || [];
			const openDocuments = (this.vscode.workspace.textDocuments || [])
				.filter(document => !document.languageId || document.languageId === "lgc");
			const queue = [
				...files.map(uri => ({ uri, source: null })),
				...openDocuments.map(document => ({ uri: document.uri, source: null, document }))
			];
			const queuedPaths = new Set();
			for (const item of queue) {
				const filePath = item.uri && (item.uri.fsPath || item.uri.path);
				if (filePath) queuedPaths.add(path.resolve(filePath).toLowerCase());
			}
			const visitedPaths = new Set();

			while (queue.length) {
				const item = queue.shift();
				const uri = item.uri;
				const filePath = uri && (uri.fsPath || uri.path);
				const canonicalPath = filePath
					? (resolveCaseInsensitiveFilePath(filePath) || path.resolve(filePath)).toLowerCase()
					: uri.toString();
				if (visitedPaths.has(canonicalPath)) continue;
				visitedPaths.add(canonicalPath);
				try {
					const openDocument = item.document || openDocuments.find(
						document => document.uri.toString() === uri.toString()
					);
					const bytes = openDocument
						? null
						: await this.vscode.workspace.fs.readFile(uri);
					const text = openDocument ? openDocument.getText() : Buffer.from(bytes).toString("utf8");
					const source = String(item.source || this.vscode.workspace.asRelativePath(uri, false) || filePath || uri.toString())
						.replace(/\\/g, "/").replace(/^\.\//, "");
					const parsed = this.parseDocument(text, uri, () => source);
					nextFileRecords.set(canonicalPath, { parsed, uri, text, source });

					const includeEdges = [];
					if (filePath) {
						for (const include of parseIncludeDirectives(text)) {
							const includedPath = resolveIncludedFilePath(filePath, include.path, workspaceFolders);
							if (!includedPath) continue;
							const includedCanonicalPath = path.resolve(includedPath).toLowerCase();
							includeEdges.push({ targetPath: includedCanonicalPath, offset: include.offset, path: include.path });
							if (!nextIncludeParents.has(includedCanonicalPath)) nextIncludeParents.set(includedCanonicalPath, []);
							nextIncludeParents.get(includedCanonicalPath).push({ sourcePath: canonicalPath, offset: include.offset });
							if (queuedPaths.has(includedCanonicalPath) || visitedPaths.has(includedCanonicalPath)) continue;
							queuedPaths.add(includedCanonicalPath);
							const includeUri = this.vscode.Uri && typeof this.vscode.Uri.file === "function"
								? this.vscode.Uri.file(includedPath)
								: { fsPath: includedPath, toString: () => `file://${includedPath.replace(/\\/g, "/")}` };
							queue.push({ uri: includeUri, source: include.path });
						}
					}
					nextIncludeGraph.set(canonicalPath, includeEdges);

					for (const fn of parsed.functions) {
						if (!nextFunctionEntries.has(fn.name)) nextFunctionEntries.set(fn.name, []);
						nextFunctionEntries.get(fn.name).push(fn);
						if (!nextFunctions.has(fn.name) || fn.external) nextFunctions.set(fn.name, fn);
					}

					for (const [name, constant] of parsed.constants) {
						constant.uri = uri;
						constant.position = sourcePositionAt(text, constant.definitionOffset ?? constant.nameToken?.start ?? 0);
						if (!nextConstantEntries.has(name)) nextConstantEntries.set(name, []);
						nextConstantEntries.get(name).push(constant);
						nextConstants.set(name, constant);
					}

					for (const [name, declarations] of parsed.variables) {
						for (const declaration of declarations) {
							if (!declaration.scope || declaration.scope.depth !== 0 || declaration.isLocal) continue;
							if (!nextVariableEntries.has(name)) nextVariableEntries.set(name, []);
							nextVariableEntries.get(name).push({
								name,
								type: declaration.type,
								isArray: declaration.isArray,
								description: declaration.description || "",
								source,
								uri,
								position: sourcePositionAt(text, declaration.token.start),
								declaration
							});
						}
					}

				} catch (_error) {
					// A single unreadable or malformed source file must not prevent other files indexing.
				}
			}

			this.workspaceFunctions = nextFunctions;
			this.workspaceFunctionEntries = nextFunctionEntries;
			this.workspaceConstants = nextConstants;
			this.workspaceConstantEntries = nextConstantEntries;
			this.workspaceVariableEntries = nextVariableEntries;
			this.workspaceFileRecords = nextFileRecords;
			this.workspaceIncludeParents = nextIncludeParents;
			this.workspaceIncludeGraph = nextIncludeGraph;
			this.version++;
		})().finally(() => { this.refreshPromise = undefined; });
		return this.refreshPromise;
	}

	/**
	 * Schedules a debounced workspace refresh and invokes a callback after completion.
	 * @param {() => void} [onUpdated] Callback used to refresh diagnostics after indexing.
	 * @param {number} [delay=250] Debounce interval in milliseconds.
	 
 * @returns {void} Invalidates the relevant index snapshot and schedules a refresh.
 */
	scheduleRefresh(onUpdated = () => {}, delay = 250) {
		if (this.refreshTimer) clearTimeout(this.refreshTimer);
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = undefined;
			this.refresh().then(onUpdated).catch(() => undefined);
		}, delay);
	}

	/** Cancels a pending workspace refresh timer when the extension is deactivated. 
 * @returns {void} Invalidates the relevant index snapshot and schedules a refresh.
 */
	dispose() {
		if (this.refreshTimer) clearTimeout(this.refreshTimer);
		this.refreshTimer = undefined;
	}
}

module.exports = {
	WorkspaceIndex, createFunctionMap, createConstantMap, isSameStandardLibraryDeclaration,
	mergeExternalFunctionSignature, resolveCaseInsensitiveFilePath, resolveIncludedFilePath
};
