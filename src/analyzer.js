"use strict";

/** @type {typeof import("./language-constants")} */
const { CONTROL_WORDS, TYPE_WORDS } = require("./language-constants");
/** @type {typeof import("./lexer")} */
const { tokenize, findMatching } = require("./lexer");
/** @type {typeof import("./parser")} */
const { splitTokenArguments, resolveVariable } = require("./parser");
/** @type {typeof import("./models")} */
const { LgcFunction } = require("./models");
/** @type {typeof import("./header-symbols")} */
const { isAlwaysAvailableSource, normalizeLgcSource } = require("./header-symbols");
/**
 * @type {Array<{name:string, type:string, isArray:boolean, source:string, description:string}>}
 */
const GLOBAL_VARIABLE_CATALOG = require("../data/global-variables.json");
/** @type {Map<string, import("./models").GlobalVariableCatalogueEntry>} */
const GLOBAL_VARIABLES_BY_NAME = new Map(GLOBAL_VARIABLE_CATALOG.map(item => [item.name, item]));
/** @type {typeof import("./syntax-checks")} */
const {
	CONTINUATION_TOKENS, preprocessorLines, findForLoopIntDeclarations, findMissingSemicolonTokens,
	findForLoopSeparatorErrors, findRepeatedAssignmentTokens, findSemicolonInsideExpressionTokens, findDuplicateDeclarationTokens,
	findEmptyAssignmentTokens, findEmptyControlConditionTokens, findUnsupportedTernaryTokens, findUnsupportedContinueTokens
} = require("./syntax-checks");
/** @type {typeof import("./label-highlighting")} */
const { findMissingGotoTargets } = require("./label-highlighting");
/** @type {typeof import("./mod-support")} */
const {
	findModQualifiedCalls, findModQualifiedReferences, isCallInsideModGuard, findForbiddenModFunctionCalls, modIdToDefine
} = require("./mod-support");

/** @typedef {Map<string, import("./models").VariableDeclaration[]>} VariableMap */
/**
 * A sibling mod declared in the current mod's `depends` or `optional` array.
 * @typedef {object} ModDependencyEntry
 * @property {string} id Dependency mod identifier.
 * @property {boolean} optional Whether the dependency is optional.
 * @property {boolean} exists Whether the sibling mod directory and manifest were found.
 * @property {Map<string, import("./models").LgcFunction>} functions Exported functions from scripts loaded by the dependency.
 * @property {Map<string, import("./models").VariableDeclaration>} variables Exported file-scope variables from scripts loaded by the dependency.
 * @property {string|null} modDirectory Resolved dependency directory, or null when missing.
 */
/**
 * Resolved required and optional dependencies for one mod script.
 * @typedef {object} ModDependencyInfo
 * @property {string} modId Current mod identifier.
 * @property {ModDependencyEntry[]} dependencies Dependency records.
 * @property {string[]} missingRequired Required dependency ids that could not be found.
 */
/**
 * Additional compilation context supplied by the workspace index.
 * @typedef {object} AnalyzerIncludeContext
 * @property {Array<{path:string,by:string,resolvedPath?:string}>} [inheritedIncludes] Transitive include records visible to this document.
 * @property {Array<{includeOffset:number,includes:Array<{path:string,by:string,resolvedPath:string}>}>} [nestedIncludes] Nested include groups used for duplicate-include diagnostics.
 * @property {{isModScript:boolean,modDirectory:string,manifestPath:string,scriptsDirectory:string}} [modInfo] Mod ownership and script classification.
 * @property {Array<{path:string,offset:number,pathOffset:number,pathEnd:number,targetPath:string}>} [modScriptIncludes] Invalid mod-script include directives.
 * @property {Array<{path:string,offset:number,pathOffset:number,pathEnd:number,cycle:string[]}>} [modIncludeCycles] Mod include directives which create a cycle.
 * @property {ModDependencyInfo} [modDependencies] Resolved sibling-mod dependencies.
 */

/**
 * Splits an expression at selected operators, ignoring operators inside nested groups.
 * @param {import("./models").Token[]} tokens Expression token stream.
 * @param {Set<string>} operators Operators to split at nesting depth zero.
 * @returns {import("./models").Token[][]} Expression segments, or `[]` when no split exists.
 */
function splitTopLevel(tokens, operators) {
	const parts = [];
	let start = 0, paren = 0, bracket = 0, brace = 0;
	for (let i = 0; i < tokens.length; i++) {
		const value = tokens[i].value;
		if (value === "(") paren++;
		else if (value === ")") paren--;
		else if (value === "[") bracket++;
		else if (value === "]") bracket--;
		else if (value === "{") brace++;
		else if (value === "}") brace--;
		else if (operators.has(value) && paren === 0 && bracket === 0 && brace === 0) {
			parts.push(tokens.slice(start, i));
			start = i + 1;
		}
	}
	if (parts.length) parts.push(tokens.slice(start));
	return parts;
}

/**
 * Infers the primitive type represented by a simple macro replacement value.
 * Only quoted string/character and numeric literal replacements are classified.
 * Compound macros remain `unknown` unless their complete expression is analysed elsewhere.
 * @param {import("./models").LgcConstant|null|undefined} constant Constant to inspect.
 * @returns {import("./models").LgcType} `int`, `string`, `char` or `unknown`.
 */
function constantExpressionType(constant) {
	if (!constant || constant.value === undefined || constant.value === "") return "unknown";
	const value = String(constant.value).trim();
	if (/^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/.test(value)) return value[0] === '"' ? "string" : "char";
	if (/^[+-]?(?:0[xX][0-9A-Fa-f]+|\d+(?:\.\d+)?)$/.test(value)) return "int";
	return "unknown";
}

/**
 * Checks whether an initializer can be evaluated without reading runtime state.
 * Literals, supported operators, brace arrays and recursively resolvable object-like
 * macros are accepted. Variables, unresolved identifiers and function calls are rejected.
 * Array dimensions therefore require a literal or a known `#define` in the current context.
 *
 * @param {import("./models").Token[]} tokens Initializer expression.
 * @param {Map<string, import("./models").LgcConstant>} constants Known constants/macros.
 * @param {Set<string>} [expansionStack] Macro names currently being expanded (cycle guard).
 * @param {VariableMap} [variables] Known variables, used to distinguish variables from defines.
 * @returns {boolean} Whether the expression is accepted as compile-time constant.
 */
function isCompileTimeConstant(tokens, constants, expansionStack = new Set(), variables) {
	if (!tokens || !tokens.length) return false;
	let list = tokens.slice();
	while (list.length >= 2 && list[0].value === "(" && findMatching(list, 0, "(", ")") === list.length - 1) {
		list = list.slice(1, -1);
	}
	if (list.length >= 2 && list[0].value === "{" && findMatching(list, 0, "{", "}") === list.length - 1) {
		const elements = splitTokenArguments(list, 1, list.length - 1);
		return elements.every(element => isCompileTimeConstant(element, constants, expansionStack, variables));
	}
	const allowedOperators = new Set([
		"+", "-", "*", "/", "%", "<<", ">>", "&", "|", "^", "~", "!",
		"<", ">", "<=", ">=", "==", "!=", "&&", "||", "?", ":", "(", ")"
	]);
	for (let i = 0; i < list.length; i++) {
		const token = list[i];
		if (["number", "string", "char"].includes(token.type)) continue;
		if (token.type === "identifier") {
			const isTypeCast = TYPE_WORDS.has(token.value) && list[i - 1] && list[i - 1].value === "(" &&
				list[i + 1] && list[i + 1].value === ")";
			if (isTypeCast) continue;
			if (variables && resolveVariable(variables, token.value, token.start)) return false;
			if (list[i + 1] && list[i + 1].value === "(") return false;
			const constant = constants && constants.get(token.value);
			if (!constant || constant.value === undefined || constant.value === "" || expansionStack.has(token.value)) return false;
			const nextStack = new Set(expansionStack);
			nextStack.add(token.value);
			if (!isCompileTimeConstant(tokenize(String(constant.value)), constants, nextStack, variables)) return false;
			continue;
		}
		if (["{", "}", "[", "]", ","].includes(token.value)) continue;
		if (!allowedOperators.has(token.value)) return false;
	}
	return true;
}

/**
 * Infers workspace function return types only when every observed return expression agrees.
 * Inference is intentionally conservative: mixed, missing or unknown return expressions
 * do not produce a guessed result. A small number of passes allows calls to functions whose
 * return types were inferred earlier in the same document to flow into their callers.
 *
 * @param {import("./models").LgcFunction[]} functions Functions declared in the document.
 * @param {import("./models").Token[]} tokens Document token stream.
 * @param {VariableMap} variables Scope-aware variable declarations.
 * @param {Map<string, import("./models").LgcConstant>} constants Known constants/macros.
 * @param {Array<object>} [functionCatalog=[]] Bundled engine/helper function definitions.
 
 * @returns {void} Adds any function-name collision diagnostics to the provided list.
 */
function inferFunctionReturnTypes(functions, tokens, variables, constants, functionCatalog = []) {
	const functionMap = new Map(functionCatalog.map(item => {
		const fn = item instanceof LgcFunction ? item : new LgcFunction(item);
		return [fn.name, fn];
	}));
	for (const fn of functions) {
		const catalogFunction = functionMap.get(fn.name);
		const catalogOwnsSource = catalogFunction && isAlwaysAvailableSource(catalogFunction.source) &&
			normalizeLgcSource(catalogFunction.source) === normalizeLgcSource(fn.source);
		if ((!fn.external || !functionMap.has(fn.name)) && !catalogOwnsSource) functionMap.set(fn.name, fn);
	}
	for (let pass = 0; pass < 3; pass++) {
		let changed = false;
		for (const fn of functions) {
			if (fn.returnType !== "unknown" || fn.bodyOpenOffset === null || fn.bodyOpenOffset === undefined ||
				fn.bodyCloseOffset === null || fn.bodyCloseOffset === undefined) continue;
			const returns = [];
			for (let i = 0; i < tokens.length; i++) {
				if (tokens[i].start <= fn.bodyOpenOffset || tokens[i].start >= fn.bodyCloseOffset || tokens[i].value !== "return") continue;
				let end = i + 1, paren = 0, bracket = 0;
				for (; end < tokens.length; end++) {
					const value = tokens[end].value;
					if (value === "(") paren++;
					else if (value === ")") paren--;
					else if (value === "[") bracket++;
					else if (value === "]") bracket--;
					if (value === ";" && paren === 0 && bracket === 0) break;
				}
				const expression = tokens.slice(i + 1, end);
				returns.push(expression.length ? expressionType(expression, variables, functionMap, constants, expression[0].start) : "void");
			}
			if (!returns.length || returns.some(type => type === "unknown")) continue;
			const inferred = returns[0];
			if (returns.every(type => type === inferred)) {
				fn.returnType = inferred;
				fn.returnTypeSource = "inferred from return statements";
				functionMap.set(fn.name, fn);
				changed = true;
			}
		}
		if (!changed) break;
	}
}

/**
 * Conservatively infers the primitive type of a supported LGC expression.
 * Literal types are exact; identifiers resolve through lexical scopes, constants or known
 * functions; array indexing preserves the declared element type; and supported arithmetic,
 * comparisons and string concatenation infer their common result types. Pointer-like,
 * engine-specific or otherwise ambiguous expressions deliberately remain `unknown`.
 *
 * @param {import("./models").Token[]} tokens Tokens forming the expression.
 * @param {VariableMap} variables Visible variable declarations.
 * @param {Map<string, import("./models").LgcFunction>} functions Known function signatures.
 * @param {Map<string, import("./models").LgcConstant>} constants Known constants/macros.
 * @param {number} [offset] Offset used to resolve identifiers; defaults to the first token.
 * @returns {import("./models").LgcType} Best-known primitive expression type.
 */
function expressionType(tokens, variables, functions, constants, offset) {
	if (!tokens || !tokens.length) return "unknown";
	let list = tokens.slice();
	const expressionOffset = offset === undefined ? list[0].start : offset;
	while (list.length >= 2 && list[0].value === "(" && findMatching(list, 0, "(", ")") === list.length - 1) list = list.slice(1, -1);
	if (!list.length || list[0].value === "&" || list[0].value === "*") return "unknown";
	if (list[0].value === "(" && list[1] && TYPE_WORDS.has(list[1].value) && list[2] && list[2].value === ")" && list.length > 3) return list[1].value;
	if (list[0].type === "identifier" && list[1] && list[1].value === "[") {
		const close = findMatching(list, 1, "[", "]");
		if (close === list.length - 1) {
			const variable = resolveVariable(variables, list[0].value, list[0].start);
			return variable ? (variable.type || "unknown") : "unknown";
		}
	}
	if (list.length >= 2 && list[0].type === "identifier" && list[1].value === "(") {
		const close = findMatching(list, 1, "(", ")");
		if (close === list.length - 1) {
			const fn = functions.get(list[0].value);
			return fn ? (fn.returnType || "unknown") : "unknown";
		}
	}
	if (list.length === 1) {
		const token = list[0];
		if (token.type === "string") return "string";
		if (token.type === "char") return "char";
		if (token.type === "number") return "int";
		if (token.type === "identifier") {
			const variable = resolveVariable(variables, token.value, token.start === undefined ? expressionOffset : token.start);
			if (variable) return variable.type || "unknown";
			const constant = constants.get(token.value);
			if (constant) return constantExpressionType(constant);
			const fn = functions.get(token.value);
			if (fn) return fn.returnType || "unknown";
			if (token.value === "sizeof") return "int";
		}
		return "unknown";
	}
	if (["+", "-", "!", "~", "++", "--"].includes(list[0].value) && list.length > 1) {
		if (list[0].value === "!" || list[0].value === "~") return "int";
		const operandType = expressionType(list.slice(1), variables, functions, constants, list[1].start);
		return operandType === "int" || operandType === "char" ? "int" : "unknown";
	}
	if (splitTopLevel(list, new Set(["==", "!=", "<", ">", "<=", ">=", "&&", "||"])).length) return "int";
	const plusParts = splitTopLevel(list, new Set(["+"]));
	if (plusParts.length) {
		const types = plusParts.map(part => expressionType(part, variables, functions, constants, part[0] ? part[0].start : expressionOffset));
		// LGC concatenates string and numeric operands implicitly. Once any operand is
		// a string, the complete addition expression is inferred as a string.
		if (types.includes("string")) return "string";
		if (types.every(type => type === "int" || type === "char")) return "int";
		return "unknown";
	}
	const arithmeticParts = splitTopLevel(list, new Set(["-", "*", "/", "%", "<<", ">>", "&", "|", "^"]));
	if (arithmeticParts.length) {
		const types = arithmeticParts.map(part => expressionType(part, variables, functions, constants, part[0] ? part[0].start : expressionOffset));
		return types.every(type => type === "int" || type === "char") ? "int" : "unknown";
	}
	if (["!", "~", "++", "--"].includes(list[0].value) || ["++", "--"].includes(list[list.length - 1].value)) return "int";
	if (list.some(token => token.type === "string")) return "string";
	return "unknown";
}

/**
 * Applies the analyser's known primitive compatibility rule.
 * `int` and `char` are compatible numeric types; `string` is not implicitly converted.
 * Unknown types are handled by callers and are not passed here as a positive match.
 * @param {import("./models").LgcType} expected Declared parameter/variable type.
 * @param {import("./models").LgcType} actual Inferred expression type.
 * @returns {boolean} Whether the two known types are compatible.
 */
function areTypesCompatible(expected, actual) {
	if (expected === actual) return true;
	return (expected === "int" && actual === "char") || (expected === "char" && actual === "int");
}

/**
 * Creates a source diagnostic from a token range and attaches the LGC diagnostic code.
 * @param {*} VSCODE VS Code API namespace.
 * @param {*} document VS Code text document.
 * @param {{start:number, end?:number}} token Source offsets; `end` may be omitted for identifiers.
 * @param {string} message User-facing diagnostic message including explanation/fix where relevant.
 * @param {*} severity VS Code diagnostic severity.
 * @param {string} [code] Stable diagnostic code used by Quick Fix providers.
 * @param {*} [data] Optional diagnostic metadata.
 * @returns {*} VS Code `Diagnostic` instance.
 */
function diagnostic(VSCODE, document, token, message, severity, code, data) {
	const start = document.positionAt(token.start);
	const end = document.positionAt(token.end);
	const result = new VSCODE.Diagnostic(new VSCODE.Range(start, end), message, severity);
	result.source = "Locoland LGC";
	if (code) result.code = code;
	if (data !== undefined) result.data = data;
	return result;
}

/** Returns a stable parameter-type key used to detect unsupported overloads.
 * Pointer and array declarators are part of the signature, not just decoration.
 * @param {import("./models").LgcFunction} fn Function signature whose parameter types are inspected.
 * @returns {string} Stable key formed from ordered primitive and declarator types.
 */
function functionParameterKey(fn) {
	return (fn.params || []).map(param => `${param.type || "unknown"}${param.isPointer ? "*" : param.isArray ? "[]" : ""}`).join(",");
}
/** Normalises a workspace-relative source path without discarding its parent directories. 
 * @param {string} source Workspace-relative or absolute source path.
 * @returns {string} Stable key formed from the ordered parameter types.
 */
function normalizeWorkspaceSourcePath(source) {
	return String(source || "").replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}
/** Returns whether a parsed function entry owns a braced implementation. 
 * @param {import("./models").LgcFunction} fn Function signature whose parameter types are inspected.
 * @returns {boolean} Whether the source paths identify the same standard declaration.
 */
function hasFunctionBody(fn) { return fn.bodyOpenOffset !== null && fn.bodyOpenOffset !== undefined; }
/** Checks whether a declaration is guarded by `#ifndef` for the same function name. 
 * @param {import("./models").LgcFunction} fn Function signature whose parameter types are inspected.
 * @param {string} name Candidate function identifier.
 * @returns {boolean} Whether the source paths identify the same standard declaration.
 */
function isConditionalFallback(fn, name) { return (fn.preprocessorGuards || []).includes(name); }
/**
 * Identifies a compatible prototype/definition pair that is not a name collision.
 * Parameter types must match; an unknown return type is accepted as incomplete metadata.
 
 * @param {import("./models").LgcFunction} left First function declaration.
 * @param {import("./models").LgcFunction} right Second function declaration.
 * @returns {boolean} Whether the source paths identify the same standard declaration.
 */
function isCompatibleForwardDeclarationPair(left, right) {
	const sameParameters = functionParameterKey(left) === functionParameterKey(right);
	const leftReturn = left.returnType || "unknown";
	const rightReturn = right.returnType || "unknown";
	const compatibleReturns = leftReturn === "unknown" || rightReturn === "unknown" || leftReturn === rightReturn;
	return sameParameters && compatibleReturns && (!hasFunctionBody(left) || !hasFunctionBody(right));
}

/**
 * Finds why a function name is unavailable in LGC's single-name function namespace.
 * Detects engine API collisions, duplicate definitions, parameter-list overloads,
 * return-type conflicts and same-name definitions in other indexed workspace files.
 * Conditional `#ifndef NAME` fallbacks and compatible prototype/definition pairs are ignored.
 *
 * @param {import("./models").LgcFunction} fn Function entry being checked.
 * @param {import("./models").ParsedSource} parsed Current document parse.
 * @param {Array<object>} [functionCatalog=[]] Bundled engine and helper function entries.
 * @param {Map<string, import("./models").LgcFunction[]>} [workspaceFunctionEntries] All workspace declarations by name.
 * @returns {string|null} Human-readable collision reason, or `null` when the name is available.
 
 * @param {Array<{path:string, offset:number}>} includes Include paths and their source offsets, in directive order.
 */
function functionCollisionReason(fn, parsed, functionCatalog = [], workspaceFunctionEntries = new Map(), includes = []) {
	// Every record in data/functions.json is part of the bundled standard API catalogue.
	// Do not re-filter it by `source` here: old catalogue fixtures and consumer-provided
	// catalogue subsets may omit source metadata, but the function name is still reserved.
	const catalogueEntries = Array.isArray(functionCatalog)
		? functionCatalog
		: functionCatalog && typeof functionCatalog.values === "function"
			? [...functionCatalog.values()]
			: [];
	const engineFunction = catalogueEntries.find(item => item && item.name === fn.name);
	const uriPath = fn.uri && (fn.uri.fsPath || fn.uri.path || fn.uri.toString && fn.uri.toString()) || "";
	// Catalogue sources are stored by filename. Opening that source file is not a user
	// redefinition, even when the file is outside the configured game-root workspace.
	const sourceCandidates = [fn.source, uriPath].filter(Boolean);
	const sameCatalogSource = Boolean(engineFunction && sourceCandidates.some(source =>
		normalizeLgcSource(source) === normalizeLgcSource(engineFunction.source)));
	// An extern declaration is the authoritative signature for subsequent call checks.
	// It may intentionally refine an engine catalogue entry and is never a definition collision.
	if (fn.external) return null;
	if (engineFunction && !sameCatalogSource) return "the standard header already provides a function with this name";
	/**
	 * @param {import("./models").LgcFunction} item Candidate declaration to compare with the bundled API entry.
	 * @returns {boolean} Whether the source paths identify the same standard declaration.
	 */
	const isVisibleOtherDeclaration = item => {
		if (!item || item.external) return false;
		if (item.uri && fn.uri && item.uri.toString() === fn.uri.toString()) return false;
		if (normalizeWorkspaceSourcePath(item.source) === normalizeWorkspaceSourcePath(fn.source)) return false;
		if (engineFunction && normalizeLgcSource(item.source) === normalizeLgcSource(engineFunction.source) && sameCatalogSource) return false;
		const source = item.source || "";
		return isAlwaysAvailableSource(source) || isFunctionSourceIncluded(source, includes, fn.offset);
	};
	const sameName = parsed.functions.filter(item => item.name === fn.name &&
		(item === fn || (!isConditionalFallback(item, fn.name) && !isConditionalFallback(fn, fn.name))));
	if (sameName.length <= 1) {
		const otherEntries = workspaceFunctionEntries.get(fn.name) || [];
		const other = otherEntries.find(item => isVisibleOtherDeclaration(item) && !isConditionalFallback(item, fn.name) &&
			!isCompatibleForwardDeclarationPair(fn, item));
		return other ? `another included script already declares this function (${other.source || "workspace"})` : null;
	}
	const definitions = sameName.filter(hasFunctionBody);
	const signatureKeys = new Set(sameName.map(functionParameterKey));
	const returnTypes = new Set(sameName.map(item => item.returnType || "unknown").filter(type => type !== "unknown"));
	if (signatureKeys.size > 1) return "the name is already declared with a different parameter list (function overloading is unsupported)";
	if (returnTypes.size > 1) return "the name is already declared with a different return type";
	if (definitions.length > 1) return "another definition with the same name already exists in this file";
	const otherEntries = workspaceFunctionEntries.get(fn.name) || [];
	const other = otherEntries.find(item => isVisibleOtherDeclaration(item) && !isConditionalFallback(item, fn.name) &&
		!isCompatibleForwardDeclarationPair(fn, item));
	return other ? `another included script already declares this function (${other.source || "workspace"})` : null;
}

/**
 * Explains the first runtime-dependent or unresolved token in a rejected initializer.
 * The message is paired with a suggested declaration-then-assignment rewrite.
 * @param {import("./models").VariableDeclaration} declaration Variable declaration under analysis.
 * @param {Map<string, import("./models").LgcConstant>} constants Known constants/macros.
 * @param {VariableMap} variables Scope-aware variable declarations.
 * @param {Map<string, import("./models").LgcFunction>} functions Known functions.
 * @returns {string} Concise reason suitable for a VS Code diagnostic.
 */
function explainNonConstantInitializer(declaration, constants, variables, functions) {
	for (let i = 0; i < declaration.initializerTokens.length; i++) {
		const token = declaration.initializerTokens[i];
		if (token.type !== "identifier") continue;
		if (resolveVariable(variables, token.value, token.start)) return `'${token.value}' is a runtime variable`;
		if (declaration.initializerTokens[i + 1] && declaration.initializerTokens[i + 1].value === "(") {
			return functions && functions.has(token.value)
				? `function call '${token.value}()' is evaluated at runtime`
				: `call expression '${token.value}()' is evaluated at runtime`;
		}
		if (constants && constants.has(token.value)) continue;
		if (/^[A-Z_][A-Z0-9_]*$/.test(token.value)) continue;
		if (!TYPE_WORDS.has(token.value)) return `'${token.value}' is not a known compile-time constant`;
	}
	return "the expression contains an operation or value that cannot be resolved at compile time";
}

/**
 * Finds primitive type keywords repeated after a comma in a single declaration.
 * LGC declarations use one type followed by comma-separated names (`int a, b;`),
 * not a repeated type per declarator (`int a, int b;`).
 * @param {import("./models").Token[]} tokens Semantic token stream.
 * @param {string} sourceText Source text used to ignore preprocessor directives.
 * @param {import("./models").LgcFunction[]} [functions=[]] Function declarations used to exclude typed parameter lists.
 * @returns {Array<{typeToken: import("./models").Token, nameToken: import("./models").Token}>}
 */
function findRepeatedDeclaratorTypes(tokens, sourceText = "", functions = []) {
	const ignoredLines = sourceText ? preprocessorLines(tokens, sourceText) : new Set();
	const result = [];
	const primitiveTypes = new Set(["int", "string", "char"]);
	for (let i = 1; i < tokens.length - 1; i++) {
		if (tokens[i - 1].value !== "," || !primitiveTypes.has(tokens[i].value) || ignoredLines.has(tokens[i].line)) continue;
		if (functions.some(fn => tokens[i].start >= fn.paramStartOffset && tokens[i].start <= fn.paramEndOffset)) continue;
		const nameToken = tokens[i + 1];
		if (!nameToken || nameToken.type !== "identifier") continue;
		let start = i - 2;
		while (start >= 0) {
			const value = tokens[start].value;
			if ([";", "{", "}"].includes(value)) break;
			if (value === "(" && tokens[start - 1]?.value === "for") break;
			start--;
		}
		let firstTypeIndex = start + 1;
		while (tokens[firstTypeIndex] && ["static", "extern", "const", "volatile", "register", "auto"].includes(tokens[firstTypeIndex].value)) firstTypeIndex++;
		const firstType = tokens[firstTypeIndex];
		const firstName = tokens[firstTypeIndex + 1];
		// A function header can begin with the same primitive return type, but its name
		// is followed by `(` rather than a declarator separator.
		const looksLikeVariableDeclaration = firstType && primitiveTypes.has(firstType.value) &&
			firstName && firstName.type === "identifier" && tokens[firstTypeIndex + 2]?.value !== "(";
		if (looksLikeVariableDeclaration) result.push({ typeToken: tokens[i], nameToken });
	}
	return result;
}

/**
 * Finds declarations that begin with a type-like identifier unsupported by LGC.
 * This catches explicit C-like types such as `bool a;` without treating ordinary
 * value expressions or function calls as declarations.
 * @param {import("./models").Token[]} tokens Semantic token stream.
 * @param {string} sourceText Source text used to ignore preprocessor directives.
 * @returns {Array<{typeToken: import("./models").Token, nameToken: import("./models").Token}>}
 
 * @param {Map<string, import("./models").LgcConstant>} constants Known constants used when resolving initializer expressions.
 * @param {VariableMap} knownVariables Variables already visible while parsing the declaration stream.
 */
function findUnsupportedTypeDeclarations(tokens, sourceText = "", constants = new Map(), knownVariables = new Map()) {
	const ignoredLines = sourceText ? preprocessorLines(tokens, sourceText) : new Set();
	const primitiveTypes = new Set(["int", "string", "char", "void"]);
	const qualifiers = new Set(["static", "extern", "const", "volatile", "register", "auto"]);
	const blocked = new Set([
		"return", "if", "else", "for", "while", "do", "switch", "case", "break", "continue",
		"goto", "sizeof", "extern", "static", "const", "volatile", "register", "auto"
	]);
	const result = [];
	for (let i = 0; i < tokens.length - 1; i++) {
		const token = tokens[i];
		if (token.type !== "identifier" || primitiveTypes.has(token.value) || blocked.has(token.value) || ignoredLines.has(token.line)) continue;
		// A project #define can be a type alias (for example MESSAGE_FONT_X -> int).
		// Known constants and already-declared variables are values, not candidate types.
		if (constants && constants.has(token.value)) continue;
		if (knownVariables && typeof knownVariables.has === "function" &&
			knownVariables.has(token.value) && resolveVariable(knownVariables, token.value, token.start)) continue;
		let nameIndex = i + 1;
		while (tokens[nameIndex] && ["*", "&", "const", "volatile"].includes(tokens[nameIndex].value)) nameIndex++;
		const nameToken = tokens[nameIndex];
		if (!nameToken || nameToken.type !== "identifier") continue;
		let previous = i - 1;
		while (previous >= 0 && qualifiers.has(tokens[previous].value)) previous--;
		const boundary = previous < 0 ? null : tokens[previous].value;
		if (![null, ";", "{", "}", "(", ","].includes(boundary)) continue;
		// Require a declarator-shaped suffix. Without this guard, `if (dx*dx ... )`
		// looks like an unknown type `dx` followed by a pointer declarator `dx`.
		// After an identifier, a declaration must terminate, start an initializer,
		// continue another declarator, or specify an array suffix that does so.
		let suffixIndex = nameIndex + 1;
		while (tokens[suffixIndex]?.value === "[") {
			const close = findMatching(tokens, suffixIndex, "[", "]");
			if (close < 0) break;
			suffixIndex = close + 1;
		}
		const suffix = tokens[suffixIndex]?.value;
		if (![";", "=", ","].includes(suffix)) continue;
		// Ordinary variables at expression starts (notably the left operand of `x*x`)
		// must never be reclassified as unsupported types.
		if (knownVariables && typeof knownVariables.has === "function" &&
			knownVariables.has(token.value) && resolveVariable(knownVariables, token.value, token.start)) continue;
		result.push({ typeToken: token, nameToken });
	}
	return result;
}

/**
 * Extracts source-level include directives in lexical order.
 * @param {string} sourceText Complete source text.
 * @returns {Array<{path:string, offset:number, pathOffset:number, pathEnd:number}>} Include paths and source ranges.
 */
function parseIncludeDirectives(sourceText) {
	const result = [];
	const pattern = /^[ \t]*#[ \t]*include[ \t]*[<"]([^">]+)[>"][^\r\n]*$/gm;
	let match;
	while ((match = pattern.exec(sourceText)) !== null) {
		const pathOffset = match.index + match[0].indexOf(match[1]);
		result.push({
			path: match[1].replace(/\\+/g, "/").replace(/^\.\//, ""),
			offset: match.index,
			pathOffset,
			pathEnd: pathOffset + match[1].length
		});
	}
	return result;
}

/**
 * Checks whether an indexed function source corresponds to a preceding include directive.
 * Matching accepts the exact workspace-relative path or a path suffix because include
 * directives are commonly written relative to the including script's directory.
 * @param {string} functionSource Function metadata's source path.
 * @param {{path:string,offset:number}[]} includes Directives in the current file.
 * @param {number} callOffset Call-site offset.
 * @returns {boolean} Whether the function's source has been included before this call.
 */
function isFunctionSourceIncluded(functionSource, includes, callOffset) {
	const source = String(functionSource || "").replace(/\\/g, "/").replace(/^\.\//, "");
	if (!source) return false;
	const sourceKey = source.toLowerCase();
	return includes.some(include => {
		if (include.offset > callOffset) return false;
		const path = include.path.replace(/\\/g, "/").replace(/^\.\//, "");
		const pathKey = path.toLowerCase();
		const sourceName = sourceKey.split("/").pop();
		const includeName = pathKey.split("/").pop();
		// File systems used by Locoland modding workflows may be case-insensitive;
		// function identifiers remain case-sensitive in the resolver itself.
		return sourceKey === pathKey || sourceKey.endsWith(`/${pathKey}`) || pathKey.endsWith(`/${sourceKey}`) ||
			((!sourceKey.includes("/") || !pathKey.includes("/")) && sourceName === includeName);
	});
}

/**
 * Returns whether a workspace or catalogue #define is visible at a document location.
 * Definitions parsed from the current file are always visible in that file. Other definitions
 * must come from the standard header closure or a source included before the use site.
 * @param {import("./models").LgcConstant} constant Constant metadata to resolve.
 * @param {import("./models").ParsedSource} parsed Current document parse.
 * @param {Array<{path:string,offset:number}>} includes Include paths and offsets.
 * @param {number} [useOffset=Number.MAX_SAFE_INTEGER] Identifier use offset.
 * @returns {boolean} Whether the #define is available at the requested location.
 */
function isConstantVisible(constant, parsed, includes = [], useOffset = Number.MAX_SAFE_INTEGER) {
	if (!constant || !constant.name) return false;
	const local = parsed && parsed.constants && parsed.constants.get(constant.name);
	if (local === constant) return true;
	return isAlwaysAvailableSource(constant.source) || isFunctionSourceIncluded(constant.source, includes, useOffset);
}

/**
 * Returns whether a catalogue entry comes from a source loaded by `header.lgc`.
 * This deliberately relies only on the catalogue `source` field. Numeric IDs,
 * legacy status, and individual function names never grant global visibility.
 * @param {object} item Catalogue function metadata.
 * @returns {boolean} Whether the function is globally visible through the standard header.
 */
function isAlwaysAvailableFunction(item) {
	return Boolean(item && (isAlwaysAvailableSource(item.source) || item.category === "OpenLocoland API"));
}

/**
 * Resolves the best function declaration visible at a call site.
 * Functions whose catalogue source is included by `header.lgc` are always visible; user
 * functions must be declared earlier in this document or come from a file included before
 * the call. Exact identifier casing is used.
 * @param {string} name Function identifier as written at the call site.
 * @param {import("./models").Token} callToken Call-site identifier token.
 * @param {import("./models").ParsedSource} parsed Current parsed document.
 * @param {Map<string, import("./models").LgcFunction>} functions Merged function map.
 * @param {Array<object>} functionCatalog Bundled engine and helper catalogue.
 * @param {Map<string, import("./models").LgcFunction[]>} workspaceFunctionEntries Workspace function declarations.
 * @param {{path:string,offset:number}[]} includes Current document include directives.
 * @returns {import("./models").LgcFunction|null} A visible declaration, or `null`.
 */
function resolveVisibleFunction(name, callToken, parsed, functions, functionCatalog = [], workspaceFunctionEntries = new Map(), includes = []) {
	const local = (parsed.functions || []).filter(fn => fn.name === name && fn.offset <= callToken.start)
		.sort((a, b) => b.offset - a.offset);
	const localExternal = local.find(fn => fn.external);
	if (localExternal) return localExternal;
	const indexedExternal = (workspaceFunctionEntries.get(name) || []).find(fn => fn && fn.external &&
		(isAlwaysAvailableSource(fn.source) || isFunctionSourceIncluded(fn.source, includes, callToken.start)));
	if (indexedExternal) return indexedExternal;

	const engine = functionCatalog.find(item => item.name === name && isAlwaysAvailableFunction(item));
	if (engine) return engine instanceof LgcFunction ? engine : new LgcFunction(engine);
	if (local.length) return local[0];

	const candidates = [];
	const indexed = workspaceFunctionEntries.get(name) || [];
	candidates.push(...indexed);
	const mapped = functions.get(name);
	if (mapped) candidates.push(mapped);
	candidates.push(...functionCatalog.filter(item => item.name === name));
	const seen = new Set();
	for (const item of candidates) {
		const fn = item instanceof LgcFunction ? item : new LgcFunction(item);
		const key = `${fn.name}:${fn.source || ""}:${fn.offset ?? ""}`;
		if (seen.has(key)) continue;
		seen.add(key);
		if (isAlwaysAvailableFunction(fn) || isFunctionSourceIncluded(fn.source, includes, callToken.start)) return fn;
	}
	return null;
}

/**
 * Builds the semantic variable map by combining lexical declarations with the
 * small set of game globals that are available to every level script.
 * Synthetic globals occupy the file scope and are visible from offset zero;
 * local declarations still win because their lexical scopes are deeper.
 * @param {Map<string, import("./models").VariableDeclaration[]>} parsedVariables Parsed declarations.
 * @param {number} sourceLength Current document length.
 * @returns {VariableMap} Combined variable map for analysis.
 */
function createAnalysisVariableMap(parsedVariables = new Map(), sourceLength = 0) {
	const result = new Map();
	for (const [name, entries] of parsedVariables) result.set(name, Array.isArray(entries) ? entries.slice() : [entries]);
	const globalScope = { id: -1, parent: null, start: 0, end: Math.max(sourceLength, Number.MAX_SAFE_INTEGER), depth: 0 };
	for (const item of GLOBAL_VARIABLE_CATALOG) {
		if (!result.has(item.name)) result.set(item.name, []);
		result.get(item.name).push({
			name: item.name,
			type: item.type || "unknown",
			isArray: Boolean(item.isArray),
			token: { type: "identifier", value: item.name, start: -1, end: -1, line: 0 },
			scope: globalScope,
			visibleFrom: 0,
			declarationOffset: -1,
			initializerTokens: [],
			initializerEqualsToken: null,
			isLocal: false,
			isStatic: false,
			source: item.source
		});
	}
	return result;
}

/**
 * Checks whether a file-scope variable from another indexed source is visible here.
 * Standard-header sources are available everywhere; other sources require a preceding include.
 * @param {string} name Variable name.
 * @param {Map<string, object[]>} workspaceVariableEntries Workspace global declarations.
 * @param {{path:string,offset:number}[]} includes Current include directives.
 * @param {number} useOffset Identifier use offset.
 * @returns {boolean} Whether an indexed global variable is visible.
 */
function hasVisibleWorkspaceGlobalVariable(name, workspaceVariableEntries, includes, useOffset) {
	if (GLOBAL_VARIABLES_BY_NAME.has(name)) return true;
	const entries = workspaceVariableEntries.get(name) || [];
	return entries.some(entry => {
		const source = entry && (entry.source || entry.declaration?.source);
		return isAlwaysAvailableSource(source) || isFunctionSourceIncluded(source, includes, useOffset);
	});
}

/**
 * Extracts macro names guaranteed to be defined in each conditional-preprocessor branch.
 * This recognises positive `#ifdef NAME`, `#if defined(NAME)` and simple `#if NAME`
 * conditions, including their inverse branches and nested `#elif` chains.
 *
 * @param {string} sourceText Complete source text.
 * @param {Set<number>} [directiveLines] Physical lines already identified as real preprocessor directives.
 * @returns {Array<Set<string>>} Macro names guaranteed to exist on each zero-based source line.
 */
function preprocessorDefinedSymbolsByLine(sourceText, directiveLines) {
	const lines = String(sourceText || "").split(/\r?\n/);
	const result = Array.from({ length: lines.length }, () => new Set());
	const stack = [];
	const parseCondition = (kind, expression) => {
		const trueSymbols = new Set();
		const falseSymbols = new Set();
		const namePattern = /^[A-Za-z_]\w*$/;
		const definedPattern = /^defined\s*(?:\(\s*([A-Za-z_]\w*)\s*\)|([A-Za-z_]\w*))$/;
		const notDefinedPattern = /^!\s*defined\s*(?:\(\s*([A-Za-z_]\w*)\s*\)|([A-Za-z_]\w*))$/;
		const value = String(expression || "").trim().replace(/^\(\s*(.*?)\s*\)$/, "$1");
		if (kind === "ifdef" || kind === "ifndef") {
			const match = value.match(/^([A-Za-z_]\w*)/);
			if (match) (kind === "ifdef" ? trueSymbols : falseSymbols).add(match[1]);
			return { trueSymbols, falseSymbols };
		}
		const notDefined = value.match(notDefinedPattern);
		if (notDefined) {
			falseSymbols.add(notDefined[1] || notDefined[2]);
			return { trueSymbols, falseSymbols };
		}
		const defined = value.match(definedPattern);
		if (defined) {
			trueSymbols.add(defined[1] || defined[2]);
			return { trueSymbols, falseSymbols };
		}
		if (kind === "if" || kind === "elif") {
			if (namePattern.test(value)) trueSymbols.add(value);
			const conjunction = value.split(/\s*&&\s*/);
			if (conjunction.length > 1 && conjunction.every(part => definedPattern.test(part.trim()))) {
				for (const part of conjunction) {
					const match = part.trim().match(definedPattern);
					trueSymbols.add(match[1] || match[2]);
				}
			}
		}
		return { trueSymbols, falseSymbols };
	};
	for (let line = 0; line < lines.length; line++) {
		const directive = (!directiveLines || directiveLines.has(line))
			? lines[line].match(/^\s*#\s*(if|ifdef|ifndef|elif|else|endif)\b\s*(.*)$/) : null;
		if (directive) {
			const kind = directive[1];
			if (["if", "ifdef", "ifndef"].includes(kind)) {
				const condition = parseCondition(kind, directive[2]);
				stack.push({ priorFalseSymbols: condition.falseSymbols, currentSymbols: condition.trueSymbols });
			} else if (kind === "elif" && stack.length) {
				const frame = stack[stack.length - 1];
				const condition = parseCondition(kind, directive[2]);
				frame.currentSymbols = new Set([...frame.priorFalseSymbols, ...condition.trueSymbols]);
				for (const name of condition.falseSymbols) frame.priorFalseSymbols.add(name);
			} else if (kind === "else" && stack.length) {
				stack[stack.length - 1].currentSymbols = new Set(stack[stack.length - 1].priorFalseSymbols);
			} else if (kind === "endif" && stack.length) {
				stack.pop();
			}
		}
		for (const frame of stack) {
			for (const name of frame.currentSymbols) result[line].add(name);
		}
	}
	return result;
}

/**
 * Finds identifier tokens that are used as values but have no visible variable/constant
 * declaration. Keywords, function names, member names, declarations and likely external
 * uppercase build macros are excluded to keep the diagnostic conservative.
 * @param {import("./models").Token[]} tokens Semantic token stream.
 * @param {import("./models").ParsedSource} parsed Current parsed document.
 * @param {Map<string, import("./models").LgcConstant>} constants Known constants/macros.
 * @param {Map<string, import("./models").LgcFunction>} functions Known function names.
 * @param {string} sourceText Complete source text.
 * @param {Set<number>} [excludedOffsets] Token offsets owned by a separate declaration diagnostic.
 * @param {Map<string, object[]>} [workspaceVariableEntries] Indexed file-scope declarations from workspace files.
 * @param {{path:string,offset:number}[]} [includes] Include directives in the current document.
 * @returns {import("./models").Token[]} Unresolved value identifiers.
 */
function findUnknownValueIdentifiers(tokens, parsed, constants, functions, sourceText, excludedOffsets = new Set(), workspaceVariableEntries = new Map(), includes = parseIncludeDirectives(sourceText)) {
	const variables = parsed.variables || new Map();
	const ignoredLines = preprocessorLines(tokens, sourceText);
	const conditionallyDefinedByLine = preprocessorDefinedSymbolsByLine(sourceText, ignoredLines);
	const declarationOffsets = new Set(parsed.declarationPositions || []);
	for (const entries of variables.values()) {
		for (const entry of Array.isArray(entries) ? entries : [entries]) {
			if (entry && entry.token) declarationOffsets.add(entry.token.start);
		}
	}
	const keywords = new Set([
		"return", "if", "else", "for", "while", "do", "switch", "case", "break", "continue",
		"goto", "sizeof", "true", "false", "TRUE", "FALSE", "NULL", "null"
	]);
	const valueBefore = new Set([
		"=", "(", ",", "return", "case", "+", "-", "*", "/", "%", "&", "|", "^", "!", "~",
		"==", "!=", "<", ">", "<=", ">=", "&&", "||", "?", ":", "[", "++", "--"
	]);
	const valueAfter = new Set([
		"=", ")", ",", ";", "]", "+", "-", "*", "/", "%", "&", "|", "^", "==", "!=",
		"<", ">", "<=", ">=", "&&", "||", "?", ":", "++", "--"
	]);
	const result = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token.type !== "identifier" || ignoredLines.has(token.line) || excludedOffsets.has(token.start) || declarationOffsets.has(token.start)) continue;
		if (TYPE_WORDS.has(token.value) || CONTROL_WORDS.has(token.value) || keywords.has(token.value)) continue;
		if (constants.has(token.value) || parsed.constants?.has(token.value) || functions.has(token.value)) continue;
		if (conditionallyDefinedByLine[token.line]?.has(token.value)) continue;
		if (resolveVariable(variables, token.value, token.start)) continue;
		if (hasVisibleWorkspaceGlobalVariable(token.value, workspaceVariableEntries, includes, token.start)) continue;
		const previous = tokens[i - 1]?.value;
		const next = tokens[i + 1]?.value;
		const lineStart = sourceText.lastIndexOf("\n", token.start - 1) + 1;
		const startsStatement = !sourceText.slice(lineStart, token.start).trim() || [";", "{", "}"].includes(previous);
		if (previous === "goto" || (next === ":" && startsStatement)) continue;
		if (tokens[i + 1]?.value === "(" || tokens[i - 1]?.value === "." || tokens[i - 1]?.value === "->") continue;
		if ((parsed.functions || []).some(fn => fn.paramStartOffset !== undefined && token.start >= fn.paramStartOffset && token.start <= fn.paramEndOffset)) continue;
		if (valueBefore.has(previous) || valueAfter.has(next)) result.push(token);
	}
	return result;
}

/**
 * Finds adjacent expression operands where a string literal is followed by another value
 * without the required concatenation operator. String literals used as assignments,
 * return values, arguments or comparisons are left untouched.
 * @param {import("./models").Token[]} tokens Semantic token stream.
 * @param {string} sourceText Source text used to ignore preprocessor directives.
 * @returns {import("./models").Token[]} Tokens to highlight for missing string concatenation.
 */
function findMissingStringConcatenationTokens(tokens, sourceText) {
	const ignoredLines = preprocessorLines(tokens, sourceText);
	const nonValueKeywords = new Set(["return", "case", "if", "else", "while", "for", "switch", "sizeof"]);
	const endsValue = token => Boolean(token && !nonValueKeywords.has(token.value) && (
		["identifier", "number", "string", "char"].includes(token.type) || [")", "]", "++", "--"].includes(token.value)
	));
	const startsValue = token => Boolean(token && (
		["identifier", "number", "string", "char"].includes(token.type) || ["(", "!", "~", "&"].includes(token.value)
	));
	const invalid = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token.type !== "string" || ignoredLines.has(token.line)) continue;
		const previous = tokens[i - 1];
		const next = tokens[i + 1];
		if (endsValue(previous) && token.start >= previous.end) invalid.push(token);
		else if (startsValue(next) && !ignoredLines.has(next.line)) invalid.push(next);
	}
	return invalid;
}

/**
 * Finds indexing expressions applied to a scalar variable instead of an array or pointer.
 * Workspace globals are considered only when their source is visible through the include context.
 *
 * @param {import("./models").Token[]} tokens Semantic token stream.
 * @param {VariableMap} variables Current-file lexical declarations.
 * @param {Map<string, object[]>} workspaceVariableEntries Indexed workspace globals.
 * @param {{path:string,offset:number}[]} includes Visible include paths.
 * @returns {import("./models").Token[]} Identifiers used as array bases despite being scalar variables.
 */
function findNonArrayIndexAccessTokens(tokens, variables, workspaceVariableEntries = new Map(), includes = []) {
	/** @type {import("./models").Token[]} */
	const invalid = [];
	for (let i = 0; i < tokens.length - 1; i++) {
		/** @type {import("./models").Token} */
		const token = tokens[i];
		if (token.type !== "identifier" || tokens[i + 1].value !== "[") continue;
		/** @type {import("./models").VariableDeclaration|null} */
		const declaration = resolveVariable(variables, token.value, token.start);
		if (declaration) {
			if (!declaration.isArray) invalid.push(token);
			continue;
		}
		/** @type {object[]} */
		const indexed = workspaceVariableEntries.get(token.value) || [];
		/** @type {object|undefined} */
		const visible = indexed.find(entry => isAlwaysAvailableSource(entry.source) ||
			isFunctionSourceIncluded(entry.source, includes, token.start));
		if (visible && !visible.isArray) invalid.push(token);
	}
	return invalid;
}

/**
 * Finds array assignments that attempt to construct a C-style typed array value.
 * Assigning one declared array to another remains valid.
 * @param {import("./models").Token[]} tokens Semantic token stream.
 * @param {VariableMap} variables Visible variable declarations.
 * @returns {import("./models").Token[]} Type tokens introducing forbidden array constructors.
 */
function findCStyleArrayAssignmentTokens(tokens, variables) {
	const invalid = [];
	for (let i = 1; i < tokens.length - 2; i++) {
		if (tokens[i].value !== "=" || tokens[i - 1].type !== "identifier") continue;
		if (["=", "!", "<", ">"].includes(tokens[i - 1]?.value) || tokens[i + 1]?.value === "=") continue;
		const target = resolveVariable(variables, tokens[i - 1].value, tokens[i - 1].start);
		if (!target || !target.isArray) continue;
		const typeToken = tokens[i + 1];
		const bracketToken = tokens[i + 2];
		if (typeToken.type === "identifier" && TYPE_WORDS.has(typeToken.value) && bracketToken?.value === "[") {
			invalid.push(typeToken);
		}
	}
	return invalid;
}

/**
 * Adds diagnostics for duplicate, overloaded and engine-reserved function names.
 * @param {*} VSCODE VS Code API namespace.
 * @param {*} document Analysed text document.
 * @param {import("./models").ParsedSource} parsed Current document parse.
 * @param {Array<*>} diagnostics Mutable diagnostic output array.
 * @param {Array<object>} functionCatalog Bundled engine/helper function entries.
 * @param {Map<string, import("./models").LgcFunction[]>} workspaceFunctionEntries Cross-file declarations.
 
 * @param {Array<{path:string, offset:number}>} includes Include paths and their source offsets, in directive order.
 * @returns {void} Adds any function-name collision diagnostics to the provided list.
 */
function addFunctionCollisionDiagnostics(VSCODE, document, parsed, diagnostics, functionCatalog, workspaceFunctionEntries, includes = []) {
	const visited = new Set();
	for (const fn of parsed.functions) {
		const key = `${fn.name}:${fn.offset}`;
		if (visited.has(key)) continue;
		visited.add(key);
		const reason = functionCollisionReason(fn, parsed, functionCatalog, workspaceFunctionEntries, includes);
		if (!reason) continue;
		diagnostics.push(diagnostic(VSCODE, document,
			{ start: fn.offset, end: fn.offset + fn.name.length },
			`Function name '${fn.name}' is already occupied. Reason: ${reason}. LGC does not support function overriding or overloading. Fix: rename this function and update its call sites.`,
			VSCODE.DiagnosticSeverity.Error, "lgc.functionNameCollision"));
	}
}

/**
 * Finds `=` and `;` tokens inside logical #define directives.
 * Quoted strings and comments are already atomic/omitted by the lexer, so punctuation
 * inside a string literal is not reported. Backslash-continued directives are supported.
 * @param {import("./models").Token[]} tokens Token stream.
 * @param {string} sourceText Original source text.
 * @returns {import("./models").Token[]} Invalid tokens in #define directives.
 */
function findInvalidDefineTokens(tokens, sourceText) {
	const lines = sourceText.split(/\r?\n/);
	const lineStarts = [];
	let offset = 0;
	for (const line of lines) {
		lineStarts.push(offset);
		offset += line.length;
		if (sourceText[offset] === "\r") offset++;
		if (sourceText[offset] === "\n") offset++;
	}
	const invalid = [];
	for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
		if (!/^\s*#\s*define\b/.test(lines[lineIndex])) continue;
		let lastLine = lineIndex;
		while (lastLine < lines.length - 1 && /\\\s*$/.test(lines[lastLine])) lastLine++;
		const start = lineStarts[lineIndex];
		const end = lineStarts[lastLine] + lines[lastLine].length;
		const directiveTokens = tokens.filter(token => token.start >= start && token.start < end);
		const defineIndex = directiveTokens.findIndex(token => token.value === "define");
		const nameToken = directiveTokens[defineIndex + 1];
		if (!nameToken || nameToken.type !== "identifier") {
			if (directiveTokens[defineIndex]) invalid.push(directiveTokens[defineIndex]);
			lineIndex = lastLine;
			continue;
		}
		let replacementIndex = defineIndex + 2;
		const parameterOpen = directiveTokens[replacementIndex];
		const isFunctionLike = parameterOpen && parameterOpen.value === "(" &&
			sourceText.slice(nameToken.end, parameterOpen.start).length === 0;
		if (isFunctionLike) {
			const parameterClose = findMatching(directiveTokens, replacementIndex, "(", ")");
			replacementIndex = parameterClose >= 0 ? parameterClose + 1 : directiveTokens.length;
		}
		const replacement = directiveTokens.slice(replacementIndex);
		if (!replacement.length) invalid.push(nameToken);
		for (const token of replacement) {
			if (token.value === "=" || token.value === ";") invalid.push(token);
		}
		// Brace/bracket literals attempt to define an array constant, which LGC does not support.
		if (replacement[0] && ["{", "["].includes(replacement[0].value)) invalid.push(replacement[0]);
		lineIndex = lastLine;
	}
	return [...new Set(invalid)];
}

/**
 * Resolves whether a function argument is a bare array value rather than an indexed element.
 * Parentheses around a single identifier are allowed; any indexing or compound expression
 * produces a scalar expression and is not reported as passing the entire array.
 * @param {import("./models").Token[]} argument Argument expression tokens.
 * @param {VariableMap} variables Current-file and built-in variable map.
 * @param {Map<string, object[]>} workspaceVariableEntries Indexed workspace globals.
 * @param {{path:string,offset:number}[]} includes Visible include directives.
 * @returns {import("./models").Token|null} Array identifier token, or `null` for a scalar/unknown.
 */
function findArrayArgumentToken(argument, variables, workspaceVariableEntries, includes) {
	let expression = argument.slice();
	while (expression.length >= 3 && expression[0].value === "(" && findMatching(expression, 0, "(", ")") === expression.length - 1) {
		expression = expression.slice(1, -1);
	}
	if (expression.length !== 1 || expression[0].type !== "identifier") return null;
	const token = expression[0];
	const declaration = resolveVariable(variables, token.value, token.start);
	if (declaration && declaration.isArray) return token;
	const indexed = workspaceVariableEntries.get(token.value) || [];
	const includedArray = indexed.find(entry => entry.isArray &&
		(isAlwaysAvailableSource(entry.source) || isFunctionSourceIncluded(entry.source, includes, token.start)));
	return includedArray ? token : null;
}

/**
 * Runs configured syntax and semantic checks for one parsed LGC document.
 * Checks delimiters, compile-time initializers, function-name collisions, known function
 * arity, inferable argument types, assignments and the configured syntax checks.
 * Checks are intentionally skipped when expression types or API signatures are unknown.
 *
 * @param {*} VSCODE VS Code API namespace.
 * @param {*} document Document being analysed.
 * @param {import("./models").ParsedSource} parsed Syntax and semantic document snapshot.
 * @param {Map<string, import("./models").LgcFunction>} functions Merged function symbol map.
 * @param {Map<string, import("./models").LgcConstant>} constants Merged constant symbol map.
 * @param {Map<string, import("./models").LgcFunction[]>} [workspaceFunctionEntries] All workspace declarations by name.
 * @param {Array<object>} [functionCatalog=[]] Bundled engine/helper function catalogue.
 * @param {Map<string, object[]>} [workspaceVariableEntries] Global variables indexed from workspace source files.
 * @returns {Array<*>} VS Code diagnostics for the document.
 
 * @param {Array<string | {path:string, offset:number}> | null} visibilityIncludes Optional ordered include list used to resolve visible standard and workspace declarations.
 * @param {AnalyzerIncludeContext} [includeContext={}] Include, mod and dependency context used for visibility and diagnostics.
 */
function analyzeDocument(VSCODE, document, parsed, functions, constants, workspaceFunctionEntries = new Map(), functionCatalog = [], workspaceVariableEntries = new Map(), visibilityIncludes = null, includeContext = {}) {
	const config = VSCODE.workspace.getConfiguration("lgc.analysis", document.uri);
	if (!config.get("enabled", true)) return [];
	const severityValue = config.get("severity", "Warning");
	const severity = severityValue === "Error" ? VSCODE.DiagnosticSeverity.Error :
		severityValue === "Information" ? VSCODE.DiagnosticSeverity.Information : VSCODE.DiagnosticSeverity.Warning;
	const diagnostics = [];
	const tokens = parsed.tokens;
	const sourceText = document.getText();
	for (const token of findUnsupportedTernaryTokens(tokens, sourceText)) {
		diagnostics.push(diagnostic(VSCODE, document, token,
			"The ternary conditional operator is not supported by LGC. Replace it with an if/else statement.",
			VSCODE.DiagnosticSeverity.Error, "lgc.unsupportedTernaryOperator"));
	}
	for (const token of findUnsupportedContinueTokens(tokens, sourceText)) {
		diagnostics.push(diagnostic(VSCODE, document, token,
			"The 'continue' statement is not supported by LGC. Use the loop condition or an if/else branch to control iteration.",
			VSCODE.DiagnosticSeverity.Error, "lgc.unsupportedContinue"));
	}
	for (const token of findMissingGotoTargets(sourceText, parsed)) {
		diagnostics.push(diagnostic(VSCODE, document, token,
			`Unknown goto label '${token.value}'. Declare '${token.value}:' inside the same function, or correct the target name.`,
			VSCODE.DiagnosticSeverity.Error, "lgc.unknownGotoLabel"));
	}
	const variables = createAnalysisVariableMap(parsed.variables, sourceText.length);
	const analysisParsed = { ...parsed, variables };
	const directIncludes = parseIncludeDirectives(sourceText);
	const modScriptIncludeOffsets = new Set((includeContext.modScriptIncludes || []).map(include => include.offset));
	const semanticDirectIncludes = directIncludes.filter(include => !modScriptIncludeOffsets.has(include.offset));
	for (const include of includeContext.modScriptIncludes || []) {
		if (!Number.isFinite(include.pathOffset) || !Number.isFinite(include.pathEnd)) continue;
		diagnostics.push(diagnostic(VSCODE, document,
			{ start: include.pathOffset, end: include.pathEnd },
			`Mod scripts may include only existing .lgc files inside this mod's scripts directory. '${include.path}' does not resolve to a local mod script; engine scripts are already loaded by the game.`,
			VSCODE.DiagnosticSeverity.Error, "lgc.modIncludeOutsideScripts"));
	}
	for (const include of includeContext.modIncludeCycles || []) {
		if (!Number.isFinite(include.pathOffset) || !Number.isFinite(include.pathEnd)) continue;
		diagnostics.push(diagnostic(VSCODE, document,
			{ start: include.pathOffset, end: include.pathEnd },
			`Mod script include cycle detected: ${(include.cycle || []).join(" -> ")}. Break the cycle to establish a valid load order.`,
			VSCODE.DiagnosticSeverity.Error, "lgc.modIncludeCycle"));
	}
	const modInfo = includeContext.modInfo;
	if (modInfo && modInfo.isModScript && modInfo.modDirectory) {
		const currentUri = document.uri && document.uri.toString();
		for (const [name, declarations] of parsed.variables || []) {
			for (const declaration of declarations) {
				if (!declaration.token || declaration.isLocal || !declaration.scope || declaration.scope.depth !== 0) continue;
				const conflict = (workspaceVariableEntries.get(name) || []).find(entry =>
					entry && entry.isModScript && entry.modDirectory === modInfo.modDirectoryKey &&
					entry.uri && entry.uri.toString() !== currentUri);
				if (!conflict) continue;
				diagnostics.push(diagnostic(VSCODE, document, declaration.token,
					`Global variable '${name}' is also declared in mod script '${conflict.source || "another script"}'. Mod scripts share one global variable namespace; rename one of the declarations.`,
					VSCODE.DiagnosticSeverity.Error, "lgc.modGlobalVariableCollision"));
				break;
			}
		}
	}
	const includes = semanticDirectIncludes.slice();
	const inheritedIncludes = (Array.isArray(includeContext.inheritedIncludes) ? includeContext.inheritedIncludes : [])
		.filter(entry => !entry.isModScript);
	const normalizeIncludeName = value => String(value || "").replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
	const includeMatches = (left, right) => {
		const a = normalizeIncludeName(left);
		const b = normalizeIncludeName(right);
		if (!a || !b) return false;
		const aName = a.split("/").pop();
		const bName = b.split("/").pop();
		return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`) || aName === bName;
	};
	const priorIncludes = [];
	for (const entry of inheritedIncludes) priorIncludes.push(entry);
	const nestedIncludeGroups = Array.isArray(includeContext.nestedIncludes) ? includeContext.nestedIncludes : [];
	const nestedIncludesByOffset = new Map(nestedIncludeGroups.map(group => [
		group.includeOffset, (group.includes || []).filter(entry => !entry.isModScript)
	]));
	for (const include of semanticDirectIncludes) {
		const previous = priorIncludes.find(entry => includeMatches(include.path, entry.path) ||
			(entry.resolvedPath && includeMatches(include.path, entry.resolvedPath)));
		if (previous) {
			const includeToken = { start: include.pathOffset, end: include.pathEnd };
			diagnostics.push(diagnostic(VSCODE, document, includeToken,
				`Include '${include.path}' is already included by '${previous.by || "an earlier script in the include chain"}'. Remove this redundant include.`,
				VSCODE.DiagnosticSeverity.Error, "lgc.duplicateTransitiveInclude"));
		} else {
			const repeatedDirect = priorIncludes.find(entry => entry.currentDocument && includeMatches(include.path, entry.path));
			if (repeatedDirect) {
				diagnostics.push(diagnostic(VSCODE, document, { start: include.pathOffset, end: include.pathEnd },
					`Include '${include.path}' is repeated in this file.`, VSCODE.DiagnosticSeverity.Error, "lgc.duplicateTransitiveInclude"));
			}
		}
		priorIncludes.push({ path: include.path, by: "this script", currentDocument: true });
		// Register every descendant imported by this direct include before processing the
		// next directive. This catches direct includes which duplicate a nested dependency
		// without incorrectly treating dependencies from later includes as earlier imports.
		if (!previous) {
			for (const nested of nestedIncludesByOffset.get(include.offset) || []) {
				const alreadyKnown = priorIncludes.some(entry => includeMatches(nested.path, entry.path) ||
					(entry.resolvedPath && includeMatches(nested.path, entry.resolvedPath)));
				if (!alreadyKnown) priorIncludes.push(nested);
			}
		}
	}
	if (Array.isArray(visibilityIncludes)) {
		const seenIncludePaths = new Set(includes.map(item => normalizeIncludeName(item.path)));
		for (const entry of [...visibilityIncludes, ...inheritedIncludes]) {
			const includePath = typeof entry === "string" ? entry : entry && (entry.path || entry.resolvedPath);
			if (!includePath) continue;
			const key = normalizeIncludeName(includePath);
			if (seenIncludePaths.has(key)) continue;
			seenIncludePaths.add(key);
			includes.push({ path: String(includePath), offset: -1 });
		}
	}
	const visibleConstants = new Map();
	for (const [name, constant] of constants || []) {
		if (isConstantVisible(constant, parsed, includes)) visibleConstants.set(name, constant);
	}
	for (const [name, constant] of parsed.constants || []) visibleConstants.set(name, constant);
	if (config.get("checkArrayAccess", true)) {
		for (const token of findNonArrayIndexAccessTokens(tokens, variables, workspaceVariableEntries, includes)) {
			diagnostics.push(diagnostic(VSCODE, document, token,
				`Variable '${token.value}' is not an array or pointer and cannot be indexed. Declare it as an array or use the variable without '[...]'.`,
				VSCODE.DiagnosticSeverity.Error, "lgc.indexingNonArrayVariable"));
		}
	}

	// Declarations in for-loop initializers are valid LGC declarations. Keep their offsets
	// available to later local-initializer checks, but do not report the old restriction.
	const forLoopDeclarations = findForLoopIntDeclarations(tokens, sourceText);
	const forLoopVariableOffsets = new Set(forLoopDeclarations.map(declaration => declaration.nameToken.start));
	if (config.get("checkForLoopSeparators", true)) {
		for (const token of findForLoopSeparatorErrors(tokens, sourceText)) {
			diagnostics.push(diagnostic(VSCODE, document, token,
				"Invalid for-loop separators. Use semicolons between the initializer, condition and increment expressions, not commas.",
				VSCODE.DiagnosticSeverity.Error, "lgc.invalidForLoopSeparator"));
		}
	}
	if (config.get("checkControlSyntax", true)) {
		for (const token of findEmptyControlConditionTokens(tokens, sourceText)) {
			diagnostics.push(diagnostic(VSCODE, document, token,
				`Control statement '${token.value}' requires a non-empty condition.`,
				VSCODE.DiagnosticSeverity.Error, "lgc.emptyControlCondition"));
		}
	}
	if (config.get("checkEmptyAssignments", true)) {
		for (const token of findEmptyAssignmentTokens(tokens, sourceText)) {
			diagnostics.push(diagnostic(VSCODE, document, token,
				"Assignment is missing a value after '='.",
				VSCODE.DiagnosticSeverity.Error, "lgc.emptyAssignment"));
		}
	}
	if (config.get("checkRepeatedAssignmentOperators", true)) {
		for (const token of findRepeatedAssignmentTokens(tokens, sourceText)) {
			diagnostics.push(diagnostic(VSCODE, document, token,
				"Invalid assignment operator sequence. Use a single '=' for assignment or '==' for comparison.",
				VSCODE.DiagnosticSeverity.Error, "lgc.repeatedAssignmentOperator"));
		}
	}
	if (config.get("checkDuplicateDeclarations", true)) {
		for (const duplicate of findDuplicateDeclarationTokens(parsed, tokens, sourceText)) {
			const description = duplicate.kind === "constant" ? "constant" : "variable";
			const isConstantOverride = duplicate.kind === "constant";
			const message = isConstantOverride
				? `Constant '${duplicate.name}' is redefined. The game engine uses the last #define value; make sure this override is intentional.`
				: `Duplicate ${description} declaration '${duplicate.name}'. Each name may be declared only once in the same scope.`;
			diagnostics.push(diagnostic(VSCODE, document, duplicate.token, message,
				isConstantOverride ? VSCODE.DiagnosticSeverity.Warning : VSCODE.DiagnosticSeverity.Error,
				"lgc.duplicateDeclaration"));
		}
	}

	if (config.get("checkSemicolons", true)) {
		for (const token of findMissingSemicolonTokens(tokens, sourceText, parsed)) {
			diagnostics.push(diagnostic(VSCODE, document, token,
				"Missing ';' at the end of this statement. Add a semicolon before the line break.",
				VSCODE.DiagnosticSeverity.Error, "lgc.missingSemicolon"));
		}
	}
	if (config.get("checkSemicolons", true)) {
		for (const token of findSemicolonInsideExpressionTokens(tokens, sourceText)) {
			diagnostics.push(diagnostic(VSCODE, document, token,
				"A semicolon terminates the statement and cannot appear before an expression operator. Remove the semicolon or complete the expression before it.",
				VSCODE.DiagnosticSeverity.Error, "lgc.semicolonInsideExpression"));
		}
	}
	if (config.get("checkDefineSyntax", true)) {
		for (const token of findInvalidDefineTokens(tokens, sourceText)) {
			diagnostics.push(diagnostic(VSCODE, document, token,
				"Invalid #define syntax. Use '#define NAME value' with a replacement value, without '=' or ';'; array literals are not supported.",
				VSCODE.DiagnosticSeverity.Error, "lgc.invalidDefineSyntax"));
		}
	}
	if (config.get("checkArrayDeclarations", true)) {
		for (const entries of (parsed.variables || new Map()).values()) {
			for (const entry of entries) {
				if (!entry.isArray || entry.isParameter) continue;
				if (entry.hasBraceInitializer) {
					diagnostics.push(diagnostic(VSCODE, document, entry.token,
						`Array '${entry.name}' must use '=' before its brace initializer. Write '${entry.name}[] = { 0, 1 };'.`,
						VSCODE.DiagnosticSeverity.Error, "lgc.arrayInitializerMissingEquals"));
				}
				if (!entry.arraySizeSpecified && !entry.initializerEqualsToken && !entry.hasBraceInitializer) {
					diagnostics.push(diagnostic(VSCODE, document, entry.token,
						`Array '${entry.name}' must specify a size or provide a brace initializer. Use '${entry.name}[2];' or '${entry.name}[] = { 0, 1 };'.`,
						VSCODE.DiagnosticSeverity.Error, "lgc.unsizedArrayWithoutInitializer"));
				}
				if (entry.arraySizeSpecified && entry.arraySizeTokens?.length &&
					!isCompileTimeConstant(entry.arraySizeTokens, visibleConstants, new Set(), variables)) {
					diagnostics.push(diagnostic(VSCODE, document, entry.arraySizeTokens[0],
						`Array '${entry.name}' must use a compile-time constant size. Use a numeric literal or a #define constant instead of a runtime variable or expression.`,
						VSCODE.DiagnosticSeverity.Error, "lgc.nonConstantArraySize"));
				}
				if (!entry.initializerEqualsToken || !entry.initializerTokens.length) continue;
				/** @type {import("./models").Token[]} */
				const initializer = entry.initializerTokens;
				if (initializer[0].value !== "{") {
					diagnostics.push(diagnostic(VSCODE, document, initializer[0],
						`Array '${entry.name}' must be initialized with curly braces, for example '${entry.name}[2] = { 0, 1 };'.`,
						VSCODE.DiagnosticSeverity.Error, "lgc.arrayInitializerBraces"));
					continue;
				}
				/** @type {number} */
				const closingBrace = findMatching(initializer, 0, "{", "}");
				if (closingBrace < 0) {
					diagnostics.push(diagnostic(VSCODE, document, initializer[0],
						`Array '${entry.name}' has an unclosed brace initializer. Add the matching '}'.`,
						VSCODE.DiagnosticSeverity.Error, "lgc.arrayInitializerBraces"));
					continue;
				}
				/** @type {import("./models").Token[][]} */
				const elements = splitTokenArguments(initializer, 1, closingBrace);
				if (elements.length === 0 && !entry.arraySizeSpecified) {
					diagnostics.push(diagnostic(VSCODE, document, initializer[0],
						`Array '${entry.name}' cannot be initialized with an empty unsized brace list. Declare an explicit size, for example '${entry.name}[0];', or provide at least one element.`,
						VSCODE.DiagnosticSeverity.Error, "lgc.emptyUnsizedArrayInitializer"));
				}
				if (entry.arraySize !== null && entry.arraySize !== undefined && elements.length !== entry.arraySize) {
					diagnostics.push(diagnostic(VSCODE, document, entry.token,
						`Array '${entry.name}' declares ${entry.arraySize} element(s), but its initializer contains ${elements.length}.`,
						VSCODE.DiagnosticSeverity.Error, "lgc.arrayInitializerElementCount"));
				}
				for (const element of elements) {
					/** @type {string} */
					const actual = expressionType(element, variables, functions, visibleConstants,
						element[0] ? element[0].start : entry.token.start);
					if (actual === "unknown" || areTypesCompatible(entry.type, actual)) continue;
					diagnostics.push(diagnostic(VSCODE, document, element[0],
						`Array '${entry.name}' is declared as ${entry.type}, but this initializer element is ${actual}.`,
						VSCODE.DiagnosticSeverity.Error, "lgc.arrayInitializerElementType"));
				}
			}
		}
	}

	const closingToOpening = { ")": "(", "]": "[", "}": "{" };
	const brackets = [];
	for (const token of tokens) {
		if (["(", "[", "{"].includes(token.value)) brackets.push(token);
		else if (closingToOpening[token.value]) {
			const top = brackets[brackets.length - 1];
			if (!top || top.value !== closingToOpening[token.value]) {
				diagnostics.push(diagnostic(VSCODE, document, token, `Unmatched closing '${token.value}'.`, VSCODE.DiagnosticSeverity.Error));
			} else brackets.pop();
		}
	}
	for (const token of brackets) diagnostics.push(diagnostic(VSCODE, document, token, `Unclosed '${token.value}'.`, VSCODE.DiagnosticSeverity.Error));
	if (config.get("checkConstantInitializers", true)) {
		for (const entries of variables.values()) {
			for (const entry of entries) {
				if (!entry.initializerEqualsToken || !entry.initializerTokens || !entry.initializerTokens.length) continue;
				// File-scope declarations initialise script variables, not constants. LGC
				// evaluates these values as part of the script, so they may reference runtime
				// variables, engine constants supplied by the game, and other runtime values.
				// The compile-time-constant restriction applies only to declarations inside
				// function or nested block scopes.
				if (!entry.isLocal) continue;
				if (entry.token && forLoopVariableOffsets.has(entry.token.start)) continue;
				if (isCompileTimeConstant(entry.initializerTokens, visibleConstants, new Set(), variables)) continue;
				const reason = explainNonConstantInitializer(entry, visibleConstants, variables, functions);
				const data = {
					name: entry.name,
					equalsOffset: entry.initializerEqualsToken.start,
					initializerStart: entry.initializerStart,
					initializerEnd: entry.initializerEnd,
					isLocal: entry.isLocal,
					isArray: entry.isArray,
					declaratorCount: entry.declaratorCount
				};
				diagnostics.push(diagnostic(VSCODE, document,
					{ start: entry.initializerEqualsToken.start, end: entry.initializerEnd },
					`Initializer for '${entry.name}' is not a compile-time constant. Reason: ${reason}. Fix: declare the variable without an initializer, then assign this expression at runtime inside a function.`,
					VSCODE.DiagnosticSeverity.Error, "lgc.nonConstantInitializer", data));
			}
		}
	}
	if (config.get("checkFunctionNameCollisions", true)) {
		addFunctionCollisionDiagnostics(VSCODE, document, parsed, diagnostics, functionCatalog, workspaceFunctionEntries, includes);
	}
	const checkArity = config.get("checkFunctionArity", true);
	const checkTypes = config.get("checkArgumentTypes", true);
	const strictUnknown = config.get("strictUnknownFunctions", true);
	const checkOrder = config.get("checkFunctionDeclarationOrder", true);
	const checkUnknownVariables = config.get("checkUnknownVariables", true);
	const checkUnknownTypes = config.get("checkUnknownTypes", true);
	const checkRepeatedTypes = config.get("checkRepeatedDeclarationTypes", true);
	const checkStringAddition = config.get("checkStringAdditionTypes", true);
	if (config.get("checkFunctionDeclarations", true)) {
		for (const fn of parsed.functions || []) {
			if (fn.explicitReturnTypeToken && ["int", "string", "char"].includes(fn.explicitReturnTypeToken.value)) {
				diagnostics.push(diagnostic(VSCODE, document, fn.explicitReturnTypeToken,
					`Function '${fn.name}' must not declare a return type. LGC function declarations omit the type before the name.`,
					VSCODE.DiagnosticSeverity.Error, "lgc.functionReturnTypeNotSupported"));
			}
			for (const param of fn.params || []) {
				if (param.isArray && !param.isPointer && param.token) {
					diagnostics.push(diagnostic(VSCODE, document, param.token,
						`Array parameter '${param.name}' must be declared through a typed pointer such as 'int *${param.name}', not with '[]'.`,
						VSCODE.DiagnosticSeverity.Error, "lgc.arrayFunctionParameter"));
				} else if (!param.hasType && param.token) {
				diagnostics.push(diagnostic(VSCODE, document, param.token,
					`Function parameter '${param.name}' must declare a type such as int, string or char.`,
					VSCODE.DiagnosticSeverity.Error, "lgc.missingFunctionParameterType"));
				}
			}
		}
	}
	const excludedUnknownOffsets = new Set();
	const repeatedTypeDeclarations = checkRepeatedTypes ? findRepeatedDeclaratorTypes(tokens, sourceText, parsed.functions || []) : [];
	for (const declaration of repeatedTypeDeclarations) {
		excludedUnknownOffsets.add(declaration.typeToken.start);
		excludedUnknownOffsets.add(declaration.nameToken.start);
		diagnostics.push(diagnostic(VSCODE, document, declaration.typeToken,
			`Do not repeat the type in a comma-separated declaration. Use 'int a, b;' instead of 'int a, int b;'.`,
			VSCODE.DiagnosticSeverity.Error, "lgc.repeatedDeclaratorType"));
	}
	const unsupportedTypeDeclarations = checkUnknownTypes ? findUnsupportedTypeDeclarations(tokens, sourceText, visibleConstants, parsed.variables) : [];
	for (const declaration of unsupportedTypeDeclarations) {
		excludedUnknownOffsets.add(declaration.typeToken.start);
		excludedUnknownOffsets.add(declaration.nameToken.start);
		diagnostics.push(diagnostic(VSCODE, document, declaration.typeToken,
			`Unknown variable type '${declaration.typeToken.value}'. LGC supports 'int', 'string' and 'char' for variables.`,
			VSCODE.DiagnosticSeverity.Error, "lgc.unknownVariableType"));
	}
	if (checkStringAddition) {
		for (const token of findMissingStringConcatenationTokens(tokens, sourceText)) {
			diagnostics.push(diagnostic(VSCODE, document, token,
				`Adjacent string and expression operands must be joined with '+'. Numeric operands are converted to strings automatically; itoa() is not required.`,
				VSCODE.DiagnosticSeverity.Error, "lgc.missingStringConcatenation"));
		}
	}
	/** @type {ModDependencyInfo|undefined} */
	const modDependencies = includeContext.modDependencies;
	/** @type {ReturnType<typeof findModQualifiedReferences>} */
	const namespacedReferences = modInfo && modInfo.isModScript ? findModQualifiedReferences(tokens) : [];
	/** @type {ReturnType<typeof findModQualifiedReferences>} */
	const namespacedVariableReferences = namespacedReferences.filter(reference => !reference.isCall);
	/** @type {ReturnType<typeof findModQualifiedCalls>} */
	const namespacedCalls = modInfo && modInfo.isModScript ? findModQualifiedCalls(tokens) : [];
	/** @type {Set<number>} */
	const namespacedFunctionOffsets = new Set(namespacedCalls.map(call => call.functionToken.start));
	for (const reference of namespacedReferences) {
		for (let index = reference.startIndex; index < reference.symbolIndex; index++) {
			if (tokens[index].type === "identifier") excludedUnknownOffsets.add(tokens[index].start);
		}
		excludedUnknownOffsets.add(reference.symbolToken.start);
	}
	if (modInfo && modInfo.isModScript) {
		for (const dependencyId of modDependencies?.missingRequired || []) {
			diagnostics.push(diagnostic(VSCODE, document, { start: 0, end: Math.min(1, sourceText.length) },
				`Required mod dependency '${dependencyId}' is missing beside this mod. Install it or remove it from the depends array in mod.json.`,
				VSCODE.DiagnosticSeverity.Error, "lgc.missingModDependency"));
		}
		for (const fn of parsed.functions || []) {
			if (!fn.external) continue;
			/** @type {import("./models").Token|undefined} */
			const keyword = tokens.find(token => token.value === "extern" && token.start < fn.offset &&
				token.line === (fn.position?.line ?? token.line));
			/** @type {import("./models").Token|{start:number,end:number}} */
			const target = keyword || tokens.find(token => token.start === fn.offset) || { start: fn.offset, end: fn.offset + fn.name.length };
			diagnostics.push(diagnostic(VSCODE, document, target,
				"The 'extern' qualifier is not allowed in mod scripts. Engine and OpenLocoland functions are already available.",
				VSCODE.DiagnosticSeverity.Error, "lgc.modExternNotAllowed"));
		}
		/** @type {Set<number>} */
		const reservedDeclarationOffsets = new Set();
		/**
		 * Reports identifiers reserved by the mod runtime.
		 * @param {string} name Declared symbol name.
		 * @param {import("./models").Token|null|undefined} token Identifier token.
		 * @returns {void} Adds a diagnostic when the name uses the reserved prefix.
		 */
		const reportReservedModName = (name, token) => {
			if (!token || !/^mod_/i.test(name) || reservedDeclarationOffsets.has(token.start)) return;
			reservedDeclarationOffsets.add(token.start);
			diagnostics.push(diagnostic(VSCODE, document, token,
				`Name '${name}' is reserved by OpenLocoland. Mod scripts cannot declare identifiers beginning with 'mod_' or 'MOD_'.`,
				VSCODE.DiagnosticSeverity.Error, "lgc.reservedModSymbolName"));
		};
		for (const [name, declarations] of parsed.variables || []) {
			for (const declaration of declarations) reportReservedModName(name, declaration.token);
		}
		for (const fn of parsed.functions || []) {
			const token = tokens.find(item => item.start === fn.offset) || null;
			reportReservedModName(fn.name, token);
			for (const parameter of fn.params || []) reportReservedModName(parameter.name, parameter.token);
		}
		for (const [name, constant] of parsed.constants || []) reportReservedModName(name, constant.nameToken || null);
		for (const reference of namespacedVariableReferences) {
			const dependency = (modDependencies?.dependencies || []).find(item => item.id.toLowerCase() === reference.modId.toLowerCase());
			if (!dependency) {
				diagnostics.push(diagnostic(VSCODE, document, reference.modToken,
					`Mod '${reference.modId}' is not declared in depends or optional in mod.json. Add it before accessing '${reference.symbolName}'.`,
					VSCODE.DiagnosticSeverity.Error, "lgc.modDependencyNotDeclared"));
				continue;
			}
			if (dependency.optional && !isCallInsideModGuard(sourceText, reference.modToken.start, dependency.id)) {
				diagnostics.push(diagnostic(VSCODE, document, reference.modToken,
					`Access to optional mod '${dependency.id}' must be wrapped in #ifdef ${modIdToDefine(dependency.id)} ... #endif.`,
					VSCODE.DiagnosticSeverity.Error, "lgc.optionalModCallNotGuarded"));
			}
			if (!dependency.exists) continue;
			if (!dependency.variables?.has(reference.symbolName)) {
				diagnostics.push(diagnostic(VSCODE, document, reference.symbolToken,
					`Mod '${dependency.id}' does not declare a loaded global variable named '${reference.symbolName}'.`,
					VSCODE.DiagnosticSeverity.Error, "lgc.unknownModVariable"));
			}
		}
		for (const token of findForbiddenModFunctionCalls(tokens, parsed.declarationPositions || new Set())) {
			diagnostics.push(diagnostic(VSCODE, document, token,
				`Function '${token.value}' is not available to mods because it can bypass multiplayer or sandbox restrictions.`,
				VSCODE.DiagnosticSeverity.Error, "lgc.forbiddenModFunction"));
		}
		for (const call of namespacedCalls) {
			const dependency = (modDependencies?.dependencies || []).find(item => item.id.toLowerCase() === call.modId.toLowerCase());
			if (!dependency) {
				diagnostics.push(diagnostic(VSCODE, document, call.modToken,
					`Mod '${call.modId}' is not declared in depends or optional in mod.json. Add it before calling '${call.functionName}'.`,
					VSCODE.DiagnosticSeverity.Error, "lgc.modDependencyNotDeclared"));
				continue;
			}
			if (dependency.optional && !isCallInsideModGuard(sourceText, call.modToken.start, dependency.id)) {
				diagnostics.push(diagnostic(VSCODE, document, call.modToken,
					`Calls to optional mod '${dependency.id}' must be wrapped in #ifdef ${modIdToDefine(dependency.id)} ... #endif.`,
					VSCODE.DiagnosticSeverity.Error, "lgc.optionalModCallNotGuarded"));
			}
			if (!dependency.exists) {
				// Missing required dependencies are already reported once for this script above
				// and at their manifest entry; optional dependencies may legitimately be absent.
				continue;
			}
			const dependencyFunction = dependency.functions.get(call.functionName);
			if (!dependencyFunction) {
				diagnostics.push(diagnostic(VSCODE, document, call.functionToken,
					`Mod '${dependency.id}' does not declare a loaded function named '${call.functionName}'.`,
					VSCODE.DiagnosticSeverity.Error, "lgc.unknownModFunction"));
				continue;
			}
			const requiredArgs = (dependencyFunction.params || []).filter(param => !param.optional).length;
			const maxArgs = (dependencyFunction.params || []).length;
			if (checkArity && (call.args.length < requiredArgs || call.args.length > maxArgs)) {
				diagnostics.push(diagnostic(VSCODE, document, call.functionToken,
					`${call.modId}::${call.functionName} expects ${requiredArgs === maxArgs ? requiredArgs : `${requiredArgs}-${maxArgs}`} argument(s), but ${call.args.length} supplied.`,
					VSCODE.DiagnosticSeverity.Error, call.args.length < requiredArgs ? "lgc.missingRequiredArguments" : "lgc.tooManyArguments"));
			}
			if (checkTypes) {
				for (let argIndex = 0; argIndex < Math.min(call.args.length, maxArgs); argIndex++) {
					const expected = dependencyFunction.params[argIndex].type;
					if (!["int", "string", "char"].includes(expected) || !call.args[argIndex].length) continue;
					const actual = expressionType(call.args[argIndex], variables, functions, visibleConstants, call.args[argIndex][0].start);
					if (actual !== "unknown" && !areTypesCompatible(expected, actual)) {
						diagnostics.push(diagnostic(VSCODE, document, call.args[argIndex][0],
							`Argument ${argIndex + 1} of ${call.modId}::${call.functionName} expects ${expected}, but the expression is ${actual}.`,
							VSCODE.DiagnosticSeverity.Error, "lgc.argumentTypeMismatch"));
					}
				}
			}
		}
	}
	for (let i = 0; i < tokens.length - 1; i++) {
		const token = tokens[i];
		if (token.type !== "identifier" || tokens[i + 1].value !== "(") continue;
		if (namespacedFunctionOffsets.has(token.start)) continue;
		if (parsed.declarationPositions.has(token.start) || CONTROL_WORDS.has(token.value)) continue;
		const lineStart = sourceText.lastIndexOf("\n", token.start - 1) + 1;
		if (/^\s*#\s*define\b/.test(sourceText.slice(lineStart, token.start))) continue;
		const close = findMatching(tokens, i + 1, "(", ")");
		if (close < 0) continue;
		const args = splitTokenArguments(tokens, i + 2, close);
		let fn = resolveVisibleFunction(token.value, token, parsed, functions, functionCatalog, workspaceFunctionEntries, includes);
		if (!fn) {
			const alias = visibleConstants.get(token.value);
			const targetMatch = alias && !alias.params && Number(alias.definitionOffset ?? -1) <= token.start
				? String(alias.value || "").trim().match(/^([A-Za-z_]\w*)$/) : null;
			if (targetMatch) fn = resolveVisibleFunction(targetMatch[1], token, parsed, functions, functionCatalog, workspaceFunctionEntries, includes);
		}
		if (fn && config.get("checkArrayArguments", true)) {
			for (let argIndex = 0; argIndex < args.length; argIndex++) {
				const argument = args[argIndex];
				const arrayToken = findArrayArgumentToken(argument, variables, workspaceVariableEntries, includes);
				const parameter = fn.params?.[argIndex];
				const requiresPointer = Boolean(parameter && parameter.isPointer);
				if (arrayToken && !requiresPointer) {
					diagnostics.push(diagnostic(VSCODE, document, arrayToken,
						`Array '${arrayToken.value}' can only be passed to a pointer parameter. Declare the receiving parameter as 'int *name' (or the matching element type).`,
						VSCODE.DiagnosticSeverity.Error, "lgc.arrayFunctionArgument"));
					continue;
				}
				if (requiresPointer && !arrayToken) {
					const isAddressExpression = argument[0] && argument[0].value === "&";
					const firstVariable = argument[0] && argument[0].type === "identifier"
						? resolveVariable(variables, argument[0].value, argument[0].start) : null;
					const startsWithArrayPointer = Boolean(firstVariable && firstVariable.isArray);
					const argumentType = expressionType(argument, variables, functions, visibleConstants,
						argument[0] ? argument[0].start : token.start);
					if (!isAddressExpression && !startsWithArrayPointer && ["int", "string", "char"].includes(argumentType)) {
						const argumentToken = argument.find(item => item.type === "identifier" || item.type === "number" || item.type === "string" || item.type === "char") || token;
						diagnostics.push(diagnostic(VSCODE, document, argumentToken,
							`Pointer parameter '${parameter.name}' requires an array or pointer expression. Pass a declared array or an address expression instead of a scalar value.`,
							VSCODE.DiagnosticSeverity.Error, "lgc.pointerArgumentRequiresArray"));
					}
				}
			}
		}
		if (!fn) {
			const futureLocal = (parsed.functions || []).find(item => item.name === token.value && item.offset > token.start);
			const indexedExternal = (workspaceFunctionEntries.get(token.value) || []).find(item => item.source);
			const catalogExternal = functionCatalog.find(item => item.name === token.value);
			if (checkOrder && futureLocal) {
				diagnostics.push(diagnostic(VSCODE, document, token,
					`Function '${token.value}' is called before its declaration. LGC requires functions to be declared before use. Move the declaration above this call or add a prototype before it.`,
					VSCODE.DiagnosticSeverity.Error, "lgc.functionUsedBeforeDeclaration"));
			} else if (strictUnknown) {
				const suggestion = functionCatalog.find(item => item.name.toLowerCase() === token.value.toLowerCase() && item.name !== token.value);
				const suffix = suggestion ? ` Did you mean '${suggestion.name}'? LGC function names are case-sensitive.` :
					(indexedExternal || catalogExternal ? ` Add an #include for '${(indexedExternal || catalogExternal).source || "the declaring script"}' before this call.` :
					" Declare the function earlier in this file or include the script that defines it.");
				diagnostics.push(diagnostic(VSCODE, document, token,
					`Unknown or unavailable function '${token.value}'.${suffix}`,
					VSCODE.DiagnosticSeverity.Error, "lgc.unknownFunction"));
			}
			continue;
		}
		const required = (fn.params || []).filter(param => !param.optional).length;
		const maximum = (fn.params || []).length;
		if (checkArity && (args.length < required || args.length > maximum)) {
			const missingRequired = args.length < required;
			const aritySeverity = VSCODE.DiagnosticSeverity.Error;
			const arityCode = missingRequired ? "lgc.missingRequiredArguments" : "lgc.tooManyArguments";
			diagnostics.push(diagnostic(VSCODE, document, token,
				`${token.value} expects ${required === maximum ? required : `${required}-${maximum}`} argument(s), but ${args.length} supplied.`, aritySeverity, arityCode));
		}
		if (checkTypes && fn.params) {
			for (let argIndex = 0; argIndex < Math.min(args.length, fn.params.length); argIndex++) {
				const expected = fn.params[argIndex].type;
				if (!["int", "string", "char"].includes(expected)) continue;
				const argument = args[argIndex];
				const actual = expressionType(argument, variables, functions, visibleConstants, argument[0] ? argument[0].start : token.start);
				if (actual !== "unknown" && !areTypesCompatible(expected, actual)) {
					diagnostics.push(diagnostic(VSCODE, document, args[argIndex][0],
						`Argument ${argIndex + 1} of ${token.value} expects ${expected}, but the expression is ${actual}.`, VSCODE.DiagnosticSeverity.Error, "lgc.argumentTypeMismatch"));
				}
			}
		}
	}
	if (config.get("checkAssignments", true)) {
		for (const token of findCStyleArrayAssignmentTokens(tokens, variables)) {
			diagnostics.push(diagnostic(VSCODE, document, token,
				"C-style array construction cannot be assigned to an existing LGC array. Declare the source array separately, then assign the array variable.",
				VSCODE.DiagnosticSeverity.Error, "lgc.cStyleArrayAssignment"));
		}
		for (let i = 1; i < tokens.length - 1; i++) {
			if (tokens[i].value !== "=" || tokens[i - 1].type !== "identifier") continue;
			const previous = tokens[i - 2] ? tokens[i - 2].value : "";
			const next = tokens[i + 1] ? tokens[i + 1].value : "";
			if (["=", "!", "<", ">"].includes(previous) || next === "=") continue;
			const target = resolveVariable(variables, tokens[i - 1].value, tokens[i - 1].start);
			if (!target || !["int", "string", "char"].includes(target.type)) continue;
			let end = i + 1, nesting = 0;
			for (; end < tokens.length; end++) {
				const value = tokens[end].value;
				if (["(", "["].includes(value)) nesting++;
				else if ([")", "]"].includes(value)) { if (nesting === 0) break; nesting--; }
				if (nesting === 0 && (value === ";" || value === ",")) break;
			}
			const rhsTokens = tokens.slice(i + 1, end);
			const actual = expressionType(rhsTokens, variables, functions, visibleConstants, rhsTokens[0] ? rhsTokens[0].start : tokens[i].start);
			if (actual !== "unknown" && !areTypesCompatible(target.type, actual)) {
				diagnostics.push(diagnostic(VSCODE, document, tokens[i - 1],
					`Cannot assign ${actual} to ${target.type} variable '${tokens[i - 1].value}'.`, VSCODE.DiagnosticSeverity.Error, "lgc.assignmentTypeMismatch"));
			}
		}
	}
	if (checkUnknownVariables) {
		for (const token of findUnknownValueIdentifiers(tokens, analysisParsed, visibleConstants, functions, sourceText, excludedUnknownOffsets, workspaceVariableEntries, includes)) {
			diagnostics.push(diagnostic(VSCODE, document, token,
				`Unknown variable or value '${token.value}'. Declare it before use or define it as a #define constant.`,
				VSCODE.DiagnosticSeverity.Error, "lgc.unknownVariable"));
		}
	}
	return diagnostics;
}

module.exports = {
	splitTopLevel, constantExpressionType, isCompileTimeConstant, inferFunctionReturnTypes,
	expressionType, areTypesCompatible, diagnostic, functionParameterKey,
	isCompatibleForwardDeclarationPair, functionCollisionReason, explainNonConstantInitializer,
	addFunctionCollisionDiagnostics, preprocessorLines, findForLoopIntDeclarations,
	findMissingSemicolonTokens, findRepeatedDeclaratorTypes, findUnsupportedTypeDeclarations,
	parseIncludeDirectives, isFunctionSourceIncluded, isConstantVisible, isAlwaysAvailableFunction, resolveVisibleFunction,
	findUnknownValueIdentifiers, preprocessorDefinedSymbolsByLine, hasVisibleWorkspaceGlobalVariable, createAnalysisVariableMap, findInvalidDefineTokens, findArrayArgumentToken, findMissingStringConcatenationTokens, findNonArrayIndexAccessTokens, findCStyleArrayAssignmentTokens,
	analyzeDocument
};
