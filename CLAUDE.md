# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A VS Code extension for the Flynt language (`.flt`). Plain CommonJS, no
build step, no dependencies, no bundler — [extension.js](extension.js) is
loaded by VS Code as-is.

The Flynt compiler itself lives in a **separate repository**, by default a
sibling directory (`../flynt` on this machine). This repo contains no
compiler code.

## Commands

```bash
node --check extension.js          # the only "build": syntax check
```

There is no test suite and no linter configured. To exercise the
extension, press <kbd>F5</kbd> in VS Code — [.vscode/launch.json](.vscode/launch.json)
opens an Extension Development Host on [samples/](samples/), whose
`showcase.flt` deliberately touches every grammar rule.

Packaging:

```bash
npx @vscode/vsce package
code --install-extension vscode-flynt-1.0.0.vsix
```

## The one architectural rule: no second parser

Nothing in this repo may parse Flynt. Every feature that needs to know
what the code *means* shells out to `flyntc` and reads its stdout. Two
output formats are consumed, and the regexes that read them are the entire
coupling to the compiler:

| Invocation | Output | Feature | Regex |
|---|---|---|---|
| `flyntc <file>` | parse tree, one indented line per node | diagnostics | `ERROR_NODE` |
| `flyntc --tokens <file>` | `line col kind text` table | symbols, definitions, completions | `TOKEN_LINE` |

The reason is in the Flynt repo's own design: a JavaScript re-parse becomes
a second grammar that drifts from the real one, and the user sees
underlines the compiler disagrees with. If you are tempted to add a
formatter, a type check, or a "quick" regex-based symbol scan — don't. Add
the capability to `flyntc` and read its output here.

Two consequences worth knowing before editing:

- **Error nodes carry a line but no column.** `Missing` and `Unexpected`
  nodes print `[line N]` only. `rangeFor()` underlines the named token for
  `Unexpected` (it is really in the text) and the whole line for `Missing`
  (it is not). If the parser ever records columns, `parseDiagnostics` is
  the only place that changes.
- **Diagnostics work at all only because the Flynt parser is resilient**:
  it never stops at the first error and always returns a tree.

## Buffer mirroring

`flyntc` takes a path, not a stream. `pathFor(document)` passes a clean
saved file straight through, and otherwise writes the buffer to
`os.tmpdir()` and hands over that path — so unsaved text is checked
without forcing a save. Mirrors are tracked in the `mirrors` map and must
be removed on save/close/deactivate; adding a new code path that calls
`pathFor` means checking that cleanup still covers it.

## Other invariants

- **The grammar's keyword list is copied from `lib/Lexer/Lexer.cpp` in the
  Flynt repo — exactly fourteen words.** Highlighting a word the lexer does
  not know is a lie to the reader. `KEYWORDS` in `extension.js`,
  `#keywords` and the call-rule's negative lookahead in
  [syntaxes/flynt.tmLanguage.json](syntaxes/flynt.tmLanguage.json) all
  encode that same list and must stay in step.
- **Block comments nest**, so `#comments` includes itself. Removing the
  recursion silently disagrees with how the compiler reads a file.
- **`i32` is the only type and `print` the only builtin.** No floating
  point exists; do not add highlighting or completions for what the
  language does not have.
- `flynt.compilerPath` may be bare (PATH lookup), relative (resolved
  against the workspace folder), or absolute — `compilerPath()` handles
  all three.
- A missing compiler is reported **once** via the `compilerMissing` flag
  plus the status bar item; `check()` runs on every keystroke in `onType`
  mode, so any new user-facing error must not be raised per-invocation.

## Version

Tracks Flynt 1 beta 1. The language has no code generator and no type
checker; the extension reports only what the parser found and never
infers more.
