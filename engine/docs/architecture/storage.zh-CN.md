# 模块：统一存储（`src/persist.ts` + `src/storage/`）

> [架构总览](../architecture.zh-CN.md) 的一个模块 · English: [storage.md](./storage.md) · 截至 2026-11-08，master，schema v11

![统一存储模块](./assets/storage.zh-CN.svg)
（位图备选：[storage.zh-CN.png](./assets/storage.zh-CN.png)）

## 职责

进程重启后必须存活的东西，全部进**一个** SQLite 文件：会话、消息行、内容、压缩块与 ref 账本、检查点、notice store 与会话扩展用的 kv_store、媒体。`src/persist.ts` 是旧会话文件门面（StateStore 封装、EPERM 告警层）；`src/storage/` 是统一的行级存储。

## 基本原理

**BC2 冷加载。** [首次仅记录提交](../bc2/07-budget-overflow.md#adr-079--sequenze-dello-snapshot-di-riapertura)核对同一 SQLite 读事务中取得的消息与块序号。序号仅绑定到内存中的会话实例。重建不完整时仍可展示视图，但不能据此批准首次 BC2 写入。若有并发变更，需重新加载。显式重新锚定及已启用强约束的请求仍沿用各自的规则。

**用量诊断。** 写入事件或派生统计失败以及重放结果均不记录会话标识或驱动错误详情。重放成功时只记录行数和折叠数。[告警规则](../bc2/14-sicurezza.md#adr-085--diagnostica-dei-consumi)也适用于未启用 BC2 的情况。

**BC2 待提交折叠。** [会话池](../bc2/07-budget-overflow.md#adr-080--compressioni-in-attesa-e-memoria-residente)将待写入事件和校验摘要计入内存估算。淘汰与会话文件清理会跳过该实例，直到对应的 SQLite 写入成功。容量不足时可拒绝新会话，原会话仍可在版本相符时重试。进程重启后恢复最近持久化的状态。若待提交回执已过期，受信任的本地调用方可对空闲实例发起[显式恢复](../bc2/07-budget-overflow.md#adr-084--recupero-esplicito-della-sessione-residente)。调用方保留旧实例以供本地核对。只有通过验证的 SQLite 视图进入会话池。首次写入时复核两个游标。

**可选 BC2 代码索引。** [openRepositoryIndex](../bc2/23-indice-codice.md) 将私有内存目录绑定到已授权会话及宿主提供的仓库、提交和工作区哈希。受信任的宿主提供编译器及逐文件许可。仅解析获准的本地 TS/JS 文件，相对命名导入与直接调用组成受限语法图，未作语义解析。正向与反向遍历最多两层。分页读取保留 UTF-8 边界，提供每页和整个声明的校验和。每次查找先验证快照和文件权限，再匹配符号。返回引用或有限长度片段前核对原文件字节。

**BC2 实验索引。** 显式调用 [openContextIndex](../bc2/22-indice-locale.md) 会固定宿主授权，并为单个项目和会话打开独立数据库。默认为内存模式，受信任的宿主可选择使用独占 WAL 文件和 FULL 同步。重新打开时，先验证架构、外键、版本、哈希链、FTS 原始字节、分块边界及 FTS 完整性。拒绝不兼容或已损坏的数据库。可通过 Node SQLite 原生备份接口生成经验证的快照。恢复仅使用新目标，验证前后都要确认宿主提供的清单仍然有效。宿主确认删除时消耗一次性预览，首次删除会添加 v2 删除记录，并在同一事务中清理分块及 FTS。读取每份原文前核对版本。物理残留、原文删除及旧备份撤销由宿主管理。没有应用层加密或自动修复。宿主提供不可变原文。事件摘要、UTF-8 范围、FTS5 文本和版本在同一事务写入。搜索绑定字面短语，按 BM25 和稳定引用排序。可选自适应模式通过加权倒数排名融合区分大小写的子串扫描和 BM25 列表。带标点的查询默认要求字面匹配。宿主可以允许本地编码器处理含省音符号的语句。独立可选的拼写回退仅在未命中时执行一次 FTS 查询，最多验证三种带锚点的变体。如有歧义或候选池已满则放弃，并在回执及证据包中标记近似匹配。匹配跨越同一事件的两个相邻分块时，返回两份已核验的凭据和匹配范围的哈希。显式启用本地编码器后，批处理前后都会校验原文。独立数据库 v3 中的归一化向量与原文哈希和模型代次绑定。自适应检索仅使用完整代次的余弦排名。宿主可查询覆盖数量，逐次补齐一个事件，重启后按已提交的向量和有效分块恢复。私有写入器仅在提交后更新用量。每个固定授权及代次只缓存一份已验证的矩阵。宿主可开启二进制预筛选，在矩阵中缓存符号编码。候选按精确余弦计分，合格项不足 50 个时补扫其余向量。跳过部分向量时将成功结果标为不完整。新增向量时清除矩阵和编码。删除分块时级联删除全部相关向量，删除和关闭均清除用量与矩阵。可选本地模型最多对 30 个已验证候选重排，与编码器共享两个并发名额，不能添加新编号。超时则保留原始排序。每次返回命中或读取结果前复核权限、原文字节、范围、校验和及版本。读取时可按 UTF-8 分页，返回绝对字节范围和单页哈希，可用本地计数器限制令牌数，续读必须提供版本。指定令牌上限时，普通分页和书签分页都会在计量后再次核验整个事件，即使只返回前缀。独立的 pack 操作在同一授权和版本下合并已核验结果与宿主指定的分块，计量完整转义 JSON 后重读每个被引用的事件，包括所有列出的副本。重读前后均核对固定分块列表及顺序，再以不可信数据返回。剩余计量次数可用于扩展摘录，并保留已纳入的引用。宿主可调用 packBookmarks，用一个不透明书签引用每段摘录。重新读取需核对当前授权和版本。MCP 沿用原有的 pack 格式。不会自动摄取或跨会话排序，原有 search_context 路径不变。

**历史搜索引用（BC2）。** 内核活动引用表不包含已移除的行。词法命中后，宿主仅为显示补充缺失的覆盖引用。在同一只读快照内先检查会话日志大小，再验证完整重放，根据已移除且唯一的插入行产生带前导零的引用。保留分段编号，排除系统行、歧义、更新过的行、活动行以及与现有或失效引用的冲突。不返回消息字节，不分配新编号，不修改活动表。上限为 4096 次操作、载荷正文与 ID 合计 8 MiB、4096 个待查 ID 和 8192 次覆盖遍历。超限、不可用或损坏时保留原结果。同步扫描不授予 CCR 权限，无法恢复新建精简数据库中未写入日志的非出站历史。

**SQLite 出站索引（BC2）。** 模式探测后，写入端幂等创建日志索引 (session_id, rid, op_seq, row_type) 和状态索引 (session_id, pos)，用于核对来源操作和按位置读取。首次建索引的耗时和空间随历史记录和活动行数增长。尾部插入复用事务内已验证的快照，跳过空区间移位。支持数组读取的 Node 驱动在每次调用后恢复列名模式，其他驱动继续按列名读取。旧版本可忽略这两个索引。

- **单一 WAL 写者。** 一个 SQLite 文件、一条写入路径（`ingest.ts` 批量），读者永远不和写者抢。
- **canonical id，不是宿主 id。** `messages.msgId` 存 bili/内核规范 id（`identityOfStoredContent`）；宿主逐元素 msgid 目前只是 in-flight 信封字段。`l1_world` 曾是它的计划去处，如今已降级为**占位行**（#7617）：egress-on 会话的身份在 op log 里、不再需要 l1 行；该表的退役闸门见 [deprecations.md](../deprecations.zh-CN.md)。
- **稳定绝对 seq（#421 修复）。** 行序是消息身份的主载体；折叠只打 inactive 标记，从不物理删除（GC 按覆盖块生命周期清）。
- **只加性迁移。** schema 版本只前进；老库靠 `CREATE IF NOT EXISTS` 落地——任何破坏性迁移必须先过回滚演练（T1 纪律，#5643 测试矩阵）。

## 工作机制

**写入侧。** ingest 路径批量写统一视图（稳定绝对 seq；内容哈希 id 走 `identityOfStoredContent`；边界帧 `boundaryMsgId` 随批落地）。`persist.ts` 管会话文件存盘/装载与 EPERM 告警层。内核经 StateStore 接口写压缩状态（blocks / refs / dead_refs / checkpoints）——接口由内核自带，宿主换实现。

**kstate JSON 是平行的第二个真源（痛点 1）。** 存活 `CompressionState` 字段清单经 `mergeState()` 序列化（字段清单的单一事实源在 `src/state-hydration.ts`），与表并行读写——双通道。**egress-on 例外（#7581）：**三个可推导字段（`tsStamps`、`tokenSnapshot`、`lastPassIds`）在保存时从 `kstate_json` 裁剪——kstate 残差即显式残差字段清单；legacy 会话字节不变。把内核态收敛进表是后续工作（#6858 将其列为 #6785 范围外）；#5874 v2 基座（内容 CAS、messages × blocks × refs、l1_world 占位（已降级，见上）、egress_state/egress_flow op log——fold_journal/egress_snapshot 已在合入前退役，7439 裁定）就是那次收敛落地的目标。

**读取侧。** 水合用 `mergeState()` 作为存活字段的单一事实源（表 + kstate 拼装）。出站跑折叠覆盖检查与服务端正史渲染（D-lane，#3756——任何失步回退 legacy 路径，**降级不猜**）。计费与缓存账本（`cache-ledger`、CCR 取回在 `store.ts`）、展示/导出面（`sessions-data`、`acp_status`、`export`——诚实输出 #155）读的都是同一批行。维护面是 `state-gc` / `storage-maintenance` / 孤儿 GC（`sessions.gc_*` 上的 storage GC，opt-in，dead-ref 回收）。

**一致性。** 检查点帧签名 + S4 逐行校验和；判决只信链、不信内容相似。可选静态加密：AES-256-GCM（#708）+ zstd（#1080）。`src/storage/mysql.ts` 的 mysql 方言只是**测试镜像**（mysql-contract CI 车道）——生产存储永远是 SQLite。

**egress 平面（KDD #23/#24，#7439/#7577/#7591/#7773——出站会话 op log）。** `egress_flow`（仅 SQLite 车道，gate `rollout.features.egressPlane`）存每个会话出站视图的**append-only** I/D/U op log；行自包含（字节随行走，不经内容 CAS）。flow 以 `(session_id, op_seq)` 为主键（稠密行游标，恢复/截断键），I 行另带 `rid`——正史消息编号，一次性；前沿 = flow 上的 `MAX(rid)`。**`egress_state` 是物化 live 视图**（#7773）：PK `(session_id, rid)`、按 `pos` 排序；每次 append 在同一事务内把 op 应用到行上（I 插入 + 后移、U 就地改、D 物理删 + 前移），服务副本构造上以 live 视图大小为界——没有 base 行、没有压实、没有 op 镜像。日志与 state 主键的行寻址一律用稠密、永不重发的 `rid`，永不 msgid（owner 裁定 2026-11-27，#7773 后续：msgid 是内核身份——内容 hash 代理、可能冲突、折叠后分不清指哪一次；rid 是我们自己派的；D 端点 / U 目标 / I 锚点全引用 rid，`idx_egress_state_msgid` 负责 msgid 查找）。对 egress-on 会话，op log 是**唯一**正史消息权威：出站字节从它 serve，pin 通道读物化 state 而非 messages 账本，逐轮统一 ingest 停止（messages 降级为**惰性投影**，回滚/web 读/恢复时一次性重建），会话 JSON 信封在 bootstrap 冻结。恢复：state 副本损坏时**全史重放重建**后照常服务（flow 是正史）；flow 本身不可重放时，`recoverEgressBase` 走一趟全史 walk（`egressFlowWalkBack`）——最新健康前缀截掉尾部；无健康点 ⇒ 整轮硬失败（裁定 7439-5），绝不降级到客户端字节。裁定 7439-2 把读写侧落到 blocks 表自身：`summary_bytes` 内联压缩块摘要（读端优先用它，内容 CAS 只对遗留行保留回落），`start_msgid`/`end_msgid` 在折叠时一次性对齐到流水的 msgid 坐标——只有被流水记录的会话有值，其余保持 NULL。**#7581 增加块生命周期日志**（`egress_block_flow`/`egress_block_state`），**双时钟**——块表自己编号，每行经 `flow_op_seq` 指向流水时钟；reap = 一条 `D` 行带该块终态全量快照、state 行物理删除（#7773）；流水水位 W 的点位 fork：流水行拷 `op_seq <= W`、块行拷 `flow_op_seq <= W`，然后**重放到 W 物化两张 state 表**（任意点位均可——「低于最新 base」门已废除）；egress-on 的 checkpoint 退役，改用该点位 fork。**#7617 身份收拢**：egress-on 的 stage-0 无状态（前沿来自 `MAX(op_seq)`/flow 的 `MAX(rid)`，无 l1 游标、无 resync），R3 故障 latch 落 `sessions.r3_latched_at`（与 legacy l1 列双载体读/清），egress-on 会话整体排除出年龄 GC、手动 archive 被拒（直到归档格式携带 op log）。**编号（2026-11-28 裁定、2026-11-29 重切，[egress-plane.zh-CN.md](../egress-plane.zh-CN.md) §10）：** `rid` 就是内核引用号（`mNNNNN` = m + rid，渲染时派生；system 行是**哨兵 rid 0**——不可寻址、不耗号）——2026-11-25 的 `log_seq`/`num` 引用号对已删（两个发号人会相撞、把 op log 永久冻死，事故见 §10）；每个请求渲染前还**从 rid 空间给内核编号盖戳**（`stampEgressRids`，四个 lane 全上），活路径与冷重建是同一个编号、重启改写零字节；`egress_state.op_seq` 记录每行的生产 flow op（为 checkpoint 预备：可指任意历史 op）；多 part 消息带显式 `part_num`（INT part 序号，head/单 part 行为 `NULL`；wire id `<element>#pN` 读取时渲染，2026-12-02 重切），冷加载 overlay 对 element id 与渲染出的 wire id 都注册键，part 带缀的消息重启后永不重发号（2026-11-29 裁定，2026-12-02 起为 INT）；arm 时一次性回填让 op log 成为完整历史，`refs` 写路径对 egress-on 退役，kstate overlay 的 refs 重建成为正当路径。**结构不变量（#7773 §6，每次写入后断言，两平面）：** flow 行数只增 · state 行数 == live 视图长度 · 最大 value == 历史最大单行 · 行字母表恰为 I/D/U（消息）/ I/U/D（块）——套件 `tests/egress-invariants-7773.test.ts`。**用量事件流（owner 裁定 2026-11-27）：** `egress_usage`（第 5 张 egress 表，独立时钟）把内存 cache ledger 的变更记成 append-only M/S/F 事件流，egress-on 会话重启后靠重放重建 ledger（详见 [egress-plane.zh-CN.md](../egress-plane.zh-CN.md) §12）。完整梳理：[PR #6785 文档 §6](../pr-6785-unified-storage-and-flows.zh-CN.md) · 块：[egress-block-flow.md](../egress-block-flow.zh-CN.md) · 一站式：[egress-plane.md](../egress-plane.zh-CN.md)。

## 硬不变量（动手前先读 AGENTS.md）

- 消息 id 永不复用（内核契约）；`messages.msgId` 是规范 id——KDD #23 例外：egress-on 会话的正史消息权威是 op log 的 I 行（`egress_flow.msgid` + `rid`），messages 行是惰性投影。
- 行序 = 身份载体；折叠 = inactive 标记，不是物理删除。
- 升级纯加性；破坏性变化前先回滚演练。

## 关键入口

`src/storage/schema.ts`（DDL 唯一事实源） · `src/storage/store.ts`（行读写） · `src/storage/ingest.ts`（批量入口） · `src/persist.ts`（StateStore 封装） · `src/state-hydration.ts`（存活字段清单）

## 出口重放位置

从已有窗口开始的重放沿用原有查找方式。每次从空视图开始的重放、历史点读取或回溯独立维护临时的 rid 到数组位置映射。查询时按需扩展已索引前缀，直到首次匹配或到达末尾。尾部追加保留已有位置，内容更新不移动行。若插入或删除影响已索引前缀，则清空位置索引后继续查找。操作结束后不复用。仅追加时查找工作量与行数和操作数之和成正比。反复修改中间位置时，每次仍可能需要线性工作量。持久化格式不变。

服务读取在一条 SQL 中检查同一会话的状态和日志是否有记录。两个 EXISTS 各自返回零或一，找到第一条匹配记录即可停止。同一读事务仍检查插入记录、生成操作和位置连续性。发现不一致时沿用原恢复路径，无需迁移或修改配置。

## 旧版 v1 会话文件

src/encrypt.ts 的读取路径接受 BILIENC1 和 BILIZSTD1 的原文（0）及 zstd（1）模式。BILIENC1 先验证 GCM 标签，再解释模式并按需解压。解码后必须是有效的 UTF-8。模式无效或正文编码错误时抛出异常，错误中不含会话原文。未加封装的 JSON 仍走原读取路径。写入方式、密钥处理、版本与磁盘格式不变，启动时不迁移文件。v1 头部位于认证密文之外。这些检查能发现表示方式不一致，不能验证头部真实性。

有可用副本时，src/persist.ts 在开始监听之前对每个预热候选文件按预热字节预算限制解码输出。原生 zstd 将历史窗口向上取整到二的幂（至少 1 KiB），不提高默认上限。备用解码器先逐帧验证头部，再分配历史窗口，按 64 KiB 分页累计输出。后台扫描可再次读取失败的文件并恢复被跳过的会话别名。旧版索引、后台扫描与冷加载仍采用由运行时字符串长度推算的较大上限。该限制只覆盖单文件解码字节，文件读取、并发操作、JSON 对象、解码临时空间与进程内存峰值需要另计。

## 相关

[message-identity](../message-identity.zh-CN.md) · [session-identity](../session-identity.zh-CN.md) · [egress-plane.md](../egress-plane.zh-CN.md) · [deprecations.md](../deprecations.zh-CN.md) · [#5643 演进提案（PR #5873）](https://github.com/ranxianglei/billion-context/issues/5643)

### BC2 计量折叠的写入

预检批次具备两个出站游标时，prepare 将最多 128 条待提交的 F 事件交给 egressAppendFoldTurn。事务内核对消息版本及块序号，逐个比对新增块与有序事件的 ID、时间、压缩 token 数及摘要大小估算值。临时 SHA-256 绑定摘要、有序直接消息、有效消息及直接子块 ID。在消息和块写入后通过保存点追加用量。插入被忽略、缺少计划或其他失败时，禁止确认及仅写消息的回退。重新打开 WAL 恢复最近已提交的状态。内存改动和后续模型用量结算有独立的生命周期。无需变更表结构。

消息及块的公共追加路径逐条检查日志插入、状态编辑和位置移动的 SQLite 直接变更行数。已验证的稠密视图提供区间与后缀长度，即使总行数不变也能发现被忽略的写操作。存在待提交计量批次时，读取块计划失败会抑制可能包含内部驱动信息的常规恢复日志。

### 本地文本书签

宿主可使用当前分块引用及绝对 UTF-8 字节边界调用 bookmark，在单个事件内跨分块选择文本。不透明引用含绑定成员身份及版本的校验和。每次 loadBookmark 重新检查 bookmark 和 load 权限，复核原文及其全部索引分块，仅复制已验证的当前页。版本变化使原游标失效。追加无关事件后仍可使用原引用重新读取。无需新增存储或 MCP 工具。

若 SQLite 驱动支持按位置读取，写入来源检查依次读取 rid、视图序号及日志中最新操作的序号。按名称读取的回退路径使用完全相同的查询。两条路径按顺序逐项严格比较，发现首个不一致后报告同一错误并进入已有的重放修复流程。

本地索引逐条核对会话、事件、分块、FTS、审计和删除标记的插入行数。确认分块插入成功后才能使用 rowid。向量插入未写入时须有已存在且校验和相同的记录，否则在推进版本号或更新配额缓存前回滚。

### 本地摘录式摘要

宿主可在私有 WAL 索引上显式启用 localCompaction。compact 先核对宿主封存许可和原文并计量输入，再从现有摘要池申请工作槽，在选择前再次检查。选择器只返回带类别的 UTF-8 字节区间。T1 链接所有封存事件的全部分块。T2 按顺序引用 T1 节点，仅可选取已有摘录的子区间。每个事件都保留证据。写入事务核对版本及来源键后同时写入节点与边。重复请求复用同一键。loadSummary 重新核对许可与原文，返回数据和完整事件书签。不会自动注入请求。

启用 localCompaction.render 后，renderSummary 会检查单独的渲染授权、当前根节点配置、版本及宿主固定的证据。计量范围包括转义后的完整 JSON 和所有书签。令牌上界必须低于选择器输入的上界。计量后再次核对原文，读取期间不调用选择器。宿主须将结果视为不可信数据，并另行检查最终请求。

首次成功写入摘要时，私有索引升级至 v4。打开与恢复时校验摘要图和向量历史。确认删除时在同一事务内先删除受影响的父节点再删除叶节点。旧版程序拒绝 v4。移除宿主配置可禁用调用。升级前请备份，并保留原始档案。派生写入不改变来源版本。

可选的 scheduleCompaction 在同一私有文件中创建 v5 有界引用队列。重启后宿主调用 runNextCompaction。每个会话只允许一个可续期的租约。工作进程在发布事务外复核授权、配置、原文哈希及计量。写入事务同时核销有效租约并发布摘要图。来源版本变化时清理未完成任务。直接调用仍不持久化任务。旧版程序拒绝 v5。降级需恢复仍获授权的旧备份或单独重建。

当 localConsolidation 设为 "exact" 时，检索和证据集合还需 consolidate 授权。重排前逐字节比对完整的授权事件和已核验区间，保留每次出现的序号、时间及不透明的分块引用。固定内容不参与合并。重排后复核所有返回的副本，计量完整的证据集合。此只读选项不更改数据库。

独立的 localClaims 选项允许宿主通过 consolidateClaims 提交最多 20 个分块引用。读取器核验完整事件。宿主按事件摘要提供标注。仅在来源、规范化断言、类型、极性、基数及已知有效区间均一致时共享表示。冲突组保留各自的文本以及双向链接。计量所有组和书签后，再次核验原文及标注。启用自适应预算后，证据包、摘要、断言和流程在最终读取原文前后的预算必须一致。无需新表或 MCP 操作。

单独授予 `history` 权限并配置 `localClaims.history` 后才能使用 `queryClaims`。宿主提供当前会话和版本的完整不可变日志，最多 20 条变更。读取器按 `knownAt` 截取已知记录，核验每份原文，依序应用明确的变更和撤回，再按 `asOf` 筛选半开有效区间。未知日期单独列出，冲突保留双方引用。若所需原文缺失或已删除，整次查询失败。实时标注由宿主管理。

私有 WAL 索引可单独启用 `localClaimArchive`，使用 `retainClaims` 和 `recallClaims`。首次保存已验证的目录时，在同一事务中将 v1–5 升至 v6。`bc2_claim_head` 和 `bc2_claim` 保存绑定作用域的摘要及最多 20 条仅追加标注。宿主在索引外固定摘要，供追加前比对和读取时验证。读取时核对当前版本和原文。备份与恢复包含这两张表。删除被引用的事件时，在同一事务内清除关联目录。旧版程序需使用兼容快照或重建索引。

可选回调 `localProcedure` 将当前提交、环境和最近通过的测试绑定到两个不同的事件摘要。`recallProcedure` 校验流程和后续测试证据、有效期及完整 JSON 预算，再次读取原文并复核宿主授权。宿主绑定测试输出后，v2 证据还需核验流程和测试报告之间独立事件的完整输出摘要以及精确匹配的结果行。视图仅引用输出书签。启用 `requireProcedureOutput` 可拒绝 v1 证据。命令仅作为数据返回，执行前必须另行取得批准。该接口不会执行命令，也不向 MCP 暴露。

启用 `localProject` 后，宿主将 1–16 个项目事件的完整清单绑定到仓库、提交、本地修改摘要、工作树和分支（或分离的 HEAD）。`recallProject` 在每次读取前后核对当前工作树和权限。读取原文前先检查元数据，拒绝缺失、摘要不符或超出字节预算的清单。结果按事件序号排列，附完整事件书签，仅作为数据。索引不会启动 Git。

启用 `localQueryPlanning` 后，`planSearch` 接受单个字面量或最多三行的显式列表。相同子句只检索一次。轮询分配最多 20 个匹配，每个子句在每个事件中只取一处。读取器对照完整原文核验 UTF-8 字节区间，计量后再次读取全部引用。缺失和截断的子句均有标记。无需模型或语义推断。

同时启用 `localAggregation` 与 `localQueryPlanning` 后，`aggregate` 另需 aggregate 授权。将最多 64 个有效事件分成不重叠的区间，分别统计各字面量、并集和交集的事件数。匹配与未匹配的原文均重新读取。部分结果注明首个未覆盖序号与触发的预算上限。无需调用模型或更改数据库结构。

宿主启用 `localExperience` 后可用 `recallLesson` 读取同一回归测试在修复前后支持的假设与经验。读取器核验两次输出的摘要和结果行，计量后重新核验全部五个事件。撤回、过期或再次失败时停止。仅返回数据和书签，不执行测试或更改指令。

可选的 `localLiteralCache` 需要缓存授权，按标识顺序在私有内存中保存有字节上限和固定有效期的 UTF-8 分块副本。仅用于自适应检索与自适应证据包。超出容量则使用 SQLite。跨分块匹配及原文核验仍然有效。授权失败、版本变化、确认删除或关闭时清空副本。详见 [ADR 055](../bc2/22-indice-locale.md#adr-055--cache-letterale-privata)。

可选的 localEmbeddingCache 同时要求 cache 和 embed 授权。每个实例的 LRU 按授权版本、模型、输入类别和文本摘要保存已校验向量。仅限相互独立且确定的输入。最后一次核对来源与授权通过后才发布。拒绝授权、确认删除或关闭时清空。固定有效期、字节与条目上限约束内存。持久化向量代次和服务商缓存行为不变。

内存代码库索引提供可选的 `searchSymbols` 操作。它对标识符和文件名分词，优先保留完全匹配的标识符，最多返回 20 个声明，并核验每份命中文件的摘要。所有符号检索在返回前都会复核完整文件许可列表和快照，即使没有命中也一样。详见 [ADR 056](../bc2/23-indice-codice.md#adr-056--ricerca-per-termini-dei-simboli)。

本地索引在返回 NO_MATCH 或 SOURCE_GONE 前会再次检查授权、取消状态、时限和版本。即使在首次读取原文前就已异步拒绝请求也要复核，包括来自 MCP 的调用。详见 [ADR 057](../bc2/22-indice-locale.md#adr-057--esiti-negativi-asincroni)。
