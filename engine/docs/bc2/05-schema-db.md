# Persistenza e schema dati

Estendere SQLite upstream con migrazioni additive, tabelle `bc2_*` e una sola ownership del writer. Prima ispezionare schema effettivo (non inventare FK verso tabelle upstream), migrazione, rollback e backup. Di seguito schema logico eseguibile per una DB di test isolata: adattarlo al mapping di sessioni/refs upstream senza cambiare identità. `scope_id` identifica un progetto autorizzato; ogni FK composta lega scope. Originali upstream restano fonte autorevole, non duplicare payload se già in CAS; `origin_ref` risolve via adapter. Usare bytes UTF-8 o BLOB binario, SHA-256 sui byte canonici definiti (non su rappresentazioni inconsistenti). Timestamp UTC in millisecondi, `seq` monotono per scope/sessione. Foreign keys on per connessione, WAL su disco locale, busy_timeout, writer queue limitata. PRAGMA synchronous=FULL per requisiti durabilità salvo ADR documentato. Non utilizzare WAL su filesystem di rete non supportato.

<sql_schema>
```sql
PRAGMA foreign_keys=ON;
CREATE TABLE bc2_scope (
 id TEXT PRIMARY KEY, created_at INTEGER NOT NULL,
 policy_version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE bc2_session (
 scope_id TEXT NOT NULL REFERENCES bc2_scope(id),
 id TEXT NOT NULL, upstream_session_ref TEXT NOT NULL,
 rev INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
 PRIMARY KEY(scope_id,id), UNIQUE(scope_id,upstream_session_ref)
);
CREATE TABLE bc2_event (
 scope_id TEXT NOT NULL, id TEXT NOT NULL, session_id TEXT NOT NULL,
 seq INTEGER NOT NULL, occurred_at INTEGER NOT NULL, recorded_at INTEGER NOT NULL,
 kind TEXT NOT NULL, role TEXT, origin_ref TEXT NOT NULL,
 sha256 TEXT NOT NULL CHECK(length(sha256)=64),
 visibility TEXT NOT NULL CHECK(visibility IN ('indexable','restricted','excluded')),
 PRIMARY KEY(scope_id,id), UNIQUE(scope_id,session_id,seq),
 FOREIGN KEY(scope_id,session_id) REFERENCES bc2_session(scope_id,id)
);
CREATE TABLE bc2_chunk (
 rowid INTEGER PRIMARY KEY, scope_id TEXT NOT NULL, id TEXT NOT NULL,
 event_id TEXT NOT NULL, byte_start INTEGER NOT NULL CHECK(byte_start>=0),
 byte_end INTEGER NOT NULL CHECK(byte_end>byte_start), sha256 TEXT NOT NULL,
 search_text TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL,
 UNIQUE(scope_id,id), FOREIGN KEY(scope_id,event_id) REFERENCES bc2_event(scope_id,id)
);
CREATE VIRTUAL TABLE bc2_fts USING fts5(search_text, tokenize='unicode61');
CREATE TRIGGER bc2_chunk_ai AFTER INSERT ON bc2_chunk BEGIN
 INSERT INTO bc2_fts(rowid,search_text) VALUES(new.rowid,new.search_text);
END;
CREATE TRIGGER bc2_chunk_ad AFTER DELETE ON bc2_chunk BEGIN
 DELETE FROM bc2_fts WHERE rowid=old.rowid;
END;
CREATE TRIGGER bc2_chunk_au AFTER UPDATE OF search_text ON bc2_chunk BEGIN
 UPDATE bc2_fts SET search_text=new.search_text WHERE rowid=new.rowid;
END;
CREATE TABLE bc2_summary (
 scope_id TEXT NOT NULL, id TEXT NOT NULL, session_id TEXT NOT NULL,
 text TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation>=0),
 source_rev INTEGER NOT NULL, sha256 TEXT NOT NULL, model_id TEXT NOT NULL,
 prompt_version TEXT NOT NULL, created_at INTEGER NOT NULL,
 PRIMARY KEY(scope_id,id), FOREIGN KEY(scope_id,session_id) REFERENCES bc2_session(scope_id,id)
);
CREATE TABLE bc2_summary_child (
 scope_id TEXT NOT NULL, parent_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
 child_summary_id TEXT, child_chunk_id TEXT,
 CHECK((child_summary_id IS NULL) <> (child_chunk_id IS NULL)),
 PRIMARY KEY(scope_id,parent_id,ordinal),
 FOREIGN KEY(scope_id,parent_id) REFERENCES bc2_summary(scope_id,id),
 FOREIGN KEY(scope_id,child_summary_id) REFERENCES bc2_summary(scope_id,id),
 FOREIGN KEY(scope_id,child_chunk_id) REFERENCES bc2_chunk(scope_id,id)
);
CREATE TABLE bc2_fact (
 scope_id TEXT NOT NULL, id TEXT NOT NULL, subject TEXT NOT NULL, predicate TEXT NOT NULL,
 object_json TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('observation','inference','preference','decision','procedure')),
 valid_from INTEGER, valid_to INTEGER, recorded_at INTEGER NOT NULL,
 confidence REAL NOT NULL CHECK(confidence BETWEEN 0 AND 1),
 status TEXT NOT NULL CHECK(status IN ('candidate','verified','disputed','superseded','revoked')),
 supersedes_id TEXT, PRIMARY KEY(scope_id,id),
 CHECK(valid_to IS NULL OR valid_from IS NULL OR valid_to>valid_from),
 FOREIGN KEY(scope_id,supersedes_id) REFERENCES bc2_fact(scope_id,id)
);
CREATE TABLE bc2_fact_evidence (
 scope_id TEXT NOT NULL, fact_id TEXT NOT NULL, chunk_id TEXT NOT NULL,
 relation TEXT NOT NULL CHECK(relation IN ('supports','contradicts')),
 PRIMARY KEY(scope_id,fact_id,chunk_id,relation),
 FOREIGN KEY(scope_id,fact_id) REFERENCES bc2_fact(scope_id,id),
 FOREIGN KEY(scope_id,chunk_id) REFERENCES bc2_chunk(scope_id,id)
);
CREATE TABLE bc2_entity (
 scope_id TEXT NOT NULL REFERENCES bc2_scope(id), id TEXT NOT NULL,
 name TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY(scope_id,id)
);
CREATE TABLE bc2_edge (
 scope_id TEXT NOT NULL, id TEXT NOT NULL, from_id TEXT NOT NULL, to_id TEXT NOT NULL,
 relation TEXT NOT NULL, fact_id TEXT NOT NULL, PRIMARY KEY(scope_id,id),
 FOREIGN KEY(scope_id,from_id) REFERENCES bc2_entity(scope_id,id),
 FOREIGN KEY(scope_id,to_id) REFERENCES bc2_entity(scope_id,id),
 FOREIGN KEY(scope_id,fact_id) REFERENCES bc2_fact(scope_id,id)
);
CREATE TABLE bc2_embedding (
 scope_id TEXT NOT NULL, chunk_id TEXT NOT NULL, model_revision TEXT NOT NULL,
 dim INTEGER NOT NULL CHECK(dim>0), input_hash TEXT NOT NULL,
 index_generation INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','ready','failed','deleted')),
 vector_ref TEXT, PRIMARY KEY(scope_id,chunk_id,model_revision),
 FOREIGN KEY(scope_id,chunk_id) REFERENCES bc2_chunk(scope_id,id)
);
CREATE TABLE bc2_job (
 scope_id TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, session_id TEXT,
 idem_key TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('queued','running','done','failed','cancelled')),
 attempts INTEGER NOT NULL DEFAULT 0, lease_until INTEGER, expected_rev INTEGER,
 payload_json TEXT NOT NULL, created_at INTEGER NOT NULL, next_run_at INTEGER NOT NULL,
 PRIMARY KEY(scope_id,id), UNIQUE(scope_id,idem_key), FOREIGN KEY(scope_id,session_id) REFERENCES bc2_session(scope_id,id)
);
CREATE TABLE bc2_audit (
 scope_id TEXT NOT NULL REFERENCES bc2_scope(id), seq INTEGER NOT NULL,
 action TEXT NOT NULL, event_ref TEXT, at INTEGER NOT NULL,
 prev_hash TEXT, entry_hash TEXT NOT NULL, PRIMARY KEY(scope_id,seq)
);
CREATE INDEX bc2_event_time ON bc2_event(scope_id,occurred_at);
CREATE INDEX bc2_chunk_event ON bc2_chunk(scope_id,event_id);
CREATE INDEX bc2_fact_lookup ON bc2_fact(scope_id,subject,predicate,valid_from,valid_to);
CREATE INDEX bc2_job_ready ON bc2_job(scope_id,state,next_run_at);
```
</sql_schema>

## Indici e consistenza
- Schema di riferimento non sostituisce storage upstream v11: tabelle opzionali, migration ledger upstream-compatible. Procedure e simboli possono partire come fatti/segmenti versionati; aggiungere tabelle `bc2_procedure`, `bc2_symbol`, `bc2_symbol_edge`, `bc2_repo_snapshot`, `bc2_tombstone` nelle rispettive fasi, con scope FK, snapshot hash, versione e evidence. Non salvare segreti in payload_json.
- FTS: usa bind, escaped query DSL, join scope e visibilità. Indice separato per trust domain se timing/statistiche globali sono sensibili. Nessun testo restricted/excluded in FTS; il writer applica policy prima di insert. Per ACL fine-grained usare anche filtro per principal prima del ranking, non solo in output.
- DAG: validare via transazione stessa sessione/scope e child.generation < parent.generation; copertura leaf completa, ref immutabili, ordinali contigui, niente cicli. SQLite FK non esprime queste regole, quindi test e guard obbligatori.
- Indice ANN derivato e ricostruibile, outbox idempotente via bc2_job; pubblicare generation ready solo dopo flush, verificare scope e tombstone anche a query time. Crash tra commit SQL e ANN non perde originale; reconcile in startup.
- Backup con SQLite backup API, manifest SHA-256 e restore drill; snapshot del vettoriale opzionale. Log hash chain rileva alterazioni accidentali, non è firma contro attaccante che riscrive tutta la catena; checkpoint autenticato se minaccia lo richiede. Cancellazione autorizzata vince su append-only, purge e reindex controllati.

<sql_query>
```sql
SELECT c.id, bm25(bc2_fts) AS rank
FROM bc2_fts JOIN bc2_chunk c ON c.rowid=bc2_fts.rowid
JOIN bc2_event e ON e.scope_id=c.scope_id AND e.id=c.event_id
WHERE bc2_fts MATCH :escaped_query AND c.scope_id=:authorized_scope
AND e.visibility='indexable'
ORDER BY rank ASC,c.id ASC LIMIT :limit;
```
</sql_query>

BM25 FTS5: valori più bassi sono migliori; RRF usa la posizione, non il punteggio grezzo. La query è esempio per scope con accesso completo; autorizzazioni per principal e tombstone sono controlli aggiuntivi obbligatori in produzione.

L’implementazione sperimentale dello schema v4 del solo indice privato è descritta nell’[ADR 030](08-compressione-cache.md#adr-030--riassunti-estrattivi-locali). Test di riapertura, cancellazione e compatibilità in tests/bc2-dag.test.ts e tests/bc2-dag-wal.test.ts.

La coda di compattazione dell’indice privato v5 segue l’[ADR 031](08-compressione-cache.md#adr-031--ripresa-dei-lavori-di-compattazione). La chiave primaria di bc2_job incorpora la chiave idempotente del riassunto. La presenza del lease indica l’esecuzione, la sua assenza indica l’attesa. Un indice univoco parziale limita a uno i lease per sessione. Le righe completate vengono rimosse nello stesso commit del DAG. Lo schema di esempio generale resta separato.

## ADR 070 · Ripristino delle chiavi dei messaggi

R01. Il [lettore legacy](../../src/storage/ingest.ts), il [ripristino egress](../../src/storage/egress-block.ts) e il [recupero degli orari](../../src/storage/store.ts) devono poter ricostruire una chiave letterale che coincide con una proprietà ereditata. Si controllano le proprietà proprie e si scrive `__proto__` come dato enumerabile. Il [metodo condiviso](../../src/storage/identity.ts) mantiene il prototipo e l'ordine degli oggetti ordinari. Nessuna modifica a formato, digest, righe esistenti, kernel o guard. Il rollback del lettore può far scomparire di nuovo queste chiavi. Le [prove](../../tests/bc2-egress-index.test.ts) partono da dati già registrati. Rimangono da esaminare l'assegnazione iniziale nel kernel e gli identificativi in più parti.

Il [caso BPE](../../tests/bc2-proxy.test.ts) con due compressioni su ciascun protocollo verifica anche il ripristino con una nuova istanza dello store e senza tabelle legacy. L'autorità egress non è attivata per queste sessioni e i dati passano per il registro delle operazioni del proxy. Confrontati gli identificatori di blocco in ordine, il testo completo, le righe originali all'istante precedente alla compressione e il doppio verso dei riferimenti attivi. Prova testuale con provider locale e stesso processo. Il caso #3573 sul formato storico e le prove di terminazione del processo coprono condizioni diverse.

## ADR 071 · Riferimenti delle parti di un messaggio

R01 e R04. [Il registro](../../src/storage/egress-record.ts) conserva nel campo msgid il nome dell'elemento fornito dal client. Il campo partNum distingue le sue parti. Il nome interno è già codificato nel campo id dei byte registrati, anche quando il server assegna il numero e msgid rimane vuoto. Il [ripristino](../../src/storage/egress-block.ts) codifica la testa e le parti dal nome esplicito, oppure conserva direttamente il valore interno. La [ricerca storica](../../src/storage/egress-state.ts) applica la stessa distinzione e scarta una citazione se un aggiornamento rende ambigua l'identità. Invariati i limiti di lettura e l'esclusione delle righe ancora attive.

[Prova](../../tests/bc2-egress-index.test.ts) con cinque nomi, tra cui un suffisso letterale che coincide con quello di una parte e un identificativo senza nome del client. Confrontati in entrambi i versi i riferimenti e gli orari, poi le citazioni recuperabili dopo la rimozione dalla vista attiva. La correzione rilegge i dati senza migrazioni. I riferimenti già emessi da versioni precedenti non vengono riscritti. Il rollback può reintrodurre la doppia codifica.

## ADR 073 · Lettura delle parti aggiornate

R01 e R04. Nel registro SQLite solo l'inserimento contiene il numero della parte. L'aggiornamento identifica la riga tramite rid. La [lettura per ID](../../src/storage/store.ts) associa ogni inserimento al suo identificativo interno e usa tale associazione per gli aggiornamenti successivi della stessa riga. Mantiene l'ordine della richiesta e la deduplicazione, la separazione per sessione e i gruppi di 500 nomi. Tratta un ID vuoto o non canonico come assente. Le cancellazioni esplicite restano escluse, gli intervalli compattati restano leggibili. La tabella temporanea in memoria contiene al massimo un'associazione per inserimento nel gruppo letto. Nessuna modifica di schema, indici o scritture.

La [prova SQLite](../../tests/egress-web-content-hydration.test.ts) confronta i byte della testa, di una parte modificata e di una chiave letterale con lo stesso suffisso, prima e dopo compattazione e riapertura. Le righe prive di nome client richiedono un'identità distinta e non possono essere cercate tramite il nome vuoto comune. L'accesso web può ancora usare la finestra residente o lo snapshot allineato. Il rollback ripristina la lettura precedente con il rischio che un aggiornamento sostituisca il testo della testa.

## ADR 074 · Apertura di un messaggio attivo tramite riferimento

R01 e R04. Quando il client non fornisce un nome, la stessa impronta può comparire più volte nella stessa sessione. Nella [lettura del singolo messaggio](../../src/web/sessions-data.ts) la mappa dei riferimenti della sessione fornisce l'impronta attesa. Lo [store SQLite](../../src/storage/store.ts) usa la coppia sessione e rid della riga attiva, verifica l'ordinale della parte, l'inserimento originale, l'ultima operazione e l'uguaglianza dei byte fra copia e registro. Verifica infine che l'identificativo incorporato corrisponda esattamente all'atteso. La lettura non modifica lo stato e non ricerca il contenuto nelle righe ritirate. Restano separati il recupero da snapshot con marcatori verificati e la lettura legacy per identificativo stabile. Nessuna modifica alle risposte pubbliche, al kernel, agli indici o al formato dei dati.

La [prova di riapertura](../../tests/egress-web-content-hydration.test.ts) copre due sessioni con le stesse impronte e numeri, due occorrenze distinte, una parte, aggiornamenti, cancellazioni, copia alterata e inserimento mancante. La prova riguarda il testo aperto tramite un riferimento esplicito. Un elenco di anteprime costruito dai soli nomi non può distinguere in modo sicuro due occorrenze uguali. Il recupero dei contenuti storici senza un riferimento verificabile resta escluso. Rollback con il lettore precedente, che può segnalare erroneamente un messaggio attivo come mancante.

## ADR 091 · Identità dopo un rapporto di stato

R01. In modalità wire su Responses, Codex può rimandare il pannello di acp_status come messaggio assistant senza id prima di tool call e risultato. Il passaggio che tratta i messaggi vuoti è precedente alla rimozione del rapporto di stato. Il residuo di un singolo spazio invalidava la lista di identità dell’intero turno. Verificato sia con il client sia con la proiezione del kernel.

Nel [passaggio dei marcatori](../../src/marker/engine.ts) scartare il solo residuo senza id prodotto dalla rimozione effettiva di un marcatore, con singola parte output_text, struttura nota e nessun altro dato. Il [preparatore](../../src/server/prepare-responses.ts) conserva la posizione in presenza di envelope, identificatori espliciti o sequenze parallele già estratte. La compattazione avviene una sola volta. Invariati kernel, protocollo, tabelle, controllo egress e autorizzazioni. Il percorso plugin continua a rispettare le posizioni dichiarate. Con un messaggio reale senza id si conserva il rifiuto atomico 400, compreso il blocco prima dell’invio. [Prove](../../tests/bc2-responses-replay.test.ts). Altre forme non riconosciute restano nel flusso. Il rollback locale ripristina i due file di src alla versione 751d3572b senza migrazioni e reintroduce il rifiuto sul caso riprodotto.
