# Locoland Logic Script for Visual Studio Code

Language support for Locoland `.lgc` scripts.

## Features

**Version 0.3.0** adds ordered mod-script loading, dependency-aware cross-mod calls, mod sandbox diagnostics, an optional mod test runner, and updated loop/string-expression semantics.


- TextMate syntax highlighting for comments, strings, numeric literals, preprocessor directives, keywords, types, functions and engine constants.
- IntelliSense for the engine API extracted from the supplied `export.lgc`, including function signatures, optional parameters and English hover documentation.
- Completion and hover data for commonly used helpers from the supplied script set (`basefunctions.lgc`, `ai_functions.lgc`, capture, environment, weather and reinforcement scripts).
- Workspace indexing of `.lgc` files for user-defined functions and `#define` constants.
- Preprocessor completion after `#` is limited to the supported `define` and `include` directives.
- Mod support for `mod.json` and legacy `mod.ini`, including ordered script loading, same-mod include dependencies, cross-mod function calls, sandbox restrictions, and manifest diagnostics.
- Signature help, Go To Definition for labels, variables, constants and workspace functions, plus workspace symbol search.
- Support for `goto` statements and labels; unsupported `continue` statements receive an error diagnostic.
- Static diagnostics for unsupported `continue` statements and ternary operators, unmatched delimiters, undeclared variables and unknown types, case-sensitive function names and declaration order, function arity and argument types, assignments to explicitly typed variables, non-constant variable initializers, valid declarations in `for` headers, invalid comma separators in `for` clauses, duplicate variable/constant declarations, repeated assignment operators, repeated type names in declarations, string and numeric concatenation, premature statement terminators inside unfinished expressions, scalar variables used with array indexing and likely missing statement semicolons.
- Function-name collision diagnostics for duplicate definitions, unsupported overloads and user functions that reuse engine API names. The checker recognizes `#ifndef FunctionName` fallback declarations used by the supplied script library.
- Scope-aware **F2** renaming for variables, labels, user-defined `#define` constants and user-defined functions. Standard engine API symbols are reserved, and variable and label references follow their lexical or function scope.
- Snippets for functions, control flow, unit iteration, train iteration and common `Action()` patterns.
- Configurable source formatting for whole documents and selected ranges, with indentation, brace placement, operator spacing, parenthesis spacing, comma spacing, blank-line and `switch` label options. Array initializers with fewer than 50 elements stay on one line; larger arrays wrap after each 20 elements. Formatting preserves string literals, comments and preprocessor directives.
- Context-ranked variable completion: local variables and parameters first, then current-script symbols, included scripts, standard globals and engine constants.
- Separate configurable foreground colours for `int` and `string` variables and parameters, plus special mod entry points `MapInit` and `MapLoop`. `MapLoop` runs once per game step and is paused while the Escape menu is open.

## Install from source

1. Open this folder in Visual Studio Code.
2. Run `npm install` only if you want to use the standard VS Code extension development workflow. This extension has no runtime npm dependencies.
3. Press `F5` to launch an Extension Development Host.
4. Open a `.lgc` file. The language is registered automatically.

To package it as a VSIX, install `vsce` and run:

```sh
npx @vscode/vsce package --out "./builds"
```

The runtime itself uses only the VS Code API and Node.js built-ins.

### Tests

Run the required regression suite with `npm test`. Optional mod fixtures are kept outside the normal test gate under `<root>/lgc-test-mods`; put each test mod in its own subfolder with `mod.json` or `mod.ini` and a `scripts/` directory. Run `npm run test:mods` or use **LGC: Test Mods** from VS Code Tasks. To inspect another external fixture folder without copying it into the repository, pass its path with `npm run test:mods -- <path>`. The runner reports candidate scripts, diagnostics and scripts which would be rejected by an error; intentional negative fixtures do not fail the regular build or test suite.

## Mod script support

A folder is treated as a mod when it contains a `scripts/` directory and either `mod.json` or the legacy `mod.ini` beside it. Every `.lgc` file directly inside `scripts/` is treated as a mod script.

### Script loading

- When `mod.json` contains a `scripts` array, the array defines the load order. Entries are basenames with the `.lgc` extension and no path. A script sees its own declarations and declarations from earlier loaded scripts, but not later ones.
- When `mod.json` has no `scripts` property, this is valid: all scripts are loaded alphabetically, with same-mod `#include` dependencies placed before the scripts that include them.
- With an explicit `scripts` array, an unlisted helper script is also loaded when a loaded same-mod script includes it. Otherwise an unlisted script is not loaded and keeps the yellow Explorer warning.
- A mod using `mod.ini` is treated as a mod and all its scripts load alphabetically. The extension warns that `mod.ini` is deprecated and recommends migration with the official `mod_convert.py` utility.
- A map script outside the mod's `scripts/` folder sees all scripts loaded for that mod. Global variables declared in different mod scripts share a namespace; duplicate names are errors. Unused mod globals and arrays are eligible for grey highlighting.

### Includes and dependencies

- Mod scripts may include other `.lgc` files from the same mod's `scripts/` directory. Includes determine helper-script load order. Cycles in same-mod includes are errors.
- A mod script may not include a standard game script or a file outside its own `scripts/` directory; doing so is an error because the game excludes that mod script from loading.
- Include completion does not suggest mod scripts. It offers non-mod `.lgc` files from the current folder when applicable and standard game scripts from `maps/script`.
- Cross-mod functions and global variables use `mod-id::FunctionName()` and `mod-id::GlobalName`. The target mod must be listed in `depends` or `optional` in the caller's `mod.json`. Required dependency ids are resolved to sibling mod directories; a missing required mod is reported both in `mod.json` and in the script. Only declarations from scripts actually loaded by the dependency are exported.
- Optional dependency function calls and global-variable references must be inside `#ifdef MOD_ID` / `#endif`, where the id is upper-case and punctuation is replaced with underscores. For example, `weather-lib` uses `#ifdef WEATHER_LIB`.
- A mod script may not use `extern`: engine and OpenLocoland API functions are already available to mods and must not be redeclared as external functions.
- Mod declarations may not use names beginning with `mod_` or `MOD_`; this prefix is reserved by OpenLocoland.
- The extension rejects calls to the restricted engine API functions that are unavailable to mods for multiplayer and sandbox safety. The complete restricted list is: `GetKey`, `GetInputX`, `GetInputY`, `GetInputState`, `GetScreenInputX`, `GetScreenInputY`, `MouseScreenX`, `MouseScreenY`, `MenuNVidUnderCursor`, `MenuNDirUnderCursor`, `MenuLClick`, `MenuRClick`, `SetMouseClick`, `GetScrollType`, `ScreenX`, `ScreenY`, `ToScreenX`, `ToScreenY`, `IsPlayMusic`, `IsPlayMovie`, `GetEffectState`, `GetString`, `GetReg`, `SetReg`, `DelReg`, `GetDefaultRegPath`, `FOpen`, `FCreate`, `FRead`, `FWrite`, `FEof`, `FClose`, `Load`, `Save`, `SaveDemo`, `MenuLoad`, `Exec`, `Exit`, `GetNetInfo`, `Send`, `Receive`, `SetNet`, `GetNetKey`, `GetNetInputState`, `ModCount`, `ModName` and `ModState`.

### Map entry points

A mod script can define `MapInit()` and `MapLoop()`. The game calls `MapInit()` once when the current map starts. `MapLoop()` runs once per game step while the map is active; it does not run while the Escape menu is open. Both entry points use the configurable `lgc.colors.modFunction` foreground colour.

For example, with this layout:

```text
my-mod/
    mod.json
    scripts/
        shuffle_array.lgc
        glowing_flowers.lgc
```

the `mod.json` entry should look like this:

```json
{
	"scripts": [
		"shuffle_array.lgc",
		"glowing_flowers.lgc"
	]
}
```

The file names are matched as listed; do not include `scripts/` or another path in the array. Required and optional sibling-mod dependencies can be declared with entries such as `"depends": ["plants >= 1.2"]` and `"optional": ["weather-lib"]`.

### Preprocessor directives and array dimensions (0.2.5)

Only `define` and `include` are offered as directive completions immediately after `#`.

A `#define` declared earlier in the file is available as a compile-time array dimension even when it is not on the first line or is separated from the declaration by blank lines:

```c
#define COUNT 8

int data[COUNT];
```

The definition is available to subsequent declarations, including declarations inside functions and nested blocks. A scalar variable cannot be indexed as an array:

```c
int a;
a[5] = 10; // error: a is not an array
```

A semicolon cannot terminate an expression before the expression is complete. For example, the following is diagnosed because the assignment operator starts after the statement has already ended:

```c
glowing_flower_light_end_vid;
= GetModVid("glowing_flowers_light_end"); // error
```

## Code formatting

The extension registers LGC document and document-range formatters. Use **LGC: Format Document** from the Command Palette or the standard VS Code **Format Document** command (`Shift+Alt+F` on Windows/Linux, `Shift+Option+F` on macOS). Selecting a section and invoking **Format Selection** formats only the selected range with the same options. To format every saved `.lgc` file automatically, enable:

```json
{
    "[lgc]": {
        "editor.formatOnSave": true
    }
}
```

The formatter is deliberately lexical rather than a full compiler: it does not rewrite expressions or rename symbols. It preserves string and character literal contents, comments, preprocessor lines and token order. Trailing whitespace is removed as part of formatting. The formatter has been checked against all 35 `.lgc` files in the supplied script archive; formatting preserved the token sequence and was idempotent on that corpus.

Formatting options are available under **Locoland Logic Script**:

| Setting | Default | Purpose |
| --- | --- | --- |
| `lgc.format.indentStyle` | `editor` | Follow the editor indentation settings, or force `spaces` / `tabs`. |
| `lgc.format.indentSize` | `0` | Spaces per level. `0` follows the editor tab size. |
| `lgc.format.braceStyle` | `sameLine` | Opening braces on the declaration/control line (`sameLine`) or the next line (`nextLine`). |
| `lgc.format.spaceBeforeParens` | `control` | `control`, `always` or `never`. |
| `lgc.format.spaceInsideParentheses` | `false` | Add padding inside parentheses. |
| `lgc.format.spaceInsideBrackets` | `false` | Add padding inside array brackets. |
| `lgc.format.spaceAroundOperators` | `true` | Add spaces around binary and assignment operators. |
| `lgc.format.spaceAfterComma` | `true` | Add a space after commas. |
| `lgc.format.spaceBeforeColon` / `spaceAfterColon` | `true` | Control ternary-expression colon spacing. |
| `lgc.format.blankLinesBetweenFunctions` | `1` | Blank lines between top-level braced declarations. |
| `lgc.format.preserveBlankLines` | `true` | Retain blank lines found in the source. |
| `lgc.format.maxBlankLines` | `1` | Maximum number of consecutive blank lines preserved. |
| `lgc.format.indentCaseLabels` | `false` | Indent `case` and `default` labels inside `switch` blocks. |
| `lgc.format.keepEmptyBlocksSingleLine` | `true` | Keep empty blocks as `{}`. |
| `lgc.format.insertFinalNewline` | `true` | Ensure the formatted file ends with a newline. |

Semantic syntax colours are configurable independently of the editor theme defaults:

| Setting | Default | Purpose |
| --- | --- | --- |
| `lgc.colors.defineConstant` | `#569CD6` | Foreground colour for `#define` and engine constants. |
| `lgc.colors.functionAlias` | `#DCDCAA` | Foreground colour for `#define` aliases that resolve to functions. |
| `lgc.colors.intVariable` | `#9CDCFE` | Foreground colour for `int` variables and parameters. |
| `lgc.colors.stringVariable` | `#CE9178` | Foreground colour for `string` variables and parameters. |
| `lgc.colors.unusedSymbol` | `#808080` | Foreground colour for unused local variables and constants. |
| `lgc.colors.goto` | `#d63fb5` | Foreground colour for `goto` keywords. |
| `lgc.colors.label` | `#ff95e8` | Foreground colour for label declarations and `goto` targets. |
| `lgc.colors.unusedLabel` | `#808080` | Foreground colour for labels without incoming `goto` statements. |
| `lgc.colors.modFunction` | `#FFB07C` | Foreground colour for mod entry-point functions `MapInit` and `MapLoop`. `MapLoop` runs once per game step and is paused while the Escape menu is open. |

Example configuration using Allman braces and tabs:

```json
{
    "[lgc]": {
        "editor.formatOnSave": true,
        "editor.insertSpaces": false,
        "editor.tabSize": 4
    },
    "lgc.format.braceStyle": "nextLine",
    "lgc.format.indentStyle": "editor",
    "lgc.format.spaceAroundOperators": true
}
```

## Static analysis settings

The following settings are available under **Locoland Logic Script**. The test command runs syntax, semantic, refactoring and catalogue-contract regressions. The catalogue audit checks function names, parameter and return types, values, signatures and English hover descriptions. Every bundled constant has an explicit `int`, `string`, `char` or `function` type; a function-like alias is marked `function`.

| Setting | Default | Purpose |
| --- | --- | --- |
| `lgc.analysis.enabled` | `true` | Enable or disable LGC diagnostics. |
| `lgc.analysis.checkFunctionArity` | `true` | Check calls against known required and optional parameter counts. |
| `lgc.analysis.checkArgumentTypes` | `true` | Check known `int`, `string` and `char` parameter types when the expression type is clear. |
| `lgc.analysis.checkAssignments` | `true` | Check assignments to explicitly typed variables when both sides have known types. |
| `lgc.analysis.checkConstantInitializers` | `true` | Report initializers that depend on runtime variables or function calls. Literal values, known `#define` values and constant array initializers are accepted. Unknown all-uppercase identifiers are treated as possible build-time defines. |
| `lgc.analysis.checkForLoopIntDeclarations` | `true` | Retained for settings compatibility. Typed declarations such as `for (int i = 0; ...)` are valid and are not diagnosed. |
| `lgc.analysis.checkSemicolons` | `true` | Report statement lines missing a terminating semicolon. Preprocessor directives and their backslash continuations are ignored. |
| `lgc.analysis.checkForLoopSeparators` | `true` | Require exactly two top-level semicolons between the three clauses of a `for` header; extra separators and top-level commas are errors. |
| `lgc.analysis.checkControlSyntax` | `true` | Report empty conditions in `if`, `while` and `switch`; empty `for (;;)` clauses remain valid. |
| `lgc.analysis.checkEmptyAssignments` | `true` | Report assignments without a right-hand expression, such as `value = ;`. |
| `lgc.analysis.checkArrayDeclarations` | `true` | Require arrays to specify a size or provide an initializer, and require `=` before brace initializers. |
| `lgc.analysis.checkArrayArguments` | `true` | Require whole arrays to be passed only to typed pointer parameters such as `int *values`; indexed elements remain valid for scalar parameters. |
| `lgc.analysis.checkFunctionDeclarations` | `true` | Require untyped function declarations and explicitly typed parameters; accept typed pointer parameters and reject `[]` parameter declarators. |
| `lgc.analysis.checkDuplicateDeclarations` | `true` | Report repeated variable declarations in the same scope, shadowing of parameters or declarations in enclosing function blocks, and repeated `#define` names in the same preprocessor branch. Sibling blocks and separate functions may use the same local name. |
| `lgc.analysis.checkRepeatedAssignmentOperators` | `true` | Report adjacent assignment operators such as `value = = expression`. |
| `lgc.analysis.checkFunctionDeclarationOrder` | `true` | Require a function to be declared before its call; earlier prototypes and `#include`d scripts count. |
| `lgc.analysis.checkUnknownVariables` | `true` | Report undeclared variables/values, including unknown names in function arguments. |
| `lgc.analysis.checkUnknownTypes` | `true` | Report unsupported variable types such as `bool`. |
| `lgc.analysis.checkRepeatedDeclarationTypes` | `true` | Require `int a, b;` instead of `int a, int b;`. |
| `lgc.analysis.checkStringAdditionTypes` | `true` | Report adjacent string/expression operands that omit `+`. Numeric operands are converted implicitly in string concatenations; `itoa()` is optional. |
| `lgc.analysis.checkFunctionNameCollisions` | `true` | Report duplicate definitions, overload attempts, collisions with engine API names and same-name declarations in other indexed workspace scripts. |
| `lgc.analysis.strictUnknownFunctions` | `true` | Report calls not found in the engine API, current file or scripts included before the call. Function names are case-sensitive. |
| `lgc.analysis.severity` | `Warning` | Default severity for static-analysis findings. |
| `lgc.analysis.maxWorkspaceFiles` | `500` | Maximum `.lgc` files indexed in a workspace. |

Run **LGC: Analyze Current File** from the Command Palette to refresh diagnostics for the active document.

### Variable initializers

LGC variable initializers must be compile-time constant expressions. For example, this is diagnosed:

```c
int map_state_old = 0;
int map_state = 1;

StateWasChanged() {
    int result = map_state - map_state_old; // Not a compile-time constant.
}
```

Rewrite it as a declaration followed by a runtime assignment:

```c
StateWasChanged() {
    int result;
    result = map_state - map_state_old;
}
```

For a simple, non-static local variable declaration, the diagnostic offers **Split declaration and runtime assignment** as a Quick Fix. The checker also accepts literals, recursively resolvable `#define` values, and arrays whose elements are compile-time constants. Unresolved all-uppercase names are assumed to be conditional build defines (for example, defines supplied by the game build) to avoid false positives; a variable declared in the current file is still treated as a runtime value.

### `for` loop variables

A typed declaration in the initializer is valid:

```c
for (int i = 0; i < count; i++) {
    // ...
}
```

The older `lgc.analysis.checkForLoopIntDeclarations` setting remains in the configuration for compatibility with existing user settings, but it no longer reports this form.

### Statement semicolons

Completed declarations, assignments, calls, `return` statements and similar statements must end with `;`. The checker skips preprocessor directives (including `\`-continued directives), blank lines, comments, control-flow/function headers, block braces and lines that appear to continue an expression onto the next line. Since LGC has no formal grammar in the supplied materials, the check is deliberately heuristic; disable it with `lgc.analysis.checkSemicolons` if a project-specific construct is reported incorrectly.

### Rename symbols

Place the cursor on a variable, label declaration or `goto` target, a user-defined `#define` name or a user-defined function name and press **F2**. Variable renames follow lexical bindings, including function parameters and nested-block shadowing. Label renames update the declaration and `goto` targets in the same function. Define and function renames update references in the current script. Standard engine functions and constants are reserved and cannot be renamed.

Use **Go to Definition** on a label, variable or constant reference to navigate to its declaration. Definitions from included workspace scripts are resolved when the corresponding source is available in the workspace index.

## API data and language assumptions

`data/functions.json` contains 452 functions extracted from the native API and the complete transitive include tree rooted at `header.lgc`, plus the separate `GetModVid` OpenLocoland API entry. `data/constants.json` contains 666 constants: the 471 original catalogue records plus object-like defines found throughout the standard header sources. The generated English references are available in [docs/FUNCTIONS.md](docs/FUNCTIONS.md), [docs/CONSTANTS.md](docs/CONSTANTS.md) and [docs/GLOBAL_VARIABLES.md](docs/GLOBAL_VARIABLES.md).

File-scope declarations are recognized even when preceded by preprocessor definitions. All functions from source files in the transitive include closure of the standard `header.lgc` are globally visible based on the `source` metadata in `data/functions.json`; no individual names are special-cased. Other script-library helpers still require the corresponding preceding `#include`. The engine declarations in `export.lgc` do not consistently spell out return types. Parameter types are taken from the declarations; script-function return types are inferred only when all observed return expressions have the same known type. Uncertain return types are intentionally marked as `unknown` so the checker does not invent certainty.

LGC resembles a small C-like language, but it is not treated as standard C. The checker is deliberately conservative: it checks only known signatures and expressions with inferable types. In particular, pointer-like expressions, engine-specific values and unresolved expressions are not assigned guessed types. Strict unknown-function checking is enabled by default and can be disabled with `lgc.analysis.strictUnknownFunctions` for projects that rely on custom dynamic includes.

### Additional syntax diagnostics (0.1.7)

A `for` header uses semicolons to separate initialization, condition and increment expressions. Commas are allowed inside nested function calls and array/index expressions but not as top-level clause separators:

```c
for (i = 0; i < 50; i++) { Action(i); }
for (i = 0, i < 50, i++) { Action(i); } // error: commas are not clause separators
```

A variable cannot be redeclared in the same function scope or in a nested block that is inside the scope of an existing declaration; sibling blocks and separate functions may reuse a local name. A `#define` cannot be declared twice in the same preprocessor branch, while mutually exclusive `#ifdef`/`#else` branches may define alternatives with the same name. Assignment syntax must use a single `=` token: `dx = = MapSizeX() / 2;` is an error, while comparisons such as `dx == 0` remain valid. Calls that omit required function arguments are reported as **Errors**; optional arguments remain optional.

The new diagnostics can be enabled independently with `lgc.analysis.checkForLoopSeparators`, `lgc.analysis.checkDuplicateDeclarations` and `lgc.analysis.checkRepeatedAssignmentOperators`.

## Data sources

- The API catalogue and constants were extracted from the user-supplied script archive, primarily `export.lgc` and `obsolete.lgc`.
- The standard function catalogue was extracted from all 28 sources in the transitive `header.lgc` include tree, including `menuend.lgc` (which defines `Win()`), AI event handlers and their fallback dependencies. The constants catalogue merges the supplied `constants.json` with object-like defines from those same sources.
- Project context: [Dysprohol/OpenLocoland](https://github.com/Dysprohol/OpenLocoland), particularly its [developer documentation](https://github.com/Dysprohol/OpenLocoland/blob/main/DEVELOPERS.md). The repository describes how OpenLocoland documents and restores the original Locoland engine; it is not presented as an official language specification.

## Limitations

- There is no formal LGC grammar or compiler specification in the supplied materials. Syntax coverage is based on the supplied scripts and engine declarations.
- The static checker is not a game runtime or full compiler. It recognizes common `#ifndef NAME` fallback function guards but does not fully evaluate arbitrary preprocessor branches.
- `Action()` and `AddCommand()` argument semantics depend on the selected `ACT_*` opcode; the checker validates their declared integer parameter types but cannot validate every action-specific payload.
- Functions outside the standard-header source tree remain workspace-specific. Workspace indexing discovers additional declarations from `.lgc` files in the opened project, while source-aware diagnostics prevent unrelated level folders from leaking symbols into each other.

## License

MIT. This extension is an independent fan-made development aid and is not affiliated with Gromada, ESDigital Games or the OpenLocoland project.

## Architecture compatibility

This release follows the modular source layout used by the upstream [LocolandLGC repository](https://github.com/paulevsGitch/LocolandLGC): parsing and document modelling, static analysis, document caching, workspace indexing and language providers remain separate modules. The initializer diagnostics, safe Quick Fix, scope-aware variable rename and function-name collision checks are integrated into those modules rather than relying on the earlier monolithic extension implementation.

Run `npm test` to perform JavaScript syntax checks and the regression smoke suite.


### Names, declarations and expression types (0.1.6)

LGC variable declarations have one type per declaration statement:

```c
int a, b;       // valid
int a, int b;   // error: do not repeat the type after the comma
```

Only `int`, `string` and `char` are supported variable types. A declaration such as `bool enabled;` is diagnosed as an unknown variable type. Pointer-like declarations remain conservatively typed as `unknown` where the language sources do not establish a safe primitive type.

Function names are case-sensitive. The API function is `Sin(time)`, not `sin(time)`. A user function is visible after its declaration in the current file, or after a preceding `#include` that makes its source available. A later definition does not retroactively make an earlier call valid; add a prototype before the call when needed.

Identifiers used as values must resolve to a declared variable, parameter, known constant or `#define`. Unknown names in function arguments are errors. All-uppercase unresolved names remain exempt because game builds may provide conditional macros outside the editor workspace.

LGC supports implicit conversion of numeric operands during `+` string concatenation:

```c
string label;
label = "Score: " + score;
Log("a" + 5);
```

A missing `+` between adjacent expressions is still an error. Assignment and argument type mismatches are errors rather than warnings.


## Standard header, macro styling and game-script validation

Standard engine and library functions are recognised from `data/functions.json` by their `source` metadata. The source list in `data/always-available-sources.json` contains the complete transitive include closure of `header.lgc`; this includes engine exports, legacy API helpers and standard script libraries. Object-like aliases such as `GetVid -> GetVidData`, `SetVid -> SetVidData` and `sprintf -> Printf` are generated from `#define` directives in their declared source file, so they need no analyzer name-specific exception. Functions from other `.lgc` files still require a preceding `#include` or a declaration earlier in the same script.

File-scope variables are indexed across the workspace with their declaring source path. This lets scripts resolve global arrays from standard header libraries without treating unrelated script globals as universally visible. Local variables and parameters continue to use lexical-scope-aware lookup.

`#define` directives must follow `#define NAME value` syntax. The analyser reports `=` and `;` tokens inside directives; quoted string contents are ignored. Known `#define` names and catalogue constants are displayed in bold without overriding their syntax colour.

Run the inline regression suite with `npm test`. To validate every standard level script in a game installation, run:

```sh
npm run test:game -- "D:\Games\OpenLocoland\maps"
```

The integration test scans `.lgc` files below folders `l01`–`l20` and prints the script name, line and diagnostic reason for every failure. It does not add game files or previous user-provided maps to the test fixtures.


### Game-wide global variables

The checker includes a small verified catalogue of game globals in `data/global-variables.json`. This covers variables declared by `header.lgc` (`time_game_total`, `nuke_time`, `end`, `we_are_win`) and the train-tactics globals used by level scripts (`ai_trains`, `ai_trains_task`, `ai_trains_task2`, `ai_trains_type`, `ai_trains_target`, `temp_array`, `stgbeh`). Their type and array metadata are used both for unknown-variable diagnostics and expression type inference.


### Array declarations and arguments (0.2.0)

An array must declare its size or provide an initializer, for example `int rails[2];` or `int rails[] = { 0, 1 };`. Brace initialization requires `=`. Any function, including a user-defined function, may receive an entire array when the corresponding parameter is declared as a typed pointer such as `int *values`. The analyzer rejects passing an array to a scalar parameter and rejects passing a known scalar value to a pointer parameter. Array-parameter syntax such as `int values[]` is not accepted; use `int *values`. Standard API parameters use the same explicit pointer metadata in `data/functions.json`.

Function definitions do not declare a return type. Every declared function parameter must have an explicit scalar type. Empty assignments and empty `if`, `while` or `switch` conditions are errors; `for (;;)` remains valid.

## Ordered mod scripts and map callbacks (0.2.6)

The mod manifest defines a shared, ordered script set. The first listed script can use its own declarations only; each later script can use declarations from earlier entries and its own file. A map script outside the `scripts` directory can use declarations from every manifest entry. The order affects functions, global variables and `#define` constants.

Global variables declared in multiple mod scripts are diagnosed as collisions. A `#include` that resolves to a mod script is warned because `mod.json` is the supported loading mechanism. Include completion offers only non-mod scripts: files in the current folder and standard game scripts from `maps/script`.

As of 0.3.0, `MapInit()` and `MapLoop()` are optional mod entry points. The game calls `MapInit()` once at map startup and `MapLoop()` once per game step while active; `MapLoop()` is not called while the Escape menu is open. Their foreground colour is configured with `lgc.colors.modFunction` (default `#FFB07C`).
