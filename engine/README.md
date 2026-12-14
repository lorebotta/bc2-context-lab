# Billion Context 2.0 engine

This is the engine source for [Billion Context 2.0](../README.md), maintained by [lorebotta](https://github.com/lorebotta). Early testing. This project uses [billion-context](https://github.com/ranxianglei/billion-context) and [acp-kernel](https://github.com/ranxianglei/acp-kernel) by ranxianglei. The original source baseline is `935d3ae3255da49070e7916de7e779a2847b4fe7`. See [LICENSE](LICENSE), [NOTICE](NOTICE), [kernel/LICENSE](kernel/LICENSE) and [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).

## Quickstart

Run these commands **from this directory** using Node 24.24 or 26.13 and npm.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
node ../bili.mjs --help
node --import ./audit/preload-local.mjs audit/mcp-smoke.mjs
```

For regular use, run the launcher by absolute path from your project. Follow the [root guide](../README.md) for client routing, memory and rollback. Installing the registry package or using the links in [upstream's README](README.upstream.md) selects the original project. The upstream version number, release automation, benchmarks and marketing claims describe that project. The nested package is private to prevent accidental npm publication.

## Developer map

| Area | Source and entry point |
|---|---|
| Client launch, protocol conversion and compression | [Launcher](src/launcher.ts), [proxy](src/server), [compression kernel](kernel), [native integrations](src/agent), [plugin protocol](docs/plugin-protocol.md) |
| Budget enforcement and recovery | [Orchestrator](src/bc2/cognitive/orchestrator.ts), [tokenizer](src/bc2/cognitive/byte-bpe.ts), [budget tests](tests/bc2-budget.test.ts) |
| Long-term memory and search | [Index](src/bc2/retrieval/hybrid-search.ts), [memory](src/bc2/memory), [privacy](src/bc2/security), [compaction](src/bc2/compression) |
| Code navigation and reasoning | [Repository index](src/bc2/code-intelligence), [reasoning](src/bc2/reasoning), [planning](src/bc2/cognitive) |
| Evaluation | [Comparison API](src/bc2/evaluation), [test harness](tests), [benchmark runners](benchmarks/release), [Rust experiment](audit/literal-rust) |

After building, `dist/index.js` exports `createContextOrchestrator`, `createByteBpeCounter`, `openContextIndex`, `restoreContextIndex`, `openRepositoryIndex` and `compareContextRuns`. See the [integration contracts](docs/bc2/13-api-integrazioni.md), [host example](audit/host-roundtrip.mjs), [architecture](docs/architecture.md) and [20-module map](docs/bc2/04-architettura.md). Advanced features require a host to supply scopes, consent, counters and deployment limits. The standalone memory server in the repository root uses a directly runnable TypeScript subset of this code with a separate project archive.

## Verification

From the top-level checkout, follow the [20-module guide](../MODULES.md) to exercise the compiled host API and check function calls across the engine. The commands below run from the engine directory.

```sh
npm run typecheck
node --import ./audit/preload-local.mjs --import ./tests/preload-test-env.mjs --import tsx --test --test-concurrency=4 --test-timeout=90000 tests/bc2-proxy.test.ts tests/bc2-fold-wal.test.ts tests/egress-fold-atomic.test.ts
```

Use the isolated tests above before trying a live provider. Model calls and third-party benchmark runners can transmit data and incur charges. The [compatibility notes](audit/compatibility.md) and [historical audit](audit/README.md) are development records. Some reports require earlier private Git revisions, optional solvers or external datasets. Historical checks that rely on the original fork history cannot be reproduced from this source snapshot alone. The Rust prototype remains isolated after a measured regression.
