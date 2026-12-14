# Pin 935d3ae3255da49070e7916de7e779a2847b4fe7

For a public checkout, start with [the module checks](../../MODULES.md). The historical inventory and pin comparisons below use the original development repository, its Git revisions and local journals. They cannot be replayed from this export alone.

## Evidence by file

From the local fork, query the existing ledger, review annotations and binary manifest together. The selectors match exact keys in the ledger. A directory group emits one JSON object per line. Use `_root` for top-level files.

```powershell
node --import ./audit/preload-local.mjs audit/file-evidence.ts --summary
node --import ./audit/preload-local.mjs audit/file-evidence.ts --file src/preflight.ts
node --import ./audit/preload-local.mjs audit/file-evidence.ts --group kernel
```

`reviewed` and `missing` use inclusive line numbers starting at one. Only the recorded ranges at the original OID contribute to the inspected line count. Read the human annotation in `review` in the context of those ranges. A binary has separate provenance and null missing ranges. The path-based `checklist` suggests what to inspect next. The import `signals` flag potential access to resources. Both are heuristics. Neither verifies code behavior. Imports include lexical and type-only references and are deduplicated. A direct test link indicates a lexical import, with no assertion about execution or indirect coverage.

The summary fingerprints the compact JSON rows ordered by path with LF endings and SHA-256. Changing a review, checklist or reference can change this digest even with identical source bytes. Compare `oid` and `sha256` for source identity. Run `node --import ./audit/preload-local.mjs --test audit/*.test.ts` separately to verify original Git objects, tests, recorded intervals, provenance and progress figures. The view does not change any files.

## Original source lines affected by the fork

Run `node --test audit/changed-source.test.ts audit/inventory.test.ts` from the fork root. The first test file compares `src/` at pin `935d3ae32` and checkpoint `b5dd9ffd3` using Git's Myers diff, the indent heuristic and zero context. For a replacement or deletion, count each original line. For a pure insertion, inspect the existing line on either side if present. Deduplicate within each file. The second test file verifies the intervals against the pin ledger and recorded reviews.

The 1,051 original lines across 51 modified files include comments, whitespace and imports. This check covers the original sites, leaving the semantics of new code, 52 added files, other directories and later changes for separate review. Keep both revisions locally. To evaluate another checkpoint, preserve this historical test and compute its new denominator independently.

The same check compares the pin with `d948b0ad3` independently. It covers 1,075 original lines across 52 modified files. The 52 new files are outside both original-line counts. The Codex replay fix adds a raw marker pass review and checks the location where the Responses handler removes positional identity fields before the walk.

The `54980417b` checkpoint covers 1,077 original lines across 52 modified files. The extra original lines are adjacent to the preflight span loop. [ADR 092](../docs/bc2/07-budget-overflow.md#adr-092--segmenti-residui-nella-compressione-locale) records the long-history case and the budget limits.

At `eb42cc5ac` the comparison covers 1,096 original lines across 53 modified host files. The vendored Pi entry point is counted separately, with 14 affected original lines. The test verifies its version in both lockfiles and checks that the kernel tree is unchanged. See [ADR 093](../docs/bc2/13-api-integrazioni.md#adr-093--istruzioni-di-delega-limitate-alla-sessione-pi).

At `0c2c005e5` the comparison covers 1,108 original lines across 54 modified host files. The added coverage includes the logger, the startup message and the use of session labels. [ADR 096](../docs/bc2/14-sicurezza.md#adr-096--avvio-del-logger-e-tag-di-sessione) describes the scope and limitations.

## Offline transport retries

The main transport test for #1688 expects an unresolvable reserved name. With the local socket guard alone, it receives the guard's network-disabled error before DNS. The additional fixture below simulates a fetch failure with an ENOTFOUND cause only for the exact GET in that test. All other requests still go through the original fetch and the loopback guard. The original test checks the retry count and error chain. Three simulated calls must be visible in the log. This exercises the retry policy without testing the operating system resolver.

```powershell
node --import ./audit/preload-local.mjs --import ./tests/preload-storage-baseline.mjs --import ./tests/preload-test-env.mjs --import ./audit/preload-failed-dns.mjs --import tsx --test tests/main-path-transport-retry.test.ts
```

## Module execution

From the public repository root, run `npm run setup:engine` followed by `npm run test:modules`. The [runner](../../audit/test-modules.mjs) uses the suite names from the [historical report](module-execution.json). It runs them in isolated processes and checks fresh V8 function entry counts. The old counts are never used as results. The temporary profiles may contain source text and paths. Keep them private.

## Inventory

Run `node audit/inventory.ts` then `node --test audit/inventory.test.ts audit/pin-links.test.ts` on Node 26 with dependencies installed and the upstream pin in local Git history. Git ls-tree and cat-file --batch read committed blobs without Windows newline conversion. Hashes cover raw bytes, including generated artifacts. Lines count LF and a final unterminated line. Null means binary or invalid UTF-8. A separate check verifies directory membership, mode, object ID, size, SHA-256 and line counts against Git for all 2,940 paths.

Imports are lexical candidates from TypeScript. The directTests list records each importing test file once, including type-only references. It resolves relative paths with .js mapped to .ts and the five entry points built by the two local packages. The test independently derives these entries from package manifests at the pin. There are 7,748 distinct links to 446 files. Computed imports, transitive calls and runtime branch coverage require separate checks. Empty reviewed arrays indicate no semantic sign-off. The partial observations below supplement those arrays. Unlisted regions remain open for review. SBOM is the root lock graph from npm sbom --offline --package-lock-only --sbom-format=cyclonedx. License and advisory clearance for dependencies is pending.

| File and lines inspected | Responsibility and dependency | Invariant, risk and check |
|---|---|---|
| AGENTS.md 146–155, 190–245, 311–343 | Host and kernel boundaries | Freeze guards and wire goldens. Local focused runs cannot replace CI |
| proof/README.md 1–10 | Z3 byte model | Grounding needed in cache-theorem, model alone insufficient |
| verif/README.md 1–10 | TS to SMT | Replay solver findings against code |
| src/server/lane-decisions.ts 1–10 | HostProfile gates | Avoid drift across four adapters, lane-decisions-matrix |
| src/server/fastpath.ts 1–9 | Watermark on full resend | Prefix reuse protects RSS, validate via fastpath suite |
| src/session-id.ts 1–9 | Profile and client identity sources | No reminting by BC2, identity regressions pending |
| src/storage/driver.ts 1–10 | SQLite runtime selection | Driver capability cannot be assumed, probe FTS before use |
| src/plugin-render.ts 1–9 | Server transcript prefix | Cold/desynced source falls back to local history, plugin regression pending |
| src/preflight.ts 154–174, 2089–2100 | Digest regime uses foldable local mass | Disabled by default, 512 CPU rounds incompatible with BC2 limit. Test preflight-emergency-fold |
| src/server/relay.ts 189–212, 508–518, 1067–1103 | Failure baseline and retry transformations | Existing count refusal remains, token estimate only warns. Retry can transform bytes again. Test issue7537-preflight-passthrough |
| tests/issue7537-preflight-passthrough.test.ts 1–38 | Local fake provider | Preserve legacy forward and authoritative size verdict |
| tests/e2e/e2e-codex-fake.test.ts 1–57, 721–758 | Codex fixture isolation, SQLite thread count | Check parent AGENTS and state_5.sqlite assumptions against CLI version |
`node --test audit/*.test.ts` also traverses static imports, re-exports and literal dynamic imports from tsup entries using the TypeScript parser and POSIX Git paths. This excludes explicit type-only edges. It checks paths, not dynamic runtime execution or tree-shaking. The upstream graph guard remains unchanged.

## Pin-bound observations

The first structured review set lives in `audit/reviews.json`. Intervals are one-based and inclusive. Each row binds the observed responsibility, invariant, risk and related test to the exact Git object ID. Regeneration refuses a mismatched object. A test reference identifies relevant evidence and does not imply full line or branch coverage. The older table is supplementary and overlaps these intervals. No semantic review is implied for other ranges. Run the inventory and the audit tests after every change to this set.

## Loopback testing and dependency evidence

For BC2 HTTP suites use `node --import ./audit/preload-local.mjs --import ./tests/preload-test-env.mjs --import tsx --test ...`. This restricts Node Socket.connect calls to numeric IPv4 and IPv6 loopback destinations. It intentionally excludes custom resolvers and pipes. The preload operates in the current Node process. It cannot isolate native code, DNS, UDP or external processes. The MySQL seam test also triggers an upstream status refresh. Verify that the log shows the bundled fallback when running this selection.

Run `node audit/npm-licenses.ts` after the root dependency install, then `node --test audit/*.test.ts`. The report groups package paths by declared license in all four npm lockfiles at the pin. A root without a license field remains unclassified. The root lock's two packages lacking declarations have separately reviewed MIT texts in third-party/. Regeneration verifies their installed versions and exact file hashes. The lockfile inventory includes dev, optional and platform-specific packages. Repeated paths across locks are separate observations. Three nested Pi dependencies lack integrity metadata in both the root and pi-subagents locks. Package distribution, transitive notice obligations, advisories and model licenses still need review.

## ByteLevel counter evidence

Run `python audit/bpe-oracle.py` with tokenizers 0.23.3 to regenerate the synthetic tokenizer and counts in tests/fixtures/bc2-bpe. This optional reference uses the Python binding to Rust and requires no downloads at runtime. The TypeScript tests read the pinned files directly. Run `node --import ./audit/preload-local.mjs --import tsx audit/bpe-benchmark.ts` in a fresh process for synchronous costs. The first reading per workload precedes five timed repeats in the same process. RSS is the process high-water mark to date. CPU time is subject to OS timer resolution. The microbenchmark covers bytes, not retrieval records or end-to-end workloads.

## Binary provenance

### Fase 0 · cataloghi incorporati

[Verifica offline](snapshot-provenance.test.ts) con `node --test audit/snapshot-provenance.test.ts`. Ultima modifica del percorso prima del pin, corrispondenza OID tra quella revisione e il pin, byte e SHA-256 nel registro, poi controlli strutturali del JSON. Non eseguire un aggiornamento dal servizio corrente per ricostruire il dato storico. I dati remoti originari non sono stati verificati.

- src/registry-snapshot.json, 44f1bf55e, 26 settembre 2026, 428 modelli e 7126 prezzi per coppia provider e modello. Sette contesti a zero, 13 limiti di output a zero e nove assenti. 53 prezzi di output a zero. Il catalogo è serializzabile byte per byte con JSON compatto e LF. Il controllo meccanico non conta come lettura manuale del blob.
- src/codex-models-snapshot.json, c6d1f2c88, 28 agosto 2026, dieci modelli. Per sei la finestra massima supera quella ordinaria. Il campo source menziona 868c9ed. Lo script al pin produce una diversa formattazione e non specifica quel commit. Nessuno dei due cataloghi garantisce la finestra disponibile per una richiesta reale.

Il test [snapshot-refresh](snapshot-refresh.test.ts) copia i due generatori in directory temporanee e simula il proxy e il fetch. Verifica proiezione, mancata sostituzione per errore di rete o struttura non valida e assenza di marcatori privati in file e log. Il percorso diretto di ripiego rimane quello upstream.

### File binari al pin

With the pin and full history available locally, set GIT_NO_LAZY_FETCH=1 and run `node audit/inventory.ts`, `node audit/binary-manifest.ts` and `node --test audit/*.test.ts`. The manifest checks each blob's length and SHA-256, records the latest path change reachable at the pin, and ties each commit and path back to the exact Git object in the test. The PNG checks cover chunk boundaries, CRC, dimensions and termination. A same-name SVG or a generator reference is evidence of a related source only. No generator was executed or pixel equality established. Two database files were treated as bytes for hashing and header checks only. The zstd twin is independently compared with its plaintext equivalent by tests/storage-corpus.test.ts.

## Replay and end-to-end timing

Run `node --import ./audit/preload-local.mjs --import tsx audit/egress-replay-cost.ts` from the repository root. All three arms in egress-replay-cost.json used the same harness. The before arm used src/storage/egress-state.ts from 63d4574b8. The experimentalAllWindows arm built an index even when replay began with a resident window. The after arm limits indexing to replays from an empty view. Each length has one first observation and seven repeats, in increasing order in the same process, so JIT effects can dominate individual lengths. The report test independently assembles and hashes the expected output rows. No SQL or I/O is inside the measured section.

The separate plugin benchmark uses `ACP_TEST_EG_BENCH=1` and `EGBENCH_DEBUG=1` with `node --import ./audit/preload-local.mjs --import ./tests/preload-test-env.mjs --import tsx --test tests/egress-bench.test.ts`. The isolated runs added no concurrent builds or test suites. The isolated-positions trial included the experimental resident-window index that was subsequently removed. The isolated-presence run used the cold-only index and the reviewed SQL presence query. Each trial in egress-performance.json contains every steady turn of all three runs. An isolated run can still encounter OS scheduling and device noise. The historical threshold uses an earlier transport, and these timings do not establish matched model performance.

For the SQLite breakdown run `node --import ./audit/preload-local.mjs --import tsx audit/egress-read-cost.ts`. The process holds 2,000 live rows in memory while growing a synthetic append-only log. For egress-read-cost.json the query used COUNT at the original 63d4574b8 serving shape. For egress-read-presence.json it used the same two predicates backed by EXISTS after ff487a55b. In both files the counts column measures the presence probe. It measures the original serving call and separately times each statement execution, including the driver conversion and a small instrumentation overhead. At each log size five initial reads precede 30 samples. Each result gets a complete id and payload check outside the timed interval. The total includes transaction setup and JS assembly. Medians use the upper middle observation, and component medians need not sum to the total median. This sequential probe excludes disk contention, HTTP and model work.

### Profile of the plugin workload

The diagnostic on e21171b5b used the same two environment variables and benchmark as above with Node options `--cpu-prof --cpu-prof-dir=../cpu-egress-e21171b5 --cpu-prof-interval=2000`. Run `node audit/egress-cpu.ts <path-to-main-thread.cpuprofile>` from the repository root. Select the profile of the process executing the test, thread 0. Keep raw profiles local as they contain machine paths. The sanitized report binds the source by SHA-256. Values are samples on the main thread including kernel, SQLite driver, startup and all three runs. Idle samples are excluded from busy. Self counts the sampled leaf. Stack counts each named function at most once per sample even on recursive paths, so rows overlap. Anonymous functions are grouped by file. No worker, network, SQL or end-to-end speedup is inferred. The profiler affects elapsed time and its run is reported separately.

### M12 · Rilettura delle prove dopo il conteggio

Con una build locale e la directory tmp disponibile, eseguire dalla radice del fork. Il comando usa lo stesso harness in una cartella separata per preservare le misure di consolidation.json. Rigenerando pack-recheck.json si sostituiscono le nuove misure. Confrontare i campi deterministici di tutte le prove, inclusi hash del JSON completo e numero dei riferimenti effettivamente recuperati. Tempi di esecuzioni separate, nessuna inferenza causale sulla differenza di latenza.

~~~powershell
node --import ./audit/preload-local.mjs --input-type=module -e "import fs from 'node:fs'; const dest=fs.mkdtempSync('tmp/pack-'); fs.mkdirSync(dest+'/audit'); process.chdir(dest); await import('./audit/consolidation.mjs'); fs.copyFileSync('audit/consolidation.json','../../audit/pack-recheck.json')"
node --test audit/consolidation.test.ts
~~~

### M01 · Budget delle evidenze su quattro protocolli

Dopo la build eseguire `node --import ./audit/preload-local.mjs audit/evidence-budget.mjs`, poi `node --test audit/evidence-budget.test.ts`. Il primo comando sostituisce evidence-budget.json con le nuove misure. L'host sintetico serializza un messaggio di dati aggiuntivo nel solo processo di prova. Usa un'unità per byte e riserva il costo del contenitore vuoto più 64 per l'escape. Nessun traffico HTTP o modello. Ogni scenario usa un riscaldamento e dieci misure. elapsedUs include pack, serializzazione e prepare quando applicabile. counts conta le misure del deployment, recoveryEntries gli ingressi nella callback di recupero che restituisce null. accepted significa ammissione da parte di prepare sul corpo finale.

I due bracci hanno lo stesso corpo iniziale, ordine fisso prima il limite statico e poi quello adattivo. Non usare queste latenze come confronto causale. Il caso escaping supera il margine per via delle virgolette nel testo. Conservare il rifiuto della misura finale come controllo negativo.

### M01 · Costo delle stringhe JSON incorporate

`node --import ./audit/preload-local.mjs audit/evidence-escaping.mjs`, poi `node --test audit/evidence-escaping.test.ts`. Dopo una build locale, il primo comando usa le 16 righe adattive di evidence-budget.json e rigenera soltanto evidence-escaping.json. Il test confronta le impronte del corpo di base e del corpo finale del braccio raw con la prima prova. Per ciascuna coppia della stessa sessione si alterna l'ordine dei bracci dopo un riscaldamento. Dieci tempi in microsecondi per braccio. I riferimenti sono verificati durante pack e la prova confronta anche l'estratto con l'originale.

Il solo fattore modificato è la misura del tokenizer locale sintetico. Poiché il contenitore vuoto ha già le due virgolette, per embedded si addebita `Buffer.byteLength(JSON.stringify(text)) - 2` invece dei soli byte di text. Questa misura riguarda l'inserimento esatto in una stringa JSON. Vale per il contatore a byte di prova. Per un provider reale rimisurare l'intero payload con il tokenizer e il formato appropriati. I due bracci conservano anche i 64 token prudenziali, a scapito della lunghezza dell'estratto. Nessuna valutazione di qualità semantica o servizio live.

### M10 · Citazioni tramite bookmark

Dopo la build eseguire `node --import ./audit/preload-local.mjs audit/pack-bookmarks.mjs`, poi `node --test audit/pack-bookmarks.test.ts`. Si rigenera pack-bookmarks.json. Il test confronta il digest del formato ordinario di ogni riga con pack-context.json, senza rigenerare la prova storica. Stesse 32 domande di sviluppo e stesso contatore ByteLevel locale, quattro tetti. Per sei ripetizioni si alterna l'ordine di pack e packBookmarks nello stesso indice sintetico. Tempi in microsecondi fino al ritorno del metodo. Fuori dal timer verificare l'intero costo, il digest e la corrispondenza dei byte originali. In modalità bookmark caricare anche la citazione. Il campione contiene solo intervalli che entrano in una pagina. Per le domande senza escape aggiuntivi metadataBytes è la dimensione complessiva meno i byte UTF-8 del testo.

### M10 · Contesa fra archivio e preflight

`node --import ./audit/preload-local.mjs --import ./tests/preload-test-env.mjs --import tsx audit/preflight-priority.ts`, poi `node --test audit/preflight-priority.test.ts`. Il primo comando rigenera preflight-priority.json. Usa un processo, sei indici WAL sintetici in directory temporanee create dalla prova, lo stesso pool di due posti e un trasporto simulato per le quattro richieste di preflight. Nessun invio in rete. Il lavoro dell'archivio include la pubblicazione transazionale. I dieci lavori indipendenti attendono insieme la liberazione dei due posti. Il timer parte a quel punto. startUs indica quando inizia il selettore locale o il trasporto simulato, endUs il completamento osservato dal chiamante. Il tempo totale finisce al completamento dell'ultimo lavoro. I caricamenti di controllo dei dodici originali restano fuori dalla misura.

Dodici coppie con ordine iniziale alternato e attesa simulata nominale di 15 ms per job. Verificare sempre il tasso di servizio di entrambi i gruppi. Le mediane e i p95 usano il rango superiore. Le differenze medie usano come unità la coppia di esecuzioni complete. IC percentile 95% da 10000 ricampionamenti delle coppie, seme 37. I valori dipendono da timer di sistema, disco e carico della macchina. Nessuna simulazione dei costi della rete reale.

### M10 · Riuso dopo la riapertura

Con la build locale eseguire `node --import ./audit/preload-local.mjs audit/summary-reuse.mjs` solo per una nuova misura, preservando il precedente [JSON](summary-reuse.json). Per convalidare l'archivio usare `node --test audit/summary-reuse.test.ts`. Il test controlla anche il digest del generatore (LF) e calcola l'intervallo percentile bootstrap al 95% della differenza media appaiata fra i tempi totali delle sessioni (10.000 campioni, seme 42).

Dodici coppie alternate nello stesso processo. Tre richieste per sessione alle revisioni 4, 5 e 6 con i primi quattro eventi invariati e due aggiunte estranee. Fresh ricostruisce un indice privato distinto per ogni richiesta. Reuse riapre il precedente e importa solo le aggiunte. Cronometro e CPU di processo coprono due compattazioni T1, una T2 e il rendering. Esclusi apertura, ingestione e controllo successivo del contenuto integrale dei quattro bookmark. RSS campionata a fine regione, CPU con risoluzione limitata su Windows. Selettore locale deterministico con ritardo nominale di 8 ms per invocazione. Baseline interna senza riuso, nessun accesso a servizi esterni.

### M05 · Validità e conoscenza

`node --test audit/claim-history.test.ts` convalida i [dati](claim-history.json) e il digest LF del [generatore](claim-history.mjs). Solo per una nuova misura, preservare i dati precedenti e usare `node --import ./audit/preload-local.mjs audit/claim-history.mjs` dopo la build. Tre indici in memoria separati, stessa identità di sessione in progetti diversi, sette eventi per progetto con lunghezze diverse, due transizioni, sovrapposizioni, data ignota, ritiro e negazione. Le colonne sono otto punti di validità e le righe otto tagli della conoscenza, inclusi lo stato iniziale e quello finale. Le date sono ms sintetici. Il riferimento manuale elenca gli ordinali attesi e le coppie incompatibili. La prima versione ometteva la negazione ancora aperta in sei celle. Dopo riesame dei dati d'ingresso, rettificate le etichette delle due ultime righe interessate, conservando generatore e misure. Campione di sviluppo.

A ogni cella corrispondono due chiamate con ordine alternato. History seleziona la data di conoscenza richiesta. Latest usa sempre l'ultimo stato noto con identico asOf. Exact misura l'insieme ordinato di fatti datati, includendo i casi senza risposta. Il test controlla anche conflitti, stati, date mancanti e ritiri alla data effettiva di ciascuna chiamata. Gli originali dei bookmark sono verificati nel generatore dopo il cronometro. Tempi di ingestione e query in µs, CPU di processo in µs, RSS osservata e dimensione JSON in byte. Contatore sintetico di un token per byte. Stesso processo Windows e indici già aperti. Il numero di fonti cambia fra i bracci. Le celle di una stessa storia sono dipendenti, i tempi sono descrittivi.

### M04 · Output TAP e ripristino

Per la verifica storica usare `node --test audit/procedure-proof.test.ts`. Il [report](procedure-proof.json) registra la procedura, la prova v2, il TAP originale, la vista e i digest. Il test consulta soltanto Git locale e verifica la discendenza e i digest al commit della prova. Non richiede una nuova esecuzione della procedura né un'attestazione ancora valida.

Per una nuova misura usare un checkout isolato con la build corrente e un percorso di report libero. `node --import ./audit/preload-local.mjs audit/procedure-proof.mjs` rifiuta la sovrascrittura. Il [generatore](procedure-proof.mjs) usa un comando Node fisso per verificare la griglia M05, prima dell'apertura di qualsiasi indice. Non interpreta i comandi memorizzati. Richiede esito zero, un test riuscito e zero skip. L'ambiente pubblicato contiene solo versione Node, sistema, architettura e digest dei file pertinenti normalizzati LF. L'output effettivo è conservato byte per byte.

La prima lettura avviene sull'indice WAL privato popolato, la seconda su un ripristino verificato in un'altra directory. Cronometro in µs per recallProcedure, con dati locali e contatore a byte, senza ingest, backup, ripristino o successiva verifica integrale dei tre bookmark. Revoca finale simulata con controllo di zero letture aggiuntive. Una coppia descrittiva, senza stima di accelerazione.

## M18 · Costo della selezione

Con la build di 095669b4d (ID c213cca0-dirty) eseguire node --import ./audit/preload-local.mjs audit/model-routing.mjs solo per rigenerare i [dati](model-routing.json). Per controllarli usare node --test audit/model-routing.test.ts. Registro sintetico congelato nello script, contatore byte e input da 32 a 1552 caratteri in passi di 16. Un terzo dei casi richiede reasoning, i rimanenti summary. Il profilo grande può gestire entrambe le classi, il piccolo soltanto summary e solo entro la sua finestra. Tariffe input/output di 4/8 e 1/2 USD per milione, riserva 64 e margine 32. Nessun invio o costo reale.

Stesso orchestratore e registro, nessuna memoria delle proposte. Quattro coppie di riscaldamento conservate separatamente, poi 24 coppie alternate di blocchi di 96 decisioni. fixed propone solo large, choice consente large e small. La verifica del digest e del modello avviene fuori dal cronometro. Il controllo storico ricostruisce ogni costo e scelta, verifica il digest dello script e riporta i percentili sulle medie di blocco in µs per decisione. Bootstrap delle differenze medie appaiate con seme 42 e 10000 ricampionamenti. L'intervallo descrive la ripetibilità nello stesso processo. CPU e RSS sono letture di processo e includono l'effetto della raccolta dei rifiuti.

Prima coppia di riscaldamento 27,475 e 41,773 µs. A caldo p50/p95/p99 8,251/19,743/20,579 µs per fixed, 13,370/24,695/55,418 µs per choice. Delta medio +7,640 µs, IC 95% da +4,562 a +11,672. CPU cumulativa 16000 e 141000 µs, RSS massimo osservato 101109760 e 101249024 byte. 840/2304 scelte small. Tetti sintetici sommati 8948736 e 7358328 microdollari. Questi numeri non misurano il risparmio per task risolto o la qualità. Il caso fisso passa per lo stesso selettore, quindi il delta misura l'aggiunta del secondo candidato.

## M06 · Profilo della ricerca adattiva

Sorgente runtime a 6ecb392fb. [Dati e profili ridotti](vector-profile.json), [prova](vector-profile.test.ts). Usare una directory nuova sotto tmp e sostituirla nei due comandi di STATUS. Il primo esegue vector-profile.ts con --cpu-prof e intervallo richiesto 500 µs, il secondo interseca i campioni V8 con gli intervalli della ricerca su process.hrtime, usando la stessa origine temporale verificata localmente. Il profilo completo può contenere percorsi locali e resta ignorato. Le serie tracciate includono anche il digest del profilo grezzo. Nessun aggiornamento automatico delle misure storiche.

Un indice SQLite in memoria, una sessione, 10.000 eventi sintetici, contatore di letture e vettori deterministici di 384 componenti ottenuti ripetendo il digest. Dimensione effettiva dei dati inferiore a quella di embedding reali. Nessun modello o I/O remoto. Per ogni nuova revisione da 9996 a 10000, eseguire una ricerca con matrice invalidata e 64 a caldo. Query fissa entry 5000, limite un evento. Prima ricerca a freddo solo per la matrice, processo già avviato. Il tempo fino a setImmediate include la richiesta, la lettura dei contatori e la schedulazione. Le durate GC si riferiscono alle raccolte iniziate nell'intervallo. I dati CPU di processo possono superare il wall. Gli stack condividono campioni e non vanno sommati.

| Stato | n | p50/p95/p99 wall in µs | p50/p95/p99 fino a setImmediate in µs | campioni attivi | RSS massimo in byte |
|---|---|---|---|---|---|
| Freddo | 5 | 145550 / 154203 / 154203 | 145646 / 155043 / 155043 | 731 | 291241984 |
| Caldo | 320 | 9658 / 10606 / 11527 | 9713 / 10679 / 11757 | 2984 | 291254272 |

A freddo matrixFor compare in 574/731 stack, di cui 398 con decode. A caldo scan in 1352/2984, literalCandidates in 1369/2984. Picchi heap osservati 46760904 e 49014872 byte. CPU di processo cumulativa 1001000 e 3109000 µs, GC 66720 e 0 µs. Per ciascuna delle 325 ricerche, un embedding sintetico e una lettura originale. Ricevute identiche per ogni revisione. Il profilo motiva un confronto su scoring esatto. Non stabilisce ancora che una variante nativa migliori il prodotto.

## M06 · Punteggi vettoriali su tre scale

[Generatore](score-batch.ts), [prove](score-batch.test.ts), [dati](score-batch.json). Esperimento isolato, nessun accesso all'indice di produzione. Node esegue il TypeScript direttamente. Un solo flusso di lavoro alla volta. Matrice condivisa in sola lettura tra processo e worker, 64 componenti ±1/8 esatte in Float32, vettori unitari, xorshift32 con seme 0xbc2026. Sei query diverse per dimensione. Si ruotano le sei permutazioni di esecuzione dei tre bracci. Ordine decrescente del prodotto scalare, indice crescente a parità, soglia 0,01 e massimo 50 risultati. SQLite in memoria usa colonne REAL, somme con segno e un solo fattore 1/8, query preparata, limite 50, senza callback JS per riga. I tempi di costruzione della matrice e caricamento SQL sono separati nei dati. Zero servizi, letture host, modelli e costi di rete.

Ogni coppia ha una prima esecuzione e un riuso immediato. Freddo qui significa prima chiamata con quella query, nuovo worker o nuova preparazione SQL. Dati già residenti e processo Node condiviso. I valori riportati sono p50 e p95 in µs. Con sei campioni p99 coincide con p95 e col massimo. Il ritardo fino a setImmediate indica quanto presto il thread principale può riprendere altro lavoro. CPU e RSS di processo includono gli altri dati residenti. Heap e GC sono del thread principale. Il costo del messaggio del worker è incluso.

| Righe | Modalità | Prima esecuzione | Riuso | Ritardo al riuso |
|---|---|---|---|---|
| 10k | TS | 659 / 2584 | 796 / 1276 | 821 / 1374 |
| 10k | worker | 43388 / 47473 | 1378 / 2006 | 57 / 86 |
| 10k | SQL | 15186 / 15533 | 14523 / 14746 | 14573 / 14789 |
| 100k | TS | 5553 / 5954 | 5566 / 5671 | 5599 / 5715 |
| 100k | worker | 50463 / 51415 | 7710 / 11694 | 57 / 66 |
| 100k | SQL | 143904 / 146888 | 143252 / 147408 | 143301 / 147455 |
| 1M | TS | 55018 / 56037 | 54958 / 55754 | 54992 / 55811 |
| 1M | worker | 115683 / 120397 | 73560 / 76570 | 57 / 76 |
| 1M | SQL | 1435846 / 1474581 | 1435536 / 1477866 | 1435627 / 1478143 |

Stessi 50 identificativi e punteggi per ogni braccio su 18 query in entrambi i passaggi. Il worker riduce il blocco del thread principale, ma aumenta il wall. SQL è più lento in questo schema. La prova non estende le quote del prodotto e non rappresenta una misura di qualità con embedding reali.

## M06 · Ricerca sul repository

[Misure](repository-search.json), [generatore](repository-search.ts) e [controllo storico](repository-search.test.ts). Revisione 550c407d8. Git legge in locale solo i 399 blob .ts in src di quella revisione. Il filtro preventivo esclude 12 file. I rimanenti 387 vengono suddivisi per righe, obiettivo massimo 1536 unità UTF-16. Si ammettono soltanto blocchi non vuoti, entro 4096 byte e conformi al filtro. 7499 eventi. La prima configurazione con 1024 unità superava il limite di 10.000 e si è fermata prima della misura. Non sono stati ridotti il set delle domande o i limiti dell'indice.

Sei ricostruzioni indipendenti in memoria. In ciascuna una query a matrice fredda e dodici a caldo con ordine ruotato. Ogni dichiarazione ha una query esatta e una descrittiva. L'oracolo cerca il digest del frammento che contiene la dichiarazione esportata. Indice adattivo reale, codifica lessicale locale binaria a 512 dimensioni con hash delle parole, senza modello appreso. Nessun servizio o dato utente. I digest delle ricevute sono identici tra ripetizioni. I dati non contengono il testo del repository.

| Dichiarazione | Rango per nome | Rango per descrizione nei primi 20 |
|---|---|---|
| createByteBpeCounter | 2 | assente |
| SummaryPool | 2 | assente |
| retainClaimArchive | 2 | assente |
| vectorRanks | 2 | assente |
| remotePolicy | 4 | 5 |
| checkOutboundBody | 1 | assente |

Sei nomi su sei e una descrizione su sei. Sviluppo su codice noto, copertura limitata, nessuna conclusione su encoder di produzione. A freddo p50/p95/p99 147700/165033/165033 µs su sei query, a caldo 33082/38225/39351 su 72. p95 fino a setImmediate 166197 e 38573 µs. A freddo matrixFor compare in 615/901 campioni attivi. A caldo literalCandidates in 1577/2312, scan vettoriale in 323/2312. CPU cumulativa 986000/2531000 µs, GC 51875/19847, lettura host 340/4256, codifica 176/728. Serializzazione e digest fuori dal cronometro 150/958 µs. Picchi RSS 398290944/398303232 e heap 108309688/109077968 byte. Git 169806 µs fuori dalla ricerca. Il profilo grezzo è ignorato e il suo digest è nella misura. La scansione vettoriale pesa meno del 20% a caldo su questo carico. Per ADR 001 conviene prima confrontare implementazioni della ricerca letterale.

## M02 · Ricerca letterale a tre scale

[Generatore](literal-batch.ts), [fixture](literal-fixture.ts), [dati](literal-batch.json) e [test](literal-batch.test.ts). Confronto isolato per ADR 001. Sei ripetizioni nelle sei permutazioni di esecuzione dei tre bracci. Ogni misura comprende sei ricerche, due alla fine del corpus, una con molte ripetizioni e tre negative tra cui un falso positivo potenziale tra record adiacenti. Nessuna elaborazione linguistica. Dati sintetici UTF-8 da 127 byte più delimitatore nullo, fuori dall'indice reale. Un risultato per ID in ordine numerico crescente, massimo 50. Buffer.indexOf, worker con buffer condiviso immutabile, SQLite in memoria con BLOB, instr, ordine per rowid e LIMIT. Preparazione dati separata, un solo lavoro alla volta. Prima chiamata include creazione worker o preparazione SQL. Riuso immediato. Processo già avviato. Mediana e p95 in µs, p99 pari al massimo come p95 con sei ripetizioni.

| Righe | Modalità | Prima esecuzione | Riuso | Fino a setImmediate al riuso |
|---|---|---|---|---|
| 10k | TS | 845 / 1103 | 852 / 1000 | 867 / 1022 |
| 10k | worker | 43368 / 46178 | 1241 / 1707 | 72 / 99 |
| 10k | SQL | 8067 / 8449 | 7654 / 7812 | 7668 / 7841 |
| 100k | TS | 9210 / 9813 | 9019 / 9574 | 9052 / 9613 |
| 100k | worker | 51649 / 53880 | 9909 / 10994 | 52 / 61 |
| 100k | SQL | 87383 / 88186 | 85880 / 87488 | 85918 / 87537 |
| 1M | TS | 86005 / 86449 | 85567 / 86626 | 85606 / 86682 |
| 1M | worker | 126925 / 127403 | 86312 / 86593 | 57 / 81 |
| 1M | SQL | 859663 / 867305 | 862225 / 867271 | 862283 / 867326 |

Parità sulle 648 risposte. Il confronto isola solo i match interni ai record. Le autorizzazioni, i join tra blocchi, la validazione della fonte e le quote dell'indice restano requisiti distinti.

## M02 · Prototipo Rust isolato

[ADR-002](../docs/bc2/03-decisione-linguaggio.md#adr-002--esito-del-prototipo-rust-per-la-ricerca-letterale) e [dati](literal-rust.json). Solo Windows x64 GNU verificato. Il processo di audit è privo di dipendenze esterne e vieta unsafe. Nessun binario incluso nel repository. Il controllo storico node --test audit/literal-rust.test.ts verifica gli hash e i risultati senza ricompilare. Per rigenerare il confronto dalla radice Git usare una build locale propria del sorgente revisionato e la directory ignorata sotto. Non usare dati reali.

~~~powershell
$env:CARGO_TARGET_DIR = Join-Path $PWD 'tmp/literal-03b9e85d1'
$env:CARGO_NET_OFFLINE = 'true'
cargo test --manifest-path audit/literal-rust/Cargo.toml --offline --locked
cargo clippy --manifest-path audit/literal-rust/Cargo.toml --offline --locked --all-targets -- -D warnings
cargo build --manifest-path audit/literal-rust/Cargo.toml --release --locked --offline
node --import ./audit/preload-local.mjs audit/literal-rust.ts
node --test audit/literal-rust.test.ts
~~~

Conservare il digest della build locale e i tempi di ogni esecuzione. Il driver rigenera il file tracciato e verifica l'uscita del processo. Per il rollback basta non eseguire il driver. Il prodotto continua a funzionare anche su sistemi senza toolchain Rust.

## M02 · Costo della cache sul repository

[Misure](repository-cache.json) e [controllo](repository-cache.test.ts) sulla build 4393e0cbe (ID d2c948b4-dirty). Aggiunta al generatore repository-search.ts la modalità paired. Il test storico usa il digest del generatore originale a a7c690f50. Questo confronto riutilizza il corpus a 550c407d8 e le dodici domande precedenti, questa volta senza campionamento CPU. Sei coppie in ordine alternato. Un solo fattore diverso, localLiteralCache con maxBytes 16777216 e ttlMs 60000. Per ogni braccio si ricrea l'indice, poi si misura una query a freddo e dodici a caldo. L'ingestione è separata dai tempi della ricerca. Le dodici sessioni nello stesso processo condividono il runtime e il comportamento del GC. Il confronto non dimostra un risparmio di memoria.

| Misura | SQLite | Cache letterale |
|---|---|---|
| P50 / p95 / p99 a freddo in µs | 123819 / 146784 / 146784 | 172138 / 196405 / 196405 |
| P50 / p95 / p99 a caldo in µs | 28788 / 31450 / 33406 | 12126 / 14546 / 16150 |
| RSS massimo osservato, byte | 485257216 | 457170944 |
| Heap massimo osservato, byte | 154936168 | 125348376 |
| CPU di processo cumulativa, µs | 2968000 | 2482000 |

Il totale delle tredici ricerche è sceso in tutte le sei coppie. Differenza media −149665 µs, IC percentile 95% da −167166 a −132136, enumerando tutti i 46656 ricampionamenti ordinati delle sei coppie. Riduzione del 31,24% sul rapporto delle somme. Ogni sessione con cache ha costruito una vista da 11294945 byte e l'ha riutilizzata dodici volte. Le 156 ricerche hanno conservato ricevute ordinate, rango, numero di risultati e letture del riferimento storico, inclusi i cinque insuccessi delle domande descrittive. Il primo accesso è più costoso. Nessuna estensione del risultato a carichi con modifiche frequenti, sessioni corte o chiamate modello.

### M01 M02 M08 M09 M15 M18 M19 · integrazione delle API locali

[Procedura e guida](../docs/bc2/13-api-integrazioni.md#prova-integrata-sulla-build) · [esempio](host-roundtrip.mjs) · [risultato](host-roundtrip.json). Build d2c948b4-dirty del runtime 4393e0cbe. Un solo processo, fonti sintetiche, nessun invio. Verifica lettura byte-esatta dei quattro intervalli, conteggi, routing verso strumento, budget residuo, cache, isolamento del metodo host dal client MCP e revoca. Il digest riguarda il generatore con LF. Il confronto non copre il trasporto HTTP o l'autenticazione in produzione.

### M14 · campione fissato prima del ranking

[Manifesto](symbol-tasks.json) e [controllo](symbol-tasks.test.ts). Al pin 550c407d8 selezionare tutti i 48 file TS sotto src/bc2 e src/request-body-budget.ts, stessi byte Git, senza overlay o esecuzione dei sorgenti. Interrompere se un file obbligatorio è vietato. Le sei domande di sviluppo riprendono quelle storiche. Le dodici nuove dichiarazioni sono in file distinti, con un nome e una domanda descrittiva inglese per ognuna. Altre otto richieste riguardano compiti assenti, inclusi casi con parole condivise. Campione manuale interno, noto a chi sviluppa e distinto per bersaglio, non cieco né rappresentativo del traffico.

Prima di misurare, fissare in Git la variante. Confrontare find esatto, ricerca per termini dei simboli e M02 adaptive sullo stesso sottoinsieme, con vettore lessicale storico a 512 dimensioni. Non confrontare direttamente con i 7499 eventi di repository-search. A ogni query conta solo la dichiarazione gold nel file indicato, per M02 il blocco con la dichiarazione. Riportare separatamente per gruppo e modalità Recall@20, MRR, nDCG a 20 per un unico gold, precisione sui risultati restituiti e astensione sui negativi. Conservare fallimenti e ranghi nulli, controllare hash e stabilità, alternare l'ordine in sei ripetizioni, separare prima chiamata e successive, senza sintonizzare dopo l'apertura del gruppo di valutazione. Una regressione o un falso positivo non autorizzano l'attivazione predefinita.

### M14 · confronto sullo stesso sottoinsieme

[Generatore](symbol-quality.mjs) · [dati grezzi](symbol-quality.json) · [misure e controlli](symbol-quality.test.ts). Dopo npm run build sul runtime e451fa87f eseguire `node --import ./audit/preload-local.mjs --import tsx audit/symbol-quality.mjs tmp/nuovo-confronto.json` con un nome libero. Per leggere le misure archiviate usare `node --test audit/symbol-quality.test.ts`. Il programma materializza esclusivamente i 49 blob consentiti a 550c407d8 in tmp/symbol-550c407d8, verifica la corrispondenza byte per byte e non esegue il codice del corpus. La prova storica usa Node 26.13.1, TypeScript 5.9.3 e build fb683902-dirty. Si contano 547 simboli e 267 blocchi. Le posizioni delle dichiarazioni sono determinate dai byte del pin. I 18 blocchi gold hanno ciascuno un hash univoco. I sei ordini permutati producono le stesse ricevute in tutte le 792 ricerche, zero errori e zero casi esclusi.

| Gruppo | Modalità | Recall@20 | MRR | nDCG@20 | Precisione aggregata | Astensioni |
|---|---|---:|---:|---:|---:|---:|
| Sviluppo, nome | find | 6/6 | 1 | 1 | 6/6 | 0 |
| | searchSymbols | 6/6 | 1 | 1 | 6/11 | 0 |
| | adaptive | 6/6 | 0,639 | 0,732 | 6/120 | 0 |
| Sviluppo, descrizione | find | 0/6 | 0 | 0 | n.d. | 6 |
| | searchSymbols | 1/6 | 0,083 | 0,105 | 1/7 | 2 |
| | adaptive | 3/6 | 0,097 | 0,188 | 3/120 | 0 |
| Valutazione, nome | find | 12/12 | 1 | 1 | 12/12 | 0 |
| | searchSymbols | 12/12 | 1 | 1 | 12/27 | 0 |
| | adaptive | 12/12 | 0,625 | 0,718 | 12/231 | 0 |
| Valutazione, descrizione | find | 0/12 | 0 | 0 | n.d. | 12 |
| | searchSymbols | 8/12 | 0,611 | 0,625 | 8/19 | 2 |
| | adaptive | 7/12 | 0,235 | 0,312 | 7/240 | 0 |
| Assenti | find | n.d. | n.d. | n.d. | n.d. | 8/8 |
| | searchSymbols | n.d. | n.d. | n.d. | n.d. | 8/8 |
| | adaptive | n.d. | n.d. | n.d. | 0/160 | 0/8 |

Un solo gold per domanda. Eventuali altri risultati pertinenti non annotati contano come falsi positivi. Il delta di Recall@20 sulle descrizioni di valutazione tra searchSymbols e adaptive è +8,33 punti percentuali con intervallo al 95% da −16,67 a +33,33 punti. Bootstrap di 10000 campioni appaiati per domanda, seme 56014, senza moltiplicare il campione per le ripetizioni. I quattro mancati di searchSymbols sono deploymentMeter, embeddingCache, exchange ed enforceWireBudget. Nessuna modifica dopo la misura. Il target del 95% rimane aperto. Preferire find conoscendo il simbolo. Il modello lessicale simulato accetta troppi negativi e non è una configurazione raccomandata per l'uso reale.

Quantili p50 / p95 / p99 in microsecondi. Prima chiamata su ciascuno dei sei nuovi indici per modalità, poi 258 query a caldo per modalità. I tempi comprendono la verifica dei file selezionati. Un indice nuovo non assicura cache disco o processo freddi.

| Modalità | Creazione e indice | Prima ricerca | Ricerche successive | CPU successive | RSS processo successivo in byte |
|---|---|---|---|---|---|
| find | 126700 / 224869 / 224869 | 110 / 2191 / 2191 | 32 / 1504 / 1700 | 0 / 0 / 16000 | 406253568 / 438038528 / 438038528 |
| searchSymbols | 123634 / 145899 / 145899 | 1905 / 4621 / 4621 | 1782 / 2427 / 3448 | 0 / 15000 / 16000 | 406630400 / 443314176 / 443314176 |
| adaptive | 172222 / 220304 / 220304 | 10155 / 22375 / 22375 | 5543 / 6033 / 20532 | 0 / 16000 / 31000 | 428617728 / 448077824 / 451035136 |

CPU sotto la risoluzione di misura in molti casi, RSS condivisa dal processo. Le astensioni, il numero di risultati e la diversa granularità influenzano le latenze. Nessuna inferenza sui tempi end-to-end o sul costo di un'attività risolta.

### Fase 0 · contenuto del pacchetto locale

[Confronto](package-notices.json) · [funzioni di verifica](package-notices.mjs) · [test](package-notices.test.ts). Al pin 935d3ae3 controllati i testi di LICENSE, kernel/LICENSE e pi-subagents/LICENSE, il manifesto radice e le tre configurazioni tsup. I primi due testi includono una sezione Additional Term oltre al testo MIT. La sola etichetta nel manifesto non descrive quella sezione. [NOTICE](../NOTICE) e l'indice della documentazione del fork indicano entrambi i progetti. I testi originali sono invariati.

Dopo la build locale eseguire `npm pack --dry-run --ignore-scripts --offline --json`. Nelle tre prove è stata usata la stessa dist. L'elenco di partenza conteneva 79 voci. Aggiungere i singoli file annidati ha portato a 87 voci incluse tre README inattese. La versione adottata ne elenca 81. Aggiunge solo NOTICE e [THIRD_PARTY_NOTICES](../THIRD_PARTY_NOTICES). Nessuna directory di audit o sviluppo. Le 53 voci dist hanno identici nome, dimensione e modalità. Non è stato confrontato il contenuto binario di due compilazioni. Tutti i percorsi main, exports, bin, Pi e patch dsh sono presenti. Nessuna installazione o pubblicazione.

La funzione compare accetta i percorsi delle tre liste JSON nell'ordine iniziale, finale, intermedia. Le dimensioni e gli hash dei testi sono calcolati con LF. La funzione combined raccoglie i quattro testi dai file originali con intestazioni di provenienza. Il test esamina anche le copie nel checkout e i blob originali. Restano aperti inventario del codice di terzi incorporato, verifica di distribuzione, advisory e documentazione dei componenti ulteriori.

### Fase 0 · verifica degli ingressi del bundle

[Script](bundle-inputs.mjs) · [hash e inventario](bundle-inputs.json) · [test](bundle-inputs.test.ts). Dopo una build offline del checkout verificato, con tmp locale, eseguire `node --import ./audit/preload-local.mjs --import tsx audit/bundle-inputs.mjs tmp/nuovi-ingressi.json`. Il programma usa le due configurazioni della radice già esaminate e ricompila in una cartella nuova, senza pulire dist. Esamina i metadati degli output con contributo positivo e le mappe dei sorgenti intermedi del kernel e di Pi. Confronta a parte l'alias Pi prodotto dal postbuild. Non esegue il codice dei pacchetti analizzati per identificare gli avvisi.

Alla base 9b6692912, 51/51 file JavaScript identici per nome e SHA-256 alla build 3bdb9b71-dirty. Otto artefatti intermedi, undici pacchetti con versione riscontrata nel lock della radice, dieci con testo locale di licenza. Quattro pacchetti compaiono nelle mappe intermedie, incluso typebox. Il campo integrity descrive l'archivio dichiarato nel lock, non una verifica del tarball scaricato. Il pacchetto radice @earendil-works/pi-tui 0.83.0 dichiara MIT ma nella copia esaminata manca il file di licenza. È distinto dalle occorrenze annidate senza integrity. La mappa dei sorgenti della libreria tar indica ulteriori ingressi della sua precompilazione da verificare a parte. I byte dei moduli intermedi potrebbero essere rimossi in parte dal bundler finale. Questa misura non copre gli import dinamici esterni, le risorse non JavaScript e tutte le possibili librerie precompilate.

### Fase 0 · sorgenti annidati e avvisi

[Generatore](bundle-notices.mjs) · [esiti](bundle-notices.json) · [test](bundle-notices.test.ts). Nella copia verificata, eseguire `node --import ./audit/preload-local.mjs audit/bundle-notices.mjs tmp/nuovi-avvisi tmp/nuova-verifica.json` indicando due nomi liberi. Il confronto verifica l'hash del contenuto di sei sorgenti nelle mappe del pacchetto tar con il corrispondente sorgente delle mappe locali. @isaacs/fs-minipass, chownr, minipass, minizlib e yallist aggiungono cinque pacchetti ai precedenti undici. Corrispondenza 6/6. Gli hash stabiliscono l'identità di quei testi, non l'unicità della versione con cui è stato precompilato tar.

[THIRD_PARTY_NOTICES](../THIRD_PARTY_NOTICES) conserva le quattro sezioni della prima prova e aggiunge 15 testi su 16 ingressi osservati. Rimane indicato esplicitamente il testo mancante per @earendil-works/pi-tui. Il generatore conserva gli hash prima e dopo normalizzazione di fine riga e spazi terminali. Gli offset delle sezioni sono in unità UTF-16 dopo conversione a LF. Nessuna scelta di licenza per i pacchetti con alternative. La nuova simulazione di npm conserva tutti gli 81 percorsi e cambia la dimensione del solo file raccolto. Nessuna autorizzazione al rilascio.

### M19 · ingresso dell'host ESM

[Procedura e API](../docs/bc2/13-api-integrazioni.md#adr-059--ingresso-esm-per-lhost), [prova](package-host.mjs), [ricevuta](package-host.json). In PowerShell 7 dopo la build, salvare la lista della copia fidata con `npm pack --dry-run --ignore-scripts --offline --json > tmp/lista-host.json` e usare `node --import ./audit/preload-local.mjs audit/package-host.mjs tmp/lista-host.json`. La prova copia solo i byte elencati in una directory temporanea nuova con node_modules dedicata, verifica i percorsi locali e le dimensioni, disabilita la ricerca globale dei moduli e rifiuta directory con node_modules negli antenati. Due processi separati verificano la risoluzione e l'esempio di 3a1be06b0 con il solo import sostituito. Nessuna esecuzione degli script di installazione. La verifica riguarda l'elenco della simulazione e il caricamento da un'applicazione esterna. Non copre il tarball di una release.

### M19 · consumatore TypeScript isolato

[Programma](consumer-types.mjs), [fixture](consumer-types.mts) e [risultato](consumer-types.json). Dopo npm run build e la raccolta della lista npm come per l'ingresso ESM usare `node --import ./audit/preload-local.mjs audit/consumer-types.mjs tmp/lista-host.json`. La prova storica confronta gli hash dei 51 JS con bundle-inputs.json, quindi richiede la stessa versione del codice. Copia in una directory temporanea il manifesto, la voce JS e poi la dichiarazione. Compila senza eseguire la fixture, consentendo soltanto le definizioni Node e il compilatore locale come dipendenze esterne. Prima della dichiarazione TS7016 e tipi impliciti. Con la dichiarazione nessun errore. Rimossi i cinque controlli negativi espliciti del compilatore, si osservano i cinque errori attesi. La risoluzione non usa i moduli sorgente del checkout. Ricontrollato il consumatore JavaScript con 82 file tramite package-host.mjs.

Il confronto storico del bundle continua a verificare la configurazione originale a f7963b8b2. Il nuovo test associa la configurazione successiva e lo stesso codice JavaScript alla ricevuta delle dichiarazioni.

### Fase 0 · licenza di pi-tui

Per la sola copia radice di @earendil-works/pi-tui 0.83.0, i [metadati npm](https://registry.npmjs.org/@earendil-works%2Fpi-tui/0.83.0) indicano il commit `845d6ff1f6643aba440341cce877ce1c43ebbc39`. Il [manifesto sorgente](https://github.com/earendil-works/pi/blob/845d6ff1f6643aba440341cce877ce1c43ebbc39/packages/tui/package.json) ha lo stesso OID Git del package.json installato. Manca una licenza nel sottoalbero npm esaminato. La [licenza della radice](https://github.com/earendil-works/pi/blob/845d6ff1f6643aba440341cce877ce1c43ebbc39/LICENSE) è conservata [byte per byte](third-party/pi-tui-0.83.0.LICENSE) e, con origine esplicita, in coda a THIRD_PARTY_NOTICES. Il prefisso mantiene l'hash di bundle-notices.json e la constatazione originale sui file locali. Il supplemento porta a 16/16 i testi per gli ingressi osservati. Non estendere il risultato ad altre installazioni.

Per riprodurre [la ricevuta](pi-tui.json), usare il JSON npm sopra e il [tarball della stessa versione](https://registry.npmjs.org/@earendil-works/pi-tui/-/pi-tui-0.83.0.tgz) già conservati in tmp/pi-tui-0.83.0 o due copie locali equivalenti. Lo script legge soltanto dati. Confrontare lo stdout con la ricevuta. Confrontare anche gli OID dei due file sorgente con quelli restituiti da GitHub al commit dichiarato. Il gitHead è un dato del registro, non una firma.

~~~sh
node --import ./audit/preload-local.mjs audit/pi-tui.mjs tmp/pi-tui-0.83.0/metadata.json tmp/pi-tui-0.83.0/pi-tui.tgz
node --test audit/pi-tui.test.ts audit/bundle-notices.test.ts audit/package-notices.test.ts
~~~

Lo script controlla l'integrità SHA-512 rispetto al lock prima di leggere il tarball in memoria. Per ogni file confronta dimensione e SHA-256. La chiave tree è lo SHA-256 dell'array JSON compatto di coppie percorso relativo e SHA-256, ordinato per percorso con separatori slash. I test statici verificano ricevuta e testi senza rete o archivio.

### M19 · verifica offline della build corrente

Per [ADR 061](../docs/bc2/07-budget-overflow.md#adr-061--stabilità-delle-misure-del-deployment) eseguire anche `node --import ./audit/preload-local.mjs audit/check-deployment.mjs` dopo la build. La prova usa il percorso ESM esportato, un profilo per ciascuno dei quattro protocolli e un corpo sintetico. Valuta il risultato di prepare al limite e un token oltre, poi tre casi di mutazione della misura o della finestra. Nessun invio o contatore di produzione.

Per ciascun JavaScript di dist nel manifesto, TypeScript analizza la sintassi senza eseguire il modulo. Import, re-export, import() e require() con argomento relativo letterale devono puntare a un percorso presente nella distribuzione, rispettando le maiuscole. Il contatore relativeImports include anche riferimenti ripetuti. Il controllo esclude gli specifier calcolati e non verifica i simboli esportati. I controlli upstream delle dipendenze esterne e delle annotazioni restano indipendenti.

Il job [static-gates](../.github/workflows/ci.yml) esegue dopo thin-install i due comandi seguenti su ciascuna combinazione attiva. Usano il dist appena costruito, il checkout corrente e le dipendenze di sviluppo disponibili. Non richiedono il pin Git o revisioni storiche. L'installazione e thin-install a monte richiedono accesso al registro.

~~~sh
node --import ./audit/preload-local.mjs --test audit/current-package.test.ts audit/postbuild.test.ts
node --import ./audit/preload-local.mjs audit/check-package.mjs
~~~

Il controllo richiede anche il percorso Pi stabile e il suo modulo di destinazione, il motore caricato su richiesta, i metadati generati e il registro distribuito. Confronta i byte della copia del registro con quelli del checkout locale e il testo dell'alias con il re-export previsto. Verifica il formato del commit, del canale e della data ISO. Accetta `unknown` in assenza di Git. Questi controlli sul pacchetto da distribuire sono più restrittivi del fallback a runtime quando il registro è assente.

Da una copia locale fidata e già compilata eseguire `node --import ./audit/preload-local.mjs audit/check-package.mjs`. Se la build è assente o superata, eseguire prima `npm run build` con le dipendenze disponibili. Il comando usa npm pack in simulazione offline con script disattivati. Convalida il manifesto, la risoluzione di plugin e host, gli esiti sintetici e il consumatore TypeScript strict. Restituisce una sintesi JSON su stdout. Un errore interrompe il comando. Non riscrive le ricevute storiche né installa dipendenze.

Il controllo corrente usa `consumer-types.mjs --current` dopo il percorso del manifesto. Non impone la quantità o gli hash dei JavaScript di una versione precedente. La modalità storica predefinita verifica ancora gli hash del confronto originale. Il test di archivio legge il generatore da e4ba10483. Per eseguire tutti i test di archivio conservare la cronologia locale del fork. La simulazione non prova la freschezza di dist, l'installazione dal registro o l'esecuzione di una CI remota.

## Istanze simulate del launcher

Per i soli casi con processi simulati verificati nella selezione qui sotto, eseguire dalla radice del fork su Node 24 o 26.

```powershell
node --import ./audit/preload-local.mjs --import ./tests/preload-test-env.mjs --import tsx --test --test-concurrency=4 --import ./audit/preload-fake-children.mjs --test-name-pattern="2195|3521|3436|modelWindows|model windows|model window map|never healthy within deadline|hung starter|squatter without a matching" tests/launcher.test.ts tests/issue3436-native-proxy-reuse.test.ts
```

[Il preload dedicato](preload-fake-children.mjs) intercetta i due percorsi di pulizia del launcher, process.kill e spawnSync di taskkill o kill. Permette la verifica di esistenza con segnale zero. Ogni processo di test deve riportare `FAKE_CHILD_ATTEMPTS 0`. Qualsiasi tentativo intercettato porta a un esito negativo anche se la pulizia ignora l'errore. La verifica vale per queste API e queste fixture. Evitare questo preload nelle prove con veri processi figli, che richiedono la pulizia ordinaria.

## Imports through local packages

```powershell
node --import ./audit/preload-local.mjs audit/package-origins.ts --summary
node --import ./audit/preload-local.mjs audit/package-origins.ts --file kernel/src/wire/google.ts
node --import ./audit/preload-local.mjs audit/package-origins.ts --file tests/adapter-google.test.ts
node --import ./audit/preload-local.mjs audit/package-origins.ts --gaps
```

[Package origins](package-origins.ts) reads the Git objects at the pin and verifies their ledger hashes. The installed TypeScript compiler maps imports of the five local package entrypoints to declarations inside the pin. This includes relative imports of the same entries. The resolver is confined to the original package sources and never loads package code. A link contains a test, its original module specifier, the module line, the exported name and the declaration path and line. Explicit type-only references are flagged. An ordinary import does not imply actual runtime use.

The only namespace binding at this pin is the K import in tests/wire-contract.test.ts. Its two tables and two property reads are tied to the original blob and the recorded manual review. Their lines appear as reviewedLine. Unsupported dynamic expressions and missing exports stay visible under --gaps. Two legacy kernel fixtures import a missing SessionState type. See [the decision record](../docs/bc2/02-audit-upstream.md#adr-110--origine-dei-simboli-importati-dai-test). The new links are separate from directTests and cannot increase the manual reading count or establish test coverage.

## Kernel fixture compatibility

The upstream `kernel/tsconfig.json` checks production sources. The supplementary [configuration](tsconfig.kernel-tests.json) extends it to every TypeScript fixture, with the same strictness settings, no emit and support for TypeScript extensions. Run from the fork root.

```powershell
node ./node_modules/typescript/bin/tsc --noEmit --pretty false --project kernel/tsconfig.json
node ./node_modules/typescript/bin/tsc --pretty false --project audit/tsconfig.kernel-tests.json
node --import ./audit/preload-local.mjs audit/kernel-fixtures.ts --check
```

The [saved report](kernel-fixtures.json) identifies the pin, TypeScript version, Node types, configuration hash, file hashes and diagnostic locations. Each finding is a tuple of one-based line, one-based column and TypeScript error number. The second command prints the compiler messages. The last compares against the record and **returns the compiler exit code**, currently 2 even when the record matches. Use `--report` for JSON on stdout. The audit test checks that the record covers all 171 files and preserves the failure. No diagnostics are suppressed. Runtime execution is a separate CI job.
