# LGC language notes

These notes summarize language behavior observed in the supplied script set. They are working assumptions for editor tooling, not a formal compiler specification.

## Syntax observed

- C-like function bodies with braces and optional explicit `int`, `string`, `char` or `void` return declarations.
- Many legacy functions omit the return type entirely.
- Variable declarations use `int` and `string`; arrays use square brackets and brace initializers.
- Function parameters may have default values, such as `int dir=0`.
- `static` local variables are used for persistent per-function state.
- Preprocessor directives include `#include`, `#define`, `#ifndef`, `#ifdef`, `#else`, `#endif` and related conditional directives.
- Both `//` and `/* ... */` comments occur.
- Integer literals include decimal and hexadecimal forms.
- Strings are concatenated with `+`; numeric operands are converted implicitly, so `"a" + 5` is valid. Placing an expression directly beside a string literal without `+` is invalid.

## Engine handles and values

Most engine-facing object references are represented as integers. Functions such as `CreateSprite`, `FirstUnit`, `GetSprite` and `FindNearestSprite` return integer handles; zero is commonly used as the no-object/end-of-iteration sentinel.

Coordinates, directions, IDs, action codes and many flags are also integer values. The same integer representation is used for values with very different semantic meanings; this extension therefore reports type mismatches only for declared `int` and `string` parameters, not for semantic subtypes such as a unit handle versus a coordinate.

## Function declarations and inferred return types

The supplied `export.lgc` uses declarations of the form:

```c
extern CreateSprite(int nvid, int x, int y, int z, int dir=0, int parent=0) 65;
```

The numeric suffix is an engine function identifier, not a return type. The return type is not written in this declaration format. The extension records a return type only when the name, accompanying comments or call sites give reasonable evidence. Otherwise it uses `unknown` and skips return-value checks.

Most script-defined helper functions also omit an explicit return type. Workspace functions still participate in completion, hover, signature help, definition navigation and argument-count checking.

## Iteration patterns

LGC accepts a typed variable declaration in the initializer of a `for` loop. The iterator is scoped to the loop and may be declared directly in the header:

```c
for (int unit = FirstUnit(U_UNIT); unit; unit = NextUnit())
{
    // Process the current unit.
}

for (int train = FirstTrain(army); train; train = NextTrain())
{
    // Process the current train.
}
```

The iteration state is maintained by the engine, so nested calls using the same iterator family may affect the active iteration.

## Statement terminators

Completed variable declarations, assignments, function calls, `return` statements and other simple statements end with a semicolon (`;`). For example:

```c
int counter = 0;

UpdateCounter()
{
    counter = counter + 1;
    Action(counter);
    return counter;
}
```

A semicolon is not required after a function or control-flow block's closing brace, a function/control-flow header, a `case`/`default` label or a preprocessor directive. The analyzer ignores preprocessor directives and their backslash continuations. It also skips blank/comment-only lines, multiline expressions and control-flow/function headers. This is a heuristic statement-boundary check rather than a complete grammar; project-specific syntax may require disabling `lgc.analysis.checkSemicolons`.

## Actions and train commands

`Action(unit, action, var1, var2, var3)` performs an action immediately. `AddCommand(unit, action, var1, var2, var3)` appends an action to a command queue. The meaning of the optional payload values depends on the `ACT_*` code. For example, movement actions use coordinate values, while text actions use a pointer-like value.

Train orders commonly combine `ACT_TRAIN_BEHAVE`, `ACT_MOVE`, and the train-specific helpers such as `PatrolEngine()`.

## Known uncertainty

The supplied scripts show several legacy aliases and macros, including lowercase action names and `GetVid`/`SetVid` aliases. Some game-specific expressions rely on pointer conventions such as `&text`; these are not modeled as ordinary C pointers. The checker treats such expressions as unknown rather than claiming they are valid or invalid C pointer operations.

## Type analysis behavior

- Variables declared at file scope are visible to functions in that file after their declaration. Function parameters are visible throughout the function body.
- Local declarations are associated with their enclosing brace scope. Redeclaring a function parameter or a variable from an enclosing block in a nested block is an error; same-named locals in sibling blocks or separate functions are independent.
- The analyzer recognizes comma-separated declarations, primitive arrays, `static`/`extern` declarations and the observed primitive types `int`, `string` and `char`. Array dimensions must be compile-time constants, including numeric `#define` values; runtime variables and expressions containing them are rejected. An unsized array must have a non-empty brace initializer, and an empty brace initializer is only accepted when an explicit size is present. Existing arrays may be assigned from other declared arrays, but C-style array constructors cannot be used as assignment expressions. Local pointer/reference declarations remain conservatively typed as `unknown`; typed function pointer parameters preserve their declared primitive element type.
- Character literals have type `char`; integer literals have type `int`; string literals have type `string`. Numeric `int`/`char` conversions are treated as compatible, following C-like integer promotion behavior.
- For script functions without an explicit return type, the analyzer infers a return type only when every observed `return` expression resolves to the same known primitive type. Mixed or unresolved return expressions remain `unknown`.
- Array indexing preserves the primitive element type. Pointer operations and more complex engine-specific expressions remain `unknown`.


## Declarations and identifier resolution (0.1.6–0.1.7)

- A comma-separated declaration has one leading type: `int a, b;`. Repeating the type (`int a, int b;`) is invalid and is reported at the repeated type token.
- Supported primitive variable types are `int`, `string` and `char`. Unknown type spellings such as `bool` are reported rather than silently treated as variable names.
- Identifiers used in value positions must resolve to a visible variable/parameter or known constant/macro. Unknown function arguments are reported at the identifier token.
- Function identifiers are case-sensitive. `Sin` and `sin` are different names.
- Standard functions are resolved from the `source` field in `data/functions.json`. A function is globally available when its source file belongs to the transitive include closure rooted at the standard `header.lgc` (28 source files in the supplied archive). This rule applies uniformly to all functions from those sources, including function-like macros such as `GETSPRITE_ARMY`; it does not depend on a function name or numeric ID.
- User functions from other sources must be declared before the call in the same file, or supplied by a preceding `#include`. A later definition does not satisfy an earlier call; a prototype before the call does.
- File-scope variables declared in the current file or in an indexed source included by `header.lgc` / a preceding `#include` are visible to the checker. Workspace indexing retains their source path so unrelated `.lgc` files do not leak global names into the current script.
- LGC supports implicit string conversion in `+` expressions. Both `"Score: " + score` and `"a" + 5` are valid; `itoa()` remains available when a script needs an explicit conversion or a specific textual representation.
- The bundled function catalogue validates each function's return type, parameter names/types, signature and English hover description. A helper return type remains `unknown` unless it can be established from the source declaration or consistent return expressions. Constant types are inferred from literal replacement values; compound macros remain `unknown` when their type cannot be established safely.

## Static-analysis diagnostics

The analyser emits hard errors for unknown variable types, unresolved value identifiers, unknown/unavailable functions, calls before declarations, repeated type names, assignment/argument type mismatches. String-plus-numeric expressions are supported; adjacent expressions that omit `+` are still errors. Each check can be disabled independently through `lgc.analysis.*` settings. Return types that cannot be inferred from engine declarations or script return expressions remain `unknown`; this is intentional and avoids inventing a type.


## File-scope declarations and standard-header functions (0.1.6 hotfix)

- File-scope variables are declarations even when preprocessor directives occur immediately before them. Root-scope declarations such as `int music_turn = -1;` and `int start_time, resource_pile;` are retained in the symbol table.
- Standard functions are identified only by their `source` field in `data/functions.json` and the transitive source list in `data/always-available-sources.json`. Functions from every source in that header tree are visible in every script. Function names and numeric legacy IDs are not used as exceptions.
- Workspace indexing retains global variables with their source path. Those variables are visible when the source is loaded by `header.lgc` or a preceding `#include`; unrelated files in the workspace do not automatically export their globals.
- The analyser's regression snippets are embedded in test source. User-provided level scripts and exports are not copied into the repository's test fixtures. Each level gets its own symbol/function index; the 28 standard-header sources are shared, but unrelated levels and custom scenario folders do not participate in collision checks.

## Preprocessor defines and standard-header source visibility

Use the LGC preprocessor replacement syntax `#define NAME value`:

```c
#define MAX_ARRIVALS 32
#define MUSIC_NAME "mission_theme"
```

Do not write `#define MAX_ARRIVALS = 32;`; `=` and `;` inside the directive are reported as errors. Semicolons or equals signs inside a quoted string value are not treated as syntax errors. Backslash-continued directives are checked as one logical directive. This check can be disabled with `lgc.analysis.checkDefineSyntax`.

Names defined by `#define` and constants from the bundled catalogue are rendered in **bold**. The extension applies a bold blue foreground (`#569CD6`) to known constants and `#define` names, including names defined in other indexed workspace files.

The standard-header source list is the transitive include closure rooted at `header.lgc` and stored in `data/always-available-sources.json` (28 sources in the supplied archive). Function visibility is then decided from the catalogue `source` field. Do not add name-specific exceptions for standard functions. Global variables from these source files are indexed alongside the rest of the workspace and become visible to all scripts that load the standard header.

To check the standard game scripts, pass the game installation directory to the additional integration test:

```sh
npm run test:game -- "C:\Games\Locoland"
```

The test scans `.lgc` files beneath folders `l01` through `l20`. Any diagnostic is printed with the relative script path, line number and message. These game files are read from the supplied installation and are not copied into the repository's test fixtures.


## Game-wide global variables

The analyser treats the following game-provided variables as visible in every level script:

- `header.lgc`: `time_game_total`, `nuke_time`, `end`, and `we_are_win`.
- `trainstactdeclares.lgc`: the integer arrays `ai_trains`, `ai_trains_task`, `ai_trains_task2`, `ai_trains_type`, `ai_trains_target`, `temp_array`, and the integer `stgbeh`.

These entries are maintained in `data/global-variables.json` with their primitive type, array flag, source file, and English description. The `trainstactdeclares.lgc` declarations are an explicit game-compatibility set; this does not make every declaration from that file globally visible.

Local variables declared in a function or nested block continue to use lexical scope resolution. A declaration statement is parsed as a single unit, including all comma-separated declarators, before the scanner proceeds to later expressions.

## Additional syntax validation (0.1.7)

### `for` clause separators

A `for` statement has exactly three top-level clauses separated by semicolons. A comma at the top level of the header is an error; commas nested inside a function call or array expression are not clause separators:

```c
for (i = 0; i < 50; i++) { Action(i); }       // valid
for (i = FirstUnit(a, b), i < 50, i++) {}     // invalid separators
```

The diagnostic is controlled by `lgc.analysis.checkForLoopSeparators`.

### Duplicate declarations

A variable cannot be declared more than once in the same lexical scope, and a declaration cannot shadow a parameter or variable from an enclosing function block. Sibling blocks and separate functions may reuse a local name. A `#define` name cannot be defined twice in the same active preprocessor branch; definitions with the same name in mutually exclusive `#ifdef` / `#else` branches remain valid alternatives. The check is controlled by `lgc.analysis.checkDuplicateDeclarations`.

### Repeated assignment operators

An assignment uses one `=` token. Adjacent assignment operators such as `value = = expression` are reported as syntax errors. Equality comparisons such as `value == other` are not affected. Control the check with `lgc.analysis.checkRepeatedAssignmentOperators`.

### Required function arguments

When a known signature requires more arguments than a call supplies, the call is reported with Error severity. Parameters marked optional in the function catalogue may still be omitted. Too-many-argument diagnostics continue to use the configured static-analysis severity.

## Documentation and type contracts (0.1.7)

The function, constant and game-global JSON catalogues record explicit types and source files. Function records include typed parameter lists and a return type; uncertain engine return types deliberately remain `unknown`. Constant records use `int`, `string`, `char` or `function` for macro aliases. Global-variable records include the declared primitive type and an `isArray` flag. The generated reference tables are maintained in `docs/FUNCTIONS.md`, `docs/CONSTANTS.md` and `docs/GLOBAL_VARIABLES.md`.

All source-module functions and methods have JSDoc with typed parameters and return values. Module-level imports, constants and shared state are also annotated with JSDoc types; semantic model properties are explicitly typed in `src/models.js`.


## Trigonometric function ranges

`Sin(angle)` and `Cos(angle)` accept an integer angle in the range `0` to `256`. Both functions return the corresponding sine or cosine scaled by `1024`, so the result is in the range `-1024` to `1024`. This range and scale are documented in the original `export.lgc` comments.


### Array arguments

Any function, including a user-defined function, can receive an entire array through a typed pointer parameter, for example `Consume(int *values)`. The array argument is valid only when the corresponding parameter uses `*`; passing an array to a scalar parameter is an error. Conversely, a known scalar argument cannot be passed to a pointer parameter. Array-parameter declarators such as `int values[]` are rejected in favour of explicit pointer syntax. Standard APIs use the same `isPointer` and `acceptsArray` metadata in `data/functions.json`.


## Control flow, labels and array formatting (0.2.3)

- `continue` is not part of the LGC language and is diagnosed as an unsupported statement.
- The virtual-machine behaviour supports `goto Label;` and statement labels written as `Label:`. Labels are identifiers at the beginning of a statement; they are not variable declarations.
- The formatter keeps array initializers with 1–49 elements on one line, for example `{ 0, 1, 2 }`. Initializers with 50 or more elements are split into rows of up to 20 elements. Nested commas in function calls and other grouped expressions do not count as array-element separators.
- Direction values and angles documented by the engine API use the range 0–256. The `999999` value documented by `MenuAction` and `MenuFind` is a wildcard sentinel, not a direction angle.

## OpenLocoland runtime API

`GetModVid(string modId)` is an OpenLocoland runtime function separate from the legacy Locoland engine API. It returns the in-game VID assigned to a mod type identified by a string ID such as `"mod:name"`; it returns `0` when no currently loaded mod provides that type.

The OpenLocoland v0.2.14 release description, published on December 7, 2026, describes the first step of mod support: mods can contribute objects, vehicles, weapons, images, icons, sounds, names and ground textures, or change game values; maps declare which mods they use. The same release description says that map scripts can no longer start external programs or write files outside the game. These are runtime restrictions and mod-loading capabilities, not additional LGC syntax rules. See the [v0.2.14 release description](https://www.moddb.com/mods/openlocoland/downloads/openlocoland-v0214-setup).


## External declarations and include visibility (0.2.4)

- An `extern` function declaration is a prototype, not a competing implementation. Its parameter signature takes precedence over the bundled function metadata for calls in the visible compilation context.
- A source file whose basename matches a catalogue function's `source` is treated as that function's own source when checking duplicate function names.
- Include visibility is transitive: declarations from files included by an included script are visible to the parent compilation context. A nested script must not include a file already brought into the same chain by an earlier included script; the diagnostic identifies the script that first included it.
- Calls that supply more arguments than the known function signature permits are errors, just like calls missing required arguments.

## Preprocessor completion and mod scripts (0.2.5)

- When completion is requested at the directive name after `#`, the editor offers only `define` and `include`. At 0.2.5, mod scripts were offered sibling mod-script names. Since 0.3.0, include completion excludes mod scripts and offers only non-mod files from the current folder when applicable plus standard game scripts under `maps/script`. If the opening quote has not been typed, completion inserts the required quotes.
- Object-like `#define` values retain their replacement text even when the directive follows one or more blank lines. A defined object-like constant can be used as an array dimension in subsequent file-scope and function-scope declarations, regardless of its physical line number.
- Indexing a scalar variable such as `int value; value[0] = 1;` is an error. Array and pointer declarations remain indexable.
- A semicolon ends a statement; it cannot split an expression before an operator. Adjacent string and expression operands must be joined with `+` (for example, `"Score: " + score`). Numeric operands are converted to strings implicitly, so `"a" + 5` is valid and does not require `itoa()`.
- At that version, the `scripts` array in `mod.json` was required. Version 0.3.0 makes the array optional: when omitted, scripts load alphabetically, with included helpers placed before importers. With an explicit array, an unlisted helper is loaded when a loaded script includes it; other unlisted scripts retain the yellow Explorer warning.

## Ordered mod scripts and map callbacks (0.2.6)

A mod root is a directory containing `mod.json` and a `scripts/` child. The manifest `scripts` array is an ordered list of script basenames ending in `.lgc`. All listed scripts are loaded for a map in that order. Each script can reference its own declarations and declarations from earlier manifest entries, but not declarations from later entries. A map script outside `scripts/` sees all listed mod scripts. This order applies consistently to functions, global variables and `#define` constants.

Global variables from different mod scripts share a namespace; duplicate global names are reported as errors. In version 0.2.6, all mod-script includes were warned. In version 0.3.0, same-mod includes are valid and establish dependency order; includes outside the mod's own `scripts/` directory are errors. Include completion excludes mod scripts and offers only non-mod files.

`MapInit()` and `MapLoop()` are optional mod entry points. The game calls `MapInit()` once when the map starts and `MapLoop()` once per game step while the map is active. `MapLoop()` is not called while the Escape menu is open. Their semantic highlighting uses the configurable `lgc.colors.modFunction` colour.


## Mod loading, dependencies and sandbox rules (0.3.0)

A mod is identified by a `scripts/` directory with `mod.json` or legacy `mod.ini` immediately beside it. Every `.lgc` file in that directory is a mod script.

- In `mod.json`, an explicit `scripts` array defines the script order. A script sees declarations from itself and scripts loaded before it. If the `scripts` property is absent, all scripts are loaded alphabetically, with same-mod include dependencies placed before importers. An unlisted script is also loaded when it is included by a loaded mod script; otherwise it is not loaded and keeps the Explorer warning.
- A legacy `mod.ini` loads scripts alphabetically and produces a deprecation warning recommending the official `mod_convert.py` utility.
- Same-mod includes between files in `scripts/` are supported and establish load priority. Includes from a mod script to standard game scripts or files outside its own `scripts/` directory are errors. Cyclic same-mod include chains are errors.
- Global variables from mod scripts share a namespace and duplicate declarations are errors. Unused mod globals and arrays can be marked as unused; references from other loaded scripts in the same mod count as uses.
- Cross-mod function calls use `mod-id::FunctionName()`. The target mod must be listed in `depends` or `optional` in `mod.json`. Dependency ids are resolved to sibling directories. A missing required dependency is reported in both the manifest and the calling script; a missing optional dependency is allowed.
- Calls into an optional dependency must be inside `#ifdef MOD_ID` / `#endif`, with the mod id upper-cased and punctuation changed to underscores. For example, `weather-lib` uses `#ifdef WEATHER_LIB`.
- Mods cannot call the restricted engine functions that expose input/screen state, registry and file operations, process execution, save/load, networking or mod-state operations. Calls to these functions are errors.
- The optional mod fixture runner scans subfolders in `lgc-test-mods/`, analyses each mod independently and prints diagnostics. It is intentionally not part of `npm test`; negative fixtures are allowed. Run it with `npm run test:mods` or the **LGC: Test Mods** VS Code task.

### Language semantics in 0.3.0

A typed variable declaration is valid in a `for` initializer, for example `for (int i = 0; i < count; i++)`. String concatenation accepts numeric operands through implicit conversion: both `"Score: " + score` and `"a" + 5` are valid. A `+` is still required between adjacent string and expression operands.
