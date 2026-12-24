"use strict";

/** @type {typeof import("path")} */
const path = require("path");
/** @type {typeof import("fs")} */
const fs = require("fs");

/**
 * Finds the nearest `scripts` directory containing a mod script.
 * The manifest is intentionally restricted to the directory immediately above this folder.
 *
 * @param {string} scriptPath Absolute or relative path to an LGC script.
 * @returns {{scriptsDirectory:string,modDirectory:string,manifestPath:string,scriptName:string}|null}
 * Mod-script metadata, or `null` when the file is outside a `scripts` directory.
 */
function getModScriptContext(scriptPath) {
	if (!scriptPath || path.extname(scriptPath).toLowerCase() !== ".lgc") return null;
	/** @type {string} */
	let directory = path.dirname(path.resolve(scriptPath));
	while (directory && directory !== path.dirname(directory)) {
		if (path.basename(directory).toLowerCase() === "scripts") {
			/** @type {string} */
			const modDirectory = path.dirname(directory);
			const jsonPath = path.join(modDirectory, "mod.json");
			const iniPath = path.join(modDirectory, "mod.ini");
			if (fs.existsSync(jsonPath)) return {
				scriptsDirectory: directory,
				modDirectory,
				manifestPath: jsonPath,
				legacyIni: false,
				scriptName: path.basename(scriptPath)
			};
			if (fs.existsSync(iniPath)) return {
				scriptsDirectory: directory,
				modDirectory,
				manifestPath: iniPath,
				legacyIni: true,
				scriptName: path.basename(scriptPath)
			};
		}
		directory = path.dirname(directory);
	}
	return null;
}

/**
 * Parses the script list from a mod manifest without accepting paths or extension-less names.
 * Entries must match the script basename, including `.lgc`, as required by the mod format.
 *
 * @param {string} manifestText UTF-8 contents of `mod.json`.
 * @returns {Set<string>|null} Lower-case declared basenames; null means the section is absent or invalid.
 */
function parseDeclaredModScripts(manifestText) {
	try {
		/** @type {unknown} */
		const parsed = JSON.parse(String(manifestText || ""));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		/** @type {Record<string, unknown>} */
		const manifest = /** @type {Record<string, unknown>} */ (parsed);
		if (!Object.prototype.hasOwnProperty.call(manifest, "scripts")) return null;
		if (!Array.isArray(manifest.scripts)) return null;
		return new Set(manifest.scripts.filter(item => typeof item === "string").map(item => item.trim().toLowerCase()));
	} catch (_error) {
		return null;
	}
}

/**
 * Determines whether an unlisted script is loaded through a recursive same-mod include chain.
 * Only scripts explicitly listed in a present `scripts` array are traversal roots.
 *
 * @param {string} targetPath Candidate helper script path.
 * @param {string} scriptsDirectory Mod scripts directory.
 * @param {Set<string>} declaredScripts Explicit script basenames from mod.json.
 * @returns {boolean} Whether a loaded script includes the candidate, directly or recursively.
 */
function isIncludedByLoadedModScript(targetPath, scriptsDirectory, declaredScripts) {
	const canonicalTarget = path.resolve(targetPath).toLowerCase();
	const scripts = [...declaredScripts].map(name => path.join(scriptsDirectory, name));
	const visited = new Set();
	const includePattern = /^\s*#\s*include\s*["<]([^">]+)[">]/gm;
	const visit = filePath => {
		const canonicalPath = path.resolve(filePath).toLowerCase();
		if (canonicalPath === canonicalTarget) return true;
		if (visited.has(canonicalPath)) return false;
		visited.add(canonicalPath);
		let text;
		try { text = fs.readFileSync(filePath, "utf8"); }
		catch (_error) { return false; }
		includePattern.lastIndex = 0;
		let match;
		while ((match = includePattern.exec(text)) !== null) {
			const candidate = path.resolve(path.dirname(filePath), match[1].replace(/[\/]/g, path.sep));
			const relative = path.relative(path.resolve(scriptsDirectory), candidate);
			if (relative.startsWith("..") || path.isAbsolute(relative) || path.extname(candidate).toLowerCase() !== ".lgc") continue;
			if (visit(candidate)) return true;
		}
		return false;
	};
	return scripts.some(scriptPath => visit(scriptPath));
}

/**
 * Determines whether a script is explicitly listed in the directly associated mod manifest.
 * Only `<mod>/mod.json` is inspected for `<mod>/scripts/...`; ancestor manifests are ignored.
 *
 * @param {string} scriptPath Absolute or relative path to the script.
 * @param {string} manifestText UTF-8 text from the immediately associated `mod.json`.
 * @returns {boolean} Whether the exact basename, including `.lgc` and excluding any path, is listed.
 */
function isModScriptDeclared(scriptPath, manifestText) {
	/** @type {ReturnType<typeof getModScriptContext>} */
	const context = getModScriptContext(scriptPath);
	/** @type {Set<string>|null} */
	const declaredScripts = parseDeclaredModScripts(manifestText);
	return Boolean(context && declaredScripts && declaredScripts.has(context.scriptName.toLowerCase()));
}

/**
 * Provides Explorer decorations for mod scripts missing from `mod.json`.
 * Manifest lookups are cached by file timestamp and size; changes to a manifest invalidate
 * the cache and notify VS Code about scripts previously observed under that mod folder.
 */
class ModScriptDecorationProvider {
	/**
	 * @param {*} vscode VS Code API namespace.
	 */
	constructor(vscode) {
		this.vscode = vscode;
		/** @type {*} */
		this.emitter = new vscode.EventEmitter();
		/** @type {*} */
		this.onDidChangeFileDecorations = this.emitter.event;
		/** @type {Map<string,{mtimeMs:number,size:number,scripts:Set<string>|null}>} */
		this.manifestCache = new Map();
		/** @type {Map<string,Map<string,*>>} */
		this.urisByManifest = new Map();
	}

	/**
	 * Returns a warning decoration when a mod script is not declared in its parent mod manifest.
	 *
	 * @param {*} uri VS Code resource URI.
	 * @returns {*} File decoration or `undefined` when the resource is not an unlisted mod script.
	 */
	provideFileDecoration(uri) {
		/** @type {string|undefined} */
		const scriptPath = uri && uri.fsPath;
		if (scriptPath && path.basename(scriptPath).toLowerCase() === "mod.ini" && fs.existsSync(path.join(path.dirname(scriptPath), "scripts"))) {
			return new this.vscode.FileDecoration("!",
				"mod.ini is a deprecated mod format. Migrate to mod.json with the official mod_convert.py script.",
				new this.vscode.ThemeColor("list.warningForeground"));
		}
		/** @type {ReturnType<typeof getModScriptContext>} */
		const context = getModScriptContext(scriptPath);
		if (!context || context.legacyIni) return undefined;
		/** @type {string} */
		const manifestKey = path.resolve(context.manifestPath).toLowerCase();
		if (!this.urisByManifest.has(manifestKey)) this.urisByManifest.set(manifestKey, new Map());
		this.urisByManifest.get(manifestKey).set(uri.toString(), uri);

		/** @type {import("fs").Stats} */
		let stat;
		try {
			stat = fs.statSync(context.manifestPath);
		} catch (_error) {
			return undefined;
		}
		/** @type {{mtimeMs:number,size:number,scripts:Set<string>|null}|undefined} */
		const cached = this.manifestCache.get(manifestKey);
		/** @type {Set<string>|null} */
		let declaredScripts;
		if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
			declaredScripts = cached.scripts;
		} else {
			try {
				declaredScripts = parseDeclaredModScripts(fs.readFileSync(context.manifestPath, "utf8"));
			} catch (_error) {
				return undefined;
			}
			this.manifestCache.set(manifestKey, { mtimeMs: stat.mtimeMs, size: stat.size, scripts: declaredScripts });
		}
		if (!declaredScripts || declaredScripts.has(context.scriptName.toLowerCase()) ||
			isIncludedByLoadedModScript(scriptPath, context.scriptsDirectory, declaredScripts)) return undefined;
		return new this.vscode.FileDecoration(
			"!",
			`This mod script is not listed in ${path.basename(context.modDirectory)}/mod.json under the "scripts" array. Add "${context.scriptName}" to mod.json.`,
			new this.vscode.ThemeColor("list.warningForeground")
		);
	}

	/**
	 * Invalidates a changed mod manifest and refreshes decorations for scripts observed in its folder.
	 *
	 * @param {*} manifestUri VS Code URI of the changed `mod.json`.
	 * @returns {void} Notifies the Explorer that related file decorations may have changed.
	 */
	invalidateManifest(manifestUri) {
		/** @type {string} */
		const manifestKey = path.resolve(manifestUri.fsPath || manifestUri.path || "").toLowerCase();
		this.manifestCache.delete(manifestKey);
		/** @type {Array<*>} */
		const uris = [...(this.urisByManifest.get(manifestKey) || new Map()).values()];
		if (uris.length) this.emitter.fire(uris);
	}

	/**
	 * Refreshes the Explorer decoration for a newly created, changed or deleted script.
	 *
	 * @param {*} scriptUri VS Code URI of the script.
	 * @returns {void} Notifies VS Code about the changed resource.
	 */
	invalidateScript(scriptUri) {
		if (scriptUri) this.emitter.fire([scriptUri]);
	}

	/**
	 * Releases the event emitter and cached manifest metadata.
	 * @returns {void} Disposes provider resources.
	 */
	dispose() {
		this.manifestCache.clear();
		this.urisByManifest.clear();
		this.emitter.dispose();
	}
}

module.exports = {
	getModScriptContext,
	parseDeclaredModScripts,
	isIncludedByLoadedModScript,
	isModScriptDeclared,
	ModScriptDecorationProvider
};
