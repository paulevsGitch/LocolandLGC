const assert = require("assert");
const Module = require("module");

const vscodeMock = {
	EndOfLine: { LF: 1, CRLF: 2 },
	CodeActionKind: { QuickFix: "quickfix" },
	DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
	Position: class Position { constructor(line, character) { this.line = line; this.character = character; } },
	Range: class Range { constructor(start, end) { this.start = start; this.end = end; } },
	Diagnostic: class Diagnostic { constructor(range, message, severity) { this.range = range; this.message = message; this.severity = severity; } },
	CodeAction: class CodeAction { constructor(title, kind) { this.title = title; this.kind = kind; } },
	WorkspaceEdit: class WorkspaceEdit {
		constructor() { this.entries = []; }
		replace(uri, range, text) { this.entries.push({ type: "replace", uri, range, text }); }
		insert(uri, position, text) { this.entries.push({ type: "insert", uri, position, text }); }
	},
	workspace: {
		getConfiguration() {
			return { get(key, fallback) {
				const values = {
					enabled: true,
					severity: "Warning",
					checkFunctionArity: true,
					checkArgumentTypes: true,
					checkAssignments: true,
					strictUnknownFunctions: false
				};
				return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : fallback;
			}};
		},
		asRelativePath(uri) { return String(uri); }
	}
};

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
	if (request === "vscode") return vscodeMock;
	return originalLoad.call(this, request, parent, isMain);
};

const extension = require("../src/extension.js");
Module._load = originalLoad;

const {
	parseSource, makeFunctionMap, makeConstantMap, analyzeDocument, resolveVariable,
	expressionType, formatLgcText, isCompileTimeConstant, findVariableAt,
	variableReferenceTokens, renameVariableEdits, codeActionsForDiagnostics,
	setWorkspaceFunctionEntriesForTests
} = extension.__test;

const source = [
	"int counter = 0;",
	"string label = \"ready\";",
	"void LocalHelper(int unit) {",
	"    AddCommand(unit, ACT_MOVE, 10, 20);",
	"}",
	"void Test() {",
	"    LocalHelper(\"wrong\");",
	"    SetCommands(1, 42);",
	"    counter = \"not an integer\";",
	"}"
].join("\n");

const uri = { toString: () => "file:///test.lgc" };
const parsed = parseSource(source, null);
assert(parsed.functions.some(fn => fn.name === "LocalHelper"), "workspace function should be parsed");
const externalSource = "extern AddCommand(int unit, int action, int x, int y, int z) 1;";
const externalParsed = parseSource(externalSource, null);
assert(externalParsed.functions.some(fn => fn.name === "AddCommand" && fn.external), "engine prototypes should be identified as external declarations");
const bundledAddCommand = makeFunctionMap(null, externalParsed).get("AddCommand");
assert(bundledAddCommand && bundledAddCommand.source === "export.lgc" &&
	bundledAddCommand.params.length === externalParsed.functions[0].params.length &&
	bundledAddCommand.description,
	"external engine prototypes must provide the declared signature while retaining bundled API documentation");
assert(parsed.variables.has("counter"), "typed variables should be indexed");
assert(parsed.variables.has("label"), "string variables should be indexed");

const document = {
	uri,
	languageId: "lgc",
	getText() { return source; },
	positionAt(offset) {
		const before = source.slice(0, offset);
		const line = before.split("\n").length - 1;
		const lastNewline = before.lastIndexOf("\n");
		return new vscodeMock.Position(line, offset - lastNewline - 1);
	}
};

const functions = makeFunctionMap(document, parsed);
const constants = makeConstantMap(parsed);
const diagnostics = analyzeDocument(document, parsed, functions, constants);
assert(diagnostics.some(item => item.message.includes("expects int, but the expression is string")),
	"typed function arguments should be checked");
assert(diagnostics.some(item => item.message.includes("expects string, but the expression is int")),
	"string arguments should be checked");
assert(diagnostics.some(item => item.message.includes("Cannot assign string to int")),
	"typed variable assignments should be checked");


// Verify that identical variable names retain the type of their own lexical scope.
const scopedSource = [
	"string shared;",
	"void First() {",
	"    string s;",
	"    s = 1;",
	"}",
	"void Second() {",
	"    int s;",
	"    s = \"wrong\";",
	"}",
	"void Nested() {",
	"    string s;",
	"    { int s; s = \"wrong-inner\"; }",
	"    s = 1;",
	"}",
	"void Takes(string input) {",
	"    int copy;",
	"    copy = input;",
	"}",
	"void UsesGlobal() { shared = 42; }",
	"void Characters() { char c; c = 'a'; }"
].join("\n");
const scopedParsed = parseSource(scopedSource, null);
const firstS = scopedSource.indexOf("s = 1;");
const secondS = scopedSource.indexOf('s = "wrong";');
const innerS = scopedSource.indexOf('s = "wrong-inner";');
const outerS = scopedSource.lastIndexOf("s = 1;");
assert.strictEqual(resolveVariable(scopedParsed.variables, "s", firstS).type, "string",
	"string locals must keep their declared type in their own function");
assert.strictEqual(resolveVariable(scopedParsed.variables, "s", secondS).type, "int",
	"same-named int locals in another function must not overwrite string locals");
assert.strictEqual(resolveVariable(scopedParsed.variables, "s", innerS).type, "int",
	"an inner block declaration must shadow an outer declaration");
assert.strictEqual(resolveVariable(scopedParsed.variables, "s", outerS).type, "string",
	"the outer declaration must become visible again after leaving a nested block");
const parameterUse = scopedSource.indexOf("copy = input;") + "copy = ".length;
assert.strictEqual(resolveVariable(scopedParsed.variables, "input", parameterUse).type, "string",
	"function parameters must be included in function-local type resolution");
const globalUse = scopedSource.indexOf("shared = 42") + 1;
assert.strictEqual(resolveVariable(scopedParsed.variables, "shared", globalUse).type, "string",
	"global declarations must be visible inside functions");
const characterUse = scopedSource.indexOf("c = 'a'") + 1;
assert.strictEqual(resolveVariable(scopedParsed.variables, "c", characterUse).type, "char",
	"char variables must not be collapsed into int variables");

const scopedDocument = {
	uri,
	languageId: "lgc",
	getText() { return scopedSource; },
	positionAt(offset) {
		const before = scopedSource.slice(0, offset);
		const line = before.split("\n").length - 1;
		const lastNewline = before.lastIndexOf("\n");
		return new vscodeMock.Position(line, offset - lastNewline - 1);
	}
};
const scopedFunctions = makeFunctionMap(scopedDocument, scopedParsed);
const scopedDiagnostics = analyzeDocument(scopedDocument, scopedParsed, scopedFunctions, makeConstantMap(scopedParsed));
assert(scopedDiagnostics.some(item => item.message.includes("Cannot assign int to string variable 's'")),
	"assignments to string locals must be checked using the local declaration type");
assert(scopedDiagnostics.some(item => item.message.includes("Cannot assign string to int variable 's'")),
	"assignments to int locals must be checked using the local declaration type");
assert(scopedDiagnostics.some(item => item.message.includes("Cannot assign string to int variable 'copy'")),
	"function parameter types must participate in assignment checks");

function makeDocumentForText(text) {
	return {
		uri,
		languageId: "lgc",
		eol: vscodeMock.EndOfLine.LF,
		getText(range) {
			if (!range) return text;
			const start = this.offsetAt(range.start);
			const end = this.offsetAt(range.end);
			return text.slice(start, end);
		},
		positionAt(offset) {
			const before = text.slice(0, offset);
			const line = before.split("\n").length - 1;
			const lastNewline = before.lastIndexOf("\n");
			return new vscodeMock.Position(line, offset - lastNewline - 1);
		},
		offsetAt(position) {
			const lines = text.split("\n");
			let offset = 0;
			for (let line = 0; line < position.line; line++) offset += lines[line].length + 1;
			return offset + position.character;
		},
		getWordRangeAtPosition(position, regex) {
			const lines = text.split("\n");
			const line = lines[position.line] || "";
			const character = position.character;
			const pattern = regex || /[A-Za-z_]\w*/;
			let match;
			const matcher = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
			while ((match = matcher.exec(line)) !== null) {
				if (character >= match.index && character <= match.index + match[0].length) {
					return new vscodeMock.Range(
						new vscodeMock.Position(position.line, match.index),
						new vscodeMock.Position(position.line, match.index + match[0].length)
					);
				}
			}
			return null;
		},
		lineAt(line) {
			return { text: text.split("\n")[line] || "" };
		}
	};
}

// Non-constant initializers must be reported while literals, macros and constant arrays remain valid.
const initializerSource = [
	"#define BASE_VALUE 3",
	"#define FLY_COUNT1 1",
	"int globalValue = BASE_VALUE + 2;",
	"int values[] = {0, BASE_VALUE, -2};",
	"int buildFlagValue = FLY_COUNT1;",
	"int GLOBAL_RUNTIME_VALUE = 0;",
	"int copiedGlobalRuntimeValue = GLOBAL_RUNTIME_VALUE;",
	'string caption = "literal";',
	"void Initialize(int runtimeValue) {",
	"    int constantValue = 2 + 3;",
	"    int dynamicValue = runtimeValue - globalValue;",
	"    int callValue = GetMoney(0);",
	"    int copiedLocalRuntimeValue = GLOBAL_RUNTIME_VALUE;",
	"}"
].join("\n");
const initializerParsed = parseSource(initializerSource, uri);
const initializerDocument = makeDocumentForText(initializerSource);
const initializerDiagnostics = analyzeDocument(initializerDocument, initializerParsed,
	makeFunctionMap(initializerDocument, initializerParsed), makeConstantMap(initializerParsed));
const initializerErrors = initializerDiagnostics.filter(item => item.code === "lgc.nonConstantInitializer");
assert.strictEqual(initializerErrors.length, 3,
	"runtime-dependent local initializers should be rejected, while file-scope variables, literals, macros and arrays are accepted");
assert(initializerErrors.every(item => item.severity === vscodeMock.DiagnosticSeverity.Error),
	"non-constant initializers must be marked as errors");
assert(initializerErrors.some(item => item.message.includes("'runtimeValue' is a runtime variable") && item.message.includes("Fix:")),
	"initializer diagnostics must explain the runtime-value cause and provide a fix");
assert(initializerErrors.some(item => item.message.includes("GLOBAL_RUNTIME_VALUE") && item.message.includes("runtime variable")),
	"uppercase variables declared in the file must not be mistaken for build-time macros");
assert(isCompileTimeConstant(parseSource("int x;", null).tokens.slice(0, 0), new Map()) === false,
	"an empty expression cannot be treated as a compile-time constant");

// File-scope variables are mutable script state and may be initialised from other variables.
const stateChangeSource = [
	"#define STATE_OBJECTIVE_NONE 0",
	"#define STATE_OBJECTIVE_MONEY 1",
	"int map_state_old = STATE_OBJECTIVE_NONE;",
	"int map_state = STATE_OBJECTIVE_MONEY;",
	"int map_state_copy = map_state;",
	"int start_trains[] = { ATT_KAMIKAZE_UNIT, ATT_KAMIKAZE_UNIT, ATT_MEDIUM_MORTAIR, ATT_LIGHT_AIR, ATT_MEDIUM_MORTAIR, ATT_LIGHT_AIR, -1 };//",
	"StateWasChanged() {",
	"    int result;",
	"    result = map_state - map_state_old;",
	"    map_state_old = map_state;",
	"    return result != 0;",
	"}"
].join("\n");
const stateChangeParsed = parseSource(stateChangeSource, uri);
const stateChangeDocument = makeDocumentForText(stateChangeSource);
const stateChangeDiagnostics = analyzeDocument(stateChangeDocument, stateChangeParsed,
	makeFunctionMap(stateChangeDocument, stateChangeParsed), makeConstantMap(stateChangeParsed));
assert(!stateChangeDiagnostics.some(item => item.code === "lgc.nonConstantInitializer"),
	"file-scope scalar and array initializers may reference runtime variables or unresolved game constants");

// The code action can safely split one local declaration into a declaration and a runtime assignment.
const fixSource = "void Initialize() {\n    int value = GetMoney(0);\n    static int cached = GetMoney(0);\n}";
const fixDocument = makeDocumentForText(fixSource);
const fixParsed = parseSource(fixSource, uri);
const fixDiagnostics = analyzeDocument(fixDocument, fixParsed,
	makeFunctionMap(fixDocument, fixParsed), makeConstantMap(fixParsed));
const fixActions = codeActionsForDiagnostics(fixDocument, { diagnostics: fixDiagnostics.map(item => ({
	code: item.code,
	range: item.range,
	message: item.message
})) });
assert.strictEqual(fixActions.length, 1, "a simple non-static local initializer should offer a quick fix without custom diagnostic metadata");
assert(fixActions[0].title.includes("runtime assignment"), "the quick fix should describe the declaration split");
assert(fixActions[0].edit.entries.some(edit => edit.type === "insert" && edit.text.includes("value = GetMoney(0);")),
	"the quick fix should insert the runtime assignment after the declaration");

// F2 rename binding must stay inside the declaration's lexical scope.
const renameSource = [
	"#define value 99",
	"void RenameScope() {",
	"    int value;",
	"    value = 1;",
	"    {",
	"        string value;",
	'        value = "nested";',
	"    }",
	"    value = 2;",
	"}"
].join("\n");
const renameParsed = parseSource(renameSource, uri);
const outerDeclaration = findVariableAt(renameParsed, "value", renameSource.indexOf("value;"));
const innerDeclaration = findVariableAt(renameParsed, "value", renameSource.indexOf("value;", renameSource.indexOf("value;") + 1));
assert(outerDeclaration && innerDeclaration && outerDeclaration !== innerDeclaration,
	"same-named declarations in nested blocks must resolve to separate symbols");
assert.strictEqual(variableReferenceTokens(renameParsed, outerDeclaration).length, 3,
	"renaming the outer variable should include its declaration and both outer references only");
assert.strictEqual(variableReferenceTokens(renameParsed, innerDeclaration).length, 2,
	"renaming the inner variable should include only its declaration and inner reference");
const renameDocument = makeDocumentForText(renameSource);
const renamePosition = renameDocument.positionAt(renameSource.indexOf("value = 2"));
const renameEdit = renameVariableEdits(renameDocument, renameParsed, renamePosition, "score");
assert.strictEqual(renameEdit.entries.length, 3,
	"F2 rename edits must change only the declaration and references bound to the selected scope");

// A function name cannot be reused for an overload, duplicate definition or engine API replacement.
const collisionSource = [
	"void LocalName(int value) {}",
	"void LocalName(string value) {}",
	"int AddCommand() {}",
	"void Duplicate() {}",
	"void Duplicate() {}",
	"extern AddCommand(int unit, int action, int x, int y, int z) 82;"
].join("\n");
const collisionParsed = parseSource(collisionSource, uri);
const collisionDocument = makeDocumentForText(collisionSource);
const collisionDiagnostics = analyzeDocument(collisionDocument, collisionParsed,
	makeFunctionMap(collisionDocument, collisionParsed), makeConstantMap(collisionParsed));
const collisions = collisionDiagnostics.filter(item => item.code === "lgc.functionNameCollision");
assert(collisions.some(item => item.message.includes("LocalName") && item.message.includes("overloading is unsupported")),
	"overloaded functions must produce a collision diagnostic");
assert(collisions.some(item => item.message.includes("AddCommand") && item.message.includes("standard header already provides")),
	"user functions must not replace names from the engine API");
assert(collisions.some(item => item.message.includes("Duplicate") && item.message.includes("another definition")),
	"duplicate definitions must produce a collision diagnostic");
assert(collisions.every(item => item.severity === vscodeMock.DiagnosticSeverity.Error),
	"function name collisions must be marked as errors");
assert(!collisions.some(item => item.message.includes("extern AddCommand")),
	"an extern declaration of a bundled engine API must remain valid");

const guardedFallbackSource = [
	"#ifndef EventHook",
	"EventHook(int value) { DefaultHook(value); }",
	"#endif",
	"EventHook(int value) { CustomHook(value); }"
].join("\n");
const guardedParsed = parseSource(guardedFallbackSource, uri);
assert(guardedParsed.functions.find(fn => fn.name === "EventHook" && fn.preprocessorGuards.includes("EventHook")),
	"function declarations under #ifndef NAME must retain their preprocessor guard");
const guardedDocument = makeDocumentForText(guardedFallbackSource);
const guardedDiagnostics = analyzeDocument(guardedDocument, guardedParsed,
	makeFunctionMap(guardedDocument, guardedParsed), makeConstantMap(guardedParsed));
assert(!guardedDiagnostics.some(item => item.code === "lgc.functionNameCollision"),
	"a same-name #ifndef fallback should not be reported as a duplicate definition");

// Workspace declarations are visible for collision checks when the current script includes them.
const workspaceCollisionUri = { toString: () => "file:///another-script.lgc" };
const workspaceCollisionFunction = parseSource("void WorkspaceHelper() {}", workspaceCollisionUri).functions[0];
setWorkspaceFunctionEntriesForTests(new Map([["WorkspaceHelper", [workspaceCollisionFunction]]]));
const currentCollisionSource = '#include "another-script.lgc"\nvoid WorkspaceHelper() {}';
const currentCollisionDocument = makeDocumentForText(currentCollisionSource);
const currentCollisionParsed = parseSource(currentCollisionSource, uri);
const workspaceCollisionDiagnostics = analyzeDocument(currentCollisionDocument, currentCollisionParsed,
	makeFunctionMap(currentCollisionDocument, currentCollisionParsed), makeConstantMap(currentCollisionParsed));
assert(workspaceCollisionDiagnostics.some(item => item.code === "lgc.functionNameCollision" &&
	item.message.includes("another included script already declares")),
	"a function name already used by another workspace script must be reported");
setWorkspaceFunctionEntriesForTests(new Map());

const returnTypeSource = [
	'string MakeString() { return "text"; }',
	"int MakeInt() { return 1; }",
	"void CheckReturns() { SetCommands(1, MakeString()); SetCommands(1, MakeInt()); }"
].join("\n");
const returnTypeParsed = parseSource(returnTypeSource, null);
const returnTypeDocument = {
	uri,
	languageId: "lgc",
	getText() { return returnTypeSource; },
	positionAt(offset) {
		const before = returnTypeSource.slice(0, offset);
		const line = before.split("\n").length - 1;
		const lastNewline = before.lastIndexOf("\n");
		return new vscodeMock.Position(line, offset - lastNewline - 1);
	}
};
const returnTypeDiagnostics = analyzeDocument(returnTypeDocument, returnTypeParsed,
	makeFunctionMap(returnTypeDocument, returnTypeParsed), makeConstantMap(returnTypeParsed));
assert(returnTypeDiagnostics.some(item => item.message.includes("expects string, but the expression is int")),
	"known function return types must be checked when passed as arguments");


const inferredReturnSource = [
	'MakeText() { return "text"; }',
	'MakeNumber() { return -42; }',
	'MakeMixed(int flag) { if (flag) return "text"; return 42; }',
	'void CheckInferredReturns() { SetCommands(1, MakeText()); SetCommands(1, MakeNumber()); }'
].join("\n");
const inferredReturnParsed = parseSource(inferredReturnSource, null);
assert.strictEqual(inferredReturnParsed.functions.find(fn => fn.name === "MakeText").returnType, "string",
	"unannotated helper return types should be inferred from consistent return statements");
assert.strictEqual(inferredReturnParsed.functions.find(fn => fn.name === "MakeNumber").returnType, "int",
	"unary numeric return expressions should be inferred as int");
assert.strictEqual(inferredReturnParsed.functions.find(fn => fn.name === "MakeMixed").returnType, "unknown",
	"conflicting return expressions must remain unknown rather than guessing");
const inferredReturnDocument = {
	uri,
	languageId: "lgc",
	getText() { return inferredReturnSource; },
	positionAt(offset) {
		const before = inferredReturnSource.slice(0, offset);
		const line = before.split("\n").length - 1;
		const lastNewline = before.lastIndexOf("\n");
		return new vscodeMock.Position(line, offset - lastNewline - 1);
	}
};
const inferredReturnDiagnostics = analyzeDocument(inferredReturnDocument, inferredReturnParsed,
	makeFunctionMap(inferredReturnDocument, inferredReturnParsed), makeConstantMap(inferredReturnParsed));
assert(inferredReturnDiagnostics.some(item => item.message.includes("expects string, but the expression is int")),
	"inferred helper return types should be used for function argument validation");


// Verify formatting output, custom settings, comment/string preservation and idempotency.
const unformatted = [
	'#include "base.lgc"',
	'int Run(int x,int y){string text="brace { ; } // not a comment";if(x>0){Foo(x,y);}// trailing comment',
	'else{text="done";}for(int i=0;i<3;i++){text=text+"!";}return x?y:0;}',
	''
].join("\n");
const formatted = formatLgcText(unformatted);
assert(formatted.includes('    if (x > 0) {'), "control-flow blocks should be indented and use the configured same-line brace style");
assert(formatted.includes('Foo(x, y);'), "commas should be followed by a space");
assert(formatted.includes('// trailing comment'), "line comments should be preserved");
assert(formatted.includes('"brace { ; } // not a comment"'), "string contents must remain unchanged");
assert(formatted.includes('return x ? y : 0;'), "ternary expressions should receive consistent spacing");
assert.strictEqual(formatLgcText(formatted), formatted, "formatting should be idempotent");
const caseIndented = formatLgcText('void Test(){switch(1){case 0:break;default:foo();}}', { indentCaseLabels: true });
assert(caseIndented.includes('        case 0:\n            break;'), "indented case labels should keep their statements one level deeper");
assert(caseIndented.includes('    }\n}'), "switch closing braces should return to the correct indentation after case labels");
const blankLines = formatLgcText('void First(){}\n\nvoid Second(){}');
assert(blankLines.includes('void First() {}\n\nvoid Second() {}'), "blank lines between top-level functions should be preserved by default");

const tabsFormatted = formatLgcText('void Test(){if(1){Call(1,2);}}', {
	indentStyle: "tabs",
	braceStyle: "nextLine",
	spaceBeforeParens: "always",
	spaceInsideParentheses: true,
	spaceAfterComma: false
});
assert(tabsFormatted.includes('void Test ()\n{'), "next-line braces and always-space-before-parens settings should be honored");
const allmanConditional = formatLgcText('void Branch(){if(a){}else if(b){}else{Run();}}', { braceStyle: "nextLine" });
assert(allmanConditional.includes('    {}\n    else if (b)\n    {}\n    else\n    {'), "next-line brace style should also move else clauses consistently");
assert(tabsFormatted.includes('\t\tCall ( 1,2 );'), "tabs, nested indentation, parenthesis padding and comma settings should be honored");
assert.strictEqual(formatLgcText(tabsFormatted, {
	indentStyle: "tabs", braceStyle: "nextLine", spaceBeforeParens: "always",
	spaceInsideParentheses: true, spaceAfterComma: false
}), tabsFormatted, "non-default formatting should also be idempotent");

const compactFormatted = formatLgcText('int f(){int a=1+2;return a;}', {
	indentStyle: "spaces", indentSize: 2, spaceAroundOperators: false,
	blankLinesBetweenFunctions: 0, preserveBlankLines: false, insertFinalNewline: false
});
assert(compactFormatted.includes('  int a=1+2;'), "operator spacing and indentation size settings should be honored");
assert(!compactFormatted.endsWith("\n"), "insertFinalNewline=false should be honored");

const shortArrayFormatted = formatLgcText("int short_values[] = {0,1,2};");
assert(shortArrayFormatted.includes("{ 0, 1, 2 }"), "arrays with fewer than fifty elements should be formatted on one line");
assert.strictEqual(formatLgcText(shortArrayFormatted), shortArrayFormatted,
	"single-line array formatting should be idempotent");
assert(formatLgcText("int empty_values[] = {};").includes("= {};"),
	"empty array initializers should remain on one line");
const largeArraySource = `int large_values[] = {${Array.from({ length: 50 }, (_value, index) => index).join(",")}};`;
const largeArrayFormatted = formatLgcText(largeArraySource);
const largeArrayBody = largeArrayFormatted.slice(largeArrayFormatted.indexOf("{") + 1, largeArrayFormatted.indexOf("}"));
const largeArrayLineCounts = largeArrayBody.split("\n")
	.map(line => (line.match(/\b\d+\b/g) || []).length).filter(count => count > 0);
assert.deepStrictEqual(largeArrayLineCounts, [20, 20, 10],
	"arrays with fifty or more elements should wrap after each group of twenty elements");
assert.strictEqual(formatLgcText(largeArrayFormatted), largeArrayFormatted,
	"multi-line array formatting should be idempotent");

const gotoSource = [
	"void GotoExample() {",
	"\tgoto TheLabel;",
	"TheLabel:",
	"\treturn;",
	"}"
].join("\n");
const gotoParsed = parseSource(gotoSource, null);
const gotoDocument = makeDocumentForText(gotoSource);
const gotoDiagnostics = analyzeDocument(gotoDocument, gotoParsed,
	makeFunctionMap(gotoDocument, gotoParsed), makeConstantMap(gotoParsed));
assert(!gotoDiagnostics.some(item => item.message.includes("TheLabel")),
	"goto targets and label declarations must not be reported as unknown values");
assert(!gotoDiagnostics.some(item => item.code === "lgc.missingSemicolon"),
	"goto statements and label declarations must pass statement-terminator checks");
const missingGotoSource = [
	"void MissingGotoTarget() {",
	"\tgoto MissingLabel;",
	"}"
].join("\n");
const missingGotoParsed = parseSource(missingGotoSource, null);
const missingGotoDocument = makeDocumentForText(missingGotoSource);
const missingGotoDiagnostics = analyzeDocument(missingGotoDocument, missingGotoParsed,
	makeFunctionMap(missingGotoDocument, missingGotoParsed), makeConstantMap(missingGotoParsed));
assert(missingGotoDiagnostics.some(item => item.code === "lgc.unknownGotoLabel" && item.message.includes("MissingLabel")),
	"goto targets without a label in the same function must receive an error diagnostic");
const crossFunctionGotoSource = [
	"void FirstFunction() {",
	"\tgoto SharedLabel;",
	"}",
	"void SecondFunction() {",
	"SharedLabel:",
	"\treturn;",
	"}"
].join("\n");
const crossFunctionParsed = parseSource(crossFunctionGotoSource, null);
const crossFunctionDocument = makeDocumentForText(crossFunctionGotoSource);
const crossFunctionDiagnostics = analyzeDocument(crossFunctionDocument, crossFunctionParsed,
	makeFunctionMap(crossFunctionDocument, crossFunctionParsed), makeConstantMap(crossFunctionParsed));
assert(crossFunctionDiagnostics.some(item => item.code === "lgc.unknownGotoLabel"),
	"a label declared in another function must not satisfy a goto target");
const { findUnusedLabelRanges } = require("../src/label-highlighting");
const labelHighlightSource = [
	"void LabelHighlighting() {",
	"\tgoto UsedLabel;",
	"UnusedLabel:",
	"\treturn;",
	"UsedLabel:",
	"\treturn;",
	"}"
].join("\n");
const labelHighlightParsed = parseSource(labelHighlightSource, null);
assert.deepStrictEqual(findUnusedLabelRanges(labelHighlightSource, labelHighlightParsed).map(range =>
	labelHighlightSource.slice(range.start, range.end)), ["UnusedLabel"],
	"labels without incoming goto statements must be returned for grey highlighting while used labels stay normal");
const grammar = require("../syntaxes/lgc.tmLanguage.json");
const gotoGrammar = grammar.repository.control.patterns.find(item => item.name === "meta.goto.lgc");
assert(gotoGrammar && gotoGrammar.captures["2"].name === "entity.name.label.lgc",
	"goto targets must receive the label syntax scope");

const continueSource = "void InvalidContinue() {\n\tcontinue;\n}";
const continueParsed = parseSource(continueSource, null);
const continueDocument = makeDocumentForText(continueSource);
const continueDiagnostics = analyzeDocument(continueDocument, continueParsed,
	makeFunctionMap(continueDocument, continueParsed), makeConstantMap(continueParsed));
assert(continueDiagnostics.some(item => item.code === "lgc.unsupportedContinue"),
	"continue must receive an explicit unsupported-language diagnostic");

const aliasSource = [
	"#define func_a func_b",
	"void func_b(int value) {}",
	"void AliasCall() {",
	"\tfunc_a();",
	"}",
	"void SecondAliasCall() {",
	"\tfunc_a();",
	"}"
].join("\n");
const aliasParsed = parseSource(aliasSource, null);
const aliasDocument = makeDocumentForText(aliasSource);
const aliasDiagnostics = analyzeDocument(aliasDocument, aliasParsed,
	makeFunctionMap(aliasDocument, aliasParsed), makeConstantMap(aliasParsed));
assert(aliasDiagnostics.some(item => item.code === "lgc.missingRequiredArguments" && item.message.includes("func_a")),
	"object-like #define aliases to functions must reuse the target function signature");

const { collectFunctionAliases, findFunctionAliasRanges, findDefinedIdentifierRanges } = require("../src/define-highlighting");
const { tokenize } = require("../src/lexer");
const aliasHighlights = collectFunctionAliases(aliasSource, new Map([["func_b", {}]]));
assert.strictEqual(aliasHighlights.get("func_a").target, "func_b",
	"a direct object-like define targeting a known function must be classified as a function alias");
const aliasRanges = findFunctionAliasRanges(tokenize(aliasSource), aliasHighlights);
assert.strictEqual(aliasRanges.length, 5,
	"function aliases and every known function identifier, including the target function declaration, must receive the function-name foreground");
const aliasTargetOffset = aliasSource.indexOf("func_b");
assert(aliasRanges.some(range => range.start === aliasTargetOffset && range.end === aliasTargetOffset + "func_b".length),
	"the function name on the right-hand side of a #define alias must receive the function foreground");
const aliasCatalogSource = [
	"#define RandomAlias Random",
	"#define RandomAlias2 RandomAlias",
	"void AliasCatalogCall() {",
	"\tRandomAlias2(10);",
	"}"
].join("\n");
const aliasCatalogParsed = parseSource(aliasCatalogSource, null);
const aliasCatalogDocument = makeDocumentForText(aliasCatalogSource);
const aliasCatalogFunctions = makeFunctionMap(aliasCatalogDocument, aliasCatalogParsed);
const chainedFunctionAliases = collectFunctionAliases(aliasCatalogSource, aliasCatalogFunctions);
assert.strictEqual(chainedFunctionAliases.get("RandomAlias")?.target, "Random",
	"an alias to a catalogue function must receive function highlighting");
assert.strictEqual(chainedFunctionAliases.get("RandomAlias2")?.target, "Random",
	"function highlighting must resolve chains of object-like macro aliases");
const aliasDefinedNames = require("../src/define-highlighting").collectDefinedNames(aliasCatalogSource);
for (const aliasName of chainedFunctionAliases.keys()) aliasDefinedNames.delete(aliasName);
assert(!findDefinedIdentifierRanges(tokenize(aliasCatalogSource), aliasDefinedNames)
	.some(range => aliasCatalogSource.slice(range.start, range.end) === "RandomAlias2"),
	"function aliases must be excluded from the constant decoration set");
const includedAliasUsageSource = "void IncludedAliasCall() {\n\tExternalFuncAlias();\n}";
const includedFunctionAliases = collectFunctionAliases(
	includedAliasUsageSource,
	new Map([["func_b", {}]]),
	new Map([["ExternalFuncAlias", { value: "func_b", params: null }]])
);
assert.strictEqual(includedFunctionAliases.get("ExternalFuncAlias").target, "func_b",
	"function aliases declared in visible included files must be resolved from indexed workspace defines");
assert.strictEqual(findFunctionAliasRanges(tokenize(includedAliasUsageSource), includedFunctionAliases).length, 1,
	"calls to a function alias declared in an included file must receive the function foreground");

const builtinFunctionCatalogue = require("../data/functions.json");
const builtinFunctions = new Map(builtinFunctionCatalogue.map(item => [item.name, item]));
const builtinNamesWithoutIncludes = ["Random", "GetDirection"];
assert(builtinNamesWithoutIncludes.every(name => builtinFunctions.has(name)),
	"the built-in function highlight regression must use names registered in functions.json");
const standaloneBuiltinSource = [
	"void ChildBuiltInScript() {",
	"\tRandom(10);",
	"\tGetDirection(1);",
	"}"
].join("\n");
const standaloneBuiltinFunctions = collectFunctionAliases(standaloneBuiltinSource, builtinFunctions);
const standaloneBuiltinRanges = findFunctionAliasRanges(tokenize(standaloneBuiltinSource), standaloneBuiltinFunctions);
assert.strictEqual(standaloneBuiltinRanges.length, 2,
	"all functions declared in functions.json must receive function highlighting even when their built-in source is not included");
assert(builtinNamesWithoutIncludes.every(name => standaloneBuiltinFunctions.has(name)),
	"catalogue function names must be seeded into the function classification without any local or inherited #define");

const extensionSource = require("fs").readFileSync(require("path").join(__dirname, "../src/extension.js"), "utf8");
assert(!/#(?:[0-9A-Fa-f]{3}){1,2}\b/.test(extensionSource),
	"extension.js must not contain hard-coded hexadecimal colours");
const colorSettings = require("../package.json").contributes.configuration.properties;
assert.strictEqual(colorSettings["lgc.colors.goto"].default, "#d63fb5",
	"goto foreground must be configurable with the requested default colour");
assert.strictEqual(colorSettings["lgc.colors.label"].default, "#ff95e8",
	"label foreground must be configurable with the requested default colour");
for (const setting of ["defineConstant", "functionAlias", "intVariable", "stringVariable", "unusedSymbol", "goto", "label", "unusedLabel"]) {
	assert(colorSettings[`lgc.colors.${setting}`], `lgc.colors.${setting} must be declared in package.json`);
}

const { KEYWORDS, CONTROL_WORDS } = require("../src/language-constants");
assert(KEYWORDS.includes("goto") && !KEYWORDS.includes("continue"),
	"goto must be offered as a supported keyword and continue must not be offered as a supported keyword");
assert(CONTROL_WORDS.has("goto") && CONTROL_WORDS.has("continue"),
	"both goto and the rejected continue token must remain reserved for parser recognition");

const formatter = require("../src/formatter");
const tokenSample = 'string s="// /* } ;"; /* block\n comment */ int x=a->b[0]+1; // tail\n';
const originalTokens = formatter.scanTokens(tokenSample).map(token => token.value);
const formattedTokens = formatter.scanTokens(formatLgcText(tokenSample)).map(token => token.value);
assert.deepStrictEqual(formattedTokens, originalTokens, "formatting must preserve all lexical tokens, comments and literals");
const crlfFormatted = formatLgcText('void CrLf(){\r\nint value=1;\r\n}\r\n');
assert(!crlfFormatted.replace(/\r\n/g, "").includes("\n"), "the source CRLF line-ending style should be preserved");

const catalog = require("../data/functions.json");
const constantCatalog = require("../data/constants.json");
const getModVid = catalog.find(item => item.name === "GetModVid");
assert(getModVid && getModVid.signature === "GetModVid(string modId)" && getModVid.returnType === "int",
	"GetModVid must be added as a typed OpenLocoland API function");
assert(getModVid.description.includes("mod:name") && getModVid.description.includes("Returns 0"),
	"GetModVid documentation must explain the mod string identifier and the zero fallback");
assert(catalog.find(item => item.name === "GetDirection").description.includes("0 to 256"),
	"GetDirection documentation must state the complete direction-angle range");
assert(catalog.find(item => item.name === "MenuFind").description.includes("0 to 256"),
	"menu direction documentation must state the complete angle range as well as the wildcard");
const getModVidSource = "void ResolveMod() {\n\tint vid;\n\tvid = GetModVid(\"mod:name\");\n}";
const getModVidParsed = parseSource(getModVidSource, null);
const getModVidDocument = makeDocumentForText(getModVidSource);
const getModVidDiagnostics = analyzeDocument(getModVidDocument, getModVidParsed,
	makeFunctionMap(getModVidDocument, getModVidParsed), makeConstantMap(getModVidParsed));
assert(!getModVidDiagnostics.some(item => item.code === "lgc.unknownFunction"),
	"GetModVid must be available without a standard-header include in OpenLocoland scripts");
assert(catalog.length >= 200, "built-in and helper catalog should be populated");
assert(constantCatalog.length >= 400, "engine constants should be populated");
assert(catalog.every(item => !/[А-Яа-яЁё]/.test(item.description)), "function documentation must be English");
assert(constantCatalog.every(item => !/[А-Яа-яЁё]/.test(item.description)), "constant documentation must be English");

console.log(`Smoke tests passed (${catalog.length} functions, ${constantCatalog.length} constants).`);
