---
name: Agent results and feedback
about: Compare the same task with and without Billion Context 2.0
title: "[Feedback] "
---

English and Italian welcome. Do not paste credentials, private prompts, note contents, local paths or raw logs.

**Environment** OS, Node, BC2 commit, client and model versions

**Mode** Project memory, compression, native plugin or host API

**Task** Describe a reproducible task using anonymized inputs. Which details mattered?

You can paste the summary from `node compare.mjs` instead of filling out the table. Review the numbers before sharing. Leave out the private answer key and individual runs.

| Measure | Usual client | With BC2 |
|---|---|---|
| Correct details recovered | | |
| Missing or invented details | | |
| Time to finish | | |
| Input / output tokens if available | | |
| Cost if available | | |

**What changed?** Did the agent use the right source? Did it retain a stale decision? Did your session resume correctly?

**Failures and suggestions** What would you change first?
