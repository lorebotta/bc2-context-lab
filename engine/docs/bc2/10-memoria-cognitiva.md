# Memoria multilivello e grafo temporale

Hindsight retain/recall/reflect e SimpleMem: memoria strutturata con evidenze, non credenze scambiate per fatti. Graphiti ispira valid-time vs transaction-time. Archivio originale sempre separato dal derivato.

## Operazioni
- Episodica: ingest eventi, conversazioni, tool, decisioni, modifiche, timestamps, scope/session, source refs. Ogni evento ha identity e hash; recupero inter-sessione solo autorizzato. Ordina eventi con seq, timestamp non unico; distingui time observed vs occurred.
- Semantica: estrai candidati (subject,predicate,object), tipo observation/inference/preference/decision, confidence non calibrata di default, source spans, valid interval, extraction version. Non promuovere a verified sulla sola confidenza LLM. Consolidamento online e asincrono, exact dedup prima di similarità; semantic duplicate conserva supporti distinti e provenance.
- Procedurale: workflow verificato con contesto, prerequisiti, commands come dati, versioni, expected/observed results, test evidence, failure modes, scadenza, risk tags. Non auto-eseguire comando perché memorizzato. Invalidare dopo update/errore/commit incompatibile. Richiedere approvazione per azioni con side effects.
- Project memory: decisions/ADR, constraints, repo snapshot, task state, TODO, current branch/worktree. Isolamento dei progetti e membership; bridge cross-project solo opt-in e scoped. Esempio passato/corrente: 1 ottobre MongoDB iniziale, 15 novembre migrazione PostgreSQL, 10 dicembre PostgreSQL 18 verificato. Non tre fatti contemporanei: query as-of e known-at.
- Grafo: entity resolution conservative, alias con evidence, no cross-scope merge, edges versionate collegate a fact. Valid_from/valid_to semiaperto [from,to), recorded_at quando noto, query as-of e known-at; no date inventate. Se informazione senza timestamp, rappresenta unknown. Conflicting claims restano separati; closes old only if correction/transition evidence and temporal ordering. Per storico transaction-time conservare versioni immutabili/ledger e derivare query da revision, non sovrascrivere irreversibilmente una riga.
- Reflect: job low-priority con cap, propone synthesis/lesson, confronta evidenze contrarie, non modifica system/security. Candidate -> review deterministico/test o umano -> verified/disputed. Ripeti solo se dati nuovi.

<json_example>
```json
{"scope_id":"p1","subject":"project.database","predicate":"uses","object":"PostgreSQL 18","kind":"observation","valid_from":"2026-12-10T00:00:00Z","recorded_at":"2026-12-10T10:00:00Z","status":"candidate","evidence":[{"ref":"m00042","relation":"supports"}],"supersedes":"fact_pg_old"}
```
</json_example>

Date illustrative non dati utente; conversione millisecondi UTC in storage. Test: correction, contradictory overlap, unknown date, historical lookup, retracted evidence, deletion propagation, session restart, untrusted tool and fabricated facts. Qualità measured per event/fact precision/recall, time validity, source coverage, read/write cost e latency.

## ADR 044 · Lettura bitemporale delle annotazioni

Fase 4 sperimentale, M03, M05 e M16. [Prove](../../tests/bc2-temporal.test.ts). L'host che già attesta le annotazioni di [ADR 040](22-indice-locale.md#adr-040--affermazioni-annotate-dallhost) può abilitare separatamente `localClaims.history(scope, revision)` e concedere `history`, `claims`, `consolidate`, `pack`, `bookmark` e `load` oltre a `persist` su disco. Revoca mediante rimozione dell'opzione e riapertura. Nessun nuovo tool o invio al modello, nessuna migrazione SQLite. Il dato derivato ha autorità `data`.

L'host custodisce il registro completo, immutabile e append-only della sessione e della versione di estrazione. Fornisce al massimo 20 righe `{originRef, sha256, recordedAt, action, target}` in ordine di registrazione crescente o uguale e di seq strettamente crescente. Ogni riga indica un originale distinto. `recordedAt` è il momento in cui l'host ha registrato l'annotazione, separato da occurredAt dell'evento e dall'importazione SQLite. Target è la seq dell'evento precedente interessato, oppure null per assert. Vietato usare direttamente istruzioni, obiettivi o campi di output dei tool come registro.

- `queryClaims({revision, asOf, knownAt, maxTokens, maxBytes?}, signal?)` richiede la revisione corrente. Tempi interi UTC in ms dal 1970. Considera solo il prefisso con recordedAt ≤ knownAt. Verifica gli originali anche delle affermazioni poi superate. Un riferimento eliminato in quel prefisso blocca l'intera vista prima della lettura delle fonti.
- `assert` aggiunge un candidato. `transition` può chiudere una precedente affermazione positiva esclusiva della stessa fonte, con uguali soggetto, predicato e tipo, valore diverso e nuovo inizio interno all'intervallo. A parità di inizio sostituisce la versione solo da quel momento di conoscenza. `retract` richiede un evento di ritiro attestato con describe nullo, rimuove il bersaglio ancora aperto e conserva la ricevuta. Non riapre predecessori. Rifiutati legami in avanti e doppi aggiornamenti.
- `facts` applica la validità [from, until) a asOf. `unknown` conserva separatamente le date assenti. `withdrawals` elenca i ritiri noti. Le dispute hanno archi simmetrici per seq. Nessuna promozione oltre candidate o disputed. Support, replaces e closedBy riportano bookmark verificabili, seq, occurredAt e recordedAt. Contenuto e collegamenti possono costare più del testo di partenza.
- Limiti di 128 KiB complessivi di originali, 64 KiB di JSON, 65536 token prima dei limiti host, quattro operazioni concorrenti, due secondi e rifiuto in presenza di pin. Ricontrollo del registro, delle annotazioni e degli originali dopo la misura. Rilevabili byte, token, cardinalità, relazioni e cause di rifiuto senza log dei testi.

Il registro dell'host non è nel backup SQLite. Confine di fiducia esplicito per completezza, veridicità e immutabilità fra query. La corrispondenza del digest dimostra la provenienza dei byte. La convalida semantica indipendente, un registro durabile con revoca autonoma, la risoluzione degli alias e una valutazione rappresentativa restano aperte. La riapertura nelle prove mantiene lo stesso catalogo dell'host.

### Misura di sviluppo per ADR 044

[Metodo](../../audit/README.md#m05--validità-e-conoscenza), [dati](../../audit/claim-history.json) e [griglia annotata](../../audit/claim-history.test.ts). Tre storie per 192 coppie di date. La griglia è stata corretta dopo il primo controllo per due negazioni a termine aperto. Nessun cambiamento ai dati misurati.

| Conoscenza | Casi esatti | Senza fatti datati corretti | Precisione micro | Richiamo micro | p50/p95/p99 ms |
|---|---|---|---|---|---|
| Alla data richiesta | 192/192 | 58/58 | 168/168 | 168/168 | 1,830/3,332/10,381 |
| Sempre l'ultima | 85/192 | 36/58 | 113/248 | 113/168 | 3,158/6,394/14,276 |

Verificati 422 e 792 riferimenti integrali, inclusi quelli di sostituzione e ritiro. Il risultato riguarda l'applicazione di etichette già fornite. Non valuta estrazione, verità o qualità delle risposte di un modello. Latest legge anche le annotazioni future rispetto alla domanda storica e quindi spesso tratta più byte. Nessuna conclusione comparativa con BC o con i benchmark esterni.

## ADR 045 · Registro privato v6

M03, M05, M16 e I1. [Sorgente](../../src/bc2/memory/claim-archive.ts) e [prove](../../tests/bc2-temporal.test.ts). L'host può ora conservare le annotazioni validate nell'indice privato. ADR 044 resta il percorso per le annotazioni fornite a ogni richiesta. La scelta del percorso è esplicita. Un errore non abilita la lettura alternativa.

### Scrittura e lettura

- Configurare `localClaimArchive: {version}` in `openContextIndex` con `privateDirectory`. Version è un identificatore opaco dell'estrattore. Richiesti i permessi di ADR 044 più `retain` e `index` per scrivere, `recall` per leggere. Gli accessi continuano a verificare lo scope e la revisione corrente. L'host verifica ACL della directory privata, idoneità dei dati a essere archiviati, retention e gestione del backup prima di attivare l'opzione.
- `retainClaims({revision, previous}, signal?)` riceve il registro completo da `localClaims.history` e le annotazioni da `describe` con la stessa versione. Previous è null solo per la prima pubblicazione. Successivamente è il digest SHA-256 restituito dall'ultima pubblicazione accettata. La risposta contiene `{revision, retained, seal}`. Conservare il seal separatamente in un registro fidato. Un digest è un controllo di coerenza, non una firma.
- Prima della transazione, convalidare l'intera storia, le transizioni e le fonti originali senza chiamate al modello. Stessi limiti di ADR 044 sulle fonti, da 1 a 20 eventi. La transazione ricontrolla revisione, seal precedente e identità del prefisso canonico già persistito. Ammette retry sul seal corrente e aggiunte in coda. Rifiuta rimozione, riordino o modifica di una riga precedente. Ogni inserimento deve scrivere esattamente una riga. Il digest dipende da scope, sessione, versione, cambiamenti e annotazioni canoniche. Le revisioni di eventi estranei non cambiano il seal.
- `recallClaims({revision, seal, asOf, knownAt, maxTokens, maxBytes?}, signal?)` usa il seal fornito dal chiamante fidato, la versione dell'archivio e le fonti attualmente accessibili. Può funzionare senza `localClaims`. Riutilizza la proiezione e le misure di ADR 044 e rifiuta il cambio di seal durante l'operazione. Le etichette archiviate restano dati, senza promozione a verified. Un catalogo assente produce SOURCE_GONE. Un seal superato produce STALE_REVISION. Non usare l'errore come autorizzazione ad accettare un nuovo seal.

### Migrazione e cancellazione

Prima della migrazione conservare una copia privata autorizzata, il suo manifest e le decisioni di revoca correnti. Primo retain riuscito su v1–5, aggiornamento additivo nella stessa transazione in WAL con synchronous FULL. Le tabelle precedenti rimangono nel database. `bc2_claim_head` contiene un solo record con numero di righe, versione e digest. `bc2_claim` conserva per ogni ordinale il collegamento FK all'evento e il JSON canonico della modifica e dell'annotazione, massimo 2048 byte per riga. Le annotazioni, anche quando opache, possono rivelare dati privati. Il registro segue le stesse restrizioni fisiche di WAL, snapshot ed esportazione degli eventi. All'apertura e durante backup e ripristino si verificano schema, vincoli, eventi, ordinamento, forma canonica e digest. L'host deve conservare il seal corrente anche dopo il ripristino.

Dimenticare una fonte collegata elimina tutto il registro derivato nella stessa transazione, inclusi i ritiri. Una fonte estranea non invalida il registro. Prima di confermare forget, revocare i manifest obsoleti e invalidare i cataloghi esterni dipendenti. Il purge logico non cancella fisicamente le copie preesistenti. Dopo eliminazione il nuovo catalogo va ricostruito esclusivamente da fonti consentite. Per disattivare, omettere `localClaimArchive` e riaprire. Nessun downgrade automatico. Per un lettore precedente usare una copia compatibile ancora autorizzata o ricostruire in una nuova directory. Vietato modificare manualmente user_version.

Limiti residui. Un solo catalogo per sessione e versione alla volta. Se si perde la conferma dopo commit, riconciliare il seal con il registro fidato dell'host prima di riattivare il recupero. Nessuna garanzia contro un amministratore che controlli sia l'archivio sia le attestazioni esterne. Prova di processo separato con uscita forzata prima e dopo il commit WAL esterno. Alla riapertura, rispettivamente tre e quattro righe con vista esatta. Restano da verificare perdita di alimentazione, integrazione con archivi reali, rotazione delle versioni e procedure di cancellazione fisica.

## ADR 046 · Procedure con prova di test

Fase 4 M04, [codice](../../src/bc2/memory/procedural.ts) e [prove](../../tests/bc2-procedural.test.ts). L'host può recuperare una procedura attestata tramite `recallProcedure({id, revision, maxTokens, maxBytes?}, signal?)`. Richiede `localProcedure(scope, id, revision)`, i permessi procedure, load, bookmark e pack e, su disco, persist. Disabilitare omettendo il callback e riaprendo l'indice. Nessun nuovo schema SQL. Funziona anche in memoria. Nessuna esposizione MCP, inserzione nel prompt o esecuzione dei comandi.

### Vincolo esterno

L'host fidato consulta il proprio registro dei test e lo stato corrente del progetto a ogni controllo. Restituisce null dopo un errore, una revoca o se non può attestare l'ultima esecuzione. Altrimenti restituisce esattamente `{version, commit, environment, workflowRef, workflowSha256, proofRef, proofSha256, status: "passed"}`. Il commit è un identificatore esadecimale minuscolo completo di 40 o 64 caratteri. Environment è un digest SHA-256 delle condizioni di esecuzione che deve includere le versioni effettive degli strumenti ed eventuali modifiche locali rilevanti. Riferimenti, ID e versione sono opachi. L'host deve vincolare entrambi i digest a una verifica realmente eseguita sullo stesso progetto e invalidarli se cambiano le condizioni. Un documento autoattestato non basta.

### Due eventi originali separati

Usare JSON compatto UTF-8 come prodotto da JSON.stringify, schema numerico 1, senza campi supplementari o duplicati. Al massimo 16 KiB per evento. Il secondo evento deve seguire il primo in ordine di seq.

- Procedura con schema, id, version, commit, environment, context, prerequisites, commands, expected, failures, risks, expiresAt. Context ed expected sono stringhe. Prerequisites, commands, failures e risks sono liste da 1 a 16 elementi. Testi non vuoti fino a 2048 byte, senza controlli ASCII. Risks contiene identificatori opachi. I comandi sono dati non fidati anche quando il test risulta riuscito.
- Prova con schema, workflowSha256, commit, environment, completedAt, exitCode e observed. Digest esatto della procedura, esito 0, observed uguale a expected e tempo corrente in [completedAt, expiresAt) in millisecondi UTC. Orologio locale e stato di progetto affidabili sono prerequisiti dell'host.
- Risposta JSON con authority data, requiresApproval true, revision, workflow, proof e due bookmark in supports. Prezzo sull'intero JSON, tetto di 65536 byte e 65536 token prima dei limiti host, inclusa la riserva adattiva. Controlli di grant, pin, attestazione, scadenza, budget e rilettura di entrambe le fonti. Applicabili i limiti dell'indice sulle operazioni in corso e sui tempi. La cancellazione di una delle due fonti impedisce il recupero.

Questa verifica collega un test fornito dall'host ai byte esatti e alla versione dichiarata. Non valuta la bontà del test, la sicurezza dei comandi o l'idoneità a un obiettivo nuovo. Le azioni con effetti esterni richiedono approvazione separata. Integrazione con cataloghi reali e valutazione dei workflow restano aperte.

## ADR 048 · Output integrale della prova

M04 e [contratto di verifica](12-ragionamento-verifica.md). In aggiunta ad ADR 046 l'host può fornire `output: {originRef, sha256}` nell'attestazione restituita da localProcedure. Il riferimento proviene solo dall'host autorizzato. `requireProcedureOutput: true` rifiuta il recupero senza questo vincolo. Il criterio rimane fissato per tutta la vita dell'indice. I chiamanti che omettono entrambi conservano il comportamento a due eventi di ADR 046. Un output fornito rende obbligatoria la convalida completa, anche quando il criterio non è richiesto a livello globale.

1. Registrare la procedura v1 con commit, digest dell'ambiente depurato, comandi esatti come dati ed esito atteso. Registrare poi l'output UTF-8 integrale ammesso dalla politica dell'indice, massimo 65536 byte. Evitare contenuti riservati e credenziali. Il riferimento deve essere distinto dalla procedura e dalla prova.
2. Registrare la prova con schema 2, gli stessi campi della prova v1 e `outputSha256`. Il digest deve coincidere con l'attestazione dell'host e con i byte verificati della fonte. Richiesti esito zero e almeno una riga uguale a observed ed expected, con separatore LF o CRLF oppure a fine file. Nessuna corrispondenza per sottostringa o rimozione di spazi. L'host deve attestare l'esecuzione corrente e il suo esito complessivo. Una riga isolata potrebbe essere fuorviante.
3. La vista contiene in ordine i bookmark di procedura, prova e output, anche se la seq dell'output precede quella della prova. Il testo completo dell'output rimane nell'archivio. Rileggere le tre fonti dopo la misura e rifiutare i risultati obsoleti o cancellati. Fino a sei letture dell'host per una vista. Nessuna esecuzione o nuova tabella.

Per il rollback disattivare il lettore di procedure, oppure tornare esplicitamente a una coppia v1 ancora valida con attestazione aggiornata se la politica dell'host lo consente. Non ripiegare automaticamente sul formato precedente. [Test](../../tests/bc2-procedural.test.ts) di digest discordante, corrispondenza di riga, fonte successivamente alterata, rimozione, riuso di una fonte impropria e recupero completo su due pagine.

### Verifica sulla build per ADR 048

[Metodo](../../audit/README.md#m04--output-tap-e-ripristino) e [dati](../../audit/procedure-proof.json) al commit `2ecfafbda`. Il test locale sulla griglia temporale ha prodotto 685 byte di TAP con 1/1 test riuscito. La vista della procedura ha lo stesso digest dopo backup e ripristino su una nuova directory. Recuperati 3/3 eventi integrali, inclusi i 685 byte del test. Sei letture per vista, zero letture dopo revoca. La convalida storica non rinnova la scadenza né autorizza una nuova esecuzione.

## ADR 049 · Memoria del progetto

Fase 4 M03, M14 e R03. [Sorgente](../../src/bc2/memory/project.ts) e [prove](../../tests/bc2-project.test.ts). Vista indivisibile di decisioni, vincoli e stato delle attività sull'indice degli eventi. Nessuna tabella aggiuntiva. Per attivarla fornire `localProject` all'apertura e concedere project, repo, bookmark, pack e load, oltre a persist su disco. Per il rollback omettere l'opzione e riaprire l'indice. Nessun recupero interprogetto o esecuzione automatica.

- `currentSnapshot(scope)` restituisce `{repoId, commit, overlayHash, worktreeId, branch}`. Il contratto estende quello dell'[indice del codice](23-indice-codice.md) con un ID opaco del worktree e il nome completo del ramo locale, oppure null con HEAD scollegato. Commit esadecimale minuscolo a 40 o 64 caratteri e SHA-256 dell'overlay corrente. Non passare percorsi privati come identificatori. Il chiamante verifica i permessi, la versione delle policy, le modifiche locali comprese eliminazioni e rinomine e l'ammissibilità dei metadati a comparire nella vista.
- `manifest(scope, revision)` restituisce null per negare, oppure `{snapshot, items}` dove snapshot identifica lo stato a cui si riferiscono i dati. Da 1 a 16 elementi distinti `{kind, originRef, sha256}`, kind fra decision, constraint, task e todo. Ogni voce rappresenta un evento originale completo. I callback sincroni vengono ripetuti prima e dopo le letture. Devono esporre uno stato aggiornato e poco costoso da verificare. Testo indicizzato, modello e richiesta non possono scegliere il progetto o i riferimenti.
- `recallProject({revision, maxTokens, maxBytes?}, signal?)` confronta identità, ramo, commit, worktree e overlay. Per tutti gli eventi verifica digest e dimensioni sui metadati SQLite prima di chiedere testi all'host. La somma dei byte UTF-8 è un limite inferiore per la vista. Il controllo completo riguarda il JSON finale incluse le sequenze di escape, la descrizione del checkout e i bookmark. Al massimo 65536 byte e 65536 token prima dei limiti host, 32 letture degli originali e due secondi cooperativi. Nessuna sostituzione di pin. Un manifesto vuoto restituisce NO_MATCH.
- Risposta con authority data, revision, snapshot ed entries in ordine di seq. Ogni voce contiene il tipo, il testo completo e support con seq, occurredAt e bookmark. Modificare anche una sola etichetta, cambiare checkout o rimuovere un elemento durante la lettura invalida la vista. I bookmark attestano gli eventi della sessione, senza attestare che il checkout sia ancora attuale al prossimo utilizzo.

L'host resta responsabile della completezza del manifesto e della scelta delle versioni pertinenti. Due dati contraddittori restano distinti. Non si presume che la voce più recente sia vera. Non vengono avviati Git, watcher o comandi trovati nelle fonti. Da verificare cataloghi reali con modifiche concorrenti e isolamento fra archivi autorizzati di più sessioni.
