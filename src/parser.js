"use strict";

/** @type {typeof import("./language-constants")} */
const { CONTROL_WORDS, TYPE_WORDS } = require("./language-constants");
/** @type {typeof import("./lexer")} */
const { tokenize, findMatching } = require("./lexer");
/** @type {typeof import("./models")} */
const {
	LgcParameter, LgcFunction, SourcePosition, Scope, VariableDeclaration,
	LgcConstant, ParsedSource, FunctionDeclarationResult, ParameterRange
} = require("./models");
/**
 * Finds comment ranges in a source interval while ignoring comment markers inside literals.
 *
 * @param {string} text Complete source text.
 * @param {number} start Inclusive interval start.
 * @param {number} end Exclusive interval end.
 * @returns {Array<{start:number,end:number,text:string}>} Comment ranges in source order.
 */
function findCommentRanges(text, start, end) {
	/** @type {Array<{start:number,end:number,text:string}>} */
	const comments = [];
	/** @type {string|null} */
	let quote = null;
	for (let index = start; index < end; index++) {
		/** @type {string} */
		const character = text[index];
		if (quote) {
			if (character === "\\") index++;
			else if (character === quote) quote = null;
			continue;
		}
		if (character === "\"" || character === "'") {
			quote = character;
			continue;
		}
		if (character !== "/" || index + 1 >= end) continue;
		if (text[index + 1] === "/") {
			/** @type {number} */
			let commentEnd = index + 2;
			while (commentEnd < end && text[commentEnd] !== "\n") commentEnd++;
			comments.push({ start: index, end: commentEnd, text: text.slice(index, commentEnd) });
			index = commentEnd - 1;
		}
		if (text[index + 1] === "*") {
			/** @type {number} */
			const close = text.indexOf("*/", index + 2);
			/** @type {number} */
			const commentEnd = close < 0 || close + 2 > end ? end : close + 2;
			comments.push({ start: index, end: commentEnd, text: text.slice(index, commentEnd) });
			index = commentEnd - 1;
		}
	}
	return comments;
}

/**
 * Removes comment delimiters and common JSDoc decoration from one comment.
 *
 * @param {string} comment Raw line or block comment.
 * @returns {string} Human-readable comment text without delimiters.
 */
function cleanCommentText(comment) {
	if (comment.startsWith("//")) return comment.slice(2).trim();
	/** @type {string} */
	const body = comment.replace(/^\s*\/\*+/, "").replace(/\*\/\s*$/, "");
	return body.split(/\r?\n/)
		.map(line => line.replace(/^\s*\* ?/, "").trim())
		.filter(Boolean)
		.join("\n");
}

/**
 * Reads a contiguous comment-only block immediately preceding a declaration line.
 * A blank line or a non-comment source line terminates the block.
 *
 * @param {string} text Complete source text.
 * @param {number} lineStart Start offset of the declaration's physical line.
 * @returns {string} Cleaned description from the preceding comment block.
 */
function extractLeadingCommentBlock(text, lineStart) {
	/** @type {string[]} */
	const precedingLines = text.slice(0, lineStart).split(/\r?\n/);
	if (precedingLines[precedingLines.length - 1] === "") precedingLines.pop();
	/** @type {string[]} */
	const collected = [];
	/** @type {boolean} */
	let insideBlock = false;
	for (let index = precedingLines.length - 1; index >= 0; index--) {
		/** @type {string} */
		const line = precedingLines[index];
		/** @type {string} */
		const trimmed = line.trim();
		if (insideBlock) {
			collected.unshift(line);
			if (trimmed.includes("/*")) insideBlock = false;
			continue;
		}
		if (!trimmed) break;
		if (trimmed.startsWith("//")) {
			collected.unshift(line);
			continue;
		}
		if (trimmed.endsWith("*/")) {
			/** @type {number} */
			const opening = trimmed.lastIndexOf("/*");
			if (opening >= 0 && trimmed.slice(0, opening).trim()) break;
			collected.unshift(line);
			insideBlock = opening < 0;
			continue;
		}
		if (trimmed.startsWith("/*") || trimmed.startsWith("*")) {
			collected.unshift(line);
			insideBlock = true;
			continue;
		}
		break;
	}
	/** @type {string} */
	const collectedText = collected.join("\n");
	/** @type {Array<{start:number,end:number,text:string}>} */
	const ranges = findCommentRanges(collectedText, 0, collectedText.length);
	return ranges.map(item => cleanCommentText(item.text)).filter(Boolean).join("\n");
}

/**
 * Builds a declaration description from its adjacent leading, same-line and trailing comments.
 *
 * @param {string} text Complete source text.
 * @param {number} declarationOffset Source offset of the declared symbol.
 * @param {number} [declarationEndOffset=declarationOffset] End of the declaration.
 * @param {number} [inlineScanStartOffset=declarationEndOffset] Start of the same-line trailing-comment scan.
 * @returns {string} Combined declaration description, or an empty string.
 */
function extractSymbolDescription(text, declarationOffset, declarationEndOffset = declarationOffset, inlineScanStartOffset = declarationEndOffset) {
	/** @type {number} */
	const lineStart = text.lastIndexOf("\n", declarationOffset - 1) + 1;
	/** @type {number} */
	const lineEndIndex = text.indexOf("\n", declarationOffset);
	/** @type {number} */
	const lineEnd = lineEndIndex < 0 ? text.length : lineEndIndex;
	/** @type {string[]} */
	const descriptionParts = [extractLeadingCommentBlock(text, lineStart)];
	/** @type {Array<{start:number,end:number,text:string}>} */
	const sameLinePrefix = findCommentRanges(text, lineStart, declarationOffset);
	/** @type {Array<{start:number,end:number,text:string}>} */
	const sameLineSuffix = findCommentRanges(text, inlineScanStartOffset, lineEnd);
	descriptionParts.push(...sameLinePrefix.map(item => cleanCommentText(item.text)));
	descriptionParts.push(...sameLineSuffix.map(item => cleanCommentText(item.text)));
	return descriptionParts.filter(Boolean).join("\n");
}

/**
 * Splits a token range at commas that are not nested in calls, arrays or initializer lists.
 *
 * @param {import("./models").Token[]} tokens Complete token stream.
 * @param {number} start Inclusive index of the first token.
 * @param {number} end Exclusive index immediately after the range.
 * @returns {import("./models").Token[][]} Non-empty segments in source order.
 */
function splitTokenArguments(tokens, start, end) {
	if (start >= end) return [];
	const parts = [];
	let partStart = start;
	let paren = 0;
	let bracket = 0;
	let brace = 0;
	for (let i = start; i < end; i++) {
		const value = tokens[i].value;
		if (value === "(") paren++;
		else if (value === ")") paren--;
		else if (value === "[") bracket++;
		else if (value === "]") bracket--;
		else if (value === "{") brace++;
		else if (value === "}") brace--;
		else if (value === "," && paren === 0 && bracket === 0 && brace === 0) {
			parts.push(tokens.slice(partStart, i));
			partStart = i + 1;
		}
	}
	parts.push(tokens.slice(partStart, end));
	return parts.filter(part => part.length > 0);
}
/**
 * Parses one parameter declaration, including its primitive type and pointer declarator.
 * LGC passes whole arrays through typed pointer parameters such as `int *train`; the
 * primitive element type remains available for indexing and argument checks.
 *
 * @param {import("./models").Token[]} tokens Tokens for one comma-delimited parameter.
 * @returns {import("./models").LgcParameter|null} Parsed parameter, or `null` for an empty slot.
 */
function parseParameter(tokens) {
	if (!tokens.length) return null;
	const eq = tokens.findIndex(token => token.value === "=");
	const core = eq >= 0 ? tokens.slice(0, eq) : tokens;
	const identifiers = core.filter(token => token.type === "identifier");
	if (!identifiers.length) return null;
	const nameToken = identifiers[identifiers.length - 1];
	const typeToken = identifiers.find(token => TYPE_WORDS.has(token.value));
	const type = typeToken ? typeToken.value : "unknown";
	const isPointer = core.some(token => token.value === "*");
	const isArray = core.some(token => token.value === "[");
	return new LgcParameter({
		name: nameToken.value,
		type,
		optional: eq >= 0,
		default: eq >= 0 ? tokens.slice(eq + 1).map(token => token.value).join(" ") : null,
		hasType: Boolean(typeToken),
		isArray,
		isPointer,
		acceptsArray: isPointer,
		token: nameToken
	});
}
/**
 * Tracks simple conditional-preprocessor guards surrounding a source offset.
 * Only a positive `#ifndef NAME` guard is retained; `#else` clears the active
 * fallback marker. This is intentionally not a complete preprocessor evaluator.
 *
 * @param {string} text Complete source text.
 * @param {number} offset Source offset whose preceding directives are inspected.
 * @returns {string[]} Active `#ifndef` macro names at the requested offset.
 */
function preprocessorGuardsAt(text, offset) {
	const stack = [];
	for (const line of text.slice(0, offset).split(/\r?\n/)) {
		const directive = line.match(/^\s*#\s*(if|ifdef|ifndef|endif|else)\b\s*(.*)$/);
		if (!directive) continue;
		if (directive[1] === "endif") {
			if (stack.length) stack.pop();
		} else if (["if", "ifdef", "ifndef"].includes(directive[1])) {
			const macro = directive[1] === "ifndef" ? directive[2].trim().match(/^([A-Za-z_]\w*)/) : null;
			stack.push(macro ? macro[1] : null);
		} else if (directive[1] === "else" && stack.length) {
			stack[stack.length - 1] = null;
		}
	}
	return stack.filter(Boolean);
}
/**
 * Returns a default description for workspace functions without source documentation.
 * Special mod entry points receive descriptions of their engine-driven lifecycle.
 *
 * @param {string} name Function name.
 * @returns {string} Default function description.
 */
function defaultFunctionDescription(name) {
	if (name === "MapInit") {
		return "The game calls this mod entry point once when the current map starts. Use it for one-time map initialization.";
	}
	if (name === "MapLoop") {
		return "The game calls this mod entry point once per game step while the current map is active. It is not called while the Escape menu is open. Use it for per-step map logic and updates.";
	}
	return "Function declared in the current LGC workspace.";
}

/**
 * Extracts external prototypes and braced function definitions from a token stream.
 * It records the function-name offsets separately so call analysis can distinguish
 * declarations from call expressions. In legacy `extern Name(...) ID;` prototypes,
 * the numeric suffix is an engine function ID, not a return type.
 *
 * @param {import("./models").Token[]} tokens Tokenized source document.
 * @param {string} text Original source text used for declaration prefixes and positions.
 * @param {*} [uri] Optional source URI for workspace metadata.
 * @param {(uri: *) => string} [getRelativePath] Optional URI-to-workspace-path resolver.
 * @returns {import("./models").FunctionDeclarationResult} Functions and declaration offsets.
 */
function parseFunctionDeclarations(tokens, text, uri, getRelativePath) {
	const functions = [];
	const declarationPositions = new Set();
	for (let i = 0; i < tokens.length - 1; i++) {
		const nameToken = tokens[i];
		if (nameToken.type !== "identifier" || tokens[i + 1].value !== "(" || CONTROL_WORDS.has(nameToken.value)) continue;
		const close = findMatching(tokens, i + 1, "(", ")");
		if (close < 0) continue;
		const after = tokens[close + 1];
		if (!after) continue;
		const lineStart = text.lastIndexOf("\n", nameToken.start - 1) + 1;
		const prefix = text.slice(lineStart, nameToken.start).trim();
		if (!/^(?:(?:extern|static|inline|const)(?:\s+|$))*(?:(?:int|string|char|void)\s*\*?\s*)?$/.test(prefix)) continue;
		const hasDeclarationPrefix = /\b(?:extern|int|string|char|void)\b/.test(prefix);
		const hasExternPrefix = /\bextern\b/.test(prefix);
		const isFunctionBody = after.value === "{";
		const isPrototype = (after.value === ";" && hasDeclarationPrefix) ||
			(hasExternPrefix && after.type === "number" && tokens[close + 2] && tokens[close + 2].value === ";");
		if (!isFunctionBody && !isPrototype) continue;
		const args = splitTokenArguments(tokens, i + 2, close);
		const params = args.map(parseParameter).filter(Boolean);
		const bodyClose = isFunctionBody ? findMatching(tokens, close + 1, "{", "}") : -1;
		const returnMatch = prefix.match(/\b(int|string|char|void)\b/);
		const returnType = returnMatch ? returnMatch[1] : "unknown";
		const explicitReturnTypeToken = returnMatch
			? tokens.slice(0, i).reverse().find(item => item.start >= lineStart && item.value === returnMatch[1]) || null
			: null;
		const signature = `${nameToken.value}(${params.map(param => `${param.type}${param.isPointer ? " *" : param.isArray ? "[] " : " "}${param.name}${param.optional ? ` = ${param.default}` : ""}`).join(", ")})`;
		const declarationEndToken = isFunctionBody && bodyClose >= 0 ? tokens[bodyClose] :
			(isPrototype && after.value !== ";" ? tokens[close + 2] : after);
		const description = extractSymbolDescription(text, nameToken.start,
			declarationEndToken ? declarationEndToken.end : nameToken.end);
		const item = new LgcFunction({
			name: nameToken.value,
			params,
			signature,
			returnType,
			description: description || defaultFunctionDescription(nameToken.value),
			category: "Workspace function",
			source: uri ? (getRelativePath ? getRelativePath(uri) : String(uri)) : "current document",
			uri,
			position: new SourcePosition(nameToken.line, nameToken.start - (text.lastIndexOf("\n", nameToken.start - 1) + 1)),
			offset: nameToken.start,
			range: nameToken.start,
			paramStartOffset: tokens[i + 2] ? tokens[i + 2].start : tokens[i + 1].end,
			paramEndOffset: tokens[close - 1] ? tokens[close - 1].end : tokens[i + 1].end,
			bodyOpenOffset: isFunctionBody ? after.start : null,
			bodyCloseOffset: bodyClose >= 0 ? tokens[bodyClose].end : null,
			explicitReturnTypeToken,
			declaration: true,
			external: hasExternPrefix,
			preprocessorGuards: preprocessorGuardsAt(text, nameToken.start)
		});
		functions.push(item);
		declarationPositions.add(nameToken.start);
	}
	return new FunctionDeclarationResult(functions, declarationPositions);
}
/**
 * Builds the root scope and nested lexical scopes from matched brace pairs.
 *
 * @param {import("./models").Token[]} tokens Semantic token stream.
 * @param {string} text Original source text, used for the root scope end offset.
 * @returns {import("./models").Scope[]} Scopes in discovery order, with parent/depth links.
 */
function buildLexicalScopes(tokens, text) {
	const root = new Scope({ id: 0, parent: null, start: 0, end: text.length, depth: 0 });
	const scopes = [root];
	const stack = [root];
	for (const token of tokens) {
		if (token.value === "{") {
			const parent = stack[stack.length - 1];
			const scope = new Scope({ id: scopes.length, parent, start: token.start, end: text.length, depth: parent.depth + 1 });
			scopes.push(scope);
			stack.push(scope);
		} else if (token.value === "}" && stack.length > 1) {
			stack[stack.length - 1].end = token.end;
			stack.pop();
		}
	}
	return scopes;
}
/**
 * Finds the deepest scope containing a source offset.
 * @param {import("./models").Scope[]} scopes Scopes produced by `buildLexicalScopes`.
 * @param {number} offset Source offset to resolve.
 * @returns {import("./models").Scope} Deepest containing scope, or the root scope.
 */
function innermostScopeAt(scopes, offset) {
	let result = scopes[0];
	for (const scope of scopes) {
		if (scope.start <= offset && offset <= scope.end && scope.depth > result.depth) result = scope;
	}
	return result;
}
/**
 * Adds a declaration to the variable map without discarding same-name declarations
 * from other functions or nested lexical scopes.
 * @param {Map<string, import("./models").VariableDeclaration[]>} variables Variable map.
 * @param {string} name Variable identifier.
 * @param {import("./models").VariableDeclaration} declaration Parsed declaration.
 
 * @returns {void} Populates the supplied scope tree with parsed lexical ranges.
 */
function addVariable(variables, name, declaration) {
	if (!variables.has(name)) variables.set(name, []);
	variables.get(name).push(declaration);
}
/**
 * Resolves the nearest declaration visible at an exact source offset.
 * Deeper scopes win over outer scopes; within one scope, the latest declaration
 * visible at the use site wins. This is also the binding rule used by F2 rename.
 *
 * @param {Map<string, import("./models").VariableDeclaration[]>} variables Variable map.
 * @param {string} name Identifier to resolve.
 * @param {number} offset Source offset of the identifier use.
 * @returns {import("./models").VariableDeclaration|null} Resolved declaration, if any.
 */
function resolveVariable(variables, name, offset) {
	if (!variables || !variables.has(name)) return null;
	const entries = variables.get(name);
	if (!Array.isArray(entries)) return entries || null;
	const visible = entries.filter(entry =>
		offset >= entry.visibleFrom && offset >= entry.scope.start && offset <= entry.scope.end
	);
	if (!visible.length) return null;
	visible.sort((a, b) => b.scope.depth - a.scope.depth || b.visibleFrom - a.visibleFrom || b.token.start - a.token.start);
	return visible[0];
}
/**
 * Determines whether a primitive type token begins a variable declaration.
 * Function parameter ranges and preprocessor lines are excluded. File-scope declarations
 * are accepted even when a preceding `#define` contributes non-declaration tokens to the
 * flat lexer stream; block-scope declarations retain the stricter statement-boundary rule.
 * `void` is a function return marker, not a variable type in the observed scripts.
 *
 * @param {import("./models").Token[]} tokens Token stream.
 * @param {number} index Candidate type-token index.
 * @param {string} text Original source text.
 * @param {import("./models").ParameterRange[]} parameterRanges Function parameter regions.
 * @param {import("./models").Scope[]} [scopes] Lexical scopes used to detect file scope.
 * @returns {boolean} Whether the token begins a variable declaration.
 
 * @param {Map<string, import("./models").LgcConstant>} constants Known macros used to classify parsed declarations.
 */
function isDeclarationTypePosition(tokens, index, text, parameterRanges, scopes, constants = new Map()) {
	const token = tokens[index];
	if (!token || token.type !== "identifier") return false;
	const aliasValue = constants && constants.get(token.value) ? String(constants.get(token.value).value || "").trim() : "";
	const effectiveType = TYPE_WORDS.has(token.value) ? token.value : (["int", "string", "char"].includes(aliasValue) ? aliasValue : null);
	if (!effectiveType || effectiveType === "void") return false;
	if (parameterRanges.some(range => token.start >= range.start && token.start <= range.end)) return false;
	const lineStart = text.lastIndexOf("\n", token.start - 1) + 1;
	if (/^\s*#/.test(text.slice(lineStart, token.start))) return false;
	let previous = index - 1;
	const qualifiers = new Set(["static", "extern", "const", "volatile", "register", "auto"]);
	while (previous >= 0) {
		const previousLineStart = text.lastIndexOf("\n", tokens[previous].start - 1) + 1;
		const previousLinePrefix = text.slice(previousLineStart, tokens[previous].start);
		const previousIsPreprocessor = /^\s*#/.test(previousLinePrefix);
		if (previousIsPreprocessor || qualifiers.has(tokens[previous].value)) {
			previous--;
			continue;
		}
		break;
	}
	const boundary = previous < 0 ? null : tokens[previous].value;
	const scope = scopes && scopes.length ? innermostScopeAt(scopes, token.start) : null;
	const isFileScope = Boolean(scope && scope.depth === 0);
	if (!isFileScope && boundary !== null && ![";", "{", "}", "(", ":", "else", "do"].includes(boundary)) return false;
	let nameIndex = index + 1;
	while (tokens[nameIndex] && ["*", "&"].includes(tokens[nameIndex].value)) nameIndex++;
	if (!tokens[nameIndex] || tokens[nameIndex].type !== "identifier") return false;
	if (tokens[nameIndex + 1] && tokens[nameIndex + 1].value === "(") return false;
	return true;
}
/**
 * Finds the semicolon terminating a declaration while ignoring nested expressions.
 * @param {import("./models").Token[]} tokens Token stream.
 * @param {number} start Index of the first declarator token.
 * @returns {number} Semicolon index, closing-delimiter index, or `tokens.length`.
 */
function declarationEnd(tokens, start) {
	let paren = 0, bracket = 0, brace = 0;
	for (let i = start; i < tokens.length; i++) {
		const value = tokens[i].value;
		if (value === "(") paren++;
		else if (value === ")") { if (paren === 0) return i; paren--; }
		else if (value === "[") bracket++;
		else if (value === "]") { if (bracket === 0) return i; bracket--; }
		else if (value === "{") brace++;
		else if (value === "}") { if (brace === 0) return i; brace--; }
		else if (value === ";" && paren === 0 && bracket === 0 && brace === 0) return i;
	}
	return tokens.length;
}
/**
 * Parses one declarator from a comma-separated declaration.
 * Initializer tokens and precise offsets are retained for compile-time-constant diagnostics
 * and the Quick Fix that splits a safe local declaration from its runtime assignment.
 * Pointer variables remain conservatively `unknown`; indexed arrays retain their element type.
 *
 * @param {import("./models").Token[]} part Tokens for one declarator.
 * @param {import("./models").LgcType} type Type token preceding the declarators.
 * @param {import("./models").Scope} scope Enclosing lexical scope.
 * @param {number} visibleFrom First offset at which this declaration is visible.
 * @param {number} declarationOffset Offset of the declared type.
 * @param {object} [declarationInfo={}] Shared statement metadata used by Quick Fix.
 * @returns {import("./models").VariableDeclaration|null} Parsed declaration.
 */
function parseVariableDeclarator(part, type, scope, visibleFrom, declarationOffset, declarationInfo = {}) {
	if (!part.length) return null;
	let index = 0;
	let pointer = false;
	while (part[index] && ["*", "&"].includes(part[index].value)) { pointer = true; index++; }
	while (part[index] && ["const", "volatile"].includes(part[index].value)) index++;
	const nameToken = part[index];
	if (!nameToken || nameToken.type !== "identifier") return null;
	let paren = 0, bracket = 0, brace = 0, initializerIndex = -1;
	for (let i = index + 1; i < part.length; i++) {
		const value = part[i].value;
		if (value === "(") paren++;
		else if (value === ")") paren--;
		else if (value === "[") bracket++;
		else if (value === "]") bracket--;
		else if (value === "{") brace++;
		else if (value === "}") brace--;
		else if (value === "=" && paren === 0 && bracket === 0 && brace === 0) { initializerIndex = i; break; }
	}
	const initializerTokens = initializerIndex >= 0 ? part.slice(initializerIndex + 1) : [];
	const beforeInitializer = part.slice(index + 1, initializerIndex >= 0 ? initializerIndex : part.length);
	const arrayOpenIndex = beforeInitializer.findIndex(item => item.value === "[");
	const isArray = arrayOpenIndex >= 0;
	let arraySizeSpecified = false;
	let arraySize = null;
	let arraySizeTokens = [];
	if (isArray) {
		const arrayCloseIndex = beforeInitializer.findIndex((item, itemIndex) => itemIndex > arrayOpenIndex && item.value === "]");
		arraySizeSpecified = arrayCloseIndex > arrayOpenIndex + 1;
		arraySizeTokens = arrayCloseIndex > arrayOpenIndex
			? beforeInitializer.slice(arrayOpenIndex + 1, arrayCloseIndex) : [];
		if (arraySizeTokens.length === 1 && arraySizeTokens[0].type === "number") {
			const parsedSize = Number(arraySizeTokens[0].value);
			if (Number.isSafeInteger(parsedSize) && parsedSize >= 0) arraySize = parsedSize;
		}
	}
	return new VariableDeclaration({
		name: nameToken.value,
		type: pointer ? "unknown" : type,
		token: nameToken,
		scope,
		visibleFrom,
		declarationOffset,
		initializerTokens,
		initializerEqualsToken: initializerIndex >= 0 ? part[initializerIndex] : null,
		initializerStart: initializerTokens.length ? initializerTokens[0].start : null,
		initializerEnd: initializerTokens.length ? initializerTokens[initializerTokens.length - 1].end : null,
		isArray,
		arraySizeSpecified,
		arraySize,
		arraySizeTokens,
		description: declarationInfo.description || "",
		hasBraceInitializer: isArray && initializerIndex < 0 && beforeInitializer.some(item => item.value === "{"),
		declaratorCount: declarationInfo.declaratorCount || 1,
		declarationSemicolonToken: declarationInfo.semicolonToken || null,
		declarationTypeToken: declarationInfo.typeToken || null,
		isLocal: scope.depth > 0,
		isStatic: declarationInfo.isStatic || false
	});
}
/**
 * Parses file-scope variables, parameters and local declarations into a scope-aware map.
 * Each key maps to an array because identical names may be declared in different functions
 * or in nested blocks. `resolveVariable` later selects the declaration visible at a use site.
 *
 * @param {import("./models").Token[]} tokens Token stream.
 * @param {string} text Original source text.
 * @param {import("./models").LgcFunction[]} functions Parsed functions and prototypes.
 * @returns {Map<string, import("./models").VariableDeclaration[]>} Declarations by name.
 
 * @param {Map<string, import("./models").LgcConstant>} constants Known macros used to classify parsed declarations.
 */
function parseVariables(tokens, text, functions, constants = new Map()) {
	const variables = new Map();
	const scopes = buildLexicalScopes(tokens, text);
	const parameterRanges = [];
	for (const fn of functions) {
		if (fn.paramStartOffset !== undefined && fn.paramEndOffset !== undefined) {
			parameterRanges.push(new ParameterRange(fn.paramStartOffset, fn.paramEndOffset));
		}
		if (fn.bodyOpenOffset === null || fn.bodyOpenOffset === undefined) continue;
		const bodyScope = scopes.find(scope => scope.start === fn.bodyOpenOffset);
		if (!bodyScope) continue;
		for (const param of fn.params || []) {
			if (!param.name) continue;
			const token = tokens.find(item => item.value === param.name && item.start >= fn.paramStartOffset && item.end <= fn.paramEndOffset);
			if (!token) continue;
			addVariable(variables, param.name, new VariableDeclaration({
				name: param.name, type: param.type || "unknown", token, scope: bodyScope,
				visibleFrom: bodyScope.start, declarationOffset: fn.offset, isLocal: true, isParameter: true,
				isArray: Boolean(param.isPointer || param.isArray)
			}));
		}
	}
	for (let i = 0; i < tokens.length; i++) {
		if (!isDeclarationTypePosition(tokens, i, text, parameterRanges, scopes, constants)) continue;
		const aliasValue = constants && constants.get(tokens[i].value) ? String(constants.get(tokens[i].value).value || "").trim() : "";
		const type = TYPE_WORDS.has(tokens[i].value) ? tokens[i].value : aliasValue;
		const nameIndex = i + 1;
		const end = declarationEnd(tokens, nameIndex);
		const parts = splitTokenArguments(tokens, nameIndex, end);
		const declarationScope = innermostScopeAt(scopes, tokens[i].start);
		let qualifierIndex = i - 1;
		let isStatic = false;
		const declarationQualifiers = new Set(["static", "extern", "const", "volatile", "register", "auto"]);
		while (qualifierIndex >= 0 && declarationQualifiers.has(tokens[qualifierIndex].value)) {
			if (tokens[qualifierIndex].value === "static") isStatic = true;
			qualifierIndex--;
		}
		const declarationInfo = {
			declaratorCount: parts.length,
			semicolonToken: tokens[end] && tokens[end].value === ";" ? tokens[end] : null,
			typeToken: tokens[i],
			isStatic,
			description: extractSymbolDescription(text, tokens[i].start,
				tokens[end] && tokens[end].value === ";" ? tokens[end].end : (tokens[end - 1] ? tokens[end - 1].end : tokens[i].end))
		};
		for (const part of parts) {
			const declaration = parseVariableDeclarator(part, type, declarationScope, tokens[i].start, tokens[i].start, declarationInfo);
			if (declaration) addVariable(variables, declaration.name, declaration);
		}
		// All declarators and initializer tokens belong to this one declaration.
		// Skip them as a unit so later operators (including chained `*` expressions)
		// cannot be reconsidered as declaration candidates by the outer scan.
		i = Math.max(i, end - 1);
	}
	return variables;
}
/**
 * Parses object-like and function-like workspace `#define` directives.
 * The replacement text is retained as-is (minus trailing line comments) so the analyser
 * can recursively resolve simple constant macros. Function-like macros are indexed for
 * completion but are not treated as constant expressions when invoked.
 *
 * @param {string} text Complete source text.
 * @param {string} [source="workspace"] Workspace-relative source path used for include visibility.
 * @returns {Map<string, import("./models").LgcConstant>} Workspace preprocessor definitions.
 */
function parseDefines(text, source = "workspace") {
	const result = new Map();
	const pattern = /^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)(?:\(([^)]*)\))?[ \t]*(.*)$/gm;
	let match;
	while ((match = pattern.exec(text)) !== null) {
		const lineEndIndex = text.indexOf("\n", match.index);
		const lineEnd = lineEndIndex < 0 ? text.length : lineEndIndex;
		const replacementStart = match.index + match[0].lastIndexOf(match[3] || "");
		const inlineComments = findCommentRanges(text, match.index, lineEnd);
		const replacementEnd = inlineComments.length ? inlineComments[0].start : lineEnd;
		const value = text.slice(replacementStart, replacementEnd).trim();
		const nameOffset = match.index + match[0].indexOf(match[1]);
		const description = extractSymbolDescription(text, nameOffset, nameOffset, match.index);
		result.set(match[1], new LgcConstant({
			name: match[1], value, params: match[2], nameToken: { value: match[1], start: nameOffset, end: nameOffset + match[1].length },
			definitionOffset: nameOffset,
			description: description || `Workspace preprocessor definition${value ? ` (value: ${value})` : ""}.`,
			source
		}));
	}
	return result;
}
/**
 * Runs the syntax-parsing phase without VS Code dependencies.
 * The returned model contains tokens, function declarations, scoped variables and defines.
 *
 * @param {string} text LGC source text.
 * @param {*} [uri] Optional source URI.
 * @param {(uri: *) => string} [getRelativePath] Optional URI-to-workspace-path resolver.
 * @returns {import("./models").ParsedSource} Parsed source model.
 */
function parseSyntax(text, uri, getRelativePath) {
	const tokens = tokenize(text);
	let source = "workspace";
	if (uri) {
		try {
			source = getRelativePath ? getRelativePath(uri) : (uri.fsPath || uri.path || String(uri));
		} catch (_error) {
			source = uri.fsPath || uri.path || String(uri);
		}
	}
	const parsedFunctions = parseFunctionDeclarations(tokens, text, uri, getRelativePath);
	const constants = parseDefines(text, source);
	const variables = parseVariables(tokens, text, parsedFunctions.functions, constants);
	return new ParsedSource({
		tokens, functions: parsedFunctions.functions, declarationPositions: parsedFunctions.declarationPositions,
		variables, constants, text
	});
}
module.exports = {
	extractSymbolDescription, splitTokenArguments, parseParameter, preprocessorGuardsAt, parseFunctionDeclarations,
	buildLexicalScopes, innermostScopeAt, addVariable, resolveVariable,
	isDeclarationTypePosition, declarationEnd, parseVariableDeclarator,
	parseVariables, parseDefines, parseSyntax
};
