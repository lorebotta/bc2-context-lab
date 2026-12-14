# ADR-001 | TypeScript-first, Rust condizionale

Decisione proposta per fork esistente: TypeScript per gateway, ACP kernel, plugin, storage ownership, orchestrazione e policy; Rust opzionale per hotspot CPU misurati. Non riscrivere il kernel ora. Python solo harness o inference server opzionale. MVP funziona senza Rust. Il requisito di maggiore accuratezza dipende soprattutto da retrieval, policy, budget e qualità del modello, non dal linguaggio.

| Opzione | Vantaggi | Rischi/decisione |
|---|---|---|
| TypeScript | parità upstream, streaming e plugin, test/SMT riusabili, una distribuzione npm | CPU sincrona blocca event loop; worker e profiling; scelto per MVP |
| Rust completo | controllo memoria, tipi, async, binario | riscrittura di quattro wire, invarianti e host JS, regressioni, elevato costo; respinto per questa fase |
| TypeScript + Rust N-API | accelerazione batch in-process, ABI Node-API | build per OS/arch, crash native, copia buffer/FFI; scelto solo dopo gate |
| Rust sidecar IPC | isolamento crash, processi e RAM, deploy indipendente | IPC, lifecycle, autenticazione, doppio runtime; alternativa se richiesto isolamento |
| Go | concorrenza e binario | stessa incompatibilità host e kernel, GC; nessun vantaggio provato qui |
| Python | ecosistema ML e ricerca | packaging/CPU e incompatibilità host; solo tooling sperimentale |
| C++ | performance e librerie ANN | sicurezza memoria e complessità build; non necessario salvo libreria verificata |

## Stack
Node LTS supportato da upstream, TypeScript strict, ACP kernel originale, Zod, SQLite WAL/FTS5 con driver upstream e feature probe, SHA-256, OpenTelemetry opzionale, test runner upstream + fast-check (se autorizzato) + SMT esistente; Vitest candidato per suite nuova, non obbligatorio. Tree-sitter, SCIP/LSP; embedding Qwen3 o alternative, reranker Qwen3/Jina (verificare variante e licenze); indice HNSW via interfaccia, Qdrant opzionale; nessun servizio cloud obbligatorio. Rust stable edition 2024 se adottato, Cargo.lock, napi-rs, serde, rayon dove opportuno; Tokio solo per sidecar async; no dipendenze nuove kernel. Non fissare versioni non verificate: pin delle versioni effettivamente provate e SBOM nel fork.

## Gate Rust (nuova proposta)
- Misurare tre workload (10k, 100k, 1M chunk/record) e task reali: separare LLM, I/O, CPU, GC/event-loop lag, serializzazione, peak RSS. Cold/warm, p50/p95/p99, almeno 5 ripetizioni, stessa macchina, seed e dataset. Profilare Node `--cpu-prof`, event-loop delay e heap; confronto con worker_threads e SQL ottimizzato.
- Spike: implementare un solo hotspot puro (RRF/score batch, chunk scan, hash oppure ANN) dietro interfaccia. A/B TS vs Rust, stesso output entro tolleranza, ACL identiche, nessun SQL concorrente fuori writer. Usare TypedArray batch e backpressure; niente chiamata FFI per singolo token.
- Go se hotspot >=20% tempo locale e Rust riduce >=30% p95 locale o RSS >=30%, senza regressioni significative su end-to-end e con vantaggio end-to-end dimostrato quando il collo è locale. Sono soglie proposte, non evidenza. Altrimenti resta TS. Non ottimizzare CPU se attesa LLM domina: prima numero chiamate e cache.
- Parità golden, fuzz, cancellation, timeout, invalid input, no panic escaping FFI, build Windows/macOS/Linux x64/arm64 dove supportato, fallback TS e install offline senza compilatore Rust. Per sidecar: socket/pipe locale autenticata, framing e version negotiation, supervisione, kill timeout.
- Valutazione separata: [Node-API](https://nodejs.org/api/n-api.html), [napi-rs](https://napi.rs/docs/introduction/getting-started). Non esiste benchmark effettuato in questa consegna, né revisione in altra chat. Usa il prompt indipendente fornito e registra ADR-002 con risultati reali. Passaggio a Rust puro solo con piano greenfield esplicito e prova di parità completa.

## ADR-002 · Esito del prototipo Rust per la ricerca letterale

13 dicembre 2026, fase 6. **Decisione locale di non integrare il prototipo.** Il codice Rust resta sotto [audit/literal-rust](../../audit/literal-rust/src/main.rs). Nessun cambiamento ai pacchetti distribuiti, ai limiti del prodotto, alle autorizzazioni o al percorso TypeScript. La valutazione indipendente rimane aperta.

Il [profilo sintetico](../../audit/vector-profile.json) ha evidenziato lo scoring vettoriale. Sul [codice effettivo](../../audit/repository-search.json) il 14% degli stack attivi a caldo comprendeva quella scansione, mentre il 68,2% comprendeva la ricerca di sottostringhe letterali. Confronti preliminari a 10k, 100k e 1M con TypeScript, worker e SQL ottimizzato, sia [vettoriali](../../audit/score-batch.json) sia [letterali](../../audit/literal-batch.json). È stato scelto per Rust un solo calcolo puro, la prima presenza UTF-8 per record entro il limite condiviso di 50 ID per query. Nessuna lettura SQLite dal processo ausiliario.

Il [confronto appaiato](../../audit/literal-rust.json) usa dati sintetici identici a quelli del secondo confronto. Due chiamate per processo, sei query per chiamata, sei coppie con ordine alternato. P50 e p95 in µs. Con sei coppie il p99 coincide col massimo e col p95. Startup include invio, decodifica, convalida e costruzione degli offset. Il tempo della prima ricerca Rust comprende anche startup. TypeScript dispone già del buffer condiviso preparato dall'host. Il confronto misura le due proposte d'integrazione a partire da quel buffer.

| Righe | Startup Rust | TS prima chiamata | Rust prima chiamata | TS a caldo | Rust a caldo |
|---|---|---|---|---|---|
| 10k | 20842 / 22129 | 935 / 1237 | 22118 / 23696 | 859 / 1048 | 1320 / 1463 |
| 100k | 27797 / 29364 | 9189 / 9918 | 39484 / 41201 | 9180 / 9616 | 11732 / 12091 |
| 1M | 91812 / 99753 | 87908 / 99442 | 217764 / 223703 | 97457 / 100867 | 122983 / 127855 |

216 confronti di liste di ID identici. Il p95 locale a caldo è peggiorato a ogni dimensione. Nessuna prova di un calo di RSS del 30% o di vantaggi end-to-end. Nessuna autorizzazione a integrare un binario nel prodotto. Non dedurre da questo risultato un verdetto generale su Rust o su Node-API. Il test copre soltanto il processo ausiliario e l'algoritmo provati su Windows x64, senza dati privati. Restano necessari revisione indipendente, copertura di ulteriori piattaforme, cancellazione e backpressure in produzione, verifica dei permessi sugli originali e misure end-to-end per riconsiderare una scelta nativa.

Il [driver](../../audit/literal-rust.ts) usa pipe anonime del figlio locale, nonce casuale di correlazione, un solo frame in volo e timeout di dieci secondi. Il prototipo non implementa un servizio per client esterni. Non trasmettere fonti private. Il formato di prova usa intestazione BC21, nonce di 16 byte, lunghezze u32 little-endian e record senza NUL interni terminati da NUL. Massimi di 128 MB per matrice, 1M record, 4096 byte per record, 16 batch per processo, 8 query per batch, 512 unità UTF-16 per query. Il canale dedicato e la chiusura del processo isolano i dati sintetici fra coppie. Il test di annullamento termina il processo con il frame incompleto. La prova non attesta la sicurezza di un servizio condiviso.

**Passo successivo.** Valutare una vista in memoria per la ricerca letterale TypeScript, privata per connessione, invalidata a revisione cambiata e con confronto completo contro SQLite anche per join, cancellazioni, revoche e limiti di memoria. Nessuna modifica di default sulla base del solo microbenchmark.
