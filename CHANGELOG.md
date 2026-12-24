# Changelog

## 0.3.0 — Mod loading, dependencies and language semantics

- Treat every `.lgc` file under a mod `scripts/` directory as a mod script when `mod.json` or legacy `mod.ini` exists beside that directory.
- Allow `mod.json` to omit `scripts`; when omitted, scripts load alphabetically with same-mod include dependencies placed before importers. An explicit `scripts` list remains ordered, and recursively included helper scripts join the load order.
- Recognise legacy `mod.ini`, load its scripts alphabetically and show a migration warning recommending the official `mod_convert.py` tool.
- Allow mod scripts to include other scripts from the same mod. Reject includes of standard game scripts from mods and report cyclic mod-script includes.
- Validate required and optional sibling-mod dependencies and support namespaced calls such as `another-mod-id::AnotherModFunction()`. Optional dependency calls must be guarded by `#ifdef MOD_ID`.
- Reject calls to the restricted engine API functions which are unavailable to mods for multiplayer and sandbox safety.
- Highlight unused mod globals, arrays and local variables; retain collision checks for duplicate globals across mod scripts.
- Accept typed declarations in `for` initializers and allow implicit string concatenation with numeric values, including `"a" + 5`.
- Update language notes and add an optional mod test runner plus a VS Code task for `<root>/lgc-test-mods`; mod fixtures are ignored by Git and do not gate the regular build or test suite.
- Refine `MapLoop()` documentation: it runs once per game step and does not run while the Escape menu is open.
- Refactor obsolete mixed string/integer analysis and add regression coverage for mod loading, dependency calls, forbidden APIs, loop declarations and string concatenation.
- Reject unresolved or external `#include` directives in mod scripts, including short names which do not resolve to an existing `.lgc` file inside the same mod's `scripts/` directory.
- Reject `extern` declarations in mod scripts and reserve declaration names beginning with `mod_` or `MOD_` for the runtime.
- Resolve cross-mod global-variable references with `mod-id::GlobalName`, applying the same dependency declaration and optional `#ifdef MOD_ID` rules as cross-mod function calls.
- Use only the mod's effective loaded script set when building dependency exports and reporting test results; the optional mod test runner now distinguishes candidate scripts from scripts rejected by error diagnostics.
- Verify the 0.3.0 rules against the external `x6a`–`x6h` mod fixture set without adding those fixtures to the repository.
- Allow `npm run test:mods -- <path>` to inspect an external mod-fixture directory; report candidate and rejected scripts separately so negative fixtures reflect engine compile outcomes without becoming build failures.

## 0.2.6 — Ordered mod scripts and map entry points

- Treat every `.lgc` file under a `scripts` directory as a mod script when `mod.json` exists directly above that directory.
- Load scripts listed in `mod.json` in manifest order. A mod script sees its own declarations and declarations from earlier entries, but not declarations from later entries; map scripts outside `scripts` see the full ordered mod script set.
- Check mod-script global variables for name collisions across the complete manifest, including declarations in scripts which load later.
- Warn when `#include` targets a mod script, since mod scripts are loaded through `mod.json`; the include does not bypass manifest order or expose a later script early.
- Keep `#include` completion limited to non-mod scripts: current-folder `.lgc` files when outside a mod `scripts` directory, plus standard game scripts under `maps/script` in either context.
- Highlight mod-defined `MapInit` and `MapLoop` entry points with a configurable warm foreground (`lgc.colors.modFunction`). `MapInit` runs once when a map starts; `MapLoop` runs every frame.
- Add regression coverage for manifest order, function/global/define visibility, global collisions, mod include warnings, non-mod include completion and special entry-point highlighting.

## 0.2.5 — Expression checks, preprocessor completion and mod scripts

- Report a statement terminator that appears before an expression is complete, such as a semicolon followed by an assignment operator.
- Restrict completion immediately after `#` to the supported `define` and `include` directives.
- Diagnose array-style indexing when the referenced declaration is a scalar variable.
- Resolve `#define` constants as array dimensions regardless of blank lines or their position earlier in the file; definitions are available to subsequent declarations throughout nested code blocks.
- Complete `#include` paths with sibling `.lgc` scripts when the current script is located inside a mod's `scripts` directory.
- Check the `mod.json` file in the parent directory of `scripts` and mark scripts missing from its `scripts` list with a yellow Explorer decoration. Entries are matched by filename, including the `.lgc` extension, without directory paths.
- Add regression coverage for premature semicolons, directive completion, scalar indexing, preprocessor array dimensions and mod-script integration.

## 0.2.4 — Declaration, include and array validation

- Treat a function source file as its own declaration when its basename matches the function catalogue source.
- Accept `extern` prototypes without duplicate-function diagnostics and use their declared signatures in place of bundled signatures.
- Clarify that `SetPosition` sets the camera (screen centre) to the supplied world coordinates.
- Resolve declarations transitively through nested includes and report redundant nested includes with the earlier including script identified.
- Report both missing and excess function arguments as errors.
- Reject variable redeclarations that shadow parameters or declarations in enclosing function blocks while preserving sibling-block and separate-function scopes.
- Reject string literals placed directly beside another expression without `+`.
- Reject empty unsized array brace initializers and C-style typed-array assignment expressions; preserve assignment between declared arrays.
- Require array dimensions to be compile-time constants, including values supplied by `#define` constants.
- Add regression coverage for function source matching, external signatures, transitive include visibility, duplicate includes, argument counts, lexical redeclarations, string concatenation and array declarations/assignments.

## 0.2.3 — Language control flow, formatting and OpenLocoland API support

- Reject the unsupported `continue` statement and add `goto` statements with label recognition.
- Highlight object-like `#define` aliases to known functions using the function foreground; resolve those aliases against target signatures.
- Format array initializers with fewer than 50 elements on one line and wrap larger arrays after each 20 elements.
- Document direction angles consistently as values from 0 to 256, including `GetDirection` and menu/wind helpers.
- Add the typed OpenLocoland `GetModVid(string modId)` API entry and keep it distinct from the native engine/header catalogue.
- Update OpenLocoland runtime notes for the v0.2.14 mod support and map-script sandbox changes.
- Add regression tests for `continue`, `goto` labels, function aliases, array layout and `GetModVid` availability.

## 0.2.2 — Standard API documentation precedence

- Preserve the prepared English descriptions from `data/functions.json` and `data/constants.json` when the matching standard-library function or constant is parsed from `maps/script`.
- Keep source-derived signatures, parameter metadata and constant values while preventing legacy source comments from replacing curated JSON documentation.
- Continue extracting adjacent comments for user-defined functions and constants.
- Add regression tests for standard documentation precedence and user-defined comment extraction.

## 0.2.1 — Language diagnostics, symbol descriptions and unused-symbol highlighting

- Reject ternary conditional operators because they are not supported by LGC.
- Highlight unused variables, parameters and workspace `#define` constants with a pale foreground.
- Validate array initializers with curly braces, exact element counts for numeric sizes and compatible element types.
- Attach contiguous adjacent comments and same-line comments to function, variable and constant descriptions.
- Exclude typed function parameter lists from repeated variable-declarator type checks, including pointer-plus-length signatures.
- Exclude typed pointer parameters from array-declaration initializer and size checks while preserving their array-like semantics for indexing and argument passing.

## 0.2.0 — Syntax diagnostics, range formatting and symbol tooling, workspace constant source visibility fix

- Require exactly three clauses in every `for` header and report extra separators or comma-separated clauses.
- Reject incomplete `#define` directives, array-like macro replacements, array declarations without a size or initializer, array initializers missing `=`, and empty assignment expressions.
- Diagnose empty `if`, `while` and `switch` conditions, unsupported explicit function return types, missing parameter types and unsupported `[]` function-parameter declarators.
- Allow whole-array arguments only for typed pointer parameters (`int *values`) in both user-defined and standard functions; reject array-to-scalar and known scalar-to-pointer argument mismatches.
- Add document-range formatting using the active whole-document formatter settings.
- Extend F2 rename to user-defined `#define` constants and functions while reserving standard API symbols.
- Rank completion items by visibility: local variables and parameters, current-script declarations, included-script declarations, standard globals and engine constants.
- Add configurable foreground colors for `int` and `string` variables and parameters.
- Expand the game-script test to resolve transitive includes with Windows-style case-insensitive paths and isolate target level folders from map-library folders.
- Preserve the real workspace-relative source path on every parsed `#define` entry.
- Resolve workspace constants only when their source is part of the standard header or included by the current script.
- Keep completion, hover, highlighting and unknown-identifier diagnostics aligned with the same source-visibility rule.
- Tighten the game-script regression harness so unrelated workspace macros cannot mask missing include visibility.
- Add regression coverage for `ARR_LENGTH` and `ATT_MEDIUM_DESANT` from `TrainsTactDeclares.lgc`, including the negative case without the include.

## 0.1.7 - Syntax validation, catalogue documentation and maintenance

- Diagnose commas used instead of semicolons between top-level `for` header clauses.
- Diagnose duplicate variable declarations within the same lexical scope and duplicate `#define` names within the same preprocessor branch, while preserving nested shadowing and mutually exclusive preprocessor alternatives.
- Diagnose repeated assignment operators such as `dx = = expression`; equality comparisons remain valid.
- Raise missing required function-argument diagnostics to Error severity while preserving optional-parameter behavior.
- Add independent syntax-check settings and include the new syntax regression suite in `npm test` and `npm run check`.
- Expand English API, constant and global-variable descriptions using developer comments and implementation details from the supplied complete game-script archive.
- Record explicit types in every bundled constant and add generated Markdown references for functions, constants and standard global variables.
- Add typed JSDoc contracts for module imports, shared state, semantic catalogue records, model properties and source-module functions.
- Consolidate repeated syntax-analysis responsibilities under the syntax-check module and keep the existing source/module boundaries.

## 0.1.6 - Semantic analysis improvements and file-scope hotfix

- Diagnose repeated type names in comma-separated declarations (`int a, int b;`).
- Resolve functions using exact, case-sensitive names and report unknown or unavailable functions.
- Require user functions to be declared before use; earlier prototypes and preceding `#include` directives are considered.
- Diagnose unsupported/unknown variable types such as `bool`.
- Diagnose unresolved variable/value identifiers, including identifiers passed as function arguments.
- Make assignment and argument type mismatches hard errors.
- Diagnose string/integer addition and recommend explicit conversion with `itoa(value)`.
- Add independent settings for the new checks and document the conservative type-resolution rules.
- Preserve unknown API return types when the source does not support a reliable inference.
- Parse file-scope variables even when `#define` directives appear immediately before declarations.
- Resolve standard functions by matching `data/functions.json` `source` metadata to the transitive include closure rooted at `header.lgc`; no name-specific exceptions or numeric-ID shortcuts are used.
- Index file-scope variables from workspace scripts with source-aware visibility, including global arrays from standard header libraries.
- Add `#define` syntax diagnostics and bold blue constant highlighting for standard constants and workspace defines.
- Replace map fixtures with short inline regression snippets and add the optional `l01`–`l20` game-folder integration test.
- Fix game integration tests to build an independent compilation context per level, sharing only standard-header sources and scripts from that level.
- Rebuild the standard function catalogue from `export.lgc` plus all functions defined in the transitive `header.lgc` include tree (452 entries, including `Win()` and macro aliases such as `GetVid()` / `SetVid()` from `obsolete.lgc`).
- Expand the constant catalogue to 666 entries by merging the 471 records from `constants.json` with missing object-like `#define`s in standard header sources.
- Publish English function and constant references in `docs/FUNCTIONS.md` and `docs/CONSTANTS.md`.
- Render known catalogue constants and workspace `#define` names bold blue (`#569CD6`) across all open `.lgc` files.

## 0.1.5

- Added diagnostics for unsupported `int` declarations in `for` initializers and likely missing statement semicolons; preprocessor directives and backslash-continued directives are excluded from the semicolon check.
- Added an icon.

## 0.1.4
- Expanded `docs/LANGUAGE_NOTES.md` with primitive type rules, expression inference, numeric `int`/`char` compatibility, scoped declarations, return-type inference and compile-time initializer behavior.
- Added JSDoc type contracts and module/API documentation across the parser, analyser, semantic models, providers, refactoring, workspace index, formatter and extension lifecycle.
- Added `.editorconfig` to preserve the repository's tab-based JavaScript and JSON style.
- Added workspace-wide declaration indexing so duplicate function names across separate scripts are diagnosed.
- Integrated compile-time initializer diagnostics into the modular analyzer, including reason text and a safe Quick Fix for simple local declarations.
- Added scope-aware variable rename through the VS Code Rename Provider, F2 and the editor context-menu command.
- Added function-name collision diagnostics for engine API functions, bundled helper functions, duplicate definitions and unsupported overloads.
- Preserved guarded `#ifndef FunctionName` fallback implementations and valid external engine declarations.
- Added syntax checks for all source modules to the npm check/test workflow.

## 0.1.3

- Diagnose variable initializers that are not compile-time constant expressions; include the reason and a suggested runtime-assignment rewrite.
- Add a Quick Fix that splits safe, simple local initializers into a declaration and a runtime assignment.
- Accept literal and recursively resolved `#define` initializers, constant array initializers and unresolved uppercase build-time defines.
- Diagnose user-defined functions that collide with engine API names, duplicate definitions, overload attempts or same-name declarations in other indexed workspace scripts.
- Recognize `#ifndef FunctionName` fallback declarations to avoid reporting guarded event-hook defaults as duplicate functions.
- Add scope-aware variable rename support through F2 and the editor context menu; rename edits follow the selected variable binding and preserve nested-block shadowing.
- Add configuration switches for constant-initializer and function-name collision diagnostics, plus regression tests for diagnostics, quick fixes, guarded functions and scope-safe rename.

## 0.1.2

- Add an LGC document formatter and the `LGC: Format Document` command.
- Add settings for indentation style/size, brace placement, parenthesis and bracket padding, operator/comma/ternary spacing, blank lines, `switch` labels, empty blocks and final newlines.
- Follow VS Code editor indentation settings by default and support format-on-save through `editor.formatOnSave`.
- Preserve lexical token order, string/character literals, comments and preprocessor directives while formatting.
- Add formatter regression tests, including idempotency and source-token preservation checks.

## 0.1.1

- Fixed type resolution for variables with the same name in different functions and nested blocks.
- Added lexical-scope-aware variable lookup and function-parameter typing.
- Improved declaration parsing for comma-separated variables, arrays, and storage qualifiers.
- Added conservative return-type inference for script functions with consistent, explicitly typed return expressions.
- Type checks now validate known function-call return types when used as arguments or assignment values.
- Added regression coverage for shadowing, function parameters, character values, inferred returns and cross-scope name reuse.

## 0.1.0

- Initial language support for `.lgc` files.
- Added TextMate syntax highlighting, snippets, completions, hover documentation, signature help and workspace navigation.
- Added static diagnostics for delimiters, known function arity and conservative type mismatches.
- Bundled an API and helper catalogue derived from the supplied Locoland scripts.


### Global-variable and lexical declaration hotfix

- Added verified game globals from `header.lgc` and the selected `trainstactdeclares.lgc` declarations to `data/global-variables.json`.
- Included `header.lgc` itself in the always-available source set so indexed header declarations are visible even when referenced through the header file.
- Merged standard globals into semantic analysis for unknown-variable checks, array indexing, and expression type inference.
- Updated variable parsing to finish each declaration statement before scanning subsequent expression tokens.
- Added the `CaptureLine` chained-multiplication regression (`l*s*s`) and assertions for all requested standard globals.


### Global variable catalogue and engine-name reservation hotfix

- Extracted all 200 file-scope variables declared by the 28 standard `header.lgc` sources from the supplied game-script archive and added their types, array flags, source files and English descriptions to `data/global-variables.json`.
- Retained the seven explicitly shared train declarations from `trainstactdeclares.lgc`; the file is not globally included wholesale.
- Expanded `docs/GLOBAL_VARIABLES.md` to document all 207 unique global variables, including `player_x` and `player_y` from `reinforcement.lgc`.
- Reserved bundled function catalogue names in function-map merging even when optional `source` metadata is missing; only a declaration located in the matching real `maps/script` file may enrich its catalogue entry.
- Added regression tests for `player_x`/`player_y`, all synthetic globals, and engine API name reservation with source-less array and Map catalogues.
