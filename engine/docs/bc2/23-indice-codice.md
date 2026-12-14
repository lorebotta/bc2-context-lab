# Indice del codice sperimentale · ADR 017

M14, fondamenta per la fase 2. `openRepositoryIndex(host)` da dist/index.js crea un indice in memoria separato da quello testuale. È inattivo senza la chiamata. Il punto di ingresso non importa TypeScript a runtime. Il chiamante passa un compilatore TypeScript locale di fiducia come proprietà typescript. Viene usato solo il parser sintattico. Nessuna compilazione, risoluzione di moduli, esecuzione del codice, lettura di tsconfig o caricamento di plugin del repository.

## Responsabilità dell'host

- Fornire root locale assoluta e canonica, con antenati protetti da sostituzioni concorrenti. Nessuna garanzia contro un amministratore o un filesystem ostile. Gli ACL del volume e la sua località sono responsabilità dell'host.
- Gestire authorize come nel documento 22. Servono open, repo, load e, in base all'operazione, index o search. La versione della concessione deve cambiare a ogni variazione delle autorizzazioni.
- Fornire currentSnapshot(scope) con repoId, commit Git completo e overlayHash SHA-256 aggiornato a ogni modifica locale, incluse eliminazioni e rinomine. Sono dati di controllo dell'host. Non affidare queste operazioni al modello.
- Applicare in allowFile(scope, path, snapshot) la lista dei file autorizzati, le esclusioni Git, i vincoli sui sottomoduli, sui file generati e sui segreti. Una revoca nella selezione blocca le consultazioni anche in assenza di risultati. Ricostruire poi l'indice sulla selezione consentita.

## Operazioni

`refresh(paths, signal?)` riceve dall'host l'elenco completo dei file relativi, non un diff. Pubblica atomicamente dopo le verifiche di versione e permessi. Un file invariato nella stessa posizione e nello stesso repository riusa il risultato del parser. I riferimenti dipendono anche da progetto, sessione, commit, overlay, versione del compilatore, percorso e hash del file. Il risultato contiene il numero di file analizzati, file con errori di sintassi e simboli disponibili. Un errore di sintassi esclude il file dalla ricerca strutturale. Un'eccezione del parser interrompe l'aggiornamento. Il codice non avvia Git e non osserva autonomamente il filesystem.

`find({symbol}, signal?)` cerca il nome esatto rispettando il case e restituisce fino a 20 corrispondenze. Il risultato contiene citazione con linee a base uno, overlay, estremi in byte UTF-8 con fine esclusa, checksum, import del file e nomi delle chiamate sintattiche. I commenti precedenti la dichiarazione non sono inclusi. Una chiamata a un metodo non dimostra l'identità del ricevitore. Nessun collegamento viene presentato come risolto semanticamente.

`load({ref}, signal?)` verifica di nuovo identità, autorizzazioni e hash del file e restituisce un segmento di massimo 16 KiB come dato privo di autorità. Il file viene riletto integralmente entro il limite per confermare il checksum. Un cambio di snapshot blocca i riferimenti precedenti. Un cambio locale non segnalato di un file corrispondente produce STALE_REVISION. Le aggiunte non dichiarate dipendono dall'aggiornamento dell'host. Rollback con close e rimozione della chiamata.

## Limiti

Massimo 256 file, 128 KiB per file, 4 MiB letti per operazione, 4096 simboli totali, 512 simboli e 60.000 nodi visitati per file, profondità 128. Termine cooperativo di due secondi, senza interruzione forzata del parser sincrono. Estensioni TS e JS comprese TSX e JSX, esclusi percorsi assoluti o non normalizzati, link, nomi riservati, file binari e indicatori di segreti. L'euristica sui segreti è incompleta. Niente Tree-sitter, SCIP, LSP, watcher, benchmark ContextBench o prova di risoluzione tra moduli in questa variante. Verifiche in [tests/bc2-ast.test.ts](../../tests/bc2-ast.test.ts).

## Relazioni tra simboli e lettura a pagine · ADR 018

`trace({ref, direction}, signal?)` ammette callers o callees. A ogni refresh gli archi vengono ricostruiti nella stessa pubblicazione del catalogo. Il grafo considera chiamate dirette a un identificatore con una funzione unica nel file o un import relativo nominato e non ambiguo. Gestisce alias e riferimenti JavaScript a sorgenti TypeScript. Riconosce test e it con callback. Non segue chiamate tramite proprietà, import dinamici, riferimenti esterni o ambigui. Il collegamento è un indizio sintattico, senza controllo degli export, dello shadowing o del dispatch a runtime. Nessuna risoluzione di percorsi esterni al catalogo.

La visita in ampiezza usa due livelli, massimo 200 archi visitati e 20 risultati distinti. I cicli non riespandono un simbolo. incomplete indica un taglio per numero di visite o risultati nel perimetro di due livelli. Nessun risultato produce NO_MATCH. Ogni hit include profondità, via e una citazione verificata. Una fonte mutata fa fallire la risposta. Limite di costruzione di 32.768 chiamate dirette distinte per simbolo sommate sul catalogo.

Per una dichiarazione lunga, ripassare nextByte come cursor assoluto a `load({ref, cursor})` fino a nextByte nullo. Ogni pagina verifica il file, i confini UTF-8 e la revisione. range contiene gli estremi e il checksum della pagina. receipt descrive la dichiarazione intera. Il chiamante verifica l'hash finale dopo la concatenazione.

La prova `node --import ./audit/preload-local.mjs --import tsx audit/ast-worktree.ts` usa il sottoinsieme versionato src/bc2/retrieval. L'overlay di questa fixture è il digest dell'elenco ordinato di file e hash del sottoinsieme. audit/ast-worktree.json salva la versione del compilatore, i tempi di sei aggiornamenti e quattro chiamate controllate sul sorgente reale. Nessuna misura di precisione su un benchmark esterno.

## ADR 056 · Ricerca per termini dei simboli

M14, R03 e R06. La [prova storica](../../audit/repository-search.json) con vettori lessicali a 512 dimensioni ha mancato cinque delle sei dichiarazioni su domanda descrittiva. L'host può ora interrogare direttamente il catalogo sintattico autorizzato mediante `repo.searchSymbols({query}, signal?)`. Per disattivare la variante basta continuare a usare find. Nessuna migrazione o chiamata remota. Il metodo non è esposto via MCP e non interviene nella fusione RRF dell'indice testuale.

Il limite è di 512 unità UTF-16. Input sensibili, NUL e surrogate isolate vengono rifiutati. Le stringhe con punteggiatura e quelle con meno di due termini distinti richiedono il nome esatto. Per gli altri casi la separazione Unicode considera lettere, numeri, cambio di maiuscole e acronimi. Il nome esatto prevale. Per gli altri candidati servono due termini distinti, almeno uno nel simbolo. Il nome del file senza directory ed estensione può contribuire al secondo. A parità di copertura si preferisce il maggior numero di termini nel simbolo, poi il riferimento in ordine crescente. Non ci sono dizionari, stemming o espansione tramite chiamate.

Si esaminano al massimo 4096 simboli con controllo cooperativo ogni 32, trattenendo fino a 20 riferimenti. Il lettore condiviso con find e trace verifica l'hash di ogni file selezionato, una volta per operazione. Si restituiscono le stesse citazioni di find. Anche su NO_MATCH il catalogo e i permessi di tutti i file devono essere ancora validi. Un refresh rientrante invalida l'operazione anche se non cambia la chiave dello snapshot. L'host deve comunque aggiornare commit, overlay e autorizzazioni per ogni mutazione. Il riscontro lessicale non prova che la dichiarazione risolva la domanda.

[Prove di regressione](../../tests/bc2-ast.test.ts) e [protocollo di valutazione](../../audit/README.md#m14--campione-fissato-prima-del-ranking). Il sottoinsieme del repository scelto per il confronto è più piccolo del corpus storico.

[Confronto al pin](../../audit/README.md#m14--confronto-sullo-stesso-sottoinsieme) sul runtime e451fa87f. Su 12 nuove descrizioni in inglese searchSymbols trova 8 dichiarazioni, adaptive 7, find 0. Sui sei esempi di sviluppo 1, 3 e 0. Su otto richieste assenti si astengono rispettivamente 8, 0 e 8 volte. Tutti trovano i 12 nomi esatti, con la migliore precisione per find. Campione piccolo e intervallo di confidenza del delta descrittivo comprendente lo zero. Nessuna promozione a modalità predefinita.
