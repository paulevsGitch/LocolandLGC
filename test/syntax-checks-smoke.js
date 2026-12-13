"use strict";

const assert = require("assert");
const {
	findForLoopIntDeclarations,
	findMissingSemicolonTokens,
	findForLoopSeparatorErrors,
	findRepeatedAssignmentTokens,
	findDuplicateDeclarationTokens,
	findUnsupportedContinueTokens
} = require("../src/syntax-checks");
const { tokenize } = require("../src/lexer");
const { parseSyntax } = require("../src/parser");
const { analyzeDocument } = require("../src/analyzer");
const { findUnusedSymbolRanges } = require("../src/variable-highlighting");

function tokenizeForTest(text) {
	const tokens = [];
	let line = 0;
	let i = 0;

	while (i < text.length) {
		const ch = text[i];
		if (ch === "\n") { line++; i++; continue; }
		if (/\s/.test(ch)) { i++; continue; }
		if (ch === "/" && text[i + 1] === "/") {
			while (i < text.length && text[i] !== "\n") i++;
			continue;
		}
		if (ch === "/" && text[i + 1] === "*") {
			i += 2;
			while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
				if (text[i] === "\n") line++;
				i++;
			}
			i = Math.min(text.length, i + 2);
			continue;
		}

		const start = i;
		const startLine = line;
		if (ch === "\"" || ch === "'") {
			const quote = ch;
			i++;
			while (i < text.length) {
				if (text[i] === "\\") { i += 2; continue; }
				if (text[i] === quote) { i++; break; }
				if (text[i] === "\n") line++;
				i++;
			}
			tokens.push({ type: quote === "\"" ? "string" : "char", value: text.slice(start, i), start, end: i, line: startLine });
			continue;
		}
		if (/[A-Za-z_]/.test(ch)) {
			i++;
			while (i < text.length && /[A-Za-z0-9_]/.test(text[i])) i++;
			tokens.push({ type: "identifier", value: text.slice(start, i), start, end: i, line: startLine });
			continue;
		}
		if (/[0-9]/.test(ch)) {
			i++;
			while (i < text.length && /[0-9.]/.test(text[i])) i++;
			tokens.push({ type: "number", value: text.slice(start, i), start, end: i, line: startLine });
			continue;
		}

		const op = ["==", "!=", "<=", ">=", "&&", "||", "++", "--", "->"].find(item => text.startsWith(item, i));
		if (op) {
			i += op.length;
			tokens.push({ type: "operator", value: op, start, end: i, line: startLine });
		} else {
			i++;
			tokens.push({ type: "punctuation", value: ch, start, end: i, line: startLine });
		}
	}

	return tokens;
}

function missingLines(source, functions = []) {
	return findMissingSemicolonTokens(tokenizeForTest(source), source, { functions })
		.map(token => token.line + 1);
}

const forSource = [
	"for (int i = 0; i < 4; i++) {",
	"    Action(i);",
	"}",
	"// for (int ignored = 0; ignored < 1; ignored++)",
	"#define LOOP for (int macroIndex = 0; macroIndex < 1; macroIndex++) \\",
	"    macroIndex++",
	"string text = \"for (int alsoIgnored = 0;\";"
].join("\n");
const declarations = findForLoopIntDeclarations(tokenizeForTest(forSource), forSource);
assert.strictEqual(declarations.length, 1, "only a real int declaration in a for header should be detected");
assert.strictEqual(declarations[0].nameToken.value, "i");

const missingSource = [
	"#define FLAG 1",
	"int missingDeclaration = 1",
	"int validDeclaration = 2;",
	"void Update()",
	"{",
	"    Action(0)",
	"    if (validDeclaration > 0)",
	"    {",
	"        return validDeclaration",
	"    }",
	"    int wrapped = 1 +",
	"        2;",
	"    Action(",
	"        1, 2);",
	"    int values[] = {",
	"        1,",
	"        2",
	"    };",
	"}",
	"#define MULTILINE(x) \\",
	"    x + 1",
	"do { Action(1); } while (validDeclaration > 0)"
].join("\n");
const fakeFunction = {
	name: "Update",
	offset: tokenizeForTest(missingSource).find(token => token.value === "Update").start,
	bodyOpenOffset: missingSource.indexOf("{")
};
assert.deepStrictEqual(missingLines(missingSource, [fakeFunction]), [2, 6, 9, 22],
	"only completed statement lines should require semicolons; directives and headers are exempt");

const initializerMissing = "int values[] = {\n    1,\n    2\n}";
assert.deepStrictEqual(missingLines(initializerMissing), [4],
	"an initializer closing brace must be followed by a semicolon");

const nestedInitializer = "int values[] = {\n    {1, 2},\n    {3, 4}\n};";
assert.deepStrictEqual(missingLines(nestedInitializer), [],
	"nested initializer braces must not trigger a semicolon warning");

const iffHeader = "void Test() {\n    iff(ready)\n    {\n        Action();\n    }\n}";
const iffFunction = {
	name: "Test",
	offset: tokenizeForTest(iffHeader).find(token => token.value === "Test").start,
	bodyOpenOffset: iffHeader.indexOf("{")
};
assert.deepStrictEqual(missingLines(iffHeader, [iffFunction]), [],
	"LGC iff control-flow headers must not be reported as missing semicolons");

const doWhile = "do {\n    Action();\n} while (ready)";
assert.deepStrictEqual(missingLines(doWhile), [3],
	"a do-while tail requires its terminating semicolon");



// Version 0.1.7 syntax/semantic regressions are also exercised through the same
// analyzer entry point used by the extension, not only through helper functions.
const vscode = {
	DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
	Position: class Position { constructor(line, character) { this.line = line; this.character = character; } },
	Range: class Range { constructor(start, end) { this.start = start; this.end = end; } },
	Diagnostic: class Diagnostic { constructor(range, message, severity) { this.range = range; this.message = message; this.severity = severity; } },
	workspace: {
		getConfiguration() {
			return { get(_key, fallback) { return fallback; } };
		}
	}
};

function analyze(source, functionCatalog = []) {
	const uri = { toString: () => "file:///syntax-check-regression.lgc" };
	const parsed = parseSyntax(source, uri, () => "syntax-check-regression.lgc");
	const functions = new Map(functionCatalog.map(item => [item.name, item]));
	for (const fn of parsed.functions) functions.set(fn.name, fn);
	const document = {
		uri,
		languageId: "lgc",
		getText: () => source,
		positionAt(offset) {
			const before = source.slice(0, offset);
			const line = before.split("\n").length - 1;
			const lastNewline = before.lastIndexOf("\n");
			return new vscode.Position(line, offset - lastNewline - 1);
		}
	};
	return { parsed, diagnostics: analyzeDocument(vscode, document, parsed, functions, parsed.constants, new Map(), functionCatalog) };
}

const commaForSource = "void Test() { for (x = 0, x < 50, x++) { Action(x); } }";
const commaForTokens = tokenize(commaForSource);
assert.strictEqual(findForLoopSeparatorErrors(commaForTokens, commaForSource).length, 2,
	"top-level commas in a for header must be reported as invalid separators");
let result = analyze(commaForSource);
assert(result.diagnostics.some(item => item.code === "lgc.invalidForLoopSeparator" && item.severity === vscode.DiagnosticSeverity.Error),
	"comma-separated for-loop clauses must produce an error diagnostic");
result = analyze("void Test() { int x; for (x = 0; x < 50; x++) { Action(x); } }");
assert(!result.diagnostics.some(item => item.code === "lgc.invalidForLoopSeparator"),
	"the valid semicolon-separated for-loop header must remain accepted");

const duplicateSource = [
	"int x;",
	"int x;",
	"#define LIMIT 10",
	"#define LIMIT 20",
	"void SeparateScope() { int x; }",
	"void NestedScope() { int y; { int y; } }"
].join("\n");
result = analyze(duplicateSource);
assert(result.diagnostics.some(item => item.code === "lgc.duplicateDeclaration" && item.message.includes("variable declaration 'x'")),
	"a repeated variable declaration in the same scope must be an error");
const defineOverride = result.diagnostics.find(item => item.code === "lgc.duplicateDeclaration" &&
	item.message.includes("Constant 'LIMIT' is redefined"));
assert(defineOverride && defineOverride.severity === vscode.DiagnosticSeverity.Warning,
	"a repeated #define constant in the same preprocessor branch must be a warning because the last value wins");
assert(result.diagnostics.some(item => item.code === "lgc.duplicateDeclaration" &&
	item.message.includes("variable declaration 'x'") && item.severity === vscode.DiagnosticSeverity.Error),
	"repeated variable declarations must remain errors");
assert(result.diagnostics.some(item => item.code === "lgc.duplicateDeclaration" && item.message.includes("variable declaration 'y'") &&
	item.severity === vscode.DiagnosticSeverity.Error),
	"a declaration that shadows a variable in a nested lexical scope must be rejected");
result = analyze("void Test(int value) { { int value; } }");
assert(result.diagnostics.some(item => item.code === "lgc.duplicateDeclaration" && item.message.includes("variable declaration 'value'")),
	"a nested declaration must not redeclare a function parameter");
result = analyze("void Test() { { int sibling; } { int sibling; } }");
assert(!result.diagnostics.some(item => item.code === "lgc.duplicateDeclaration" && item.message.includes("variable declaration 'sibling'")),
	"same-named variables in sibling blocks must remain independent");

const branchDuplicateSource = [
	"#ifdef FEATURE_A",
	"#define MODE 1",
	"#else",
	"#define MODE 2",
	"#endif"
].join("\n");
result = analyze(branchDuplicateSource);
assert(!result.diagnostics.some(item => item.code === "lgc.duplicateDeclaration"),
	"same-named constants in mutually exclusive preprocessor branches must remain valid");

const repeatedEqualsSource = "void Test() { int dx; dx =  = MapSizeX() / 2; }";
assert.strictEqual(findRepeatedAssignmentTokens(tokenize(repeatedEqualsSource), repeatedEqualsSource).length, 1,
	"a spaced repeated assignment operator must be detected once");
result = analyze(repeatedEqualsSource);
assert(result.diagnostics.some(item => item.code === "lgc.repeatedAssignmentOperator" && item.severity === vscode.DiagnosticSeverity.Error),
	"adjacent assignment operators must produce an error diagnostic");
result = analyze("void Test() { int dx; dx = MapSizeX() == 0; } ");
assert(!result.diagnostics.some(item => item.code === "lgc.repeatedAssignmentOperator"),
	"the equality comparison operator must not be mistaken for repeated assignment");

const requiredFunction = {
	name: "NeedsRequiredArgument",
	returnType: "void",
	params: [{ name: "value", type: "int", optional: false }],
	signature: "NeedsRequiredArgument(int value)",
	source: "export.lgc",
	external: true
};
result = analyze("void Test() { NeedsRequiredArgument(); }", [requiredFunction]);
const missingArgument = result.diagnostics.find(item => item.message.includes("NeedsRequiredArgument expects"));
assert(missingArgument && missingArgument.severity === vscode.DiagnosticSeverity.Error,
	"calls missing required arguments must be errors rather than warnings");
result = analyze("void Test() { NeedsRequiredArgument(1, 2); }", [requiredFunction]);
const extraArgument = result.diagnostics.find(item => item.code === "lgc.tooManyArguments");
assert(extraArgument && extraArgument.severity === vscode.DiagnosticSeverity.Error,
	"calls with too many arguments must be errors rather than warnings");

console.log("LGC syntax-check smoke tests passed.");

// Version 0.2.0: stricter loop, define, array and expression syntax checks.
const tooManyForSeparators = "void Test() { for (sprite = FirstSprite(); sprite; sprite; sprite = NextSprite()) { Action(sprite); } }";
result = analyze(tooManyForSeparators);
assert(result.diagnostics.some(item => item.code === "lgc.invalidForLoopSeparator" && item.severity === vscode.DiagnosticSeverity.Error),
	"a for header with more than two top-level separators must be rejected");

const incompleteDefine = "#define RAILS_DX\nvoid Test() { int value; value = 1; }";
result = analyze(incompleteDefine);
assert(result.diagnostics.some(item => item.code === "lgc.invalidDefineSyntax" && item.severity === vscode.DiagnosticSeverity.Error),
	"an object-like #define without a replacement value must be rejected");

const arrayDeclarationSource = [
	"int missingSize[];",
	"int fixedSize[2];",
	"int initialized[] = { 0, 1 };",
	"int missingEquals[] { 41, 69 };"
].join("\n");
result = analyze(arrayDeclarationSource);
assert(result.diagnostics.some(item => item.code === "lgc.unsizedArrayWithoutInitializer"),
	"an unsized array without an initializer must be rejected");
assert(result.diagnostics.some(item => item.code === "lgc.arrayInitializerMissingEquals"),
	"an array brace initializer without '=' must be rejected");
assert(!result.diagnostics.some(item => item.code === "lgc.unsizedArrayWithoutInitializer" &&
	(item.message.includes("fixedSize") || item.message.includes("initialized"))),
	"fixed-size arrays and unsized arrays with '=' initializers must remain valid");

const arrayArgumentSource = [
	"ConsumeScalar(int value) { return value; }",
	"void Test() {",
	"    int values[2];",
	"    ConsumeScalar(values);",
	"    ConsumeScalar(values[0]);",
	"}"
].join("\n");
result = analyze(arrayArgumentSource);
const arrayArgumentErrors = result.diagnostics.filter(item => item.code === "lgc.arrayFunctionArgument");
assert.strictEqual(arrayArgumentErrors.length, 1, "a whole array must be rejected when the receiving parameter is scalar, while an indexed element remains valid");
assert(arrayArgumentErrors[0].message.includes("pointer parameter") && arrayArgumentErrors[0].severity === vscode.DiagnosticSeverity.Error,
	"array-to-scalar mismatches must explain that the callee needs a pointer parameter");

const pointerParameterSource = [
	"ConsumeArray(int *values) { return values[0]; }",
	"ForwardArray(int *values) { ConsumeArray(values); return 0; }",
	"void Test() {",
	"    int values[2];",
	"    int scalar;",
	"    ConsumeArray(values);",
	"    ConsumeArray(scalar);",
	"}"
].join("\n");
result = analyze(pointerParameterSource);
const pointerArrayErrors = result.diagnostics.filter(item => item.code === "lgc.arrayFunctionArgument");
assert.strictEqual(pointerArrayErrors.length, 0, "custom functions with typed pointer parameters must accept whole arrays, including forwarded pointer parameters");
const pointerScalarErrors = result.diagnostics.filter(item => item.code === "lgc.pointerArgumentRequiresArray");
assert.strictEqual(pointerScalarErrors.length, 1, "a typed pointer parameter must reject a scalar argument");
const parsedPointerFunction = result.parsed.functions.find(fn => fn.name === "ConsumeArray");
assert(parsedPointerFunction && parsedPointerFunction.signature.includes("int *values"),
	"custom pointer parameter signatures must preserve the pointer declarator");
assert(parsedPointerFunction.params[0].isPointer && parsedPointerFunction.params[0].acceptsArray &&
	parsedPointerFunction.params[0].type === "int" && !parsedPointerFunction.params[0].isArray,
	"a typed pointer parameter must retain its primitive type and explicit pointer metadata");
assert(result.parsed.variables.get("values").some(item => item.isArray && item.isLocal),
	"pointer parameters must resolve as array-like values inside their function bodies");

const engineArrayFunctions = require("../data/functions.json").filter(item =>
	["arr_cpp", "arr_gettype", "BuildTrain", "StartCreateTrain", "UniqueNum"].includes(item.name));
result = analyze("void Test() { int train[4]; arr_cpp(train, train); arr_gettype(train, 1); BuildTrain(0, train); StartCreateTrain(train, 0, 0, 0); UniqueNum(train); }", engineArrayFunctions);
assert(!result.diagnostics.some(item => item.code === "lgc.arrayFunctionArgument" || item.code === "lgc.pointerArgumentRequiresArray"),
	"standard engine functions declared with pointer parameters must accept whole array arguments");
assert(engineArrayFunctions.every(fn => fn.params.some(param => param.isPointer && param.acceptsArray && param.type === "int" && !param.isArray)),
	"standard array-accepting parameters must declare typed pointer metadata in the catalogue");

const arrayParameterSource = "Consume(int values[]) { return 0; }";
result = analyze(arrayParameterSource);
assert(result.diagnostics.some(item => item.code === "lgc.arrayFunctionParameter"),
	"array parameters using [] syntax must be rejected in favour of typed pointers");
const pointerParameterDeclaration = "Consume(int *values) { return values[0]; }";
result = analyze(pointerParameterDeclaration);
assert(!result.diagnostics.some(item => item.code === "lgc.arrayFunctionParameter"),
	"typed pointer parameters must be accepted in custom function declarations");

const shuffleArraySource = [
	"ShuffleArray(int *array, int length) {",
	"  int i1, i2, max, value;",
	"  max = length - 1;",
	"",
	"  for(i1 = 0; i1 < length; i1++) {",
	"    i2 = Random(max);",
	"    value = array[i1];",
	"    array[i1] = array[i2];",
	"    array[i2] = value;",
	"  }",
	"}"
].join("\n");
result = analyze(shuffleArraySource, require("../data/functions.json"));
assert(!result.diagnostics.some(item => [
	"lgc.unsizedArrayWithoutInitializer",
	"lgc.arrayInitializerMissingEquals",
	"lgc.arrayInitializerBraces",
	"lgc.arrayFunctionParameter",
	"lgc.arrayFunctionArgument",
	"lgc.pointerArgumentRequiresArray"
].includes(item.code)),
	"the ShuffleArray(int *array, int length) example must accept the pointer parameter and indexed element access");
const shuffleArrayParameter = result.parsed.variables.get("array")[0];
assert(shuffleArrayParameter.isArray && shuffleArrayParameter.isParameter,
	"typed pointer parameters must remain array-like for indexing without being validated as array declarations");

const typedFunctionSource = "int Hash21(int x, int y) { return x + y; }";
result = analyze(typedFunctionSource);
assert(result.diagnostics.some(item => item.code === "lgc.functionReturnTypeNotSupported"),
	"a primitive return type before a function name must be rejected");

const missingParameterTypeSource = "PlaceDepo(int prev_direction, next_direction) { return prev_direction; }";
result = analyze(missingParameterTypeSource);
assert(result.diagnostics.some(item => item.code === "lgc.missingFunctionParameterType" && item.message.includes("next_direction")),
	"every function parameter must declare its type");

const undefinedDefineSource = "void Test() { int value; value = NO_DEF + 10; }";
result = analyze(undefinedDefineSource);
assert(result.diagnostics.some(item => item.code === "lgc.unknownVariable" && item.message.includes("NO_DEF")),
	"an uppercase identifier without a declaration or #define must be reported as unknown");

const defineArraySource = "#define RAILS { 41, 69 }\n";
result = analyze(defineArraySource);
assert(result.diagnostics.some(item => item.code === "lgc.invalidDefineSyntax"),
	"array literals are not valid #define replacement values");

const emptyAssignmentSource = "void Test() { int rails_dir; rails_dir = ; }";
result = analyze(emptyAssignmentSource);
assert(result.diagnostics.some(item => item.code === "lgc.emptyAssignment" && item.severity === vscode.DiagnosticSeverity.Error),
	"an assignment with an empty right-hand side must be rejected");

const emptyControlSource = "void Test() { if () { Action(); } while () Action(); }";
result = analyze(emptyControlSource);
assert.strictEqual(result.diagnostics.filter(item => item.code === "lgc.emptyControlCondition").length, 2,
	"if() and while() require non-empty conditions");
assert(!analyze("void Test() { for (;;) { Action(); } }").diagnostics.some(item => item.code === "lgc.emptyControlCondition"),
	"the deliberately empty clauses in for(;;) remain valid");

// Version 0.2.1 regressions: unsupported ternaries, brace-based arrays, comments and typed parameters.
result = analyze("void Test() { int value; value = ready ? 1 : 0; }");
assert(result.diagnostics.some(item => item.code === "lgc.unsupportedTernaryOperator" && item.severity === vscode.DiagnosticSeverity.Error),
	"the unsupported ternary operator must always produce an error");

const validArrayInitializers = [
	"int plant_light_states[6] = { 0, 1315, 1316, 1317, 1318, 1319 };",
	"int plant_light_states[] = { 0, 1315, 1316, 1317, 1318, 1319 };"
].join("\n");
result = analyze(validArrayInitializers);
assert(!result.diagnostics.some(item => item.code && item.code.startsWith("lgc.arrayInitializer")),
	"sized and unsized arrays with matching brace initializers must be accepted");

result = analyze("int plant_light_states[6] = [ 0, 1315, 1316, 1317, 1318, 1319 ];");
assert(result.diagnostics.some(item => item.code === "lgc.arrayInitializerBraces"),
	"square brackets must not be accepted as an array initializer");
result = analyze("int values[3] = { 1, 2 };");
assert(result.diagnostics.some(item => item.code === "lgc.arrayInitializerElementCount"),
	"a sized array initializer must contain exactly the declared number of elements");
result = analyze("int values[2] = { 1, \"two\" };");
assert(result.diagnostics.some(item => item.code === "lgc.arrayInitializerElementType"),
	"numeric array initializers must reject string elements");
result = analyze('string values[2] = { "one", 2 };');
assert(result.diagnostics.some(item => item.code === "lgc.arrayInitializerElementType"),
	"string array initializers must reject numeric elements");

const multipleTypedParameters = "ShuffleArray(int *array, int length) {}";
result = analyze(multipleTypedParameters);
assert(!result.diagnostics.some(item => item.code === "lgc.repeatedDeclaratorType" || item.code === "lgc.arrayFunctionParameter"),
	"a function may declare multiple explicitly typed parameters, including an array pointer and its length");

const documentedSource = [
	"/** Function documentation.",
	" * The comments form one continuous block.",
	" */",
	"ShuffleArray(int *array, int length) {} // Function inline note.",
	"// Variable documentation, first line.",
	"// Variable documentation, second line.",
	"int plant_light_states[2] = { 0, 1 }; // Variable inline note.",
	"/* Constant documentation. */",
	"#define LIGHT_MODE 2 // Constant inline note."
].join("\n");
const documented = parseSyntax(documentedSource);
assert(documented.functions[0].description.includes("Function documentation.") &&
	documented.functions[0].description.includes("Function inline note."),
	"a function description must combine adjacent block and same-line comments");
assert(documented.variables.get("plant_light_states")[0].description.includes("Variable documentation, second line.") &&
	documented.variables.get("plant_light_states")[0].description.includes("Variable inline note."),
	"a variable description must combine a continuous line-comment block and its inline comment");
assert(documented.constants.get("LIGHT_MODE").description.includes("Constant documentation.") &&
	documented.constants.get("LIGHT_MODE").description.includes("Constant inline note."),
	"a constant description must include adjacent and same-line comments");
assert.strictEqual(documented.constants.get("LIGHT_MODE").value, "2",
	"inline comments must not be retained as part of a #define replacement value");

const unusedSymbolSource = [
	"#define UNUSED_CONST 1",
	"#define USED_CONST 2",
	"int unusedGlobal;",
	"int usedGlobal;",
	"void Test(int unusedParameter) {",
	"\tint unusedLocal;",
	"\tint usedLocal;",
	"\tusedLocal = usedGlobal + USED_CONST;",
	"}"
].join("\n");
const unusedSymbols = findUnusedSymbolRanges(unusedSymbolSource, parseSyntax(unusedSymbolSource));
assert.deepStrictEqual(unusedSymbols.variables.map(range => unusedSymbolSource.slice(range.start, range.end)).sort(),
	["unusedLocal", "unusedParameter"],
	"unused local variables and parameters must be marked for pale highlighting while all file-scope variables remain normal");
assert.deepStrictEqual(unusedSymbols.constants, [],
	"script-level #define constants must remain normally highlighted because the game engine may consume them");

const gameConfigurationSource = [
	"#define ATTACK_MODE 3",
	"int start_trains[] = { ATTACK_MODE, -1 };",
	"void Configure() {",
	"\tint unusedRuntimeValue;",
	"}"
].join("\n");
const gameConfigurationSymbols = findUnusedSymbolRanges(gameConfigurationSource, parseSyntax(gameConfigurationSource));
assert.deepStrictEqual(gameConfigurationSymbols.variables.map(range => gameConfigurationSource.slice(range.start, range.end)),
	["unusedRuntimeValue"],
	"global map variables and arrays must remain highlighted normally even when they are not read by script functions");
assert.deepStrictEqual(gameConfigurationSymbols.constants, [],
	"map configuration constants must remain highlighted normally when they are consumed by the engine");

const detachedDescriptions = parseSyntax([
	"// This comment is separated by a blank line.",
	"",
	"int detachedVariable;",
	"// This comment is separated from the next declaration by code.",
	"int interveningVariable;",
	"int anotherVariable;"
].join("\n"));
assert.strictEqual(detachedDescriptions.variables.get("detachedVariable")[0].description, "",
	"a blank line must terminate a declaration's leading comment block");
assert.strictEqual(detachedDescriptions.variables.get("anotherVariable")[0].description, "",
	"a non-comment declaration must terminate the preceding comment block");

const continueSource = [
	"#define CONTINUE_TEXT continue",
	"void Test() {",
	"\t// continue;",
	'\tstring text = "continue";',
	"\tcontinue;",
	"}"
].join("\n");
const unsupportedContinue = findUnsupportedContinueTokens(tokenize(continueSource), continueSource);
assert.strictEqual(unsupportedContinue.length, 1,
	"continue must be rejected in executable code but ignored in comments, strings and preprocessor directives");
assert.strictEqual(unsupportedContinue[0].value, "continue");
