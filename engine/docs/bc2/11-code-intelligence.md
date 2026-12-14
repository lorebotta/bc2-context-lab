# Repository Intelligence Engine

Costruisci rappresentazione strutturale locale, non semplice chunking del codice. Fonti: Aider repo map, Tree-sitter, SCIP, LSP, ContextBench, Agent Retrieval Bench. Tree-sitter genera AST sintattico, non garantisce risoluzione semantica: distingui edge inferred da resolved via SCIP/LSP/compilatore.

## Indexing
- Identità repo locale autorizzata + commit SHA + worktree diff hash + path normalizzato; branch non basta. Snapshot base + overlay dirty; cache per blob hash, parser grammar version, language. Rispetta .gitignore e policy secrets/vendor/generated; symlink canonical path deve restare nel root consentito, no follow esterno. Limita file size, binary detection, archive nesting, path traversal, scansione CPU/RAM. Git submodule solo opt-in.
- Chunk ai confini simboli (function/class/module), fallback windows overlapping con byte offsets e line mapping; conserva full path, language, symbol signature, imports, calls, definitions, references, test associations, diagnostics, docs. AST parse errors registrati e fallback lexical. SCIP index se disponibile, LSP session consentita, no avvio plugin sconosciuti senza policy.
- Incremental: file watcher debounced + git diff, invalida dipendenze impattate, snapshot atomico, elimina stale symbols/tombstone, never serve old branch as current. Repo map: graph centrality/query relevance + token budget, names/signatures/selected spans, top relevant tests e call sites. Evita caricare file intero per trovare funzione.
- Query: code2test, trace2code, edit2ripple, comment2context, exact path/symbol; match esatto prima di semantic, graph traversal bounded e permission checks. Citazioni `repo/path@commit:Lx-Ly` + dirty snapshot hash. Risposte devono mostrare source evidence, non linee stale.

<json_example>
```json
{"repo_id":"repo1","revision":"<commit>","overlay_hash":"<sha256>","path":"src/auth.ts","symbol":"verifyJwt","kind":"function","start_byte":100,"end_byte":260,"start_line":8,"end_line":21,"edges":[{"type":"calls","target":"decodeToken","resolution":"syntactic"}]}
```
</json_example>

Test: rename, deleted symbols, branch switch, uncommitted changes, multilingual syntax, no-gold queries, repo mismatch, parser crash, symlink, secret fixture, large repo. Metriche recall/precision gold ContextBench, ARB selective retrieval, test coverage evidence, incremental reindex latency.
