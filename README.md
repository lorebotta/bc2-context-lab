<div align="center">

# Billion Context 2.0

**Keep working across long conversations. Carry decisions from one agent to the next.**

Context compression · Persistent project memory · Source retrieval · Agent integrations

**Early testing** · [Italiano](README.it.md) · [Agent guide](engine/docs/clients.md) · [Architecture](engine/docs/architecture.md) · [Feedback](https://github.com/lorebotta/bc2-context-lab/issues/new/choose)

Maintained by [@lorebotta](https://github.com/lorebotta) · Independent fork of [billion-context](https://github.com/ranxianglei/billion-context) with [acp-kernel](https://github.com/ranxianglei/acp-kernel)

</div>

Start a task in Codex, save the design decision, then ask Claude Code to recover it in a fresh conversation. For longer sessions, run your agent through the local compression engine. Search and load the supporting text when details matter.

| What you want | Where to start |
|---|---|
| Keep decisions across chats and agents | [Project memory](#project-memory) stores notes you choose to save in a local SQLite database. |
| Fit a longer conversation into a model window | [Compression engine](#compression-engine) runs the agent through the local proxy or a supported native integration. |
| Connect a different agent | [MCP configuration](#other-mcp-clients) uses local standard input and output. |
| Build on the system | [Engine source](engine) includes the kernel, proxy, native plugins, BC2 modules, tests, audit and benchmark tools. |

## Get started

Use Node.js 24.24 or 26.13 with built-in SQLite, Git and an installed AI client. Start in a project you trust. Client messages may use your account, transmit content to your provider and incur charges.

```sh
git clone https://github.com/lorebotta/bc2-context-lab.git
cd bc2-context-lab
```

## Project memory

This part runs directly from source. No package install is required. Launch your client with the **same absolute project directory** each time. If you omit `--project`, the current directory determines the memory.

```sh
node memory.mjs codex --project "/absolute/path/to/my-project" --write
```

On Windows replace the path with a directory such as `"C:\Projects\MyApp"`. In the first chat, ask the agent to save one specific decision.

> Use bc2_remember to save this project decision as a note. We use SQLite for the offline cache because field laptops lose their connection. Return the note ID.

Close that session. Open another agent in the same project in read-only mode.

```sh
node memory.mjs claude --project "/absolute/path/to/my-project"
```

> Search project memory for SQLite with bc2_search. Use bc2_load to read the matching source. Why did we choose it? Cite the reference and say if evidence is missing.

The order of clients is interchangeable. On Windows the direct launchers target the standard global npm installation of each CLI. For a different installation, use the configuration below. Claude Code uses a session-specific, strict MCP configuration. Codex may also load other configured tools.

| Tool | Purpose |
|---|---|
| `bc2_remember` | Append one unverified note. Only exposed with `--write`. A duplicate returns its existing ID. |
| `bc2_search` | Find matching references using phrase or adaptive search. |
| `bc2_load` | Retrieve source text by reference and revision, with byte offsets and SHA-256. |
| `bc2_pack` | Select cited text under a local byte-based budget. |
| `bc2_status` | Check note count, revision, capacity and write mode. |

The storage boundary is a project directory under one OS account. Write mode lets the connected agent append notes for the session. Review tool requests. The server does not capture whole chats or scan the project. Memory entries are untrusted evidence. Keep secrets and personal information out of notes and prompts. The credential screen cannot catch every sensitive string.

### Manage your notes

From the target directory use the absolute path to `memory.mjs`, or add the same `--project` argument to each command below.

```sh
node memory.mjs remember
node memory.mjs status
node memory.mjs list
node memory.mjs forget NOTE_ID --confirm
```

`remember` reads one line from an interactive terminal. `list` displays private note contents, IDs and timestamps. Check the ID before confirming removal. The agent has no deletion tool. Deletion clears the local note body and preserves a hash and deletion receipt. Client histories, backups and previously sent text remain separate. Moving the project can change its identity.

The private directory `~/.bc2-context-lab` holds an **unencrypted** SQLite file per project. Protect the OS account and directory permissions. Do not share that directory or put it under version control. Limits are 512 active notes, 2,048 UTF-16 code units and 4,096 UTF-8 bytes per note, and 8,192 journal events. The search index is rebuilt in memory on reads. The pack counter prices bytes and does not predict the final provider bill.

## Other MCP clients

```sh
node memory.mjs config --project "/absolute/path/to/my-project"
```

Copy the printed server entry into your client's local MCP configuration. Add `--write` to the command to generate a writable configuration. For clients with a different schema, use the printed command and argument array for a stdio server. Do not publish the output with your personal paths. Remove the entry or close the launched session to disconnect. Use a separate server for each project.

## Compression engine

From the repository root, install the engine's locked dependencies and compile it. The setup command runs npm ci in `engine`, replacing any existing `engine/node_modules`, then builds the kernel, Pi subagents and proxy. The entry point runs this checkout with automatic updates disabled.

```sh
npm run setup:engine
node bili.mjs --help
node bili.mjs codex
# Or choose another installed client
node bili.mjs claude
```

From another project, use the absolute path to `bili.mjs`. Inspect the [client documentation](engine/docs/clients.md) and [configuration](engine/docs/configuration.md) before first use. Some clients route HTTPS through a local certificate-based proxy. Others use a base URL rewrite. The proxy can see requests and responses, persist conversation data and trigger model calls for compression. Only use it with accounts, providers and networks where this is permitted.

| Integration | Client names accepted by the launcher |
|---|---|
| Coding assistants and editors | `codex`, `claude`, `pi`, `omp`, `opencode`, `aider`, `copilot`, `zed`, `kiro`, `amp`, `crush` |
| Provider and agent CLIs | `gemini`, `qwen`, `kimi`, `dsh`, `hermes`, `goose`, `iflow`, `mcode`, `antigravity`, `codebuddy`, `qoder`, `trae`, `jcode` |
| Other entry points | [OpenAI Chat and Responses, Anthropic Messages and Google wire contracts](engine/docs/wire-contracts.md) · [Plugins](engine/PLUGIN.md) · [Host APIs](engine/README.md) |

These are available adapters. Client versions and features differ. **Memory and compression are separate entry points.** The memory launcher alone leaves model traffic unchanged. The compression launcher alone does not grant access to the project notes. Host-controlled features such as calibrated deployment budgets, embeddings, reasoning and routing require explicit configuration. The project does not enlarge a model's native context window.

To return to normal use, close the launched client and start your usual client directly. Consult [lifecycle and storage](engine/docs/lifecycle.md) for existing proxy sessions and [project memory](#manage-your-notes) for the separate notes. Installing `billion-context` from npm selects the original upstream package.

## Does it help your agent?

Choose an actual task with an answer you can verify. Keep the model, version, settings and prompt identical. Start a fresh conversation each time and disable other memory sources where possible.

1. Run the task in the ordinary client without BC2. Record correct decisions, missing details, time and reported token usage.
2. Repeat with project memory enabled. Check the retrieved evidence and count unsupported claims. For long chats compare the compression launcher separately.
3. [Share the results](https://github.com/lorebotta/bc2-context-lab/issues/new/choose). Include failures and your client version. Remove private text, local paths and credentials.

### Verification and limits

Run `npm test` at the root for isolated memory, MCP and retrieval tests. `npm run check:clients` exercises both installed CLIs in temporary profiles, including direct Codex tool calls with a synthetic note. No model prompt is submitted. The clients are native processes. For development, `npm ci --ignore-scripts` at the root provides TypeScript for `npm run typecheck`.

Early testing on Windows x64 includes Node 24 and 26, Codex CLI 0.171.0, Claude Code 2.1.329 and 239 targeted engine tests. The clients saved, searched and retrieved notes in controlled runs. Claude Code recovered the exact note in a separate read-only session using a simulated provider. [Test details](TESTING.md) · [Compatibility](engine/audit/compatibility.md) · [Roadmap](engine/docs/bc2/17-roadmap.md). Live model quality, cost savings, large-scale performance and parity across all clients remain open.

## Credits and licensing

BC2 development and integration by [lorebotta](https://github.com/lorebotta). This fork uses [billion-context](https://github.com/ranxianglei/billion-context) and [acp-kernel](https://github.com/ranxianglei/acp-kernel) by ranxianglei, including the Pi subagent integration. Original BC2 contributions use [Apache 2.0](LICENSE). Upstream code retains its [original terms](engine/LICENSE), including the visible attribution requirement. See [NOTICE](NOTICE) and [third-party notices](engine/THIRD_PARTY_NOTICES).
