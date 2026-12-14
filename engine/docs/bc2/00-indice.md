# Indice e ordine di lettura

Questo fork sperimentale usa [billion-context](https://github.com/ranxianglei/billion-context) e [acp-kernel](https://github.com/ranxianglei/acp-kernel). Le licenze originali e gli avvisi del fork sono indicati in [NOTICE](../../NOTICE).

| Documento | Contenuto |
|---|---|
| 01-obiettivi.md | visione, perimetro, invarianti |
| 02-audit-upstream.md | commit, criticità, baseline, audit da completare |
| 03-decisione-linguaggio.md | ADR-001 e ADR-002, condizioni per Rust e risultato della prova isolata |
| 04-architettura.md | confini, 20 moduli, layout |
| 05-schema-db.md | persistenza e schema SQL |
| 06-regole-business.md | identità, memoria, transazioni |
| 07-budget-overflow.md | token, state machine, emergenza e pubblicazione in memoria e commit SQLite (ADR 027–028), budget adattivo delle evidenze (ADR 041 e 047), misure del deployment e limiti del catalogo (ADR 061–062) |
| 08-compressione-cache.md | APEC, DAG estrattivo locale e ripresa dei lavori (ADR 030–031), priorità del preflight e rendering del DAG (ADR 037–038), bookmark, dedup, cache locale e del provider, prezzo e primo testo per tentativo SSE (ADR 033–036) |
| 09-retrieval.md | retrieval ibrido e reranking |
| 10-memoria-cognitiva.md | episodica, semantica, procedurale, temporal graph e ADR 044–046 e 048–049 su query bitemporali, archivio v6, procedure e progetto |
| 11-code-intelligence.md | AST, SCIP/LSP, repository map |
| 12-ragionamento-verifica.md | RLM, routing, verifica, apprendimento e ADR 050–053 su piani, conteggi, scelta del modello e lezioni |
| 13-api-integrazioni.md | contratti, protocolli, skill, MCP locale in lettura (ADR 025 e 058) e guida host con prova sulla build e ingresso ESM tipizzato (ADR 059–060) |
| 14-sicurezza.md | ACL, dati non fidati, cancellazione |
| 15-operazioni.md | runtime, osservabilità, deploy |
| 16-benchmark-test.md | test, baseline, target e ADR 054 e 103 sul confronto appaiato e i risultati degli utenti |
| 17-roadmap.md | milestone e gate |
| 18-ricerca-fonti.md | ricerche, repository, limiti evidenze |
| 19-tracciabilita.md | copertura testo di partenza |
| 20-limiti-e-verifica.md | audit effettuato e lavoro residuo |
| 21-validazione-pacchetto.md | controlli sul pacchetto e SQL di esempio |
| 22-indice-locale.md | ADR 009–016 e 019–024, 026, 029, 032, 039–040, 042–043, 055 e 057 del fork, API sperimentale e diagnostica lessicale |
| 23-indice-codice.md | ADR 017–018 e 056 del fork, indice sintattico e ricerca per termini dei simboli |

Leggi 01–04 per iniziare, 05–06 e 14 per ogni fase, quindi i documenti di fase e 16–17. `originale/` è archivio fedele, non normativa.
