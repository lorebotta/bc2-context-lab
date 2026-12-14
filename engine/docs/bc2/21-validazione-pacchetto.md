# Validazione del pacchetto

- Ricostruzione byte-per-byte dell'allegato: PASS, 41 segmenti, SHA-256 `689314f4ef838b719bbf8af7accd46cfd826c1e9dcd3c2be6245031b4a0d3ddf`.
- Schema SQL di esempio: PASS su SQLite 3.46.1 in memoria; creazione schema, insert in due scope, query FTS con filtro scope, delete trigger, foreign_key_check. Non è test di sicurezza del prodotto né migrazione upstream. Il test copre solo un filtro scope per query; ACL reali e test cross-scope end-to-end sono da implementare.
- Tag XML standalone nei documenti numerati: coppie bilanciate, PASS. Non sono file XML completi; SQL/JSON sono blocchi Markdown.
- Nessun benchmark BC2 o build upstream eseguito; non è codice implementato.
