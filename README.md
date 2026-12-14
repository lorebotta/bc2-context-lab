# Billion Context 2.0

<p align="center"><a href="./README.md">English</a> | <a href="./README.it.md">Italiano</a></p>

<p align="center"><strong>Memory and context compression for AI agents</strong><br>
<em>Start in Codex. Pick up in Claude Code. Keep the reasoning behind your decisions.</em></p>

<p align="center"><sub>Local project memory · Source citations · Long conversations · 24 client adapters</sub></p>

<p align="center">
<a href="TESTING.md"><img src="https://img.shields.io/badge/status-early%20testing-6366f1?style=flat-square" alt="Early testing"></a>
<a href="https://github.com/lorebotta/bc2-context-lab/actions/workflows/checks.yml"><img src="https://github.com/lorebotta/bc2-context-lab/actions/workflows/checks.yml/badge.svg?branch=main" alt="Windows and Linux checks"></a>
<a href="#get-started"><img src="https://img.shields.io/badge/Node.js-24%20%7C%2026-388050?style=flat-square&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js 24 / 26"></a>
<a href="NOTICE"><img src="https://img.shields.io/badge/BC2-Apache%202.0-2868b2?style=flat-square" alt="BC2 · Apache 2.0"></a>
<a href="https://github.com/lorebotta"><img src="https://img.shields.io/badge/GitHub-lorebotta-181717?style=flat-square&amp;logo=github" alt="GitHub · lorebotta"></a>
<a href="https://github.com/lorebotta/bc2-context-lab/issues/new/choose"><img src="https://img.shields.io/badge/Feedback-share%20results-0f766e?style=flat-square" alt="Feedback"></a>
</p>

<p align="center"><code>git clone https://github.com/lorebotta/bc2-context-lab.git</code></p>

<p align="center">
<a href="https://claude.com/product/claude-code" title="Claude Code"><img src="https://cdn.simpleicons.org/claude/D97757" height="26" alt="Claude Code"></a>&nbsp;
<a href="https://github.com/openai/codex" title="Codex"><picture><source media="(prefers-color-scheme: dark)" srcset="https://api.iconify.design/simple-icons/openai.svg?color=white"><img src="https://api.iconify.design/simple-icons/openai.svg" height="26" alt="Codex"></picture></a>&nbsp;
<a href="https://opencode.ai" title="OpenCode"><picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.simpleicons.org/opencode/FFFFFF"><img src="https://cdn.simpleicons.org/opencode/000000" height="26" alt="OpenCode"></picture></a>&nbsp;
<a href="https://pi.dev" title="pi"><picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.simpleicons.org/pi/FFFFFF"><img src="https://cdn.simpleicons.org/pi/000000" height="26" alt="pi"></picture></a>&nbsp;
<a href="https://github.com/google-gemini/gemini-cli" title="Gemini CLI"><img src="https://cdn.simpleicons.org/googlegemini/8E75B2" height="26" alt="Gemini CLI"></a>&nbsp;
<a href="https://www.kimi.com" title="Kimi"><picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.simpleicons.org/kimi/FFFFFF"><img src="https://cdn.simpleicons.org/kimi/000000" height="26" alt="Kimi"></picture></a>&nbsp;
<a href="https://github.com/QwenLM/qwen-code" title="Qwen Code"><img src="https://cdn.simpleicons.org/qwen/6950EF" height="26" alt="Qwen Code"></a>&nbsp;
<a href="https://github.com/github/copilot-cli" title="GitHub Copilot CLI"><picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.simpleicons.org/githubcopilot/FFFFFF"><img src="https://cdn.simpleicons.org/githubcopilot/000000" height="26" alt="GitHub Copilot CLI"></picture></a>&nbsp;
<a href="https://www.trae.ai" title="TRAE"><img src="https://cdn.simpleicons.org/trae/32F08C" height="26" alt="TRAE"></a>&nbsp;
<a href="https://www.codebuddy.cn" title="CodeBuddy"><img src="https://cdn.simpleicons.org/codebuddy/6C4DFF" height="26" alt="CodeBuddy"></a>&nbsp;
<a href="https://www.minimax.io" title="MiniMax Code (mcode)"><img src="https://cdn.simpleicons.org/minimax/E73562" height="26" alt="MiniMax Code"></a>&nbsp;
<a href="https://www.deepseek.com" title="deepseek-harness (dsh)"><img src="https://cdn.simpleicons.org/deepseek/5786FE" height="26" alt="deepseek-harness"></a>&nbsp;
<a href="https://zed.dev" title="Zed"><img src="https://icons.duckduckgo.com/ip3/zed.dev.ico" height="26" alt="Zed"></a>&nbsp;
<a href="https://aider.chat" title="aider"><img src="https://raw.githubusercontent.com/Aider-AI/aider/main/aider/website/assets/icons/favicon-32x32.png" height="26" alt="aider"></a>&nbsp;
<a href="https://github.com/aaif-goose/goose" title="goose"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/aaif-goose/goose/main/documentation/static/img/logo_dark.png"><img src="https://raw.githubusercontent.com/aaif-goose/goose/main/documentation/static/img/logo_light.png" height="26" alt="goose"></picture></a>&nbsp;
<a href="https://omp.sh" title="omp (oh-my-pi, Stencil Labs)"><img src="https://omp.sh/favicon.svg" height="26" alt="omp"></a>
</p>

<p align="center"><a href="#get-started">Quick start</a> · <a href="#project-memory">Memory</a> · <a href="#compression-engine">Compression</a> · <a href="engine/docs/clients.md">Agents</a> · <a href="#feedback">Feedback</a></p>

---

## How it works

Yesterday you chose SQLite for the cache with Codex. Today you open Claude Code. Can it tell you **why** you chose SQLite?

![Codex saves a decision in local SQLite. Claude Code finds and reads the note in the same project.](assets/memory.en.svg)

**Across chats**, ask your agent to save a decision. A new session can search the project's notes and cite the original text, even when you switch agents.

**Within a long chat**, the compression engine lets the agent summarize a stretch of conversation and restore the original messages when it needs an exact detail.

> [!NOTE]
> Billion Context 2.0 is in early testing. Use memory on its own or [combine it with compression](#memory-and-compression) in Codex and Claude Code. [Test results](TESTING.md) · [Report an issue](https://github.com/lorebotta/bc2-context-lab/issues/new/choose)

## Get started

Use Node.js 24.24+ or 26.13.1+ on those release lines, with built-in SQLite, npm and Git. For live sessions, install your preferred AI client. Start in a project you trust. Client messages may use your account, transmit content to your provider and incur charges.

```sh
git clone https://github.com/lorebotta/bc2-context-lab.git
cd bc2-context-lab
```

### Test all 20 modules without an account

The [full experimental engine](engine) is included. The standalone memory command uses only part of it. To check the compiled API and run all 20 modules on local fixtures, use these commands from the repository root.

```sh
npm run setup:engine
npm run test:modules
```

[Module map and known gaps](MODULES.md) · [Share your results](https://github.com/lorebotta/bc2-context-lab/issues/new?template=modules.md) · [Compare real agent sessions](FEEDBACK.md)

## Memory and compression

To use both features in **Codex** or **Claude Code**, build the [compression engine](#compression-engine) once. Run the two clients one at a time, in the same project. The first can save notes. The second can only read them.

```sh
npm run setup:engine
node memory.mjs codex --compress --project "/absolute/path/to/my-project" --write
# After closing Codex
node memory.mjs claude --compress --project "/absolute/path/to/my-project"
```

Ask Codex to remember the SQLite decision [below](#project-memory). In a fresh Claude Code chat, ask for the original note. You can also switch the order. The client may ask you to approve individual tools.

This mode runs both MCP servers and routes model requests through the engine. Review the [proxy and storage settings](engine/docs/configuration.md) before starting. The proxy can store conversations and make billable requests. Use it only where permitted. On Windows the wrapper looks for the native executable in the standard global npm installation. For other locations set `BILI_CLIENT_BIN` to the absolute path of the selected client’s `.exe` for that launch.

### Analyze saved notes with your agent

Add `--analyze-notes` to make **bc2_analyze** available in Codex, Claude Code or the generated MCP config. It works independently of `--compress` and `--write`. After building the engine, you can combine all three in one launch.

```sh
node memory.mjs codex --project "/absolute/path/to/my-project" --compress --analyze-notes --write
```

Replace `codex` with `claude` for Claude Code. Omit `--write` for read-only access. After saving a few test notes, try this prompt.

> Check bc2_status for analyzeNotes. Use bc2_analyze with operation count, format list and two lines starting with “- ”, one for SQLite and one for cache. How many distinct notes mention both? Use find with the same revision and verify one match with bc2_load. Report any gaps.

Find returns up to 20 matches across three case-sensitive literals. Count checks up to 64 active notes and refuses partial totals. It counts notes, so repeating a word in one note counts once. [Examples and limits](MODULES.md#analyze-notes)

## Project memory

**1. Save a decision in Codex**

Project memory runs directly from source. No package install is required. Launch your client with the **same absolute project directory** each time. If you omit `--project`, the current directory determines the memory.

```sh
node memory.mjs codex --project "/absolute/path/to/my-project" --write
```

On Windows replace the path with a directory such as `"C:\Projects\MyApp"`. In the first chat, ask the agent to save one specific decision.

> Use bc2_remember to save this project decision as a note. We use SQLite for the offline cache because field laptops lose their connection. Return the note ID.

**2. Recall it in Claude Code**

Close that session. Open another agent in the same project in read-only mode.

```sh
node memory.mjs claude --project "/absolute/path/to/my-project"
```

> Search project memory for SQLite with bc2_search. Use bc2_load to read the matching source. Why did we choose it? Cite the reference and say if evidence is missing.

Compare the answer with the cited note. It should mention that the laptops lose their connection. You can also reverse the two clients or use the same one twice.

**Only remember a few words?** Ask for `bc2_search` with `mode: "adaptive"` and the query `cache SQLite`. It can find nearby keywords in either order. Check any `approximate` result against the note using `bc2_load` with its `ref` and `revision`. The default search looks for a phrase.

<details>
<summary>Client setup and available MCP tools</summary>

On Windows the direct launchers target the standard global npm installation of each CLI. For a different installation, use the configuration below. Claude Code uses a session-specific, strict MCP configuration. Codex may also load other configured tools.

| Tool | Purpose |
|---|---|
| `bc2_remember` | Append one unverified note. Only exposed with `--write`. A duplicate returns its existing ID. |
| `bc2_search` | Find matching references using phrase or adaptive search. |
| `bc2_load` | Retrieve source text by reference and revision, with byte offsets and SHA-256. |
| `bc2_pack` | Select cited text under a local byte-based budget. |
| `bc2_status` | Check note count, revision, capacity and write mode. |

</details>

The storage boundary is a project directory under one OS account. Write mode lets the connected agent append notes for the session. Review tool requests. The server does not capture whole chats or scan the project. Memory entries are untrusted evidence. Keep secrets and personal information out of notes and prompts. The credential screen cannot catch every sensitive string.

### Manage your notes

From the target directory use the absolute path to `memory.mjs`, or add the same `--project` argument to each command below.

```sh
node memory.mjs remember
node memory.mjs status
node memory.mjs list
node memory.mjs replace NOTE_ID --confirm
node memory.mjs forget NOTE_ID --confirm
```

`list` displays private note contents, IDs and timestamps. Check the ID before confirming a change. Both `remember` and `replace` ask for one line in the terminal.

**When a decision changes**, run `replace` with the old ID. A successful correction retires the old note and saves the new one under a fresh ID in the same transaction. Search again to refresh citations. If the new text matches the old note, nothing changes. If it matches a different note, the command refuses the change.

`forget` removes a note. Replacement and removal clear the old body in the active archive and retain a hash and deletion receipt. The agent has no MCP tool for either operation. Client histories, backups and previously sent text remain separate.

Moving the project can change its identity. If the project directory is replaced, or the memory server detects a change to the archive's identity or permissions, it refuses further requests. Check the directory and restart the client. Memory stays bound to the project selected at launch. Restart with the correct `--project` before switching workspaces.

The private directory `~/.bc2-context-lab` holds an **unencrypted** SQLite file per project. Protect the OS account and directory permissions. Do not share that directory or put it under version control. Limits are 512 active notes, 2,048 UTF-16 code units and 4,096 UTF-8 bytes per note, and 8,192 journal events. The search index lives in memory. The pack counter prices bytes and does not predict the final provider bill.

## Other MCP clients

```sh
node memory.mjs config --project "/absolute/path/to/my-project"
```

Copy the printed server entry into your client's local MCP configuration. Add `--write` to the command to generate a writable configuration. For clients with a different schema, use the printed command and argument array for a stdio server. Do not publish the output with your personal paths. Remove the entry or close the launched session to disconnect. Use a separate server for each project.

## Compression engine

![A selected range becomes a summary while recent messages stay visible. The proportions are illustrative.](assets/compression.en.svg)

The agent can use `compress` to summarize older messages and `decompress` to restore them on supported integrations. The model’s native window stays the same. [Proxy diagram](engine/docs/how-it-works.en.svg) · [Architecture](engine/docs/architecture.md) · [Source and tests](engine)

From the repository root, install the engine's locked dependencies and compile it. The setup command runs npm ci in `engine`, replacing any existing `engine/node_modules`, then builds the kernel, Pi subagents and proxy. The entry point runs this checkout with automatic updates disabled.

```sh
npm run setup:engine
node bili.mjs --help
```

In your project directory, point to the launcher in this checkout and choose one installed client.

```sh
node /path/to/bc2-context-lab/bili.mjs codex
# or
node /path/to/bc2-context-lab/bili.mjs claude
```

Inspect the [client documentation](engine/docs/clients.md) and [configuration](engine/docs/configuration.md) before first use. Some clients route HTTPS through a local certificate-based proxy. Others use a base URL rewrite. The proxy can see requests and responses, persist conversation data and trigger model calls for compression. Only use it with accounts, providers and networks where this is permitted.

| Integration | Client names accepted by the launcher |
|---|---|
| Coding assistants and editors | `codex`, `claude`, `pi`, `omp`, `opencode`, `aider`, `copilot`, `zed`, `kiro`, `amp`, `crush` |
| Provider and agent CLIs | `gemini`, `qwen`, `kimi`, `dsh`, `hermes`, `goose`, `iflow`, `mcode`, `antigravity`, `codebuddy`, `qoder`, `trae`, `jcode` |
| Other entry points | [OpenAI Chat and Responses, Anthropic Messages and Google wire contracts](engine/docs/wire-contracts.md) · [Plugins](engine/PLUGIN.md) · [Host APIs](engine/README.md) |

These are available adapters. Client versions and features differ. Without `--compress`, the memory launcher leaves model traffic unchanged. The compression launcher alone does not grant access to the project notes. Host-controlled features such as calibrated deployment budgets, embeddings, reasoning and routing require explicit configuration.

To return to normal use, close the launched client and start your usual client directly. Consult [lifecycle and storage](engine/docs/lifecycle.md) for existing proxy sessions and [project memory](#manage-your-notes) for the separate notes. Installing `billion-context` from npm selects the original upstream package.

With the optional `acp_retrieve` tool, large originals may be saved as plaintext files under the proxy’s state directory. Keep that directory private. After upgrading, retrieve older files again to get a session-specific path. [Storage details](TESTING.md#large-tool-results)

## Feedback

**Did your agent get the decision right?**

Run `node compare.mjs prompts` for two messages and a private answer key. The first message updates a release decision. The second asks for the current code and a detail the team never supplied.

1. Use the same two messages twice, once in your usual client and once with BC2. Use isolated projects and profiles, with a fresh chat for the second message in each project. Keep the model and settings fixed.
2. Score each run against the key. Include failures, elapsed time and costs if known. You can also use your own task with a verifiable answer.
3. Run `node compare.mjs` to make a local comparison table. [Review the method](FEEDBACK.md) and [share your results](https://github.com/lorebotta/bc2-context-lab/issues/new/choose). The command never sends feedback or calls a model.

<details>
<summary>Verification and limits</summary>

Run `npm test` at the root for isolated memory, MCP and retrieval tests. `npm run check:clients` exercises both installed CLIs in temporary profiles, including direct Codex tool calls with a synthetic note. No model prompt is submitted. The clients are native processes. For development, `npm ci --ignore-scripts` at the root provides TypeScript for `npm run typecheck`.

Early testing includes [offline checks on Windows and Ubuntu](https://github.com/lorebotta/bc2-context-lab/actions/runs/49220286797) with Node 24 and 26. On Windows, Codex CLI 0.171.0 and Claude Code 2.1.329 exchanged a randomized note in both directions with the proxy running and simulated providers. Each receiving session had read-only access to the project notes. [Test details](TESTING.md) · [Compatibility](engine/audit/compatibility.md) · [Roadmap](engine/docs/bc2/17-roadmap.md). Live model quality, cost savings, large-scale performance and parity across all clients remain open.

</details>

## Credits and licensing

BC2 development and integration by [@lorebotta](https://github.com/lorebotta). This fork uses [billion-context](https://github.com/ranxianglei/billion-context) and [acp-kernel](https://github.com/ranxianglei/acp-kernel) by ranxianglei, including the Pi subagent integration. Original BC2 contributions use [Apache 2.0](LICENSE). Upstream code retains its [original terms](engine/LICENSE), including the visible attribution requirement. See [NOTICE](NOTICE) and [third-party notices](engine/THIRD_PARTY_NOTICES).
