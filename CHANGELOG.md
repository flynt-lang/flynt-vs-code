# Changelog

## 1.0.0

First release, for Flynt 1 beta 1.

### Added

- Syntax highlighting from a grammar whose keyword list is the one in
  `lib/Lexer/Lexer.cpp` — fourteen words, nothing beside them.
- Recursive block comments, so nesting highlights the way the compiler
  reads it.
- Bracket matching, auto-closing, indentation and folding.
- Snippets for functions, `main`, loops, bindings and the library's
  documentation banner.
- Error markers built from the parse tree that `flyntc` prints, including
  for unsaved buffers.
- Outline, breadcrumbs and go-to-definition built from `flyntc --tokens`.
- Completion for keywords, `i32`, `print`, `stdlib/core`, and names the
  open file declares.
- Hover documentation for keywords, `i32`, `print` and the standard
  library.
- Commands: run, parse tree, tokens, check, version.
- A `flynt` task type with a `$flynt` problem matcher.
- A status bar item that says when `flyntc` could not be found.

### Not added, deliberately

- A formatter. The compiler has no formatting pass, and one written here
  would be a second opinion on what Flynt should look like.
- Type errors. There is no type checker yet.
