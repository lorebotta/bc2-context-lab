# Regole di dominio e consistenza

- Identità: separare session identity, host msgid e canonical id upstream. Mappatura stabile, mai riutilizzare id, conservare checkpoint, refs morte e ordine; idempotenza ingest per scope/sessione/seq + hash. Stesso ID e hash diverso = conflitto, non overwrite.
- L'archivio originale autorizzato è immutabile salvo cancellazione/retention esplicita. Un summary non sostituisce l'originale; conserva hash, ref, timestamp, modello/prompt/versioni, coverage. Verifica lettura prima di pubblicare ref.
- Tool-call/result atomici, anche parallel calls; mai tagliare JSON argomenti o blocchi signed reasoning, media o aree non comprimibili. Solo foldability upstream. Recupero granulare restituisce testo come dato, non reinserisce arbitrariamente mezzo messaggio di protocollo.
- Snapshot: read revision R; lavoro asincrono fuori transazione; writer confronta revision e source hash, registra artefatti + ledger in transazione; se stale ricalcola limitatamente. Per append nuovi turni su segmenti sealed, consenti rebase solo se coverage e hash invariati e formalmente verificati.
- Concorrenza: lease per job con timeout e heartbeat, retries limitati, idempotency key (scope/session/range/hash/prompt/model). Un solo commit per chiave; crash recovery rilascia lease scadute e riprende dalla source of truth. No attese LLM dentro transazione.
- Contraddizioni: due fatti discordanti non si fondono; status disputed/superseded, evidence e intervalli validità. Correzione esplicita dell'utente aggiorna decisione, non cambia storico. Una fonte fattuale affidabile può contraddire ipotesi dell'assistente ma non autorizza azioni.
- Cache: non riordinare o editare prefix stabile per retrieval salvo overflow, ACL, revoca o correttezza; regola di sicurezza prevale sempre. Costi e token budget contabilizzati per task, inclusi embedding e subcall.
- Fallback: timeout ANN/reranker/LLM -> lexical/exact e indicazione degraded; storage integrità/ACL sconosciuta -> fail closed; nessuna iniezione senza prova di autorizzazione. Errori tipizzati `BUDGET_EXCEEDED`, `NO_MATCH`, `SCOPE_DENIED`, `STALE_REVISION`, `SOURCE_GONE`, `PROVIDER_LIMIT`, `INDEX_DEGRADED`, `INTEGRITY_ERROR`, `CANCELLED`.

<invariants>
I1 roundtrip(ref) = authorized original bytes or explicit tombstone/error
I2 refs never reused; scope isolation in every layer
I3 compressed coverage preserves order, atomic units and original availability
I4 send only if budget passes; every emergency iteration shrinks or terminates
I5 summary/derived fact cannot acquire instruction authority
I6 no success response on incomplete or unverifiable commit
</invariants>
