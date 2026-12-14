# Documentation Index

> All system documentation lives under `docs/`. The repo root keeps only four **core** entry files — `README.md`, `README.zh-CN.md`, `AGENTS.md`, `CHANGELOG.md` — and recognized community-maintained README translations (`README.<locale>.md`, e.g. `README.ja.md`, approved 2026-11-09, #6000). Former root doc paths keep one-line redirect stubs (scheduled for removal after 1–2 releases; tracked in [lifecycle §5](lifecycle.md#5-卫生记录)).
> Lazy-load procedures (architecture / env-vars / testing / release / git-pr): [reference/](../reference/README.md).

## Start here

| Doc | What it is |
|---|---|
| [README](../README.md) / [中文](../README.zh-CN.md) / [日本語](../README.ja.md) / [한국어](../README.ko.md) | Project entry: what it is, quickstart, architecture overview |
| [architecture](architecture.md) / [中文](architecture.zh-CN.md) / [日本語](architecture.ja.md) | **System architecture hub** (LIVE doc, owner ruling 2026-11-08): overall diagram + per-module pages, each with its own diagram — see `docs/architecture/` |
| [configuration](configuration.md) / [中文](configuration.zh-CN.md) / [日本語](configuration.ja.md) | Full configuration reference (generated from `website/config-reference/*.yaml` by `tools/gen-config-docs.mjs`; hand-written sections are drift-guarded) |
| [clients](clients.md) / [中文](clients.zh-CN.md) / [日本語](clients.ja.md) | Per-client integration deep dives: how each mode (launcher / `/bili/` / native plugin) wires traffic in |
| [how-it-works](how-it-works.en.svg) / [中文](how-it-works.zh-CN.svg) | One diagram: request flow + the injected context tools |
| [README](README.md) / [中文](README.zh-CN.md) / [日本語](README.ja.md) | Directory landing page: section map + the rules that keep this directory live |

## Identity & protocol

| Doc | What it is |
|---|---|
| [message-identity](message-identity.md) / [中文](message-identity.zh-CN.md) / [日本語](message-identity.ja.md) | Message identity doctrine: content hash as cross-turn join key, order > hash, msgid rung, snapshot render |
| [session-identity](session-identity.md) / [中文](session-identity.zh-CN.md) / [日本語](session-identity.ja.md) | Which session an *anonymous* request belongs to |
| [session-identity-resolution](session-identity-resolution.md) / [中文](session-identity-resolution.zh-CN.md) / [日本語](session-identity-resolution.ja.md) | Which *conversation* a known client session id belongs to (same id, different conversations) |
| [identity-channels](identity-channels.md) / [中文](identity-channels.zh-CN.md) / [日本語](identity-channels.ja.md) | Cross-client stable conversation+message id wiring (#5825): who carries identity in, where it is consumed |
| [client-session-ids](client-session-ids.md) | Operational roster: who carries a session id, how subagents behave, what bili trusts/derives/stamps (owner ruling 2026-11-22; no Chinese version) |
| [client-session-id-survey](client-session-id-survey.md) / [中文](client-session-id-survey.zh-CN.md) | Source-verified survey of upstream agents: who sends a session id on the wire, reuse semantics, how shared-id streams are distinguished (matrix + file:line evidence) |
| [msgid-infrastructure](msgid-infrastructure.md) / [中文](msgid-infrastructure.zh-CN.md) / [日本語](msgid-infrastructure.ja.md) | Where sessionid+msgid is produced, validated (six copies), pinned, and consumed |
| [msgid-protocol-convergence](proposals/msgid-protocol-convergence.md) / [中文](proposals/msgid-protocol-convergence.zh-CN.md) | **Proposal (architecture ruling)**: converge the five-generation message-identity protocol into one envelope protocol + three acquisition modes (client-push / wire-native / harvest) + one consumption chain + one fallback; retires the prior client carriers (PR #8279) |
| [opencode-responses-websocket](opencode-responses-websocket.md) / [中文](opencode-responses-websocket.zh-CN.md) / [日本語](opencode-responses-websocket.ja.md) | OpenCode V2 Responses-over-WebSocket integration (#1844) |
| [plugin-protocol](plugin-protocol.md) | Cooperative plugin protocol v2 (experimental) |
| [wire-contracts](wire-contracts.md) / [中文](wire-contracts.zh-CN.md) | WC ledger: permanent upstream wire constraints behind the declared custom-wire endpoints (#1295); entries are never deleted, only superseded |

## Engineering & operations

| Doc | What it is |
|---|---|
| [technical-notes](technical-notes.md) / [中文](technical-notes.zh-CN.md) / [日本語](technical-notes.ja.md) | Large compendium of mechanism deep-dives (wire behavior, compression modes, fastpaths) |
| [lifecycle](lifecycle.md) | Transition-switch ledger / retirement inventory / hygiene record (CI-enforced `BILI_*` coverage) |
| [auto-merge-guardrails](auto-merge-guardrails.md) | Evidence appendix behind §7 of `AGENTS.md` (AI auto-dev review history) |
| [unified-loop-spec](unified-loop-spec.md) | Historical design: unified compress-loop spec (implemented; code is the source of truth) |
| [PR #6785 in depth](pr-6785-unified-storage-and-flows.md) / [中文](pr-6785-unified-storage-and-flows.zh-CN.md) | Review-grade walkthrough of PR #6785: unified-storage tables (schema v12) / implementation logic / per-turn data flow / full switch ledger + measured validation (#5874/#7064/#7398/#4491) + round 2: op-log canonical numbering, lazy projection, window re-anchor, resident perf gate (KDD #23) |
| [egress block flow](egress-block-flow.md) / [中文](egress-block-flow.zh-CN.md) | Block canonical history + checkpoint retirement (#7577): `egress_block_flow`/`egress_block_state` tables, kstate sidecar, point-fork, kstate trim |
| [egress plane](egress-plane.md) / [中文](egress-plane.zh-CN.md) | The egress plane one-stop: design lineage (#7439→#7581→#7617), dual clocks, identity consolidation, switch dependency + on/off resolution order, operator runbook |
| [deprecations](deprecations.md) / [中文](deprecations.zh-CN.md) | Retirement register: l1 placeholder, conversations, D-lane trigger conditions, msgid switch removals, physical DROP batch |

## BC2 local specifications (Italian originals retained for traceability)

- [bc2/00-indice.md](bc2/00-indice.md)
- [bc2/01-obiettivi.md](bc2/01-obiettivi.md)
- [bc2/02-audit-upstream.md](bc2/02-audit-upstream.md)
- [bc2/03-decisione-linguaggio.md](bc2/03-decisione-linguaggio.md)
- [bc2/04-architettura.md](bc2/04-architettura.md)
- [bc2/05-schema-db.md](bc2/05-schema-db.md)
- [bc2/06-regole-business.md](bc2/06-regole-business.md)
- [bc2/07-budget-overflow.md](bc2/07-budget-overflow.md)
- [bc2/08-compressione-cache.md](bc2/08-compressione-cache.md)
- [bc2/09-retrieval.md](bc2/09-retrieval.md)
- [bc2/10-memoria-cognitiva.md](bc2/10-memoria-cognitiva.md)
- [bc2/11-code-intelligence.md](bc2/11-code-intelligence.md)
- [bc2/12-ragionamento-verifica.md](bc2/12-ragionamento-verifica.md)
- [bc2/13-api-integrazioni.md](bc2/13-api-integrazioni.md)
- [bc2/14-sicurezza.md](bc2/14-sicurezza.md)
- [bc2/15-operazioni.md](bc2/15-operazioni.md)
- [bc2/16-benchmark-test.md](bc2/16-benchmark-test.md)
- [bc2/17-roadmap.md](bc2/17-roadmap.md)
- [bc2/18-ricerca-fonti.md](bc2/18-ricerca-fonti.md)
- [bc2/19-tracciabilita.md](bc2/19-tracciabilita.md)
- [bc2/20-limiti-e-verifica.md](bc2/20-limiti-e-verifica.md)
- [bc2/21-validazione-pacchetto.md](bc2/21-validazione-pacchetto.md)
- [bc2/originale/00-manifest.md](bc2/originale/00-manifest.md)
- [bc2/originale/01-righe-0001-0016.md](bc2/originale/01-righe-0001-0016.md)
- [bc2/originale/02-righe-0017-0028.md](bc2/originale/02-righe-0017-0028.md)
- [bc2/originale/03-righe-0029-0032.md](bc2/originale/03-righe-0029-0032.md)
- [bc2/originale/04-righe-0033-0036.md](bc2/originale/04-righe-0033-0036.md)
- [bc2/originale/05-righe-0037-0040.md](bc2/originale/05-righe-0037-0040.md)
- [bc2/originale/06-righe-0041-0044.md](bc2/originale/06-righe-0041-0044.md)
- [bc2/originale/07-righe-0045-0048.md](bc2/originale/07-righe-0045-0048.md)
- [bc2/originale/08-righe-0049-0096.md](bc2/originale/08-righe-0049-0096.md)
- [bc2/originale/09-righe-0097-0175.md](bc2/originale/09-righe-0097-0175.md)
- [bc2/originale/10-righe-0176-0260.md](bc2/originale/10-righe-0176-0260.md)
- [bc2/originale/11-righe-0261-0277.md](bc2/originale/11-righe-0261-0277.md)
- [bc2/originale/12-righe-0278-0281.md](bc2/originale/12-righe-0278-0281.md)
- [bc2/originale/13-righe-0282-0324.md](bc2/originale/13-righe-0282-0324.md)
- [bc2/originale/14-righe-0325-0350.md](bc2/originale/14-righe-0325-0350.md)
- [bc2/originale/15-righe-0351-0360.md](bc2/originale/15-righe-0351-0360.md)
- [bc2/originale/16-righe-0361-0364.md](bc2/originale/16-righe-0361-0364.md)
- [bc2/originale/17-righe-0365-0368.md](bc2/originale/17-righe-0365-0368.md)
- [bc2/originale/18-righe-0369-0402.md](bc2/originale/18-righe-0369-0402.md)
- [bc2/originale/19-righe-0403-0422.md](bc2/originale/19-righe-0403-0422.md)
- [bc2/originale/20-righe-0423-0448.md](bc2/originale/20-righe-0423-0448.md)
- [bc2/originale/21-righe-0449-0457.md](bc2/originale/21-righe-0449-0457.md)
- [bc2/originale/22-righe-0458-0479.md](bc2/originale/22-righe-0458-0479.md)
- [bc2/originale/23-righe-0480-0483.md](bc2/originale/23-righe-0480-0483.md)
- [bc2/originale/24-righe-0484-0535.md](bc2/originale/24-righe-0484-0535.md)
- [bc2/originale/25-righe-0536-0620.md](bc2/originale/25-righe-0536-0620.md)
- [bc2/originale/26-righe-0621-0647.md](bc2/originale/26-righe-0621-0647.md)
- [bc2/originale/27-righe-0648-0729.md](bc2/originale/27-righe-0648-0729.md)
- [bc2/originale/28-righe-0730-0781.md](bc2/originale/28-righe-0730-0781.md)
- [bc2/originale/29-righe-0782-0791.md](bc2/originale/29-righe-0782-0791.md)
- [bc2/originale/30-righe-0792-0807.md](bc2/originale/30-righe-0792-0807.md)
- [bc2/originale/31-righe-0808-0811.md](bc2/originale/31-righe-0808-0811.md)
- [bc2/originale/32-righe-0812-0825.md](bc2/originale/32-righe-0812-0825.md)
- [bc2/originale/33-righe-0826-0910.md](bc2/originale/33-righe-0826-0910.md)
- [bc2/originale/34-righe-0911-0915.md](bc2/originale/34-righe-0911-0915.md)
- [bc2/originale/35-righe-0916-0977.md](bc2/originale/35-righe-0916-0977.md)
- [bc2/originale/36-righe-0978-1003.md](bc2/originale/36-righe-0978-1003.md)
- [bc2/originale/37-righe-1004-1013.md](bc2/originale/37-righe-1004-1013.md)
- [bc2/originale/38-righe-1014-1032.md](bc2/originale/38-righe-1014-1032.md)
- [bc2/originale/39-righe-1033-1036.md](bc2/originale/39-righe-1033-1036.md)
- [bc2/originale/40-righe-1037-1060.md](bc2/originale/40-righe-1037-1060.md)
- [bc2/originale/41-righe-1061-1065.md](bc2/originale/41-righe-1061-1065.md)
