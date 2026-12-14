# Config, operazioni e osservabilità

Configurazione proposta, integrarla nel sistema upstream senza rompere knobs o semantica. Default: legacy mode, nuovi moduli off salvo gate e attivazione utente; budget guard in shadow/validated rollout prima di enforcement. SQLite local, nessun servizio esterno obbligatorio. Config con schema, valori invalidi rifiutati, precedence documentata file/env/CLI e redacted status. Nessun costo non autorizzato.

<json_config>
```json
{"bc2":{"enabled":false,"storage":{"mode":"local","writerQueueMax":128},"retrieval":{"mode":"exact","maxCandidates":100,"topK":20,"embedding":{"mode":"off"},"reranker":{"enabled":false}},"compaction":{"async":false,"maxPendingTokens":50000,"maxJobsPerSession":32,"maxRounds":4},"reasoning":{"enabled":false,"maxDepth":2,"maxCalls":6},"privacy":{"remoteAllowed":false},"telemetry":{"enabled":false,"includeContent":false},"native":{"enabled":false}}}
```
</json_config>

## Observability
- OpenTelemetry opzionale: trace ingest, snapshot, retrieval channels, rank/fetch, pack, tokenize, compaction queue/run/commit, verification, forward, stream. Metrics low cardinality: provider/model class, feature flags, cache hit/miss, TTFT, wall p50/p95/p99, LLM and local compute, token input/output/cached/reasoning, retries, compaction ratio, backlog, worker lag, db busy/WAL bytes, ANN ready, degraded, error, cost per resolved task. No raw prompts, query text, paths, secret or session id as labels. Hash IDs solo con threat assessment. Metrics sinks local by default.
- Health/doctor: schema/FTS availability, storage integrity, index generation, migrations/backup status, queue limits, provider caps, cache flags. Fail closed on ACL/integrity; degrade on optional ANN. Alerts for overflow attempt, stagnant queue, missing coverage, stale snapshot, disk low, cost threshold.
- Cross-platform CI Node LTS per upstream; npm distribution, optional native prebuild (se ADR), Windows/macOS/Linux fixtures. Verify clean install/uninstall, upgrade/downgrade, DB backup restore, plugin integration. Version schema and API, backwards-compatible additions, release gate upstream, canary flag rollout and rollback instructions. Never auto-update unreviewed.
- Storage capacity: one billion stored tokens is a scenario, not capacity proven; measure disk actual bytes, compression ratio, index overhead (N*dim*bytes), cache, build time, write amplification. E.g. 1M vectors x 768 x float32 = 3.072 GB decimal only vectors, excludes HNSW metadata. Start 10k/100k/1M chunks then streaming scale test; no resource-heavy run without consent. Disk quotas soft/hard, no deletion without policy, pause ingest safely with explicit error if can't persist.

Per le misure locali del prefisso e il calcolo dei tassi della cache per le sole ricevute disponibili vedere [ADR 034](08-compressione-cache.md#adr-034--prefisso-e-ricevute-della-cache-del-provider).

Per le tariffe esplicite per deployment e i tempi dei flussi associati vedere [ADR 035](08-compressione-cache.md#adr-035--prezzo-delle-ricevute-e-tempo-al-primo-testo). Esporre sempre il numero di ricevute valorizzate e di campioni di latenza rispetto ai tentativi osservati. Con [ADR 036](08-compressione-cache.md#adr-036--ricevute-per-tentativo-sse) un turno può produrre più ricevute. Non sommare questi dati al registro upstream.

[ADR 037](08-compressione-cache.md#adr-037--precedenza-limitata-del-preflight) descrive prioritizePreflight e i contatori di concessione degli slot. Per isolare completamente l'effetto sulle attese, separare i processi. Non dedurre latenze dai conteggi.

Per il budget adattivo delle prove vedere [ADR 041](07-budget-overflow.md#adr-041--budget-adattivo-delle-evidenze). Isolare il contesto della richiesta e usare contatori locali compatibili. Tenere il digest della richiesta all'interno dell'operazione. La stima del margine di inserimento va confrontata con il costo effettivo del payload finale.
