# Flynt for Visual Studio Code

Language support for [Flynt](https://github.com/flynt-lang/flynt) — a
programming language built from scratch. The compiler is `flyntc`, source
files use `.flt`.

## What it does

| Feature | Needs `flyntc` |
|---|---|
| Syntax highlighting, brackets, nested block comments, folding | no |
| Snippets (`fn`, `main`, `while`, `count`, …) | no |
| Error markers in the gutter | **yes** |
| Outline, breadcrumbs, go-to-definition | **yes** |
| Completion for keywords, the standard library, and local names | partly |
| Hover documentation | partly |
| Run / parse tree / token dump commands | **yes** |

Everything in the first group works out of the box. The rest launches the
real compiler — see below for why.

## Why the errors come from the compiler

The tempting shortcut is a small parser in JavaScript: instant underlines
with no process to launch. Many extensions do exactly that, and that is
how a second grammar for the language appears — one that inevitably drifts
apart from the real one. The user sees an underline where the compiler
says nothing, and the other way round; trust in both drops.

So there is one parser, the one inside `flyntc`, and one lexer, the same
one. The extension runs them and reads their output:

```
flyntc <file>            parse tree  ->  error markers
flyntc --tokens <file>   token dump  ->  outline and completions
```

Slower than a regex, and honest.

This works because the Flynt parser is **resilient**: it never stops at
the first error, it builds `Missing` and `Unexpected` nodes and always
returns a tree. An editor needs exactly that — while someone types, the
file is syntactically invalid half of the time.

### Unsaved text is still checked

`flyntc` reads a path, not a stream. Rather than force a save on every
keystroke — or check yesterday's text, which is worse — the buffer is
mirrored into a temporary file and that path is handed to the compiler.
The compiler stays unaware of the editor, which is the point.

## Setting up

1. Build the compiler in the Flynt repository:

   ```bash
   ./utils/build-script --test
   ```

2. Point the extension at it, or put `flyntc` on `PATH`:

   ```json
   { "flynt.compilerPath": "/path/to/flynt/build/flyntc" }
   ```

   A relative path is resolved against the workspace folder, so
   `./build/flyntc` works when the Flynt repository is the workspace.

A `$(warning) Flynt` item appears in the status bar when the compiler
cannot be found. Highlighting keeps working; nothing else does.

## Commands

| Command | Default key |
|---|---|
| **Flynt: Run File** | <kbd>Ctrl</kbd>+<kbd>F5</kbd> |
| **Flynt: Show Parse Tree** | — |
| **Flynt: Show Tokens** | — |
| **Flynt: Check File for Errors** | — |
| **Flynt: Show Compiler Version** | — |

Output lands in the **Flynt** output channel.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `flynt.compilerPath` | `flyntc` | Path to the compiler. |
| `flynt.diagnostics.mode` | `onSave` | `onType`, `onSave` or `off`. |
| `flynt.diagnostics.delay` | `400` | Idle milliseconds before re-checking in `onType`. |
| `flynt.timeout` | `30000` | Milliseconds before an invocation is killed. |
| `flynt.run.clearOutput` | `true` | Clear the output channel before each run. |

`onType` runs the compiler on every pause in typing. On a large file that
costs a process launch each time; `onSave` is the default for that reason.

## Tasks

A `flynt` task type is contributed, with a `$flynt` problem matcher:

```json
{
  "type": "flynt",
  "action": "run",
  "problemMatcher": "$flynt"
}
```

`action` is `run`, `parse` or `tokens`.

## Installing without the Marketplace

```bash
npm install -g @vscode/vsce
vsce package
code --install-extension vscode-flynt-1.0.0.vsix
```

Or drop the folder into `~/.vscode/extensions/` and restart the editor.

## What this extension will not do

- **No formatter.** The compiler has no formatting pass. One written here
  would be a second opinion on what Flynt should look like, and the point
  of keeping every byte of trivia on the tokens is that the formatter
  eventually comes from the compiler instead.
- **No type errors.** There is no type checker yet. Beta is not
  decoration: the extension reports what the parser found and nothing it
  invented.
- **No renaming across files.** There is no name resolution to base it on.

## License

MIT, matching the Flynt repository.
