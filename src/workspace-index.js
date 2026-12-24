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
/** @type {typeof import("./mod-support")} */
const { parseModManifest } = require("./mod-support");
/** @type {typeof import("./parser")} */
const { resolveVariable } = require("./parser");

/**
 * A discovered script entry within a mod's `scripts/` directory.
 * @typedef {object} ModScriptEntry
 * @property {string} name File basename, including `.lgc`.
 * @property {string} path Absolute source path.
 * @property {string} canonicalPath Case-normalized absolute path used as an index key.
 * @property {string} source Workspace-relative source label.
 * @property {*} uri VS Code document URI.
 */
/**
 * Parsed metadata and effective load order for one mod.
 * @typedef {object} ModScriptRecord
 * @property {string} modDirectory Absolute mod directory.
 * @property {string} modDirectoryKey Canonical mod-directory key.
 * @property {string} scriptsDirectory Absolute scripts directory.
 * @property {string} manifestPath Absolute `mod.json` or `mod.ini` path.
 * @property {"json"|"ini"} manifestType Manifest format.
 * @property {boolean} legacyIni Whether the legacy INI format is active.
 * @property {boolean} manifestValid Whether JSON metadata parsed successfully.
 * @property {string} manifestText Original manifest text.
 * @property {boolean} scriptsDeclared Whether `mod.json` explicitly declares `scripts`.
 * @property {string[]} declaredScripts Original manifest script entries.
 * @property {string[]} depends Required dependency entries.
 * @property {string[]} optional Optional dependency entries.
 * @property {Array<{id:string,value:string,optional:boolean}>} dependencyEntries Parsed dependency entries.
 * @property {ModScriptEntry[]} availableScripts All discovered scripts in the directory.
 * @property {ModScriptEntry[]} scripts Effective scripts in load order.
 * @property {Array<{sourcePath:string,targetPath:string,offset:number,path:string}>} includeCycles Same-mod include back edges.
 */
/**
 * A parsed source file held by the workspace index.
 * @typedef {object} WorkspaceFileRecord
 * @property {import("./models").ParsedSource} parsed Parsed declarations and tokens.
 * @property {*} uri Source URI.
 * @property {string} text Original file contents.
 * @property {string} source Workspace-relative source label.
 */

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
 * Finds the nearest mod root for an LGC file. Both `mod.json` and legacy `mod.ini`
 * are supported when they sit beside a `scripts/` directory; JSON takes precedence.
 *
 * @param {string} filePath Absolute or relative path to an LGC file.
 * @returns {{modDirectory:string,scriptsDirectory:string,manifestPath:string,manifestType:"json"|"ini",legacyIni:boolean}|null} Mod paths, or null outside a mod.
 */
function findModRootForPath(filePath) {
	if (!filePath) return null;
	let current = path.dirname(path.resolve(filePath));
	while (current && current !== path.dirname(current)) {
		const jsonPath = path.join(current, "mod.json");
		const iniPath = path.join(current, "mod.ini");
		const scriptsDirectory = path.join(current, "scripts");
		try {
			if (fs.statSync(scriptsDirectory).isDirectory()) {
				if (fs.existsSync(jsonPath) && fs.statSync(jsonPath).isFile()) {
					return { modDirectory: current, scriptsDirectory, manifestPath: jsonPath, manifestType: "json", legacyIni: false };
				}
				if (fs.existsSync(iniPath) && fs.statSync(iniPath).isFile()) {
					return { modDirectory: current, scriptsDirectory, manifestPath: iniPath, manifestType: "ini", legacyIni: true };
				}
			}
		} catch (_error) {
			// Continue searching ancestors when this directory is not a mod root.
		}
		current = path.dirname(current);
	}
	return null;
}

/**
 * Creates a script record with a stable canonical path and VS Code URI.
 * @param {string} scriptPath Absolute path to a script.
 * @param {*} vscode VS Code API namespace.
 * @param {*} workspace Workspace API for relative source paths.
 * @returns {ModScriptEntry} Script metadata.
 */
function createModScriptEntry(scriptPath, vscode, workspace) {
	const resolvedPath = resolveCaseInsensitiveFilePath(scriptPath) || path.resolve(scriptPath);
	const uri = vscode.Uri && typeof vscode.Uri.file === "function"
		? vscode.Uri.file(resolvedPath)
		: { fsPath: resolvedPath, path: resolvedPath, toString: () => `file://${resolvedPath.replace(/\\/g, "/")}` };
	return {
		name: path.basename(resolvedPath),
		path: resolvedPath,
		canonicalPath: path.resolve(resolvedPath).toLowerCase(),
		source: String(workspace.asRelativePath(uri, false) || resolvedPath).replace(/\\/g, "/").replace(/^\.\//, ""),
		uri
	};
}

/**
 * Reads mod metadata and discovers every LGC file in its scripts folder. A missing `scripts`
 * property means all files are loaded; a present array is the explicit base order and may be
 * extended by same-mod include dependencies. Legacy mod.ini always uses alphabetical order.
 *
 * @param {{modDirectory:string,scriptsDirectory:string,manifestPath:string,manifestType?:"json"|"ini",legacyIni?:boolean}} context Mod root paths.
 * @param {*} vscode VS Code API namespace used to create file URIs.
 * @param {*} workspace Workspace API for relative source paths.
 * @returns {ModScriptRecord} Parsed mod record.
 */
function readModScriptRecord(context, vscode, workspace) {
	let manifestText = "";
	let manifestMetadata = { valid: true, manifest: {}, scriptsDeclared: false, scripts: [], depends: [], optional: [], dependencyEntries: [] };
	if (!context.legacyIni) {
		try {
			manifestText = fs.readFileSync(context.manifestPath, "utf8");
			manifestMetadata = parseModManifest(manifestText);
		} catch (_error) {
			manifestMetadata = { ...manifestMetadata, valid: false };
		}
	}
	/** @type {ModScriptEntry[]} */
	const availableScripts = [];
	try {
		const files = fs.readdirSync(context.scriptsDirectory, { withFileTypes: true })
			.filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === ".lgc")
			.map(entry => entry.name)
			.sort((left, right) => left.localeCompare(right, undefined, { sensitivity: "base" }));
		for (const name of files) availableScripts.push(createModScriptEntry(path.join(context.scriptsDirectory, name), vscode, workspace));
	} catch (_error) {
		// Keep the manifest record usable even if the script directory cannot be enumerated.
	}
	/** @type {Map<string,ModScriptEntry>} */
	const availableByName = new Map(availableScripts.map(script => [script.name.toLowerCase(), script]));
	/** @type {ModScriptEntry[]} */
	let scripts;
	if (context.legacyIni || !manifestMetadata.scriptsDeclared) {
		scripts = availableScripts.slice();
	} else {
		scripts = [];
		for (const name of manifestMetadata.scripts) {
			if (!name || path.basename(name) !== name || path.extname(name).toLowerCase() !== ".lgc") continue;
			const script = availableByName.get(name.toLowerCase());
			if (script && !scripts.some(item => item.canonicalPath === script.canonicalPath)) scripts.push(script);
		}
	}
	return {
		modDirectory: path.resolve(context.modDirectory),
		modDirectoryKey: path.resolve(context.modDirectory).toLowerCase(),
		scriptsDirectory: path.resolve(context.scriptsDirectory),
		manifestPath: path.resolve(context.manifestPath),
		manifestType: context.manifestType || (context.legacyIni ? "ini" : "json"),
		legacyIni: Boolean(context.legacyIni),
		manifestValid: manifestMetadata.valid,
		manifestText,
		scriptsDeclared: Boolean(manifestMetadata.scriptsDeclared),
		declaredScripts: manifestMetadata.scripts.slice(),
		depends: manifestMetadata.depends.slice(),
		optional: manifestMetadata.optional.slice(),
		dependencyEntries: manifestMetadata.dependencyEntries.slice(),
		availableScripts,
		scripts,
		includeCycles: []
	};
}

/**
 * Applies include-derived mod load order and determines which helper scripts are loaded.
 * Include dependencies are visited before their importer; unrelated files retain manifest or
 * alphabetical order. Legacy mod.ini explicitly retains alphabetical loading.
 *
 * @param {ModScriptRecord} record Mod record returned by readModScriptRecord.
 * @param {Map<string,Array<{targetPath:string,offset:number,path:string}>>} includeGraph Workspace include graph.
 * @returns {void} Replaces record.scripts with the effective load order and records include cycles.
 */
function finalizeModScriptOrder(record, includeGraph) {
	const availableByPath = new Map(record.availableScripts.map(script => [script.canonicalPath, script]));
	const isLocalScript = filePath => {
		const absolute = path.resolve(filePath);
		return isPathInsideDirectoryCaseInsensitive(absolute, record.scriptsDirectory) && path.extname(absolute).toLowerCase() === ".lgc";
	};
	const roots = record.legacyIni || !record.scriptsDeclared
		? record.availableScripts.slice()
		: record.scripts.slice();
	if (record.legacyIni) {
		record.scripts = record.availableScripts.slice().sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" }));
		record.includeCycles = [];
		return;
	}
	/** @type {Set<string>} */
	const loaded = new Set(roots.map(script => script.canonicalPath));
	/** @type {Array<string>} */
	const pending = [...loaded];
	while (pending.length) {
		const sourcePath = pending.pop();
		for (const edge of includeGraph.get(sourcePath) || []) {
			if (!isLocalScript(edge.targetPath)) continue;
			const targetPath = path.resolve(edge.targetPath).toLowerCase();
			if (!availableByPath.has(targetPath) || loaded.has(targetPath)) continue;
			loaded.add(targetPath);
			pending.push(targetPath);
		}
	}
	const order = [];
	const state = new Map();
	const cycles = [];
	/**
	 * Visits a script and places included scripts before it, while collecting back edges.
	 * @param {string} sourcePath Canonical script path.
	 * @returns {void} Appends the script after its dependencies.
	 */
	const visit = sourcePath => {
		const currentState = state.get(sourcePath) || 0;
		if (currentState === 2 || currentState === 1) return;
		state.set(sourcePath, 1);
		for (const edge of includeGraph.get(sourcePath) || []) {
			if (!isLocalScript(edge.targetPath)) continue;
			const targetPath = path.resolve(edge.targetPath).toLowerCase();
			if (!loaded.has(targetPath)) continue;
			if (state.get(targetPath) === 1) {
				cycles.push({ sourcePath, targetPath, offset: edge.offset, path: edge.path });
				continue;
			}
			visit(targetPath);
		}
		state.set(sourcePath, 2);
		const script = availableByPath.get(sourcePath);
		if (script) order.push(script);
	};
	for (const script of roots) visit(script.canonicalPath);
	for (const script of record.availableScripts) {
		if (loaded.has(script.canonicalPath)) visit(script.canonicalPath);
	}
	record.scripts = order;
	record.includeCycles = cycles;
}

/**
 * Finds an existing sibling mod directory without relying on path casing.
 * @param {string} parentDirectory Parent directory containing installed mods.
 * @param {string} modId Mod id/directory name.
 * @returns {string|null} Existing mod directory, or null when the dependency is absent.
 */
function resolveSiblingModDirectory(parentDirectory, modId) {
	try {
		const match = fs.readdirSync(parentDirectory, { withFileTypes: true })
			.find(entry => entry.isDirectory() && entry.name.toLowerCase() === String(modId).toLowerCase());
		return match ? path.join(parentDirectory, match.name) : null;
	} catch (_error) {
		return null;
	}
}

/**
 * Checks whether a path is equal to a directory or is located below it.
 * @param {string} filePath Candidate file path.
 * @param {string} directory Directory path.
 * @returns {boolean} Whether the candidate belongs to the directory tree.
 */
function isPathInsideDirectory(filePath, directory) {
	const relative = path.relative(path.resolve(directory), path.resolve(filePath));
	return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

/**
 * Case-insensitive variant used with canonical paths stored in the workspace include graph.
 * @param {string} filePath Candidate file path.
 * @param {string} directory Directory path.
 * @returns {boolean} Whether the candidate belongs to the directory tree, ignoring path casing.
 */
function isPathInsideDirectoryCaseInsensitive(filePath, directory) {
	return isPathInsideDirectory(String(filePath || "").toLowerCase(), String(directory || "").toLowerCase());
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
 * @param {Array<{path:string,offset:number}>} [visibilityIncludes=[]] Ordered sources visible to the current document.
 * @param {Set<number>} [excludedIncludeOffsets] Direct include offsets that must not affect symbol visibility.
 * @returns {Map<string, import("./models").LgcConstant>} Merged constant map.
 */
function createConstantMap(parsed, constantCatalog = [], workspaceConstants = new Map(), visibilityIncludes = [], excludedIncludeOffsets = new Set()) {
	const result = new Map();
	const catalogueByName = new Map();
	for (const item of constantCatalog) {
		const constant = item instanceof LgcConstant ? item : new LgcConstant(item);
		result.set(constant.name, constant);
		catalogueByName.set(constant.name, constant);
	}
	const includes = parseIncludeDirectives(parsed.text || "")
		.filter(include => !excludedIncludeOffsets.has(include.offset))
		.concat(visibilityIncludes || []);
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
		/** @type {Map<string, WorkspaceFileRecord>} */
		this.workspaceFileRecords = new Map();
		/** @type {Map<string, Array<{sourcePath:string,offset:number}>>} */
		this.workspaceIncludeParents = new Map();
		/** @type {Map<string, Array<{targetPath:string,offset:number,path:string}>>} */
		this.workspaceIncludeGraph = new Map();
		/** @type {Map<string, ModScriptRecord>} */
		this.modScriptRecords = new Map();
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
		const visibleEntries = new Map();
		const visibleFunctions = new Map();
		for (const [name, values] of this.workspaceFunctionEntries) {
			const items = Array.isArray(values) ? values : [values];
			const visible = items.filter(item => item && (isAlwaysAvailableSource(item.source) ||
				isFunctionSourceIncluded(item.source, includes, Number.MAX_SAFE_INTEGER)));
			if (!visible.length) continue;
			visibleEntries.set(name, visible);
			let selected = visible[0];
			for (const item of visible) if (!selected || item.external) selected = item;
			visibleFunctions.set(name, selected);
		}
		return createFunctionMap(parsed, this.functionCatalog, visibleFunctions, visibleEntries, includes);
	}

	/** Merges engine, workspace and current-document constants for language providers. 
 * @param {import("./models").ParsedSource} parsed Current document declarations to merge with the workspace snapshot.
 * @returns {Map<string, import("./models").LgcConstant>} Current constant lookup including workspace defines.
 */
	makeConstantMap(parsed, uri) {
		const includes = this.getVisibleIncludePaths(uri);
		const excludedIncludeOffsets = new Set(this.getModScriptIncludes(uri).map(include => include.offset));
		return createConstantMap(parsed, this.constantCatalog, this.workspaceConstantEntries, includes, excludedIncludeOffsets);
	}

	/**
	 * Returns the mod compilation context for a file. A script inside `scripts/` sees only
	 * earlier manifest entries; a map or other LGC file outside that folder sees every entry.
	 * @param {{fsPath?:string,path?:string}|{toString():string}|string} uriOrPath Document URI or path.
	 * @returns {{modDirectory:string,modDirectoryKey:string,scriptsDirectory:string,manifestPath:string,isModScript:boolean,scriptIndex:number,isLoaded:boolean,legacyIni:boolean,manifestType:"json"|"ini",scriptsDeclared:boolean,scripts:ModScriptEntry[],visibleScripts:ModScriptEntry[]}|null} Ordered context, or null outside a mod.
	 */
	getModScriptInfo(uriOrPath) {
		const filePath = typeof uriOrPath === "string" ? uriOrPath : uriOrPath && (uriOrPath.fsPath || uriOrPath.path);
		if (!filePath) return null;
		const absolutePath = path.resolve(filePath);
		/** @type {ModScriptRecord[]} */
		const records = [...this.modScriptRecords.values()]
			.filter(record => isPathInsideDirectoryCaseInsensitive(absolutePath, record.modDirectory))
			.sort((left, right) => right.modDirectory.length - left.modDirectory.length);
		/** @type {ModScriptRecord|undefined} */
		const record = records[0];
		if (!record) return null;
		const insideScripts = isPathInsideDirectoryCaseInsensitive(absolutePath, record.scriptsDirectory);
		const scriptIndex = record.scripts.findIndex(item => item.canonicalPath === absolutePath.toLowerCase());
		const isModScript = insideScripts && path.extname(absolutePath).toLowerCase() === ".lgc";
		const visibleScripts = insideScripts
			? (scriptIndex >= 0 ? record.scripts.slice(0, scriptIndex) : [])
			: record.scripts.slice();
		return {
			modDirectory: record.modDirectory,
			modDirectoryKey: record.modDirectoryKey,
			scriptsDirectory: record.scriptsDirectory,
			manifestPath: record.manifestPath,
			isModScript,
			scriptIndex,
			isLoaded: scriptIndex >= 0,
			legacyIni: record.legacyIni,
			manifestType: record.manifestType,
			scriptsDeclared: record.scriptsDeclared,
			scripts: record.scripts,
			visibleScripts
		};
	}

	/**
	 * Returns visible mod script function names used by semantic highlighting.
	 * The current mod script is included for its own declarations; later scripts are excluded.
	 * @param {{fsPath?:string,path?:string}|{toString():string}|string} uriOrPath Current document.
	 * @returns {Set<string>} Visible special mod callback names.
	 */
	getVisibleModFunctionNames(uriOrPath) {
		const info = this.getModScriptInfo(uriOrPath);
		const names = new Set();
		if (!info) return names;
		const scripts = info.isModScript && info.scriptIndex >= 0
			? info.scripts.slice(0, info.scriptIndex + 1)
			: info.visibleScripts;
		for (const script of scripts) {
			const record = this.workspaceFileRecords.get(script.canonicalPath);
			for (const fn of record?.parsed?.functions || []) {
				if ((fn.name === "MapInit" || fn.name === "MapLoop") && fn.bodyOpenOffset !== null && fn.bodyOpenOffset !== undefined) {
					names.add(fn.name);
				}
			}
		}
		return names;
	}

	/**
	 * Returns include directives in a mod script that violate mod include rules.
	 * Same-mod scripts under the current `scripts/` directory are valid and participate
	 * in the effective load order. All outside includes, including engine scripts, are errors.
	 * @param {{fsPath?:string,path?:string}|{toString():string}} uri Source document URI.
	 * @returns {Array<{path:string,offset:number,pathOffset:number,pathEnd:number,targetPath:string}>} Invalid include directives.
	 */
	getModScriptIncludes(uri) {
		/** @type {string|undefined} */
		const filePath = uri && (uri.fsPath || uri.path);
		if (!filePath) return [];
		/** @type {ReturnType<WorkspaceIndex["getModScriptInfo"]>} */
		const sourceInfo = this.getModScriptInfo(uri);
		if (!sourceInfo || !sourceInfo.isModScript) return [];
		/** @type {string} */
		const canonicalPath = path.resolve(filePath).toLowerCase();
		/** @type {WorkspaceFileRecord|undefined} */
		const record = this.workspaceFileRecords.get(canonicalPath);
		/** @type {string} */
		const sourceText = record?.text || "";
		/** @type {Array<{path:string,offset:number,pathOffset:number,pathEnd:number}>} */
		const directIncludes = parseIncludeDirectives(sourceText);
		/** @type {Array<{uri?:{fsPath?:string,path?:string}}>} */
		const workspaceFolders = this.vscode.workspace.workspaceFolders || [];
		return directIncludes.flatMap(include => {
			/** @type {string|null} */
			const targetPath = resolveIncludedFilePath(filePath, include.path, workspaceFolders);
			/** @type {boolean} */
			const isLocalScript = Boolean(targetPath &&
				isPathInsideDirectoryCaseInsensitive(targetPath, sourceInfo.scriptsDirectory) &&
				path.extname(targetPath).toLowerCase() === ".lgc");
			if (isLocalScript) return [];
			return [{
				path: include.path,
				offset: include.offset,
				pathOffset: include.pathOffset,
				pathEnd: include.pathEnd,
				targetPath: targetPath || path.resolve(path.dirname(filePath), include.path.replace(/[\\/]+/g, path.sep))
			}];
		});
	}

	/**
	 * Returns include directives in the current mod script whose recursive include closure cycles back to it.
	 * @param {{fsPath?:string,path?:string}|{toString():string}} uri Source document URI.
	 * @returns {Array<{path:string,offset:number,pathOffset:number,pathEnd:number,cycle:Array<string>}>} Cycle-producing root includes.
	 */
	getModIncludeCycles(uri) {
		const filePath = uri && (uri.fsPath || uri.path);
		if (!filePath) return [];
		const info = this.getModScriptInfo(uri);
		if (!info || !info.isModScript) return [];
		const sourcePath = path.resolve(filePath).toLowerCase();
		const directEdges = this.workspaceIncludeGraph.get(sourcePath) || [];
		const result = [];
		for (const direct of directEdges) {
			if (!isPathInsideDirectoryCaseInsensitive(direct.targetPath, info.scriptsDirectory)) continue;
			const targetPath = path.resolve(direct.targetPath).toLowerCase();
			const visited = new Set();
			const findPath = (currentPath, chain) => {
				if (currentPath === sourcePath) return chain;
				if (visited.has(currentPath)) return null;
				visited.add(currentPath);
				for (const edge of this.workspaceIncludeGraph.get(currentPath) || []) {
					const nextPath = path.resolve(edge.targetPath).toLowerCase();
					if (!isPathInsideDirectoryCaseInsensitive(nextPath, info.scriptsDirectory)) continue;
					const found = findPath(nextPath, [...chain, nextPath]);
					if (found) return found;
				}
				return null;
			};
			const cycle = findPath(targetPath, [sourcePath, targetPath]);
			if (cycle) result.push({
				path: direct.path,
				offset: direct.offset,
				pathOffset: direct.pathOffset,
				pathEnd: direct.pathEnd,
				cycle: cycle.map(item => this.workspaceFileRecords.get(item)?.source || path.basename(item))
			});
		}
		return result;
	}

	/**
	 * Resolves the current mod's declared required and optional dependencies to sibling mod records.
	 * Function and global-variable maps contain declarations from scripts actually loaded by that mod.
	 * @param {{fsPath?:string,path?:string}|{toString():string}|string} uriOrPath Document URI or path.
	 * @returns {{modId:string,dependencies:Array<{id:string,optional:boolean,exists:boolean,functions:Map<string,import("./models").LgcFunction>,variables:Map<string,import("./models").VariableDeclaration>,modDirectory:string|null}>,missingRequired:string[]}|null} Dependency context.
	 */
	getModDependencyInfo(uriOrPath) {
		const info = this.getModScriptInfo(uriOrPath);
		if (!info) return null;
		/** @type {ModScriptRecord|undefined} */
		const currentRecord = this.modScriptRecords.get(info.modDirectoryKey);
		if (!currentRecord) return null;
		/** @type {Array<{id:string,optional:boolean,exists:boolean,functions:Map<string,import("./models").LgcFunction>,variables:Map<string,import("./models").VariableDeclaration>,modDirectory:string|null}>} */
		const dependencies = [];
		/** @type {string[]} */
		const missingRequired = [];
		for (const dependency of currentRecord.dependencyEntries || []) {
			/** @type {string|null} */
			const siblingDirectory = resolveSiblingModDirectory(path.dirname(currentRecord.modDirectory), dependency.id);
			/** @type {string} */
			const dependencyKey = siblingDirectory ? path.resolve(siblingDirectory).toLowerCase() : "";
			/** @type {ModScriptRecord|null} */
			const dependencyRecord = dependencyKey ? this.modScriptRecords.get(dependencyKey) || null : null;
			/** @type {Map<string,import("./models").LgcFunction>} */
			const functions = new Map();
			/** @type {Map<string,import("./models").VariableDeclaration>} */
			const variables = new Map();
			if (dependencyRecord) {
				for (const script of dependencyRecord.scripts) {
					/** @type {WorkspaceFileRecord|undefined} */
					const record = this.workspaceFileRecords.get(script.canonicalPath);
					for (const fn of record?.parsed?.functions || []) {
						if (fn.bodyOpenOffset === null || fn.bodyOpenOffset === undefined) continue;
						functions.set(fn.name, fn);
					}
					for (const [name, declarations] of record?.parsed?.variables || []) {
						/** @type {import("./models").VariableDeclaration|undefined} */
						const globalDeclaration = declarations.find(declaration =>
							declaration.scope && declaration.scope.depth === 0 && !declaration.isLocal);
						if (globalDeclaration && !variables.has(name)) variables.set(name, globalDeclaration);
					}
				}
			}
			/** @type {boolean} */
			const exists = Boolean(dependencyRecord);
			if (!exists && !dependency.optional) missingRequired.push(dependency.id);
			dependencies.push({ id: dependency.id, optional: dependency.optional, exists, functions, variables, modDirectory: dependencyRecord?.modDirectory || null });
		}
		return { modId: path.basename(currentRecord.modDirectory), dependencies, missingRequired };
	}

	/**
	 * Returns global mod variables referenced by any loaded script in the current mod.
	 * Local declarations are ignored as cross-file uses; the result supports unused-global decorations.
	 * @param {{fsPath?:string,path?:string}|{toString():string}} uri Current script URI.
	 * @returns {Set<string>} Names of global variables referenced in any loaded script of this mod.
	 */
	getUsedModGlobalNames(uri) {
		const info = this.getModScriptInfo(uri);
		/** @type {Set<string>} */
		const result = new Set();
		if (!info) return result;
		const rootRecord = this.modScriptRecords.get(info.modDirectoryKey);
		if (!rootRecord) return result;
		const participatingScripts = rootRecord.scripts.slice();
		const currentPath = typeof uri === "string" ? uri : uri && (uri.fsPath || uri.path);
		if (currentPath) {
			const canonicalCurrentPath = path.resolve(currentPath).toLowerCase();
			if (!participatingScripts.some(script => script.canonicalPath === canonicalCurrentPath)) {
				const currentScript = rootRecord.availableScripts.find(script => script.canonicalPath === canonicalCurrentPath);
				if (currentScript) participatingScripts.push(currentScript);
			}
		}
		/** @type {Set<string>} */
		const globalNames = new Set();
		/** @type {Map<string,Set<number>>} */
		const declarationOffsets = new Map();
		for (const script of participatingScripts) {
			const record = this.workspaceFileRecords.get(script.canonicalPath);
			if (!record) continue;
			for (const declarations of record.parsed.variables.values()) {
				for (const declaration of declarations) {
					if (!declaration.scope || declaration.scope.depth !== 0 || !declaration.token) continue;
					globalNames.add(declaration.name);
					if (!declarationOffsets.has(script.canonicalPath)) declarationOffsets.set(script.canonicalPath, new Set());
					declarationOffsets.get(script.canonicalPath).add(declaration.token.start);
				}
			}
		}
		for (const script of participatingScripts) {
			const record = this.workspaceFileRecords.get(script.canonicalPath);
			if (!record) continue;
			const excluded = declarationOffsets.get(script.canonicalPath) || new Set();
			const tokens = record.parsed.tokens || [];
			for (let index = 0; index < tokens.length; index++) {
				const token = tokens[index];
				if (token.type !== "identifier" || !globalNames.has(token.value) || excluded.has(token.start) ||
					[".", "->"].includes(tokens[index - 1]?.value) || tokens[index + 1]?.value === "(") continue;
				const lineStart = record.text.lastIndexOf("\n", token.start - 1) + 1;
				if (/^\s*#/.test(record.text.slice(lineStart, token.start))) continue;
				const resolved = resolveVariable(record.parsed.variables, token.value, token.start);
				if (resolved && resolved.scope && resolved.scope.depth > 0) continue;
				result.add(token.value);
			}
		}
		return result;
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
	 * @param {Array<{path:string,by:string,resolvedPath:string,isModScript:boolean}>} [result] Accumulated nested include entries.
	 * @returns {Array<{path:string,by:string,resolvedPath:string,isModScript:boolean}>} Nested include directives in depth-first order.
	 */
	collectNestedIncludeContext(sourcePath, visited = new Set(), result = []) {
		const canonicalPath = path.resolve(sourcePath).toLowerCase();
		if (visited.has(canonicalPath)) return result;
		const nextVisited = new Set(visited);
		nextVisited.add(canonicalPath);
		const ownerRecord = this.workspaceFileRecords.get(canonicalPath);
		const ownerName = ownerRecord?.source || path.basename(canonicalPath);
		for (const edge of this.workspaceIncludeGraph.get(canonicalPath) || []) {
			const isModScript = Boolean(this.getModScriptInfo(edge.targetPath)?.isModScript);
			result.push({ path: edge.path, by: ownerName, resolvedPath: edge.targetPath, isModScript });
			if (!isModScript) this.collectNestedIncludeContext(edge.targetPath, nextVisited, result);
		}
		return result;
	}

	/**
	 * Returns the recursive include descendants associated with each direct include directive.
	 * The groups preserve source order and do not include the direct target itself.
	 * @param {{fsPath?:string,path?:string}|{toString():string}} uri Source document URI.
	 * @returns {Array<{includeOffset:number,includes:Array<{path:string,by:string,resolvedPath:string,isModScript:boolean}>}>} Nested include groups.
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
				const isModScript = Boolean(this.getModScriptInfo(edge.targetPath)?.isModScript);
				result.push({ path: edge.path, by: ownerName, resolvedPath: edge.targetPath, isModScript });
				if (!isModScript) collectPriorBranch(edge.targetPath, Number.MAX_SAFE_INTEGER, nextIncludeStack);
			}
		};
		for (const parent of this.workspaceIncludeParents.get(canonicalPath) || []) {
			collectPriorBranch(parent.sourcePath, parent.offset);
			this.collectInheritedIncludeContext(parent.sourcePath, nextVisited, result);
		}
		return result;
	}

	/**
	 * Collects regular include dependencies while excluding mod scripts. Mod scripts are loaded
	 * through the ordered manifest, so an explicit include must not bypass manifest visibility.
	 * @param {string} sourcePath Canonical, lower-case source path.
	 * @param {Set<string>} [visited] Canonical paths already traversed.
	 * @param {Array<{path:string,offset:number}>} [result] Accumulated visible include paths.
	 * @returns {Array<{path:string,offset:number}>} Non-mod include closure.
	 */
	collectVisibleIncludeClosure(sourcePath, visited = new Set(), result = []) {
		const canonicalPath = path.resolve(sourcePath).toLowerCase();
		if (visited.has(canonicalPath)) return result;
		const nextVisited = new Set(visited);
		nextVisited.add(canonicalPath);
		for (const edge of this.workspaceIncludeGraph.get(canonicalPath) || []) {
			if (this.getModScriptInfo(edge.targetPath)?.isModScript) continue;
			result.push({ path: edge.path, offset: -1 });
			result.push({ path: edge.targetPath, offset: -1 });
			const record = this.workspaceFileRecords.get(edge.targetPath);
			if (record && record.source) result.push({ path: record.source, offset: -1 });
			this.collectVisibleIncludeClosure(edge.targetPath, nextVisited, result);
		}
		return result;
	}

	/**
	 * Merges the current file's transitive includes with sources imported earlier by its parents.
	 * @param {{fsPath?:string,path?:string}|{toString():string}} uri Source document URI.
	 * @returns {Array<{path:string,offset:number}>} Every source visible through the include chain.
	 */
	getVisibleIncludePaths(uri) {
		const filePath = uri && (uri.fsPath || uri.path);
		const result = filePath
			? this.collectVisibleIncludeClosure(path.resolve(filePath).toLowerCase())
			: [];
		for (const entry of this.collectInheritedIncludeContextForUri(uri)) {
			if (entry.isModScript) continue;
			result.push({ path: entry.path, offset: -1 });
			if (entry.resolvedPath) result.push({ path: entry.resolvedPath, offset: -1 });
		}
		const modInfo = this.getModScriptInfo(uri);
		for (const script of modInfo?.visibleScripts || []) {
			result.push({ path: script.source, offset: -1 });
			result.push({ path: script.path, offset: -1 });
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
			const candidateUris = [
				...files,
				...openDocuments.map(document => document.uri)
			];
			/** @type {Map<string, ModScriptRecord>} */
			const nextModScriptRecords = new Map();
			for (const candidateUri of candidateUris) {
				const candidatePath = candidateUri && (candidateUri.fsPath || candidateUri.path);
				if (!candidatePath) continue;
				const modRoot = findModRootForPath(candidatePath);
				if (!modRoot) continue;
				const key = path.resolve(modRoot.modDirectory).toLowerCase();
				if (!nextModScriptRecords.has(key)) {
					nextModScriptRecords.set(key, readModScriptRecord(modRoot, this.vscode, this.vscode.workspace));
				}
			}
			// Resolve declared and optional sibling dependencies before queueing their scripts.
			/** @type {ModScriptRecord[]} */
			const pendingModRecords = [...nextModScriptRecords.values()];
			/** @type {Set<string>} */
			const inspectedModDirectories = new Set(nextModScriptRecords.keys());
			while (pendingModRecords.length) {
				/** @type {ModScriptRecord|undefined} */
				const currentRecord = pendingModRecords.shift();
				if (!currentRecord) continue;
				for (const dependency of currentRecord.dependencyEntries || []) {
					const siblingDirectory = resolveSiblingModDirectory(path.dirname(currentRecord.modDirectory), dependency.id);
					if (!siblingDirectory) continue;
					const dependencyRoot = findModRootForPath(path.join(siblingDirectory, "scripts", "__mod_probe__.lgc"));
					if (!dependencyRoot) continue;
					const dependencyKey = path.resolve(dependencyRoot.modDirectory).toLowerCase();
					if (inspectedModDirectories.has(dependencyKey)) continue;
					inspectedModDirectories.add(dependencyKey);
					const dependencyRecord = readModScriptRecord(dependencyRoot, this.vscode, this.vscode.workspace);
					nextModScriptRecords.set(dependencyKey, dependencyRecord);
					pendingModRecords.push(dependencyRecord);
				}
			}
			const listedModScriptPaths = new Set();
			for (const modRecord of nextModScriptRecords.values()) {
				for (const script of modRecord.availableScripts) listedModScriptPaths.add(script.canonicalPath);
			}
			const openDocumentsByPath = new Map();
			for (const document of openDocuments) {
				const filePath = document.uri && (document.uri.fsPath || document.uri.path);
				if (filePath) openDocumentsByPath.set(path.resolve(filePath).toLowerCase(), document);
			}
			const initialQueue = [
				...files.map(uri => ({ uri, source: null })),
				...openDocuments.map(document => ({ uri: document.uri, source: null, document }))
			];
			// Remove manifest-listed scripts from the workspace enumeration. They are queued below
			// in each manifest's declared order so define overrides and indexed declaration order
			// match the order in which the game loads the mod scripts.
			const queue = initialQueue.filter(item => {
				const filePath = item.uri && (item.uri.fsPath || item.uri.path);
				return !filePath || !listedModScriptPaths.has(path.resolve(filePath).toLowerCase());
			});
			const queuedPaths = new Set();
			for (const item of queue) {
				const filePath = item.uri && (item.uri.fsPath || item.uri.path);
				if (filePath) queuedPaths.add(path.resolve(filePath).toLowerCase());
			}
			for (const modRecord of nextModScriptRecords.values()) {
				for (const script of modRecord.availableScripts) {
					const resolvedPath = resolveCaseInsensitiveFilePath(script.path);
					if (!resolvedPath) continue;
					script.path = resolvedPath;
					script.canonicalPath = path.resolve(resolvedPath).toLowerCase();
					script.uri = this.vscode.Uri && typeof this.vscode.Uri.file === "function"
						? this.vscode.Uri.file(resolvedPath)
						: { fsPath: resolvedPath, path: resolvedPath, toString: () => `file://${resolvedPath.replace(/\\/g, "/")}` };
					script.source = String(this.vscode.workspace.asRelativePath(script.uri, false) || resolvedPath)
						.replace(/\\/g, "/").replace(/^\.\//, "");
					if (queuedPaths.has(script.canonicalPath)) continue;
					queuedPaths.add(script.canonicalPath);
					queue.push({
						uri: script.uri,
						source: script.source,
						document: openDocumentsByPath.get(script.canonicalPath)
					});
				}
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
							includeEdges.push({
								targetPath: includedCanonicalPath,
								offset: include.offset,
								pathOffset: include.pathOffset,
								pathEnd: include.pathEnd,
								path: include.path
							});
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
							const modRoot = filePath ? findModRootForPath(filePath) : null;
							const isModScript = Boolean(modRoot && isPathInsideDirectory(filePath, modRoot.scriptsDirectory) &&
								path.extname(filePath).toLowerCase() === ".lgc");
							nextVariableEntries.get(name).push({
								name,
								type: declaration.type,
								isArray: declaration.isArray,
								description: declaration.description || "",
								source,
								uri,
								modDirectory: isModScript ? path.resolve(modRoot.modDirectory).toLowerCase() : null,
								isModScript,
								position: sourcePositionAt(text, declaration.token.start),
								declaration
							});
						}
					}

				} catch (_error) {
					// A single unreadable or malformed source file must not prevent other files indexing.
				}
			}

			for (const modRecord of nextModScriptRecords.values()) finalizeModScriptOrder(modRecord, nextIncludeGraph);
			this.workspaceFunctions = nextFunctions;
			this.workspaceFunctionEntries = nextFunctionEntries;
			this.workspaceConstants = nextConstants;
			this.workspaceConstantEntries = nextConstantEntries;
			this.workspaceVariableEntries = nextVariableEntries;
			this.workspaceFileRecords = nextFileRecords;
			this.workspaceIncludeParents = nextIncludeParents;
			this.workspaceIncludeGraph = nextIncludeGraph;
			this.modScriptRecords = nextModScriptRecords;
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
