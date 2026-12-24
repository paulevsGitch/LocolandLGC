"use strict";

/**
 * Engine functions that are unavailable to mods for multiplayer and sandbox safety.
 * @type {Set<string>}
 */
const FORBIDDEN_MOD_FUNCTIONS = new Set([
	"GetKey", "GetInputX", "GetInputY", "GetInputState", "GetScreenInputX", "GetScreenInputY",
	"MouseScreenX", "MouseScreenY", "MenuNVidUnderCursor", "MenuNDirUnderCursor", "MenuLClick",
	"MenuRClick", "SetMouseClick", "GetScrollType", "ScreenX", "ScreenY", "ToScreenX", "ToScreenY",
	"IsPlayMusic", "IsPlayMovie", "GetEffectState", "GetString", "GetReg", "SetReg", "DelReg",
	"GetDefaultRegPath", "FOpen", "FCreate", "FRead", "FWrite", "FEof", "FClose", "Load", "Save",
	"SaveDemo", "MenuLoad", "Exec", "Exit", "GetNetInfo", "Send", "Receive", "SetNet", "GetNetKey",
	"GetNetInputState", "ModCount", "ModName", "ModState"
]);

/**
 * Converts a mod directory identifier to the preprocessor identifier used by `#ifdef`.
 * @param {string} modId Mod identifier (normally the directory name).
 * @returns {string} Upper-case identifier with non-alphanumeric runs replaced by underscores.
 */
function modIdToDefine(modId) {
	return String(modId || "").trim().toUpperCase().replace(/[^A-Z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
}

/**
 * Extracts a dependency identifier from a version-constrained manifest entry.
 * @param {unknown} value A dependency string such as `plants >= 1.2`.
 * @returns {string|null} The leading mod id, or null for an invalid entry.
 */
function parseDependencyId(value) {
	if (typeof value !== "string") return null;
	/** @type {RegExpMatchArray|null} */
	const match = value.trim().match(/^([A-Za-z0-9][A-Za-z0-9._-]*)/);
	return match ? match[1] : null;
}

/**
 * Parses JSON mod metadata without assuming that the optional `scripts` section exists.
 * @param {string} text UTF-8 mod.json contents.
 * @returns {{valid:boolean,manifest:object|null,scriptsDeclared:boolean,scripts:string[],depends:string[],optional:string[],dependencyEntries:Array<{id:string,value:string,optional:boolean}>}}
 * Parsed manifest metadata. Invalid JSON returns `valid:false` and empty collections.
 */
function parseModManifest(text) {
	try {
		/** @type {unknown} */
		const parsed = JSON.parse(String(text || ""));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { valid: false, manifest: null, scriptsDeclared: false, scripts: [], depends: [], optional: [], dependencyEntries: [] };
		}
		/** @type {Record<string, unknown>} */
		const manifest = /** @type {Record<string, unknown>} */ (parsed);
		/** @type {string[]} */
		const scripts = Array.isArray(manifest.scripts)
			? manifest.scripts.filter((entry) => typeof entry === "string").map((entry) => entry.trim())
			: [];
		/** @type {string[]} */
		const depends = Array.isArray(manifest.depends) ? manifest.depends.filter((entry) => typeof entry === "string") : [];
		/** @type {string[]} */
		const optional = Array.isArray(manifest.optional) ? manifest.optional.filter((entry) => typeof entry === "string") : [];
		/** @type {Array<{id:string,value:string,optional:boolean}>} */
		const dependencyEntries = [];
		/** @type {string} */
		for (const value of depends) {
			/** @type {string|null} */
			const id = parseDependencyId(value);
			if (id) dependencyEntries.push({ id, value, optional: false });
		}
		/** @type {string} */
		for (const value of optional) {
			/** @type {string|null} */
			const id = parseDependencyId(value);
			if (id) dependencyEntries.push({ id, value, optional: true });
		}
		return {
			valid: true,
			manifest,
			scriptsDeclared: Object.prototype.hasOwnProperty.call(manifest, "scripts"),
			scripts,
			depends,
			optional,
			dependencyEntries
		};
	} catch (_error) {
		return { valid: false, manifest: null, scriptsDeclared: false, scripts: [], depends: [], optional: [], dependencyEntries: [] };
	}
}

/**
 * Splits a call argument list at commas that are not nested in brackets or parentheses.
 * @param {import("./models").Token[]} tokens Token stream.
 * @param {number} start First argument token index.
 * @param {number} end Exclusive closing-parenthesis token index.
 * @returns {import("./models").Token[][]} Argument token groups; empty calls return an empty array.
 */
function splitCallArguments(tokens, start, end) {
	if (start >= end) return [];
	/** @type {import("./models").Token[][]} */
	const args = [];
	/** @type {number} */
	let segmentStart = start;
	/** @type {number} */
	let parenDepth = 0;
	/** @type {number} */
	let bracketDepth = 0;
	/** @type {number} */
	let braceDepth = 0;
	for (let index = start; index < end; index++) {
		/** @type {string} */
		const value = tokens[index].value;
		if (value === "(") parenDepth++;
		else if (value === ")") parenDepth--;
		else if (value === "[") bracketDepth++;
		else if (value === "]") bracketDepth--;
		else if (value === "{") braceDepth++;
		else if (value === "}") braceDepth--;
		else if (value === "," && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
			args.push(tokens.slice(segmentStart, index));
			segmentStart = index + 1;
		}
	}
	if (segmentStart < end) args.push(tokens.slice(segmentStart, end));
	return args;
}

/**
 * Finds calls written with the cross-mod namespace syntax `mod-id::Function(...)`.
 * Hyphenated mod ids are reconstructed from lexer punctuation tokens.
 * @param {import("./models").Token[]} tokens Complete token stream.
 * @returns {Array<{modId:string,functionName:string,modToken:import("./models").Token,functionToken:import("./models").Token,args:import("./models").Token[][],startIndex:number,functionIndex:number,closeIndex:number}>} Namespaced calls.
 */
function findModQualifiedCalls(tokens) {
	/** @type {Array<{modId:string,functionName:string,modToken:import("./models").Token,functionToken:import("./models").Token,args:import("./models").Token[][],startIndex:number,functionIndex:number,closeIndex:number}>} */
	const calls = [];
	for (let startIndex = 0; startIndex < tokens.length; startIndex++) {
		if (tokens[startIndex].type !== "identifier") continue;
		/** @type {string[]} */
		const idParts = [tokens[startIndex].value];
		/** @type {number} */
		let separatorIndex = startIndex + 1;
		while (tokens[separatorIndex]?.value === "-" && tokens[separatorIndex + 1]?.type === "identifier") {
			idParts.push(tokens[separatorIndex + 1].value);
			separatorIndex += 2;
		}
		if (tokens[separatorIndex]?.value !== ":" || tokens[separatorIndex + 1]?.value !== ":" ||
			tokens[separatorIndex + 2]?.type !== "identifier" || tokens[separatorIndex + 3]?.value !== "(") continue;
		/** @type {number} */
		const functionIndex = separatorIndex + 2;
		/** @type {number} */
		const openIndex = functionIndex + 1;
		/** @type {number} */
		let depth = 1;
		/** @type {number} */
		let closeIndex = openIndex + 1;
		for (; closeIndex < tokens.length; closeIndex++) {
			if (tokens[closeIndex].value === "(") depth++;
			else if (tokens[closeIndex].value === ")" && --depth === 0) break;
		}
		if (closeIndex >= tokens.length) continue;
		calls.push({
			modId: idParts.join("-"),
			functionName: tokens[functionIndex].value,
			modToken: tokens[startIndex],
			functionToken: tokens[functionIndex],
			args: splitCallArguments(tokens, openIndex + 1, closeIndex),
			startIndex,
			functionIndex,
			closeIndex
		});
		startIndex = functionIndex;
	}
	return calls;
}


/**
 * Finds namespace-qualified symbol references written as `mod-id::name`.
 * The reference is marked as a call when the symbol is followed by `(`.
 * @param {import("./models").Token[]} tokens Complete token stream.
 * @returns {Array<{modId:string,symbolName:string,modToken:import("./models").Token,symbolToken:import("./models").Token,isCall:boolean,startIndex:number,symbolIndex:number}>} Qualified references.
 */
function findModQualifiedReferences(tokens) {
	/** @type {Array<{modId:string,symbolName:string,modToken:import("./models").Token,symbolToken:import("./models").Token,isCall:boolean,startIndex:number,symbolIndex:number}>} */
	const references = [];
	for (let startIndex = 0; startIndex < tokens.length; startIndex++) {
		if (tokens[startIndex].type !== "identifier") continue;
		/** @type {string[]} */
		const idParts = [tokens[startIndex].value];
		/** @type {number} */
		let separatorIndex = startIndex + 1;
		while (tokens[separatorIndex]?.value === "-" && tokens[separatorIndex + 1]?.type === "identifier") {
			idParts.push(tokens[separatorIndex + 1].value);
			separatorIndex += 2;
		}
		if (tokens[separatorIndex]?.value !== ":" || tokens[separatorIndex + 1]?.value !== ":" ||
			tokens[separatorIndex + 2]?.type !== "identifier") continue;
		/** @type {number} */
		const symbolIndex = separatorIndex + 2;
		references.push({
			modId: idParts.join("-"),
			symbolName: tokens[symbolIndex].value,
			modToken: tokens[startIndex],
			symbolToken: tokens[symbolIndex],
			isCall: tokens[symbolIndex + 1]?.value === "(",
			startIndex,
			symbolIndex
		});
		startIndex = symbolIndex;
	}
	return references;
}

/**
 * Checks whether a source offset is protected by a positive `#ifdef MOD_ID` or
 * `#if defined(MOD_ID)` branch. Nested inverse branches are handled conservatively.
 * @param {string} sourceText Complete source document.
 * @param {number} offset Call-site offset.
 * @param {string} modId Dependency mod id.
 * @returns {boolean} Whether the call is inside the dependency's positive preprocessor guard.
 */
function isCallInsideModGuard(sourceText, offset, modId) {
	/** @type {string} */
	const wanted = modIdToDefine(modId);
	if (!wanted) return false;
	/** @type {string[]} */
	const lines = String(sourceText || "").split(/\r?\n/);
	/** @type {number} */
	const targetLine = (String(sourceText || "").slice(0, Math.max(0, offset)).match(/\n/g) || []).length;
	/** @type {Array<{matches:boolean,active:boolean}>} */
	const stack = [];
	for (let line = 0; line < targetLine; line++) {
		/** @type {RegExpMatchArray|null} */
		const match = lines[line].match(/^\s*#\s*(ifdef|ifndef|if|elif|else|endif)\b\s*(.*?)\s*$/);
		if (!match) continue;
		/** @type {string} */
		const kind = match[1];
		/** @type {string} */
		const condition = match[2].replace(/^\(\s*|\s*\)$/g, "").trim();
		/** @type {RegExpMatchArray|null} */
		const defined = condition.match(/^(?:defined\s*\(\s*([A-Za-z_]\w*)\s*\)|defined\s+([A-Za-z_]\w*)|([A-Za-z_]\w*))$/);
		/** @type {string|null} */
		const conditionName = defined && (defined[1] || defined[2] || defined[3]);
		if (kind === "ifdef" || kind === "ifndef" || kind === "if") {
			const matches = Boolean(conditionName && conditionName.toUpperCase() === wanted);
			stack.push({ matches, active: kind === "ifdef" ? matches : kind === "ifndef" ? !matches : matches });
		} else if (kind === "else" && stack.length) {
			/** @type {{matches:boolean,active:boolean}} */
			const frame = stack[stack.length - 1];
			frame.active = !frame.active;
		} else if (kind === "elif" && stack.length) {
			const frame = stack[stack.length - 1];
			const elifMatch = condition.match(/^(?:defined\s*\(\s*([A-Za-z_]\w*)\s*\)|([A-Za-z_]\w*))$/);
			frame.active = Boolean(elifMatch && (elifMatch[1] || elifMatch[2]).toUpperCase() === wanted);
		} else if (kind === "endif" && stack.length) {
			stack.pop();
		}
	}
	return stack.some(frame => frame.matches && frame.active) && stack.every(frame => frame.active);
}

/**
 * Finds calls to APIs which are forbidden inside mod scripts.
 * @param {import("./models").Token[]} tokens Token stream.
 * @param {Set<number>} [declarationOffsets] Function declaration name offsets.
 * @returns {import("./models").Token[]} Forbidden function-name tokens.
 */
function findForbiddenModFunctionCalls(tokens, declarationOffsets = new Set()) {
	/** @type {import("./models").Token[]} */
	const result = [];
	for (let index = 0; index + 1 < tokens.length; index++) {
		/** @type {import("./models").Token} */
		const token = tokens[index];
		if (token.type !== "identifier" || tokens[index + 1].value !== "(" || declarationOffsets.has(token.start)) continue;
		if (tokens[index - 1]?.value === ":" && tokens[index - 2]?.value === ":") continue;
		if (FORBIDDEN_MOD_FUNCTIONS.has(token.value)) result.push(token);
	}
	return result;
}

/**
 * Finds the JSON string literal ranges belonging to a dependency array entry.
 * Matching uses the leading mod id so version constraints remain supported.
 * @param {string} text Complete mod.json contents.
 * @param {"depends"|"optional"} property Property to inspect.
 * @param {string} modId Dependency id.
 * @returns {Array<{start:number,end:number}>} Ranges including JSON quotes.
 */
function findModDependencyRanges(text, property, modId) {
	/** @type {RegExp} */
	const propertyPattern = /"(?:\\.|[^"\\])*"\s*:\s*\[/g;
	/** @type {RegExpExecArray|null} */
	let propertyMatch;
	while ((propertyMatch = propertyPattern.exec(text)) !== null) {
		/** @type {string} */
		let key;
		/** @type {number} */
		const firstQuoteEnd = text.indexOf('"', propertyMatch.index + 1);
		try { key = JSON.parse(text.slice(propertyMatch.index, firstQuoteEnd + 1)); }
		catch (_error) { continue; }
		if (key !== property) continue;
		/** @type {number} */
		const open = text.indexOf("[", propertyMatch.index);
		if (open < 0) return [];
		/** @type {Array<{start:number,end:number}>} */
		const ranges = [];
		/** @type {number} */
		let cursor = open + 1;
		while (cursor < text.length && text[cursor] !== "]") {
			if (/\s|,/.test(text[cursor])) { cursor++; continue; }
			if (text[cursor] !== '"') {
				while (cursor < text.length && text[cursor] !== "," && text[cursor] !== "]") cursor++;
				continue;
			}
			/** @type {number} */
			const start = cursor++;
			/** @type {boolean} */
			let escaped = false;
			while (cursor < text.length) {
				/** @type {string} */
				const character = text[cursor++];
				if (escaped) escaped = false;
				else if (character === "\\") escaped = true;
				else if (character === '"') break;
			}
			/** @type {number} */
			const end = cursor;
			try {
				/** @type {unknown} */
				const value = JSON.parse(text.slice(start, end));
				if (parseDependencyId(value)?.toLowerCase() === modId.toLowerCase()) ranges.push({ start, end });
			} catch (_error) {
				// Ignore malformed values; the JSON parser reports the manifest syntax problem elsewhere.
			}
		}
		return ranges;
	}
	return [];
}

module.exports = {
	FORBIDDEN_MOD_FUNCTIONS,
	modIdToDefine,
	parseDependencyId,
	parseModManifest,
	splitCallArguments,
	findModQualifiedCalls, findModQualifiedReferences,
	isCallInsideModGuard,
	findForbiddenModFunctionCalls,
	findModDependencyRanges
};
