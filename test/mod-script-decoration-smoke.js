"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
	getModScriptContext,
	parseDeclaredModScripts,
	isModScriptDeclared,
	ModScriptDecorationProvider
} = require("../src/mod-script-decoration");

class MockEventEmitter {
	constructor() { this.listeners = []; this.event = listener => { this.listeners.push(listener); return { dispose() {} }; }; }
	fire(value) { for (const listener of this.listeners) listener(value); }
	dispose() { this.listeners = []; }
}
class MockThemeColor { constructor(id) { this.id = id; } }
class MockFileDecoration {
	constructor(badge, tooltip, color) { this.badge = badge; this.tooltip = tooltip; this.color = color; }
}
const vscode = { EventEmitter: MockEventEmitter, ThemeColor: MockThemeColor, FileDecoration: MockFileDecoration };

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lgc-mod-decoration-"));
const modDirectory = path.join(root, "sample-mod");
const scriptsDirectory = path.join(modDirectory, "scripts");
fs.mkdirSync(scriptsDirectory, { recursive: true });
const declaredScript = path.join(scriptsDirectory, "shuffle_array.lgc");
const missingScript = path.join(scriptsDirectory, "glowing_flowers.lgc");
fs.writeFileSync(declaredScript, "", "utf8");
fs.writeFileSync(missingScript, "", "utf8");
const manifestPath = path.join(modDirectory, "mod.json");
const manifestText = JSON.stringify({ scripts: ["shuffle_array.lgc"] });
fs.writeFileSync(manifestPath, manifestText, "utf8");

const declaredScripts = parseDeclaredModScripts(manifestText);
assert(declaredScripts.has("shuffle_array.lgc"), "manifest parser must preserve listed .lgc script names");
assert(!declaredScripts.has("glowing_flowers.lgc"), "manifest parser must not invent undeclared scripts");
assert(isModScriptDeclared(declaredScript, manifestText), "a basename with the .lgc extension must satisfy the mod script list");
assert(!isModScriptDeclared(missingScript, manifestText), "a script absent from mod.json must be reported as unlisted");
assert(!isModScriptDeclared(path.join(scriptsDirectory, "shuffle_array.lgc"), JSON.stringify({ scripts: ["scripts/shuffle_array.lgc"] })),
	"mod.json entries containing a path must not satisfy the basename-only script declaration contract");
assert(!isModScriptDeclared(path.join(scriptsDirectory, "shuffle_array.lgc"), JSON.stringify({ scripts: ["shuffle_array"] })),
	"mod.json entries without the .lgc extension must not satisfy the script declaration contract");

const context = getModScriptContext(missingScript);
assert(context && context.manifestPath === manifestPath,
	"the mod manifest must be resolved only one level above the scripts directory");
assert.strictEqual(getModScriptContext(path.join(root, "ordinary", "script.lgc")), null,
	"ordinary LGC files outside scripts directories must not be treated as mod scripts");
assert.strictEqual(getModScriptContext(path.join(scriptsDirectory, "notes.txt")), null,
	"non-LGC assets inside a scripts folder must not receive mod-script decorations");

const provider = new ModScriptDecorationProvider(vscode);
const missingUri = { fsPath: missingScript, toString() { return `file://${missingScript}`; } };
const declaredUri = { fsPath: declaredScript, toString() { return `file://${declaredScript}`; } };
const decoration = provider.provideFileDecoration(missingUri);
assert(decoration && decoration.badge === "!", "an undeclared mod script must receive an Explorer warning badge");
assert(decoration.tooltip.includes("mod.json") && decoration.tooltip.includes("glowing_flowers.lgc"),
	"the Explorer decoration tooltip must explain how to declare the missing script");
assert.strictEqual(decoration.color.id, "list.warningForeground", "the Explorer warning decoration must use the warning/yellow theme color");
assert.strictEqual(provider.provideFileDecoration(declaredUri), undefined,
	"scripts listed in mod.json must not receive a warning decoration");

const nestedRoot = path.join(root, "nested-mod-folder");
const nestedScripts = path.join(nestedRoot, "scripts");
fs.mkdirSync(nestedScripts, { recursive: true });
const nestedScript = path.join(nestedScripts, "nested.lgc");
fs.writeFileSync(nestedScript, "", "utf8");
fs.writeFileSync(path.join(root, "mod.json"), JSON.stringify({ scripts: ["nested.lgc"] }), "utf8");
assert.strictEqual(provider.provideFileDecoration({ fsPath: nestedScript, toString() { return `file://${nestedScript}`; } }), undefined,
	"a manifest above the direct parent of scripts must be ignored; only the immediate parent mod.json is inspected");

let changedUris = null;
provider.onDidChangeFileDecorations(uris => { changedUris = uris; });
fs.writeFileSync(manifestPath, JSON.stringify({ scripts: ["shuffle_array.lgc", "glowing_flowers.lgc"] }), "utf8");
provider.invalidateManifest({ fsPath: manifestPath });
assert(changedUris && changedUris.some(uri => uri.toString() === missingUri.toString()),
	"changing mod.json must refresh decorations for scripts previously inspected under that mod");
assert.strictEqual(provider.provideFileDecoration(missingUri), undefined,
	"a script added to mod.json must lose its warning decoration after manifest refresh");

provider.dispose();
fs.rmSync(root, { recursive: true, force: true });
console.log("Mod script manifest validation and Explorer decoration tests passed.");
