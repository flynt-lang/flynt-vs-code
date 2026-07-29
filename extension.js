/*
 * The Visual Studio Code extension for the Flynt language.
 *
 * Highlighting works without this file: it is defined by the grammar in
 * syntaxes/. What is here is everything that needs to know what the code
 * MEANS — errors, symbols, completions.
 *
 * WHY NOTHING HERE PARSES FLYNT
 *
 * The temptation is strong: write a small parser in JavaScript, underline
 * errors instantly and list functions without ever launching flyntc. Many
 * extensions do exactly that — and that is how a second grammar for the
 * language appears, one that inevitably drifts apart from the real one.
 * The user sees an underline where the compiler says nothing, and the
 * other way round; trust in both drops.
 *
 * So there is one parser — the one inside flyntc — and one lexer, the same
 * one. This file launches them and reads their output:
 *
 *   flyntc <file>            parse tree  ->  diagnostics
 *   flyntc --tokens <file>   token dump  ->  symbols and completions
 *
 * Slower than a JavaScript regex, and honest. The only thing this file is
 * allowed to know about Flynt syntax is what a token dump already tells
 * it: that `fn` is followed by a name, and that braces nest.
 *
 * WHY UNSAVED TEXT STILL GETS CHECKED
 *
 * flyntc reads a path, not a stream. Rather than force a save on every
 * keystroke — or check yesterday's text, which is worse — the buffer is
 * mirrored into a temporary file and that path is handed to the compiler.
 * The compiler stays unaware of the editor, which is the point.
 */

'use strict';

const vscode = require('vscode');
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const LANGUAGE = 'flynt';

let output = null;
let diagnostics = null;
let status = null;

/* Set once flyntc has been found or missed, so the failure is reported
   once rather than on every keystroke. */
let compilerMissing = false;

//===----------------------------------------------------------------------===//
// Running the compiler
//===----------------------------------------------------------------------===//

function config() {
    return vscode.workspace.getConfiguration(LANGUAGE);
}

function getOutput() {
    if (output === null)
        output = vscode.window.createOutputChannel('Flynt');
    return output;
}

/// The configured path, resolved against the workspace when it is relative.
/// A bare name is left alone so that PATH lookup still happens.
function compilerPath(document) {
    const configured = config().get('compilerPath', 'flyntc') || 'flyntc';
    if (!configured.includes('/') && !configured.includes('\\'))
        return configured;
    if (path.isAbsolute(configured))
        return configured;

    const folder = document
        ? vscode.workspace.getWorkspaceFolder(document.uri)
        : (vscode.workspace.workspaceFolders || [])[0];
    return folder ? path.join(folder.uri.fsPath, configured) : configured;
}

/// Launch flyntc and hand back what it said. A non-zero exit is not an
/// error here: `flyntc file.flt` exits 1 whenever the tree has error
/// nodes, and that output is exactly what the diagnostics are made of.
function invoke(args, document) {
    const exe = compilerPath(document);
    const cwd = workspaceDir(document);
    const timeout = config().get('timeout', 30000);

    return new Promise((resolve, reject) => {
        execFile(exe, args, { cwd, timeout, maxBuffer: 8 * 1024 * 1024 },
            (err, stdout, stderr) => {
                if (err && err.code === 'ENOENT') {
                    reject(new CompilerNotFound(exe));
                    return;
                }
                if (err && err.killed) {
                    reject(new Error(`flyntc did not finish within ${timeout} ms`));
                    return;
                }
                resolve({ stdout: stdout || '', stderr: stderr || '', code: err ? err.code : 0 });
            });
    });
}

class CompilerNotFound extends Error {
    constructor(exe) {
        super(`flyntc was not found at "${exe}"`);
        this.exe = exe;
    }
}

function workspaceDir(document) {
    const folder = document
        ? vscode.workspace.getWorkspaceFolder(document.uri)
        : (vscode.workspace.workspaceFolders || [])[0];
    return folder ? folder.uri.fsPath : undefined;
}

/// Report a missing compiler once, with the command that builds it.
function reportMissingCompiler(error) {
    if (compilerMissing)
        return;
    compilerMissing = true;
    updateStatus(false);

    const out = getOutput();
    out.appendLine(error.message);
    out.appendLine('');
    out.appendLine('Build it from the Flynt repository:');
    out.appendLine('    ./utils/build-script --test');
    out.appendLine('and point the flynt.compilerPath setting at ./build/flyntc,');
    out.appendLine('or put flyntc on PATH.');

    vscode.window
        .showWarningMessage(
            'Flynt: flyntc was not found. Highlighting still works; errors and symbols do not.',
            'Open Setting', 'Show Details')
        .then(choice => {
            if (choice === 'Open Setting')
                vscode.commands.executeCommand(
                    'workbench.action.openSettings', 'flynt.compilerPath');
            else if (choice === 'Show Details')
                out.show(true);
        });
}

//===----------------------------------------------------------------------===//
// Mirroring the buffer onto disk
//===----------------------------------------------------------------------===//

const mirrors = new Map(); // document uri -> temp path

/// Give the compiler a path to read. A saved, unmodified file is passed
/// straight through; anything else is copied to a temporary file first.
function pathFor(document) {
    if (!document.isDirty && document.uri.scheme === 'file')
        return document.uri.fsPath;

    let mirror = mirrors.get(document.uri.toString());
    if (mirror === undefined) {
        const tag = crypto.createHash('sha1')
            .update(document.uri.toString()).digest('hex').slice(0, 12);
        const base = path.basename(document.uri.fsPath || 'buffer.flt', '.flt');
        mirror = path.join(os.tmpdir(), `vscode-flynt-${tag}-${base}.flt`);
        mirrors.set(document.uri.toString(), mirror);
    }
    fs.writeFileSync(mirror, document.getText(), 'utf8');
    return mirror;
}

function dropMirror(document) {
    const key = document.uri.toString();
    const mirror = mirrors.get(key);
    if (mirror === undefined)
        return;
    mirrors.delete(key);
    fs.rm(mirror, { force: true }, () => {});
}

function cleanMirrors() {
    for (const mirror of mirrors.values())
        try { fs.rmSync(mirror, { force: true }); } catch (_) { /* going away anyway */ }
    mirrors.clear();
}

//===----------------------------------------------------------------------===//
// Diagnostics
//===----------------------------------------------------------------------===//

/*
 * The parse tree prints one line per node, indented. Error nodes are the
 * two kinds the resilient parser invents when the text does not fit the
 * grammar:
 *
 *   Missing (expected: identifier)   [line 5]
 *   Unexpected '+'                   [line 3]
 *
 * Nothing else in the dump is read. Should the parser learn to record a
 * column, this is the one place that has to change.
 */
const ERROR_NODE = /^\s*(Missing|Unexpected)\b(.*?)(?:\s*\[line (\d+)\])?\s*$/;

function parseDiagnostics(dump, document) {
    const found = [];
    const seen = new Set();

    for (const raw of dump.split(/\r?\n/)) {
        const m = ERROR_NODE.exec(raw);
        if (m === null)
            continue;

        const kind = m[1];
        const detail = m[2].trim();
        /* Line numbers are 1-based in the dump and 0-based here. A node
           with no token carries line 0; it lands on the first line, which
           is the only position that is certainly inside the file. */
        const line = m[3] ? Math.max(0, parseInt(m[3], 10) - 1) : 0;
        if (line >= document.lineCount)
            continue;

        /* A Missing node names what the parser wanted; when it does not,
           the token text it printed instead is the next best thing. */
        const expected = expectedOf(detail);
        const message = kind === 'Missing'
            ? `Missing ${expected || quotedOf(detail) || 'token'}`
            : `Unexpected ${detail || 'token'}`;

        const key = `${line}:${message}`;
        if (seen.has(key))
            continue;
        seen.add(key);

        /* Only an Unexpected node points at text that is really there; a
           Missing node names what is absent, so underlining a character
           that happens to match it would point at the wrong place. */
        found.push(new vscode.Diagnostic(
            rangeFor(document, line, kind === 'Unexpected' ? quotedOf(detail) : ''),
            message,
            vscode.DiagnosticSeverity.Error));
    }

    for (const d of found) {
        d.source = 'flyntc';
        d.code = 'parse';
    }
    return found;
}

function expectedOf(detail) {
    const m = /\(expected:\s*([^)]*)\)/.exec(detail);
    return m ? m[1].trim() : '';
}

function quotedOf(detail) {
    const m = /'([^']*)'/.exec(detail);
    return m ? m[1] : '';
}

/// Underline the offending token when the dump named it, and the whole
/// line of code when it did not. Underlining leading whitespace helps
/// nobody, so the range starts at the first non-space character.
function rangeFor(document, line, token) {
    const text = document.lineAt(line).text;
    if (token) {
        const at = text.indexOf(token);
        if (at !== -1)
            return new vscode.Range(line, at, line, at + token.length);
    }
    const start = text.search(/\S/);
    if (start === -1)
        return new vscode.Range(line, 0, line, Math.max(1, text.length));
    return new vscode.Range(line, start, line, text.length);
}

const pending = new Map(); // document uri -> timer

function scheduleCheck(document) {
    if (document.languageId !== LANGUAGE)
        return;

    const mode = config().get('diagnostics.mode', 'onSave');
    if (mode !== 'onType')
        return;

    const key = document.uri.toString();
    clearTimeout(pending.get(key));
    pending.set(key, setTimeout(() => {
        pending.delete(key);
        check(document);
    }, config().get('diagnostics.delay', 400)));
}

async function check(document, { quiet = true } = {}) {
    if (document.languageId !== LANGUAGE || diagnostics === null)
        return;
    if (config().get('diagnostics.mode', 'onSave') === 'off' && quiet)
        return;

    let result;
    try {
        result = await invoke([pathFor(document)], document);
    } catch (err) {
        if (err instanceof CompilerNotFound)
            reportMissingCompiler(err);
        else if (!quiet)
            vscode.window.showErrorMessage(`Flynt: ${err.message}`);
        diagnostics.delete(document.uri);
        return;
    }

    compilerMissing = false;
    updateStatus(true);
    diagnostics.set(document.uri, parseDiagnostics(result.stdout + result.stderr, document));
}

//===----------------------------------------------------------------------===//
// Tokens: symbols and completions
//===----------------------------------------------------------------------===//

/*
 * `flyntc --tokens` prints a table:
 *
 *   line  col   kind         text
 *   1     1     keyword      fn
 *   1     4     identifier   fact
 *
 * That is enough to find declarations without knowing the grammar: a name
 * after `fn` is a function, a name after `struct` is a type, and braces
 * say whether a binding is top-level. Nothing deeper is inferred, because
 * anything deeper would be a parser.
 */
const TOKEN_LINE = /^(\d+)\s+(\d+)\s+(\S+)\s?(.*)$/;

function parseTokens(dump) {
    const tokens = [];
    for (const raw of dump.split(/\r?\n/)) {
        const m = TOKEN_LINE.exec(raw);
        if (m === null)
            continue;
        tokens.push({
            line: parseInt(m[1], 10) - 1,
            column: parseInt(m[2], 10) - 1,
            kind: m[3],
            /* The kind column is padded, so the text starts after a run of
               spaces. Integer rows carry a trailing "   = 120" behind two
               spaces or more; a string token may contain single spaces but
               never a run of them, so splitting on runs keeps it whole. */
            text: m[4].trim().split(/\s{2,}/)[0]
        });
    }
    return tokens;
}

const symbolCache = new Map(); // document uri -> { version, symbols }

async function symbolsOf(document) {
    const key = document.uri.toString();
    const cached = symbolCache.get(key);
    if (cached && cached.version === document.version)
        return cached.symbols;

    let result;
    try {
        result = await invoke(['--tokens', pathFor(document)], document);
    } catch (err) {
        if (err instanceof CompilerNotFound)
            reportMissingCompiler(err);
        return [];
    }

    const symbols = collectSymbols(parseTokens(result.stdout), document);
    symbolCache.set(key, { version: document.version, symbols });
    return symbols;
}

function collectSymbols(tokens, document) {
    const symbols = [];
    let depth = 0;

    for (let i = 0; i < tokens.length; ++i) {
        const t = tokens[i];

        if (t.kind === 'punctuation') {
            if (t.text === '{') ++depth;
            else if (t.text === '}') depth = Math.max(0, depth - 1);
            continue;
        }
        if (t.kind !== 'keyword')
            continue;

        const name = tokens[i + 1];
        if (!name || name.kind !== 'identifier')
            continue;

        let kind = null;
        if (t.text === 'fn')
            kind = vscode.SymbolKind.Function;
        else if (t.text === 'struct')
            kind = vscode.SymbolKind.Struct;
        else if ((t.text === 'let' || t.text === 'var') && depth === 0)
            kind = vscode.SymbolKind.Variable;
        if (kind === null)
            continue;

        if (name.line >= document.lineCount)
            continue;

        const selection = new vscode.Range(
            name.line, name.column, name.line, name.column + name.text.length);
        const line = document.lineAt(name.line);

        symbols.push(new vscode.DocumentSymbol(
            name.text,
            signatureOn(line.text, t.text),
            kind,
            line.range,
            selection));
        i += 1;
    }
    return symbols;
}

/// The rest of the declaration line, shown next to the name in the
/// outline. Taken from the text the user wrote rather than rebuilt, so it
/// cannot disagree with the file.
function signatureOn(text, keyword) {
    const trimmed = text.trim().replace(/\s*\{\s*$/, '');
    const at = trimmed.indexOf(keyword);
    if (at === -1)
        return '';
    const rest = trimmed.slice(at + keyword.length).trim();
    const paren = rest.indexOf('(');
    return paren === -1 ? '' : rest.slice(paren);
}

//===----------------------------------------------------------------------===//
// What the language itself offers
//===----------------------------------------------------------------------===//

/* The fourteen keywords of lib/Lexer/Lexer.cpp, and nothing beside them. */
const KEYWORDS = {
    fn: 'Declares a function.\n\n```flynt\nfn max(a: i32, b: i32) -> i32 {\n    if a > b { return a }\n    return b\n}\n```',
    let: 'Binds a name that does not change.',
    var: 'Binds a name that does change.',
    if: 'Runs a block when the condition holds. The condition needs no parentheses; the block needs braces.',
    else: 'The branch taken when the `if` condition does not hold.',
    while: 'Repeats a block while the condition holds.',
    for: 'Reserved by the lexer. The grammar does not carry it yet — beta is not decoration.',
    return: 'Leaves the function with a value.',
    struct: 'Declares an aggregate type.',
    true: 'The true boolean literal.',
    false: 'The false boolean literal.',
    nil: 'The empty value.',
    import: 'Brings in another module.',
    as: 'Renames what was imported.'
};

/* The standard library, written in Flynt itself — the only honest proof
   that the language is usable. */
const STDLIB = {
    'Math.flt': [
        ['max', '(a: i32, b: i32) -> i32', 'The larger of two values.'],
        ['min', '(a: i32, b: i32) -> i32', 'The smaller of two values.'],
        ['abs', '(x: i32) -> i32', 'Distance from zero.'],
        ['sign', '(x: i32) -> i32', '-1, 0 or 1.'],
        ['pow', '(base: i32, exp: i32) -> i32', 'Integer power.'],
        ['gcd', '(a: i32, b: i32) -> i32', 'Greatest common divisor.'],
        ['lcm', '(a: i32, b: i32) -> i32', 'Least common multiple.'],
        ['isqrt', '(x: i32) -> i32', 'Integer square root.'],
        ['isPrime', '(n: i32) -> i32', 'Whether n is prime.'],
        ['factorial', '(n: i32) -> i32', 'n!'],
        ['fib', '(n: i32) -> i32', 'The nth Fibonacci number.'],
        ['clamp', '(x: i32, low: i32, high: i32) -> i32', 'x confined to a range.']
    ],
    'Digits.flt': [
        ['digitCount', '(n: i32) -> i32', 'How many decimal digits n has.'],
        ['digitSum', '(n: i32) -> i32', 'Sum of the decimal digits.'],
        ['digitalRoot', '(n: i32) -> i32', 'Digit sum applied until one digit is left.'],
        ['reverseDigits', '(n: i32) -> i32', 'The digits in reverse order.'],
        ['isPalindrome', '(n: i32) -> i32', 'Whether n reads the same backwards.'],
        ['digitAt', '(n: i32, index: i32) -> i32', 'One decimal digit of n.'],
        ['maxDigit', '(n: i32) -> i32', 'The largest decimal digit.'],
        ['isRepdigit', '(n: i32) -> i32', 'Whether every digit is the same.'],
        ['isArmstrong', '(n: i32) -> i32', 'Whether n equals the sum of its digits raised to their count.'],
        ['digitwiseAdd', '(a: i32, b: i32) -> i32', 'Addition without carry.']
    ],
    'Sort.flt': [
        ['orderLow', '(a: i32, b: i32) -> i32', 'The first of two in order.'],
        ['orderHigh', '(a: i32, b: i32) -> i32', 'The second of two in order.'],
        ['median3', '(a: i32, b: i32, c: i32) -> i32', 'The middle of three.'],
        ['min3', '(a: i32, b: i32, c: i32) -> i32', 'The smallest of three.'],
        ['max3', '(a: i32, b: i32, c: i32) -> i32', 'The largest of three.'],
        ['sorted3', '(a: i32, b: i32, c: i32) -> i32', 'Whether three values are in order.'],
        ['searchSquareAtLeast', '(target: i32, high: i32) -> i32', 'Binary search for the first square at least as large.'],
        ['countDivisible', '(limit: i32, d: i32) -> i32', 'How many values below the limit divide by d.'],
        ['largestProperDivisor', '(n: i32) -> i32', 'The largest divisor smaller than n.']
    ]
};

const BUILTIN = {
    print: ['(value)', 'Prints a value and a newline. The one thing the C runtime provides — everything the language can express is written in Flynt instead.']
};

function stdlibEntry(name) {
    for (const [module, entries] of Object.entries(STDLIB))
        for (const [fn, signature, doc] of entries)
            if (fn === name)
                return { module, signature, doc };
    return null;
}

//===----------------------------------------------------------------------===//
// Language features
//===----------------------------------------------------------------------===//

const documentSymbolProvider = {
    provideDocumentSymbols(document) {
        return symbolsOf(document);
    }
};

const hoverProvider = {
    async provideHover(document, position) {
        const range = document.getWordRangeAtPosition(position);
        if (!range)
            return null;
        const word = document.getText(range);

        if (Object.prototype.hasOwnProperty.call(KEYWORDS, word)) {
            const md = new vscode.MarkdownString();
            md.appendCodeblock(word, LANGUAGE);
            md.appendMarkdown(KEYWORDS[word]);
            return new vscode.Hover(md, range);
        }

        if (word === 'i32')
            return new vscode.Hover(
                new vscode.MarkdownString(
                    '**i32** — a 32-bit signed integer. The only type the interpreter knows. ' +
                    'There is no floating point: a library that promises more than the language ' +
                    'delivers is a way to hear about it from a user rather than from the compiler.'),
                range);

        if (Object.prototype.hasOwnProperty.call(BUILTIN, word)) {
            const [signature, doc] = BUILTIN[word];
            const md = new vscode.MarkdownString();
            md.appendCodeblock(`fn ${word}${signature}`, LANGUAGE);
            md.appendMarkdown(doc);
            return new vscode.Hover(md, range);
        }

        const entry = stdlibEntry(word);
        if (entry) {
            const md = new vscode.MarkdownString();
            md.appendCodeblock(`fn ${word}${entry.signature}`, LANGUAGE);
            md.appendMarkdown(`${entry.doc}\n\n*stdlib/core/${entry.module}*`);
            return new vscode.Hover(md, range);
        }

        /* Anything else: what the file itself declares. */
        const symbol = (await symbolsOf(document)).find(s => s.name === word);
        if (symbol) {
            const md = new vscode.MarkdownString();
            md.appendCodeblock(
                `${symbol.kind === vscode.SymbolKind.Function ? 'fn ' : ''}${symbol.name}${symbol.detail}`,
                LANGUAGE);
            return new vscode.Hover(md, range);
        }
        return null;
    }
};

const definitionProvider = {
    async provideDefinition(document, position) {
        const range = document.getWordRangeAtPosition(position);
        if (!range)
            return null;
        const word = document.getText(range);
        const symbol = (await symbolsOf(document)).find(s => s.name === word);
        return symbol ? new vscode.Location(document.uri, symbol.selectionRange) : null;
    }
};

const completionProvider = {
    async provideCompletionItems(document, position) {
        const items = [];

        for (const [word, doc] of Object.entries(KEYWORDS)) {
            const item = new vscode.CompletionItem(word, vscode.CompletionItemKind.Keyword);
            item.documentation = new vscode.MarkdownString(doc);
            items.push(item);
        }

        {
            const item = new vscode.CompletionItem('i32', vscode.CompletionItemKind.TypeParameter);
            item.documentation = 'A 32-bit signed integer.';
            items.push(item);
        }

        for (const [name, [signature, doc]] of Object.entries(BUILTIN)) {
            const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Function);
            item.detail = signature;
            item.documentation = new vscode.MarkdownString(doc);
            item.insertText = new vscode.SnippetString(`${name}($0)`);
            items.push(item);
        }

        for (const [module, entries] of Object.entries(STDLIB))
            for (const [name, signature, doc] of entries) {
                const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Function);
                item.detail = signature;
                item.documentation = new vscode.MarkdownString(`${doc}\n\n*stdlib/core/${module}*`);
                item.insertText = new vscode.SnippetString(`${name}($0)`);
                /* Sorted below what the open file declares: a local name is
                   almost always the one being reached for. */
                item.sortText = `2_${name}`;
                items.push(item);
            }

        const here = position.line;
        for (const symbol of await symbolsOf(document)) {
            if (symbol.selectionRange.start.line === here)
                continue; // the declaration being typed right now
            const kind = symbol.kind === vscode.SymbolKind.Function
                ? vscode.CompletionItemKind.Function
                : symbol.kind === vscode.SymbolKind.Struct
                    ? vscode.CompletionItemKind.Struct
                    : vscode.CompletionItemKind.Variable;
            const item = new vscode.CompletionItem(symbol.name, kind);
            item.detail = symbol.detail;
            item.sortText = `0_${symbol.name}`;
            if (symbol.kind === vscode.SymbolKind.Function)
                item.insertText = new vscode.SnippetString(`${symbol.name}($0)`);
            items.push(item);
        }

        return items;
    }
};

//===----------------------------------------------------------------------===//
// Commands
//===----------------------------------------------------------------------===//

function activeFlyntDocument() {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== LANGUAGE) {
        vscode.window.showWarningMessage('Flynt: open a .flt file first');
        return null;
    }
    return editor.document;
}

async function runCompiler(args, title) {
    const document = activeFlyntDocument();
    if (document === null)
        return;

    const out = getOutput();
    if (config().get('run.clearOutput', true))
        out.clear();
    out.appendLine(`${title}: ${document.fileName}`);
    out.appendLine('');
    out.show(true);

    let result;
    try {
        result = await invoke(args.concat([pathFor(document)]), document);
    } catch (err) {
        if (err instanceof CompilerNotFound)
            reportMissingCompiler(err);
        else
            out.appendLine(err.message);
        return;
    }

    compilerMissing = false;
    updateStatus(true);
    if (result.stdout) out.append(result.stdout);
    if (result.stderr) out.append(result.stderr);
    if (!result.stdout && !result.stderr) out.appendLine('(no output)');
    out.appendLine('');
    out.appendLine(`— exit ${result.code || 0}`);

    /* A run is also a check: the tree was built either way. */
    if (diagnostics !== null)
        diagnostics.set(document.uri,
            parseDiagnostics(result.stdout + result.stderr, document));
}

async function showVersion() {
    try {
        const result = await invoke(['--version'], vscode.window.activeTextEditor?.document);
        compilerMissing = false;
        updateStatus(true);
        vscode.window.showInformationMessage(`Flynt ${result.stdout.trim() || 'unknown'}`);
    } catch (err) {
        if (err instanceof CompilerNotFound)
            reportMissingCompiler(err);
        else
            vscode.window.showErrorMessage(`Flynt: ${err.message}`);
    }
}

async function checkCommand() {
    const document = activeFlyntDocument();
    if (document === null)
        return;
    await check(document, { quiet: false });
    const found = diagnostics.get(document.uri) || [];
    vscode.window.showInformationMessage(
        found.length === 0
            ? 'Flynt: the file parses with no error nodes.'
            : `Flynt: ${found.length} error node${found.length === 1 ? '' : 's'}.`);
}

//===----------------------------------------------------------------------===//
// Tasks
//===----------------------------------------------------------------------===//

const taskProvider = {
    provideTasks() {
        const document = vscode.window.activeTextEditor?.document;
        if (!document || document.languageId !== LANGUAGE)
            return [];
        return [
            makeTask('run', ['--run'], 'run file', document),
            makeTask('parse', [], 'parse tree', document),
            makeTask('tokens', ['--tokens'], 'tokens', document)
        ];
    },
    resolveTask(task) {
        const action = task.definition.action;
        const args = action === 'run' ? ['--run'] : action === 'tokens' ? ['--tokens'] : [];
        const file = task.definition.file ||
            vscode.window.activeTextEditor?.document.uri.fsPath;
        if (!file)
            return undefined;
        return new vscode.Task(
            task.definition,
            task.scope || vscode.TaskScope.Workspace,
            task.name,
            'flynt',
            new vscode.ShellExecution(compilerPath(), [...args, file]),
            '$flynt');
    }
};

function makeTask(action, args, name, document) {
    return new vscode.Task(
        { type: 'flynt', action },
        vscode.workspace.getWorkspaceFolder(document.uri) || vscode.TaskScope.Workspace,
        name,
        'flynt',
        new vscode.ShellExecution(compilerPath(document), [...args, document.uri.fsPath]),
        '$flynt');
}

//===----------------------------------------------------------------------===//
// Status bar
//===----------------------------------------------------------------------===//

function updateStatus(available) {
    if (status === null)
        return;
    if (available) {
        status.text = '$(check) Flynt';
        status.tooltip = 'flyntc answered. Errors and symbols come from the compiler.';
        status.backgroundColor = undefined;
    } else {
        status.text = '$(warning) Flynt';
        status.tooltip = 'flyntc was not found — highlighting only. Click to set flynt.compilerPath.';
        status.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    }
}

function refreshStatusVisibility() {
    if (status === null)
        return;
    const document = vscode.window.activeTextEditor?.document;
    if (document && document.languageId === LANGUAGE)
        status.show();
    else
        status.hide();
}

//===----------------------------------------------------------------------===//
// Wiring
//===----------------------------------------------------------------------===//

function activate(context) {
    diagnostics = vscode.languages.createDiagnosticCollection('flynt');
    status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    status.command = 'flynt.version';
    updateStatus(true);
    refreshStatusVisibility();

    const selector = { language: LANGUAGE, scheme: 'file' };

    context.subscriptions.push(
        diagnostics,
        status,

        vscode.commands.registerCommand('flynt.run', () => runCompiler(['--run'], 'Run')),
        vscode.commands.registerCommand('flynt.parseFile', () => runCompiler([], 'Parse tree')),
        vscode.commands.registerCommand('flynt.showTokens', () => runCompiler(['--tokens'], 'Tokens')),
        vscode.commands.registerCommand('flynt.version', showVersion),
        vscode.commands.registerCommand('flynt.check', checkCommand),

        vscode.languages.registerDocumentSymbolProvider(selector, documentSymbolProvider),
        vscode.languages.registerHoverProvider(selector, hoverProvider),
        vscode.languages.registerDefinitionProvider(selector, definitionProvider),
        vscode.languages.registerCompletionItemProvider(selector, completionProvider),

        vscode.tasks.registerTaskProvider('flynt', taskProvider),

        vscode.workspace.onDidOpenTextDocument(document => {
            if (document.languageId === LANGUAGE)
                check(document);
        }),
        vscode.workspace.onDidChangeTextDocument(event => scheduleCheck(event.document)),
        vscode.workspace.onDidSaveTextDocument(document => {
            if (document.languageId !== LANGUAGE)
                return;
            dropMirror(document);
            if (config().get('diagnostics.mode', 'onSave') !== 'off')
                check(document);
        }),
        vscode.workspace.onDidCloseTextDocument(document => {
            diagnostics.delete(document.uri);
            symbolCache.delete(document.uri.toString());
            clearTimeout(pending.get(document.uri.toString()));
            pending.delete(document.uri.toString());
            dropMirror(document);
        }),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (!event.affectsConfiguration(LANGUAGE))
                return;
            /* A new path deserves a fresh verdict on whether it exists. */
            compilerMissing = false;
            symbolCache.clear();
            updateStatus(true);
            for (const document of vscode.workspace.textDocuments)
                if (document.languageId === LANGUAGE)
                    check(document);
        }),
        vscode.window.onDidChangeActiveTextEditor(() => refreshStatusVisibility())
    );

    for (const document of vscode.workspace.textDocuments)
        if (document.languageId === LANGUAGE)
            check(document);
}

function deactivate() {
    for (const timer of pending.values())
        clearTimeout(timer);
    pending.clear();
    cleanMirrors();
    if (output !== null) {
        output.dispose();
        output = null;
    }
}

module.exports = { activate, deactivate };
