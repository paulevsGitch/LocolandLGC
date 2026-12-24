"use strict";

/** @type {typeof import("fs")} */
const fs = require("fs");
/** @type {typeof import("path")} */
const path = require("path");
/** @type {typeof import("../src/parser")} */
const { parseSyntax } = require("../src/parser");
/** @type {typeof import("../src/analyzer")} */
const { analyzeDocument } = require("../src/analyzer");
/** @type {typeof import("../src/workspace-index")} */
const { WorkspaceIndex } = require("../src/workspace-index");
/** @type {import("../src/models").FunctionCatalogueEntry[]} */
const FUNCTION_CATALOG = require("../data/functions.json");
/** @type {import("../src/models").ConstantCatalogueEntry[]} */
const CONSTANT_CATALOG = require("../data/constants.json");

class Position {
	/**
	 * @param {number} line Zero-based line index.
	 * @param {number} character Zero-based character index.
	 */
	constructor(line, character) { this.line = line; this.character = character; }
}
class Range {
	/**
	 * @param {Position} start Range start.
	 * @param {Position} end Range end.
	 */
	constructor(start, end) { this.start = start; this.end = end; }
}
class Diagnostic {
	/**
	 * @param {Range} range Diagnostic source range.
	 * @param {string} message Diagnostic message.
	 * @param {number} severity VS Code-compatible severity value.
	 */
	constructor(range, message, severity) { this.range = range; this.message = message; this.severity = severity; }
}

/** @type {object} */
const vscode = {
	Position,
	Range,
	Diagnostic,
	DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
	workspace: { getConfiguration() { return { get(_key, fallback) { return fallback; } }; } }
};

/**
 * Creates a minimal file URI compatible with the workspace index.
 * @param {string} filePath Absolute filesystem path.
 * @returns {{fsPath:string,path:string,toString:()=>string}} File URI-like object.
 */
function makeUri(filePath) {
	return {
		fsPath: filePath,
		path: filePath,
		toString() { return `file://${filePath.replace(/\\/g, "/")}`; }
	};
}

/**
 * Creates a text document facade with VS Code-compatible position conversion.
 * @param {string} text Full script contents.
 * @param {string} filePath Absolute script path.
 * @returns {object} Text document facade accepted by the analyzer.
 */
function makeDocument(text, filePath) {
	/** @type {string[]} */
	const lines = text.split(/\r?\n/);
	return {
		uri: makeUri(filePath),
		languageId: "lgc",
		getText() { return text; },
		lineAt(line) { return { text: lines[line] || "" }; },
		positionAt(offset) {
			/** @type {string} */
			const before = text.slice(0, offset);
			return new Position((before.match(/\n/g) || []).length, offset - before.lastIndexOf("\n") - 1);
		}
	};
}

/**
 * Recursively lists source files under the requested test root.
 * @param {string} rootDirectory Mod test root.
 * @returns {string[]} Absolute `.lgc` source paths.
 */
function listScriptFiles(rootDirectory) {
	/** @type {string[]} */
	/** @type {string[]} */
	const files = [];
	/** @param {string} directory Directory being traversed. @returns {void} */
	const visit = directory => {
		let entries;
		try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
		catch (_error) { return; }
		for (const entry of entries) {
			/** @type {string} */
			const fullPath = path.join(directory, entry.name);
			if (entry.isDirectory()) visit(fullPath);
			else if (entry.isFile() && path.extname(entry.name).toLowerCase() === ".lgc") files.push(fullPath);
		}
	};
	visit(rootDirectory);
	return files;
}

/**
 * Finds mod roots at any depth below the supplied fixture directory.
 * @param {string} rootDirectory Mod test root.
 * @returns {Array<{directory:string,manifestPath:string,scriptsDirectory:string,legacyIni:boolean}>} Mod roots in stable path order.
 */
function findModRoots(rootDirectory) {
	/** @type {Array<{directory:string,manifestPath:string,scriptsDirectory:string,legacyIni:boolean}>} */
	/** @type {Array<{directory:string,manifestPath:string,scriptsDirectory:string,legacyIni:boolean}>} */
	const roots = [];
	/** @param {string} directory Directory being traversed. @returns {void} */
	const visit = directory => {
		let entries;
		try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
		catch (_error) { return; }
		/** @type {string} */
		const scriptsDirectory = path.join(directory, "scripts");
		/** @type {string} */
		const jsonPath = path.join(directory, "mod.json");
		/** @type {string} */
		const iniPath = path.join(directory, "mod.ini");
		if (fs.existsSync(scriptsDirectory) && fs.statSync(scriptsDirectory).isDirectory() &&
			(fs.existsSync(jsonPath) || fs.existsSync(iniPath))) {
				/** @type {boolean} */
				const legacyIni = !fs.existsSync(jsonPath) && fs.existsSync(iniPath);
				roots.push({
					directory,
					manifestPath: legacyIni ? iniPath : jsonPath,
					scriptsDirectory,
					legacyIni
				});
				return;
		}
		for (const entry of entries) {
			if (!entry.isDirectory() || entry.name === "scripts" || entry.name.startsWith(".")) continue;
			visit(path.join(directory, entry.name));
		}
	};
	visit(path.resolve(rootDirectory));
	return roots.sort((left, right) => left.directory.localeCompare(right.directory));
}

/**
 * Builds one index containing the mod fixtures and sibling dependencies.
 * @param {string} rootDirectory Parent directory containing mod fixture folders.
 * @returns {Promise<WorkspaceIndex>} Ready-to-query workspace index.
 */
async function createWorkspaceIndex(rootDirectory) {
	/** @type {Array<ReturnType<typeof makeUri>>} */
	const files = listScriptFiles(rootDirectory).map(makeUri);
	/** @type {object} */
	const mockVscode = {
		Uri: { file: makeUri },
		workspace: {
			textDocuments: [],
			workspaceFolders: [{ uri: makeUri(rootDirectory) }],
			getConfiguration() { return { get(_key, fallback) { return fallback; } }; },
			async findFiles() { return files; },
			asRelativePath(uri) { return path.relative(rootDirectory, uri.fsPath).replace(/\\/g, "/"); },
			fs: { async readFile(uri) { return fs.promises.readFile(uri.fsPath); } }
		}
	};
	/** @type {(text:string,uri:ReturnType<typeof makeUri>,getRelativePath:(uri:ReturnType<typeof makeUri>)=>string)=>import("../src/models").ParsedSource} */
	const parseDocument = (text, uri, getRelativePath) => parseSyntax(text, uri, getRelativePath);
	/** @type {InstanceType<typeof WorkspaceIndex>} */
	const index = new WorkspaceIndex(mockVscode, FUNCTION_CATALOG, CONSTANT_CATALOG, parseDocument);
	await index.refresh();
	return index;
}

/**
 * Formats and prints analyzer results for a single mod script.
 * @param {WorkspaceIndex} index Current test workspace index.
 * @param {string} scriptPath Absolute LGC script path.
 * @returns {{diagnosticCount:number,errorCount:number}} Diagnostic totals for this candidate script.
 */
function inspectModScript(index, scriptPath) {
	/** @type {ReturnType<typeof makeUri>} */
	const uri = makeUri(scriptPath);
	/** @type {string} */
	const key = path.resolve(scriptPath).toLowerCase();
	/** @type {{parsed:import("../src/models").ParsedSource,text:string}|undefined} */
	const record = index.workspaceFileRecords.get(key);
	if (!record) {
		process.stdout.write(`  ERROR ${path.basename(scriptPath)}: source could not be indexed.\n`);
		return { diagnosticCount: 1, errorCount: 1 };
	}
	/** @type {import("../src/models").ParsedSource} */
	const parsed = record.parsed;
	/** @type {ReturnType<InstanceType<typeof WorkspaceIndex>["getModScriptInfo"]>} */
	const modInfo = index.getModScriptInfo(uri);
	/** @type {import("vscode").Diagnostic[]} */
	const diagnostics = analyzeDocument(
		vscode,
		makeDocument(record.text, scriptPath),
		parsed,
		index.makeFunctionMap(parsed, uri),
		index.makeConstantMap(parsed, uri),
		index.workspaceFunctionEntries,
		FUNCTION_CATALOG,
		index.workspaceVariableEntries,
		index.getVisibleIncludePaths(uri),
		{
			modInfo,
			modScriptIncludes: index.getModScriptIncludes(uri),
			modIncludeCycles: index.getModIncludeCycles(uri),
			modDependencies: index.getModDependencyInfo(uri),
			inheritedIncludes: index.collectInheritedIncludeContextForUri(uri),
			nestedIncludes: index.getNestedIncludesByOffset(uri)
		}
	);
	for (const item of diagnostics) {
		/** @type {string} */
		const severity = item.severity === vscode.DiagnosticSeverity.Error ? "ERROR" :
			item.severity === vscode.DiagnosticSeverity.Warning ? "WARN" : "INFO";
		/** @type {number} */
		const line = item.range.start.line + 1;
		/** @type {number} */
		const column = item.range.start.character + 1;
		/** @type {string} */
		const code = item.code ? ` [${item.code}]` : "";
		process.stdout.write(`  ${severity} ${path.basename(scriptPath)}:${line}:${column}${code} ${item.message}\n`);
	}
	return {
		diagnosticCount: diagnostics.length,
		errorCount: diagnostics.filter(item => item.severity === vscode.DiagnosticSeverity.Error).length
	};
}

/**
 * Runs diagnostics for all mods in the test fixture folder. Diagnostics are intentionally
 * informational: fixtures may contain expected negative scenarios and never fail a build.
 * @param {string} rootDirectory Test fixture root.
 * @returns {Promise<void>} Resolves after every mod has been inspected.
 */
async function runModTests(rootDirectory) {
	if (!fs.existsSync(rootDirectory) || !fs.statSync(rootDirectory).isDirectory()) {
		throw new Error(`Mod test directory does not exist: ${rootDirectory}`);
	}
	/** @type {ReturnType<typeof findModRoots>} */
	const roots = findModRoots(rootDirectory);
	if (!roots.length) {
		process.stdout.write(`No mod fixtures found under ${rootDirectory}. Add subfolders containing mod.json or mod.ini and scripts/.\n`);
		return;
	}
	/** @type {InstanceType<typeof WorkspaceIndex>} */
	const index = await createWorkspaceIndex(rootDirectory);
	try {
		for (const modRoot of roots) {
			/** @type {ReturnType<InstanceType<typeof WorkspaceIndex>["getModScriptInfo"]>|undefined} */
			const record = [...index.modScriptRecords.values()].find(item =>
				path.resolve(item.modDirectory).toLowerCase() === path.resolve(modRoot.directory).toLowerCase());
			process.stdout.write(`\n=== ${path.basename(modRoot.directory)} (${modRoot.legacyIni ? "mod.ini" : "mod.json"}) ===\n`);
			if (!record) {
				process.stdout.write("  ERROR Mod manifest or scripts directory could not be indexed.\n");
				continue;
			}
			if (record.legacyIni) {
				process.stdout.write("  WARN mod.ini is deprecated; migrate with the official mod_convert.py script.\n");
			}
			if (!record.manifestValid) {
				process.stdout.write("  ERROR mod.json could not be parsed.\n");
			}
			/** @type {ReturnType<InstanceType<typeof WorkspaceIndex>["getModDependencyInfo"]>} */
			const dependencyInfo = index.getModDependencyInfo(record.manifestPath);
			for (const dependencyId of dependencyInfo?.missingRequired || []) {
				process.stdout.write(`  ERROR mod.json: required sibling dependency '${dependencyId}' is missing.\n`);
			}
			/** @type {number} */
			let modDiagnosticCount = 0;
			/** @type {number} */
			let rejectedScriptCount = 0;
			for (const script of record.scripts) {
				/** @type {{diagnosticCount:number,errorCount:number}} */
				const result = inspectModScript(index, script.path);
				modDiagnosticCount += result.diagnosticCount;
				if (result.errorCount > 0) {
					rejectedScriptCount++;
					process.stdout.write(`  ERROR ${script.name}: script is excluded because it has error diagnostics.\n`);
				}
			}
			process.stdout.write(`  ${record.scripts.length} candidate script(s) checked, ${rejectedScriptCount} rejected, ${modDiagnosticCount} diagnostic(s) in script files.\n`);
		}
	} finally {
		index.dispose();
	}
}

/** @type {string} */
const requestedRoot = process.argv[2] || path.resolve(__dirname, "../lgc-test-mods");
/** @type {string} */
const resolvedRoot = path.resolve(process.cwd(), requestedRoot);
runModTests(resolvedRoot).catch(error => {
	process.stderr.write(`${error.message}\n`);
	process.exitCode = 1;
});
