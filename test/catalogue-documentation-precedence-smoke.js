"use strict";

const assert = require("assert");
const { parseSyntax } = require("../src/parser");
const { createFunctionMap, createConstantMap } = require("../src/workspace-index");

/** @type {string} */
const standardSource = "maps/script/export.lgc";
/** @type {object} */
const standardUri = {
	fsPath: `/game/${standardSource}`,
	toString: () => `file:///game/${standardSource}`
};
/** @type {string} */
const functionDescription = "Prepared English documentation for the standard engine function.";
/** @type {string} */
const constantDescription = "Prepared English documentation for the standard engine constant.";
/** @type {import("../src/models").FunctionCatalogueEntry[]} */
const functionCatalog = [{
	name: "DocumentedEngineFunction",
	returnType: "void",
	params: [{ name: "value", type: "int", optional: false }],
	signature: "DocumentedEngineFunction(int value)",
	description: functionDescription,
	category: "Engine API",
	source: "export.lgc",
	id: 1001,
	external: true
}];
/** @type {import("../src/models").ConstantCatalogueEntry[]} */
const constantCatalog = [{
	name: "DOCUMENTED_ENGINE_CONSTANT",
	value: "17",
	type: "int",
	description: constantDescription,
	source: "export.lgc"
}];
/** @type {string} */
const standardText = [
	"// Кириллический комментарий из стандартного скрипта.",
	"void DocumentedEngineFunction(int value) {}",
	"",
	"// Ещё один комментарий в исходной кодировке игры.",
	"#define DOCUMENTED_ENGINE_CONSTANT 17"
].join("\n");
/** @type {import("../src/models").ParsedSource} */
const standardParsed = parseSyntax(standardText, standardUri, () => standardSource);

/** @type {Map<string, import("../src/models").LgcFunction>} */
const functionMap = createFunctionMap(standardParsed, functionCatalog);
assert.strictEqual(functionMap.get("DocumentedEngineFunction").description, functionDescription,
	"matching standard functions must keep the prepared JSON documentation instead of source comments");
assert.strictEqual(functionMap.get("DocumentedEngineFunction").signature, "DocumentedEngineFunction(int value)",
	"standard function signatures must continue to be taken from parsed source declarations");
/** @type {import("../src/models").ParsedSource} */
const emptyParsed = parseSyntax("");
/** @type {Map<string, import("../src/models").LgcFunction>} */
const workspaceFunctionMap = createFunctionMap(emptyParsed, functionCatalog,
	new Map([["DocumentedEngineFunction", standardParsed.functions[0]]]));
assert.strictEqual(workspaceFunctionMap.get("DocumentedEngineFunction").description, functionDescription,
	"standard functions indexed from workspace files must also keep their prepared JSON documentation");

/** @type {Map<string, import("../src/models").LgcConstant>} */
const constantMap = createConstantMap(standardParsed, constantCatalog);
assert.strictEqual(constantMap.get("DOCUMENTED_ENGINE_CONSTANT").description, constantDescription,
	"matching standard constants must keep the prepared JSON documentation instead of source comments");
assert.strictEqual(constantMap.get("DOCUMENTED_ENGINE_CONSTANT").value, "17",
	"standard constant values must continue to be taken from parsed source definitions");
/** @type {Map<string, import("../src/models").LgcConstant>} */
const workspaceConstantMap = createConstantMap(emptyParsed, constantCatalog,
	new Map([["DOCUMENTED_ENGINE_CONSTANT", [standardParsed.constants.get("DOCUMENTED_ENGINE_CONSTANT")]]]));
assert.strictEqual(workspaceConstantMap.get("DOCUMENTED_ENGINE_CONSTANT").description, constantDescription,
	"standard constants indexed from workspace files must also keep their prepared JSON documentation");

/** @type {object} */
const localUri = {
	fsPath: "/game/maps/l01.lgc",
	toString: () => "file:///game/maps/l01.lgc"
};
/** @type {string} */
const localText = [
	"// Local function documentation.",
	"void LocalDocumentedFunction() {}",
	"",
	"// Local constant documentation.",
	"#define LOCAL_DOCUMENTED_CONSTANT 23"
].join("\n");
/** @type {import("../src/models").ParsedSource} */
const localParsed = parseSyntax(localText, localUri, () => "maps/l01.lgc");
/** @type {Map<string, import("../src/models").LgcFunction>} */
const localFunctionMap = createFunctionMap(localParsed, functionCatalog);
/** @type {Map<string, import("../src/models").LgcConstant>} */
const localConstantMap = createConstantMap(localParsed, constantCatalog);
assert(localFunctionMap.get("LocalDocumentedFunction").description.includes("Local function documentation."),
	"comments must remain available for user-defined functions");
assert(localConstantMap.get("LOCAL_DOCUMENTED_CONSTANT").description.includes("Local constant documentation."),
	"comments must remain available for user-defined constants");

/** @type {import("../src/models").FunctionCatalogueEntry[]} */
const undocumentedFunctionCatalog = [{ ...functionCatalog[0], description: "" }];
/** @type {import("../src/models").ParsedSource} */
const undocumentedParsed = parseSyntax(standardText, standardUri, () => standardSource);
/** @type {Map<string, import("../src/models").LgcFunction>} */
const fallbackFunctionMap = createFunctionMap(undocumentedParsed, undocumentedFunctionCatalog);
assert(fallbackFunctionMap.get("DocumentedEngineFunction").description.includes("Кириллический комментарий"),
	"source comments must remain available when the matching catalogue entry has no description");
/** @type {import("../src/models").ConstantCatalogueEntry[]} */
const undocumentedConstantCatalog = [{ ...constantCatalog[0], description: "" }];
/** @type {import("../src/models").ParsedSource} */
const fallbackConstantParsed = parseSyntax(standardText, standardUri, () => standardSource);
/** @type {Map<string, import("../src/models").LgcConstant>} */
const fallbackConstantMap = createConstantMap(fallbackConstantParsed, undocumentedConstantCatalog);
assert(fallbackConstantMap.get("DOCUMENTED_ENGINE_CONSTANT").description.includes("Ещё один комментарий"),
	"constant source comments must remain available when the matching catalogue entry has no description");

console.log("Standard catalogue documentation precedence checks passed.");
