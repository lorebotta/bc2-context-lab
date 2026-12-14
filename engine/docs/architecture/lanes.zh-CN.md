# 模块：宿主车道（`src/agent` + `src/server/lane-decisions.ts`）

> [架构总览](../architecture.zh-CN.md) 的一个模块 · English: [lanes.md](./lanes.md) · 截至 2026-11-08，master

![宿主车道模块](./assets/lanes.zh-CN.svg)
（位图备选：[lanes.zh-CN.png](./assets/lanes.zh-CN.png)）

## 职责

对每个请求回答三个问题：谁把它带进来（哪个宿主、哪个插件）、它属于什么身份（会话、persona、消息）、它走哪条处理车道。`src/agent/` 是跑在**宿主进程内**的按宿主插件代码；服务端的 `lane-decisions.ts` 是单一裁决器。

可选的 ESM 子路径 `billion-context/bc2` 提供六个本地宿主函数。构建时生成 dist/index.js 及配套的 dist/index.d.ts。dsh 根导出和两个命令行别名保持不变。详见 [ADR 060](../bc2/13-api-integrazioni.md#adr-060--dichiarazioni-typescript)。

实验性的 [BC2 MCP 会话](../bc2/13-api-integrazioni.md) 由宿主单独启用。可信宿主将已授权的单个本地索引绑定到专用输入输出流。会话协商工具能力，读取期间复核授权，并限制消息大小、并发请求和写入。索引为每个请求保留授权、时限和版本检查。在返回工具结果或向输出流提交数据前，会话会再次检查权限，丢弃授权已撤销的结果和过期凭据。已提交的写入无法撤回。详见 [ADR 058](../bc2/13-api-integrazioni.md#adr-058--consegna-delle-risposte-mcp)。[预览启动器](../bc2/13-api-integrazioni.md#adr-087--anteprima-mcp-per-due-client)让 Codex CLI 和 Claude Code 在合成数据上发现四个只读工具。原有 CLI 和代理 MCP 绑定保持不变。

## 基本原理

- **一个请求 = 一条车道。** `lane-decisions.ts`（#3417）逐请求裁决、逐会话粘滞、只升不降（会话不会悄悄降级）。
- **闸门纪律。** 每个抑制/降级闸门必须正负双向断言——`tests/lane-decisions-matrix.test.ts` 里成对的行（#3617）。没有负向行的闸门按定义就是缺件。
- **身份只在信封。** 宿主 msgid 与盖章头走 bili 私有信封、入站即剥；永不出现在模型线上（msgid > 顺序 > hash，AGENTS.md #11）。

## 工作机制

**宿主插件（按宿主）。** dsh shim（divert anthropic-wire 回合；openai 形保持全量重发——#3433） · pi entry-walker（omp 复用同一批 entry） · opencode V1/V2 transform 钩子 · codex Responses-over-WebSocket · claude hook（lane token，#5095） · kimi / zcode 原生 TOML 车道 · workbuddy 配置文件车道（纯 wire，#7456）。每个宿主车道都有 `-native` 启动闸门；`native-intercept.ts` 把宿主 fetch 流量带归因头路由到代理。

**Pi Anthropic 兼容。** 对经 bili 路由的 Anthropic Messages 模型，Pi 插件在会话开始、模型选择和每回合开始前（原生启动完成后）通过宿主模型 API 设置会话级 `compat.supportsMessageThreads=false`。保留其他兼容设置与当前 thinking 等级，不重写共享模型目录或用户配置。Pi 发送全量请求，bili 仍执行正常压缩与工具流水线。原生 thread 增量在此不安全：Pi 计算历史指纹后，bili 传输层才改写历史。这是兼容协商，并非压缩前移实现。OMP 保留已有独立协商；未路由模型与插件关闭状态不变。恢复原生 threads 需要在宿主计算完整请求指纹之前完成压缩。兼容覆盖保留在已选会话模型上，直到下一次选择替换它；关闭路由不会反向修改该快照。若其他监听器选择了不同模型，进行中的兼容协商不会向该模型恢复 thinking 等级。

**身份与归因。** session id 逐字取自请求头（优先原生稳定 id，#280）。匿名流量走前缀亲和（`pfa-*`，首写者出处 #2879、simhash 链 #2265）。dsh persona 指纹是**证据白名单**（#1104/#2156）：只有被证明「一个 id 复用给多个 persona」的宿主才分叉到 `|sub:<fp>` 会话；某 id 下首个 system 锚定原始键，side 请求永不锚定（#2156/#2160）。注入坏状态经 `/__bili/status` 的 `attribution` 字段可见（#3581）。

**裁决器。** `lane-decisions.ts` 匹配请求形状 × 会话粘滞绑定（外加 #5643 底座车道的一行，正负成对），逐请求选出：增量 plugin-turn / v5 水位 / D-lane 快照渲染 / legacy 全量重发。

**处理车道。** 三条快车道见 [fastpaths 模块](./fastpaths.zh-CN.md)；legacy 全量重发是所有形状的默认、也是所有快车道的兜底安全网。

## 关键入口

`src/agent/plugin.ts`（x-bili-plugin 车道） · `src/agent/dsh-*` · `src/agent/pi*.ts` · `src/agent/opencode*.ts` · `src/agent/native-intercept.ts` · `src/server/lane-decisions.ts` · `src/launcher.ts`（`bili <client>` 姿态） · `tests/lane-decisions-matrix.test.ts`

## 相关

[fastpaths](./fastpaths.zh-CN.md) · [identity](./identity.zh-CN.md) · [pipeline](./pipeline.zh-CN.md) · [identity-channels](../identity-channels.zh-CN.md) · [msgid-infrastructure](../msgid-infrastructure.zh-CN.md)
