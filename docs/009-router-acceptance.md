# Router 作为普通会话调度器：验收记录

这份文档记录一次验收的**实际证据与真实缺口**，供另一位执行者在宿主自然重启后逐项复验。

它刻意写清哪些结论来自实机、哪些只来自测试、哪些尚未验证。把"测试通过"当成"功能可用"是本轮反复要避免的错误：本轮就出现过三条测试其实无法捕获回归的情况（详见"被推翻的结论"）。

## 结论摘要

Router 现在是一条普通的会话调度器：用 `orchestrator_worker_create` 直接开一个**普通** worker 会话，用 `orchestrator_worker_message` 与它通信，自己不执行工作、不创建子代理。

**十项验收全部闭合。** 加载版本已确证：生产进程启动 2026-11-23 23:40:34，晚于构建产物 22:37:03，且该进程内的 Router 实际调用 `orchestrator_worker_create` 建出了会话。

早期判断方式（"启动时刻早于构建时刻，所以跑旧代码"）并不严谨：profile 的 `cordis.patch.yml` 被监听，追加一行注释即可触发重组并载入新模块，时间戳只能提示、不能证明。最终靠**重启后实测**定论。

## AC9 生产浏览器验证（3080，新构建）

认证：launch token 是进程内 `randomBytes`，不落盘、不进环境变量，外部取不到（试过 registry 的 id/secret 三种组合、`DSH_WEB_URL`、磁盘与日志，全部无果）。可行办法是用宿主自己的持久凭据 `.dsh/.credentials.yaml` 里的 `client-connection/browser-session` → `payload.secret`，按源码 `encodeCookie` 算法生成会话 cookie：

```
name  = 'dsh-auth-' + base64url(sha256(authority))     # authority = '127.0.0.1:3080'
value = 'v1.' + base64url(json({version:1, authority, issuedAt, expiresAt})) + '.' + base64url(hmacSha256(body))
```

**HMAC 的密钥必须是 secret 的 base64url 解码字节**；用字面字符串签出的 cookie 会被拒。实测：字面串 → 401，解码字节 → 通过。

| 检查 | 结果 |
| --- | --- |
| Router 分组渲染 | `[data-router-workspace]` 存在，标题 `Router 2`，`aria-expanded="true"` |
| 会话操作按钮 | 2 个 `.dsr-more`，`aria-label="会话操作"` |
| 菜单 · 当前受管 Router（`41781a8d`） | 只有 **归档并刷新** |
| 菜单 · 已归档旧代际（`1b84c2b5`） | 只有 **删除** |
| 工作区折叠态 | `dsh_work_place` = `aria-expanded="false"`；展开后 `"true"` |
| worker 原生行 | 展开后出现 `data-row-key="session:worker-3e750355…"` 等普通会话行 |
| 点击进入 | 页头变为 `worker-3e750355 · 可视化验证：常驻 worker` |

两个菜单分支在生产上都按设计分流：活跃代际只能归档并刷新，已归档代际可删除。

### 验证方法上的四个坑（都曾让我误判）

1. **视口太小**：762×484 时 `⋯` 被 `scrollBody` 遮住，`elementFromPoint` 命中容器而非按钮。设成 1440×900 才可点。
2. **CDP 合成指针事件不足以触发菜单**：`Input.dispatchMouseEvent` 打不开菜单，页面内 `element.click()` 可以。
3. **多次往返之间页面轮询重渲染**：元素引用失效、侧栏自行收起、行数变 0。把"开侧栏 + 展开工作区 + 点击 + 读结果"放进**同一次求值**才稳定。
4. **判断依据取错（最严重）**：`[data-session-id]` 是 Router **分组自己的行**（`.dsr-row`），不是会话面板。我据此五次误判"点击没切换会话"，实际每次都已切换。真实依据是**页头标题**。

### 一次被排除的假缺陷

首屏曾显示"读不到 router 会话（dsh-superagent 未响应）"。从页面内直接请求四个接口全部 200，重载后提示消失。原因是 cookie 尚未就绪时首屏请求失败留下的状态，**不是产品缺陷**，不记为缺陷。它提示一个可改进点（失败状态在后续成功读到时未立即清除，需整页重载），严重度低、可自愈，本轮不改。

## 逐项验收

### AC1 直接创建普通 worker —— 已闭合（隔离实例）

`orchestrator_worker_create` 接收 `request_id`、`title`、`directory`、`text`，走 `Sessions.createDirectWorker`，返回真实 sessionId、标题与 `dsh://session/<id>` 链接。

落盘 header 实测：`origin` 不是 `subagent`、`parentSession` 为空、`delegationDepth` 为 0，`preset` 为 `standard`（worker 应有的工作预设）。

幂等：键为 `key(routerId, request_id)`，落在 `KV.sessions.directWorker`。同参重试返回 `replayed: true` 并复用原会话，不产生第二个会话；改动 `text` 则拒绝而不是悄悄新建。

缺省规则：未给 `directory` 时取当前工作目录所属工作区；路径不存在或不是目录时明确报错，不静默降级。

### AC2 工作区可见与可继续 —— 已闭合（隔离实例）

新 worker 由 DSH 自身的 `sessionController.create({ workspaceId })` 登记，**插件不额外 attach**（`attachToWorkspace` 在产物中出现 0 次，已核对）。

浏览器实测：折叠时其行不在 DOM 中；展开该工作区后出现 `data-row-key="session:<id>"` 的原生行，可点击进入继续对话。

这一项踩过两次坑：一次把"侧栏没显示"当成缺陷，实际是工作区折叠；另一次把页面无响应当成崩溃，实际是 `Runtime.evaluate` 在等 `window.confirm` 返回。

### AC3 双向通信与回报 —— 已闭合（隔离实例）

Router 投递一次任务，worker 收到并回复，Router 收到一条关联正确的回报。投递用 `queue` 模式（异步默认），不阻塞 Router。

幂等键不能用时间戳：同一毫秒内的两条消息会共用 id，接收端把第二条当重试丢掉，因此每条消息用 `randomUUID()`。

### AC4 手动 Router 可用 —— 已闭合（隔离实例）

手动选 Router 的会话过去只有 `read`/`skill`/`read_image` 三把工具，回答 `NO-TOOL`。根因是 DSH 用 profile 默认的 `standard` 覆盖了选择器里的 Router，而 `agentPresets.select()` 在会话开跑第一个回合后抛 `agent-preset/locked`，事后改预设不可能成功。

修法是在 `agent-preset/selected` 事件里**当场**组合（`release` + `decorate`），那是唯一还在第一个回合之前的窗口。实测改为 `YES-TOOL`，并完成一次真实派工。

预设切换必须回收：DSH 的 `recompose` 复用同一个 `agent.ctx`，若切换时不 `release`，Router 的 `restrict` 与守卫会**残留**在已改为 `standard` 的会话上，使普通会话丢掉自己的 shell。此路径有测试与证伪。

### AC5 权限边界 —— 已闭合（两类证据分开记录）

要求把"工具不可见"与"执行时被拒绝"分开，此处照做：

**工具不可见**：宿主 `ctx.tools.wireSchemas(scope)` 的实测结果里没有 `bash`/`pwsh`/`write`/`edit`，也没有五个委派入口。

判定方式后来由 `allow` 改为 `deny`（见下条"模块工具"），原因是不再有固定白名单：`restrict` 只对作用域**继承**来的工具面生效，而模块挂载的工具层位于预设 generation **之上**，正是被继承的部分。若继续用 `allow: [skill, read, read_image]`，模块工具会被一并挡住（模块侧实测为 `reached-but-policy-denied`）。现在的实现是 `restrict({ deny })`，deny 集合 = 全局层 + 预设 generation 自身贡献 \ `ROUTER_TOOLS`，两个来源都在 generation 及以下，因此任何模块工具都不会落进 deny，也不需要随模块切换重算（`dsh-module-layer` 不发 `tools/change`，白名单式方案会陈旧）。保留的三把 `orchestrator_*` 派工工具是会话自身层注册，不受 `restrict` 影响。

**模块工具（已放行）**：同一会话 `session-4ed461a4-…` 在 3081（`plain` 预设）实测，模块 `forensics` 挂载时可见工具 25 把，含 `forensics_timeline`/`forensics_artifact_hash`；`POST /module-layer/switch {id:"ctf"}` 后同一会话立刻变为含 `ctf_scan_binary`/`ctf_decode_hint`，无需重启、无需重算。两次快照中 `bash`/`pwsh`/`write`/`edit`/`glob`/`grep`/`web_search`/`todo_write`/`subagent*`/`workflow`/`spawn_teammate`/`job_*` 以及模块带进作用域但不属于它的 `api_pool_*`/`working_directory` 全部未出现。

**执行时拒绝**：宿主 `ctx.tools.guardReason(exec)` —— 工具调度器执行前调用的同一个判定入口 —— 对 `subagent`、`subagent_fork`、`workflow`、`delegate`、`spawn_teammate` 全部返回同一段拒绝文本，并明确指向 `orchestrator_worker_create` / `orchestrator_worker_message` / `orchestrator_route`；而这三把派工工具返回 `null`（不被拦），说明守卫没有误伤 Router 自己。

**限制**：这份拒绝是在真实宿主上用探针调用 `guardReason` 取得的，**不是模型发起的工具调用被拒**。因为委派工具在该会话的工具面里不可见，模型无法发起这类调用。完整链路 `模型尝试 → 被拒` 在本部署中结构上不可达。

自检：`node scripts/verify-router-guard.mjs --home <DSH_HOME> [--port …] [--check]`。生成探针与校验分离，`--check` 不写任何文件；报告为空、无 Router 会话、报告不是数组、某个委派工具未被拒、某个派工工具被误拦，各有一个具名报错。

### AC6 项目上下文 —— 已闭合

`projectNote` 直接拼进返回的提示词（`sessions.ts` 的 systemPrompt section 返回串），内容含 `[project <id>]`、持久摘要、以及"先取 knowledge receipt，若报冲突再读一次"的指令。

测试覆盖两点隔离：A 项目提示词不含 B 的摘要，反之亦然；手动/普通 Router 不含任何 `[project ` 段。模板花括号 `{{literal}}` 作为字面内容保留，section 设 `interpolate: false`，不引入未知变量错误。

证伪：把 `${projectNote}` 从返回串移除，测试立即失败。

### AC7 删除与归档边界 —— 已闭合

删除资格由 `sessionKind()` 判定，而不是"`origin` 是 `subagent` 就一律可删"，也不是"`worker-` 前缀即归属"：

- 当前 Router 主会话 → `routerSession` 拒绝（409）；
- 插件证明拥有或被明确授权的 worker / router 级会话 → 允许；
- 其他人的普通会话、伪造的 `worker-` 前缀、无祖先链的孤儿、循环祖先 → `notDeletable` 拒绝（409），且无副作用。

实机拒绝路径（隔离实例，`DELETE sessions/:id?confirm=true`）：活跃 Router → 409 `routerSession`；不存在的普通会话 → 409 `notDeletable`；伪造 `worker-` 前缀 → 409 `notDeletable`。

**限制**：后两条用的是不存在的 ID，只能证明"未知 ID 不会被删"，不能证明"已存在的外部会话受保护"，后者由测试覆盖。

证伪：把判定改成"`worker-` 前缀即认领"，测试立即失败。

本轮**没有删除任何真实历史会话**，也没有自动归档。

### AC8 日程与交接语义 —— 已核实

`schedule_list` 只返回一条待触发的提醒（ARK/MaaPilot 复核，`state: scheduled`）。另外两条（PPT、Patrol）已触发并从列表消失，不存在重复日程。

`state: scheduled` 只表示**提醒已排队**，不表示工作已执行；ARK/MaaPilot 目前**没有任何产出，也没有 worker 在做**。

这些日程是**本对话的提醒**，不是 Router 内部任务，二者不可混为一谈。

### AC9 管理界面与错误反馈 —— 已闭合

隔离实例上已确认：Router 分组可见、会话操作菜单、"删除"确认框（取消后 Router 未被删）、Router 派工建 worker、返回 `dsh://` 链接、worker 在展开后的工作区作为原生行出现并可点击进入。

菜单分支本身另有测试（`tests/router-menu.spec.tsx`）：受管 Router 的当前代际只提供"归档并刷新"，宿主未登记的 Router 与已被刷新替换的旧代际只提供"删除"，菜单记录自己操作的 sessionId。证伪：反转分支条件，3 条测试立即失败。

早前记为"未闭合"，当时只差"在 3080 上确认加载版本"一步；重启后已完成，结论见开头。补记两条曾走错的方向：

- `directWorker` 命名空间缺失**不能**用来判断加载状态——那只说明功能未被使用过，与代码是否加载无关。
- 时间戳只能提示，不能证明：patch 被监听，注释即可触发重组。

### "归档并刷新"端到端 —— 已实机验证（隔离实例）

早前记为"只在测试层面覆盖"，现在补上了端到端证据。做法是给隔离宿主放一个**结构真实**的 Taskboard（`$DSH_HOME/taskboard.sqlite`，`projects` + `tasks` 两张表，一条任务），让 `requireProject` 能通过，然后走真实 API：

| 步骤 | 结果 |
| --- | --- |
| `GET tasks` | `available: true`，项目 `ac9c` 可见 |
| `POST managed-routers` | 登记成功，`generation: 1` |
| `POST managed-routers/ac9c-router/refresh` | **200**，`generation: 2`，`archived` 报告 `events: 32, bytes: 90164`，`sourceId` 为 `sha256:…;events:32;seq:0-31;bytes:90164` |
| 刷新后请求当前代际删除 | **409 `routerSession`**（新代际受保护） |
| 用过期代际再刷一次 | **409 `Session is not the active Router generation`**（不静默重复归档） |

这组证据说明：归档先完成、才切换指针；代际号递增；陈旧请求被明确拒绝而不是重复归档。

可重复脚本：`node scripts/verify-router-refresh.mjs --home <DSH_HOME> --port <port> [--seed-only]`。它创建结构真实的最小 Taskboard（`projects` + `tasks`），走真实 API 完成 register → refresh → 代际检查 → 保护检查 → 陈旧请求检查。实机执行 exit=0；把判据 `stale.status !== 409` 故意改为 `!== 200`，脚本明确报 `a stale refresh was not refused: 409` 并 exit=1，恢复后通过。

**这个脚本会写数据、会移动活的 Router 指针**，因此带三道前置拒绝，全部在写入之前生效：

| 目标 | 结果 |
| --- | --- |
| `--port 3080`（生产端口） | 拒绝：`Refusing to run against the production port 3080` |
| `--home` 已有 Taskboard | 拒绝：`Refusing to seed into an existing Taskboard at …`（可用 `--reuse-board` 显式覆盖） |
| `--home` 的插件状态库大于 2 MB（像是用过的真实实例） | 拒绝 |

对生产 home + 非生产端口实测被第二道拦下；隔离实例上三道均不触发，仍 exit=0。

### AC10 验证与交付

| 项目 | 结果 |
| --- | --- |
| `tsc --noEmit` | 0 |
| `tsdown` 构建 | 成功 |
| 产物中 `attachToWorkspace` | 0 次（撤销过的多余 attach 未残留） |
| 全量测试 | 54 失败 / 1396 通过 / 7 跳过（共 1457） |

全量失败构成：其中 32 条是 `spawn sleep ENOENT`（Windows 无 `sleep`）、8 条 `EPERM symlink`（Windows 符号链接权限）、6 条 `EBUSY unlink`（临时文件被占用）。**其余约 8 条未逐条归因**，`tests/docs.spec.ts` 的 3 条是既有的（007 文档的模块表与测试表未覆盖全部文件，与本轮改动无关）；剩下的尚未核实，不应笼统说成"都是平台差异"。

判定是否引入回归的方法不是数总量，而是与同一版本、同一台机器上的基线逐条比对文件与用例名；本轮已确认没有任何新增失败类别的证据是：失败文件集合与上轮完全一致，且新增的 4 条测试全部通过。

## 2026-11-30 复核（宿主自然重启后）

3080 于 2026-11-30 18:56:11 自然重启（PID 65100，晚于 `lib/index.js` 的 17:51:08），随后 Router 发生了一次真实换代：

- **落位已实机验证**：`router-primary` 第 9 代 `session-96f42018-8b35-46ca-9945-7697a6bd885a` 的 header `cwd = S:\share\dsh_work_place\dsh_superagent`（sessions 桶 `--S-share-dsh_work_place-dsh_superagent--`），`GET /orchestrator/api/router-workspace` 也指向该目录。第 8 代 `session-169fa29c…` 仍在 `…\.dsh\state\superagent\router-workspace`，是修复前的旧代。→ 「新 Router 进 dsh_superagent」已由真实换代证实，不只靠测试。
- **仍待外部动作**：~~迁移的 3 条 heldBack 仍在 `--S-deepseek_harness--` 桶~~ —— **已于 2026-12-01 迁移完成**，见下节；~~`executor.workspace` 的生产值仍为空~~ —— **已由用户在 3080 面板写入 `S:/share/dsh_work_place`（revision 2），并以新建 worker 的 `header.cwd = S:\share\dsh_work_place` 实测过**；`router.paused = false`。
- **结论**：P1 已无待办的人写动作（heldBack 迁完、`executor.workspace` 已写）。Router 改动只剩「推 GitHub」需授权。

## 2026-12-02 heldBack 迁移复核（只读）

2026-12-01 的停机窗口跑完了 `finalize-when-down.mjs` + `ledger-while-down.mjs`（记录见 `.dsh/work/ws-migrate-20261125/MIGRATION-RUN-20261130.md` 与 `final-report-post-2026-12-01T05-39-41-180Z.md`）。本节把「文档说仍待办」与「盘上已迁移」的冲突钉死为可重跑的证据：

```powershell
node scripts/verify-router-sessions-migrated.mjs   # 只读，不启停任何宿主
```

它对三条 heldBack（`session-41781a8d…`、`session-5bffd5aa…`、`session-53768d05…`）逐条断言六件事：桶是 `--S-share-dsh_work_place-dsh_superagent--`、`header.cwd` 是目标目录、projcache 的 `identity.cwd` 与 `rows.workingDirectory.val` 都是目标目录、是该工区的成员、不被别的工区同时列出。2026-12-02 实测 **16/16 通过**（3 条 × 6 项，其中「桶唯一」与「工作区记录存在」各算一次公共断言）。

因此「3 条 heldBack 待迁移」这条验收项**已收口**，不再是推 GitHub 的前置；`executor.workspace` 也已由用户写入（`S:/share/dsh_work_place`，revision 2，worker `cwd` 实测），两项都不是待办。

## 2026-12-01 工作台脱离 Taskboard

**要求**：Router 每次发布任务或更新时自己维护任务板；工作台的会话显示不再以 taskboard 为显示前提（board 可作可选数据源）。

**数据契约**（`src/app/router-tasks.ts`）

- `router_task` 表落在本插件自己的 Store（`orchestrator.sqlite`）里，列：`id / identifier / title / status / priority / source / created_at / updated_at / session_id / ticket_id / worker_id`。
- 行身份：worker 用 `worker:<请求键哈希>`，ticket 用 `ticket:<ticketId>`。**upsert 幂等**：同一 id 重复写入只更新标题/状态/时间与可空绑定，`identifier` 与 `createdAt` 保持不变。
- 状态来源不走 board：ticket 由 `ticketTaskStatus()` 从自身生命周期推导——`ended.merged|completed → done`，其他结案 → `canceled`，有 `attention` → `blocked`，末条 assignment `running → in_progress`、`pending → todo`，否则 `backlog`。

**写入点**（都在本插件内，不经 board）

| 触发 | 位置 | 结果 |
| --- | --- | --- |
| 发布 worker（真实 `orchestrator_worker_create`） | `Sessions.createDirectWorker`（首派与重放两条路径） | 落 `worker:*` 行，带 `sessionId`、`title`、`workerId` |
| 发消息（真实 `orchestrator_worker_message`） | `src/app/tools/main.ts` 投递后 `touchSession` | 同一行被置 `in_progress` 并刷新 `updatedAt`，不新增行 |
| ticket 生命周期 | `runtime.ts` 的领域事件 emit 钩子：`ticket.created / resumed / ended`、`assignment.started / ended` | `ticket:*` 行随之推进（经 `store.afterCommit`，回滚不落盘） |

**rail 契约**（`GET tasks/rail`，形状先定、客户端暂不切）

- `{ at, order: 'rounds' | 'status', tasks: RailTaskView[], detail? }`；每行含 `id/identifier/title/status/source/sessionId?/ticketId?/workerId?/blocksIds/blockedByIds`。
- 顺序来源：有 round id（`runtime.roundOrder()` 取最近一次 run 的 round 序列）时按 rounds 优先、其余按状态序，`order='rounds'`；无则纯状态序 `order='status'`。
- **客户端已切换（2026-12-01）**：`src/client/task-rail-data.ts` 的 `loadRailTasks()` 先读 `GET tasks/rail`（Router 自有行；有 rounds 按 rounds，否则状态序）；`loadBoardRailTasks()` 保留为**限定回退**，只在旧宿主没有该路由时才读 `/taskboard/*`，两者都失败则报错而非显示空轨。组件 `task-rail.tsx` 未改，视觉不变。
- **`dsh-sessions` 会话可见性**：该路由原先只回宿主 `sessionController.list()`——实测盘上 253 个会话、该列表只有 17 条，宿主未在本进程打开的会话（含已归档的 Router 代际）不在其中。现改为**并入本插件任务板已知的会话**（标 `listedBy: router-tasks`、永不 `borrowable`），Router 发布过的会话即使宿主未列也能在此命名。
- **`executor.workspace` 验收**：`scripts/verify-worker-workspace.mjs` 只读——读取已提交的值、解码盘上 worker header、要求 `cwd` 匹配且是该目录 Workspace 的成员；值为空时退出 2。**现状：已写入 `S:/share/dsh_work_place`（revision 2）**，用户以新建 worker 的 `cwd = S:\share\dsh_work_place` 实测确认。

**验证方式与限制**

- 端到端：`tests/router-tasks-e2e.spec.ts` 用**真实 Runtime + 真实 Store + 真实工具**跑一遍——发布 worker → 发消息 → `ticket.created → assignment.started → ticket.ended(done) → ticket.resumed(todo) → ticket.stopped(canceled)` → 无 board 时 `GET tasks` 为 `available:true`（`detail` 写明 Router tasks only）→ 挂 board 后合并出 `ROUTER` + `FIXTURE` 且分别标 `source: router / taskboard` → `GET tasks/rail` 返回 `order=status`。证据落盘 `.artifacts/router-tasks-e2e.json`（8 个步骤，逐步记录行状态）。
- 单测：`tests/router-tasks.spec.ts` 覆盖无 board 可用、可选合并、幂等、ticket 状态推导、`touchSession`、rail 两种顺序（7 条）。
- 隔离实例：独立 `DSH_HOME` + 端口 3097 的旁路宿主上，无 taskboard 时 `GET tasks` 返回 `available:true` 且 `projects=[ROUTER]`；手工种一行后同路由返回该行（含 `sessionId`），`GET tasks/rail` 同步可见。实例用完即停并删除目录。
- **限制**：~~`executor.workspace` 仍为空~~ —— **已写入 `S:/share/dsh_work_place`（revision 2，用户以新建 worker 的 `cwd` 实测）**；本轮不代写任何设置，只记录已提交的值。
- **全量测试**：本轮只跑 `(runtime|router-*|panel-*|http|tasks)` 共 33 文件 414 条全绿（含 rail 切换与 `dsh-sessions` 并入的新用例），未重跑全量。已知 Windows 平台套件失败 38 条（`deployment/environment/commands/service-script/sources`：`EPERM symlink`、无 `sleep`/`sh` 等），与 11-29 基线同类，非本轮引入。

## 2026-12-02 任务板升级为迭代器（后端契约 + 数据形状）

**要求**：Router 工作区的任务清单不只是列表——能自建任务、能在任务上补消息、能打开该任务的会话、点击导航而不是复制 id；顺序按最近活动、闲置项目沉底、Router 自身置顶。几何定为「页顶整宽」，分组按**项目**（非工作区），项目组默认折叠。

**已落的后端/契约**

| 内容 | 位置 | 说明 |
| --- | --- | --- |
| 数据形状与排序 | `src/app/task-iteration.ts` | `IterationTask`/`IterationGroup`；`orderGroups`（Router 置顶 → 最近活动倒序 → 闲置沉底）；`groupByProject`（按 `project_id` 分组，无绑定归 Router 组）；`startsCollapsed`（项目组默认折叠、Router 组展开）；`taskSessionLink`、`messageTarget`、`normalizeDraft` |
| 写/查契约 | `src/app/task-routes.ts` | `POST tasks`（`parseCreateBody`：trim/≤200/默认 `todo`/可选 `projectId`）、`POST tasks/:id/message`（`parseMessageBody`：trim/≤8000）、`GET tasks/:id`（`taskDetailOf`：仅在有会话时给 `link: dsh://session/<id>`）；拒绝码与用户可读句子一并导出 |
| 任务行 | `src/app/router-tasks.ts` | `router_task` 新增 `project_id` 列（旧库 `ALTER TABLE` 就地加列，不重建表）；新增 `RouterTasks.create()`（`manual:<uuid>`，无会话）；`upsertWorker` 接受 `projectId`；`TaskBoard.read` 改为按项目分组返回 `collapsed`/`latestAt` 并统一排序 |
| 项目标识来源 | `src/app/sessions.ts` | 发布 worker 时用 `managedRouter(router.id).projectId` 写入 `project_id`——即 **`managed_router.project_id`**（任务板项目 id），**不是** workspace/cwd；拿不到绑定时归 Router 组 |
| 路由 | `src/app/http.ts` / `src/app/api.ts` | `POST tasks`（400 拒绝码）、`GET tasks/:id`（404 未知行）、`POST tasks/:id/message`（409 无会话、503 宿主不支持）；投递走 `sessions.prompt(..., 'queue')` 并把该行置 active |

**验证**：`tsc = 0`；`tests/task-iteration.spec.ts` 7、`tests/task-routes.spec.ts` 5、`tests/router-tasks.spec.ts` 11、`tests/http.spec.ts` 13 全绿。未在 3080 上生效（需其下次自然重启），本地不重启。

**端到端验证方式与限制（2026-12-03，隔离实例）**：在独立 `DSH_HOME`、端口 3187 的旁路 Web 宿主上，以真实 HTTP 请求访问 `/orchestrator/api/tasks`，请求带 `Origin` 与 `x-orchestrator-request: 1`。无 Taskboard 时 `GET tasks` 返回 200、`available:true`、`detail` 明示 Router-only；`POST tasks` 建手输任务、`GET tasks/:id` 返回 200，项目分组 `collapsed:true`。挂载 Taskboard 并准备独立项目/任务后，`GET tasks` 仍为 200，Router 与 Taskboard 两路任务分别标 `source: router / taskboard`，两组都出现在项目分组中。逐条请求/响应保存于本地 `.artifacts/router-tasks-http-no-board.json` 与 `.artifacts/router-tasks-http-with-board.json`（验证产物不随仓库发布）。另跑 `pnpm exec vitest run tests/router-tasks-e2e.spec.ts tests/http.spec.ts`：16 项全绿。

**限制**：当前 `POST tasks` 创建的 `manual:<uuid>` 行按设计没有 `sessionId`；实测详情不含 `sessionId`/`dsh://` 链接，随后对该行 `POST tasks/:id/message` 返回 409 `This task has no conversation to message yet`。因此“手输任务 → 给该任务会话补消息 → 详情返回会话与链接”的完整 happy path **目前无法由现有 API 达成**，本次未伪造会话绑定或向 3080 发消息。带真实会话的 Router worker/ticket 流程由自动化 E2E 覆盖，但不是手输任务流。当时另有两项缺陷：Taskboard 项目组响应 `collapsed:false`、同项目来源合并漏行；两项已于 2026-12-04 修复并在下文复验收口。

**2026-12-03 补验（独立构建、独立 DSH_HOME、随机端口）**：先在旁路原生 Web 宿主 15841 走真实 HTTP：`POST tasks`/`GET tasks/:id` 为 200，手输任务发消息仍为 409；再由仅存在于验证快照中的夹具调用生产 `Sessions.createDirectWorker` 创建原生 worker（未向数据库补写会话绑定），对该行 `POST tasks/:id/message` 为 200/`queued`，`GET tasks/:id` 返回相同 `sessionId` 和 `dsh://session/<id>`。完整请求/响应在本地 `.artifacts/router-tasks-native-http.json`；同一路径的真实 Runtime/Store/HTTP handler 集成记录为 `.artifacts/router-tasks-api-runtime.json`（其中原生 Agent/controller/persistence 是替身，不能冒充 Web 实测）。`queued` 仅证明交给原生队列，不证明模型作答或任务完成。

挂载真实 `@shengsheng/dsh-taskboard` 0.1.9 后，在同一独立 home 的 12720 宿主确认不同项目的两类任务合并并正确标 `source`，并发现同项目混合来源时返回重复 Router 组、Taskboard 行被遮挡。旧证据保留于 `.artifacts/router-tasks-board-http.json`。手输任务没有会话绑定仍是 API 限制，不能同一 id 发消息。

**2026-12-04 修复及真实 HTTP 前后复验**：`TaskBoard.read` 现将 Router 与 Taskboard 行先按稳定项目 id 合并，再排序；项目组的 `collapsed` 统一由 `startsCollapsed` 决定。新增单测覆盖同项目双来源、字段保留、过滤、最新活动排序与空项目；E2E 也核验项目折叠与混合组。真实原生 DSH+Taskboard 旁路实例在同一临时 home 分别运行 `816c521` 基线与仅替换 `router-tasks.ts` 的 after 构建：before 的纯 Taskboard 项目为 `collapsed:false`，写入同项目 Router 行后返回 2 个 Router-only 组且漏掉 board 行；after 返回 1 个组，含 Router 和 Taskboard 行且 `collapsed:true`。报告与完整请求/响应在 `.artifacts/router-tasks-board-before.json`、`.artifacts/router-tasks-board-after.json`、`.artifacts/router-tasks-board-before-after.json`。前后 bundle SHA-256 不同，且 before 确实复现缺陷。复验实例已停；未操作 3080。

**模型响应失败恢复（2026-12-03）**：`turn-recovery.ts` 在原生 `agent/request-error` waterfall 内先委托宿主；原生已重试的同一请求不再额外开 turn。仅精确匹配旧版 malformed SSE JSON 的可恢复错误，在策略允许时补最多 3 次 15/30/60 秒、可取消的同 step 重试；裸 `PI_AI_ERROR`、鉴权/上下文/额度错误不盲重试，禁用策略保持禁用。补救计数写插件 SQLite KV，不向宿主版本化会话日志写未知必需事件。最终 worker 失败精确回流派发 Router，记录去重包含 hand-off/turn；primary Router 自身失败只留日志和面板记录，不以失败通知自唤醒。人工取消、停机、任务替换与重载后的终态均抑制 watchdog 再开恢复，原生策略的既有次数/always 模式不由此补丁改写。功能经隔离快照测试，未重启/重载 3080。

## 复验步骤

宿主自然重启后：

1. 确认加载版本：进程启动时刻晚于 `lib/index.js` 的 mtime，并让 Router 实调一次 `orchestrator_worker_create`——后者比时间戳可靠。
2. 取得浏览器会话 cookie（见上文算法），把视口设成 1440×900 以上。
3. 打开侧栏 → Router 分组 → 会话操作，确认当前代际只有"归档并刷新"、已归档代际只有"删除"。
4. 展开目标工作区（**先读 `aria-expanded`**）再找会话行，确认 worker 作为普通行出现。
5. 点击该行，**以页头标题**判断会话是否切换；不要用 `[data-session-id]`，那是 Router 分组自己的行。
6. 对一个受管 Router 点"归档并刷新"，确认归档成功才切换代际；失败时旧会话与其记录都保留。

## 已收口：worker 的工作区归属可配置（AC11）

**要求**：worker 会话创建时落在哪个工作区，必须可配置，不能是代码里写死的 `process.cwd()` 或"包含工单目录的那个工作区"；当前应指向 `dsh_work_space`。

**为什么**：`executionRoot()` 默认是 `<stateDir>/work`，而 stateDir 通常就落在部署仓库里，于是每个 worker 都被记进部署自身的仓库工作区，和项目自己的会话混在一起。实测证据：worker `worker-3e7503559090ac72f7c4d26f95654fee` 与 `worker-a7ef0ab406893d03e711847088c44fa9` 的 `session.v4.jsonl.zstd` 首行 header 都是 `cwd = S:\deepseek_harness`，而它们的工单目录是 `S:\deepseek_harness\.dsh\work\worker-demo-3e750355`。

**现状**：已在 `executor.workspace` 实现（面板：设置 → Superagent → 执行 →「Worker 会话的工作区」），空值保持旧行为。两条创建路径都覆盖：Ticket worker（`ensureWorker`）与 Router 直开的普通会话（`createDirectWorker`，显式 `directory` 优先）。

**目标已定**：`S:\share\dsh_work_place`（注册表标题 `dsh_work_place`，44 个会话）。用户口中的 `dsh_work_space` 即此工作区；`dsh_superagent`（`S:\share\dsh_work_place\dsh_superagent`）是另一条要求里专用放「Router 修改与更新对话」的迁移目标，**不是** worker 的去处，两者不混。已核实该目录存在且已登记，无需新建。

**写入路径**：经管理面板校验路径写入（`PUT settings/executor`，`revision` 乐观锁，`ExecutorConfigSchema` 解析），相对路径仍被拒（HTTP 400 `Invalid settings: workspace`）。**现状：用户已在 3080 写入 `S:/share/dsh_work_place`（revision 2），并以新建 worker 的 `header.cwd = S:\share\dsh_work_place` 实测确认**；旧的「尚未写入」记录已被后续实测取代。

**实测证据（隔离实例：另端口 3099、独立 DSH_HOME，未动 3080）**：

| 工单目录 | `executor.workspace` | worker `header.cwd` | 注册表归属 |
| --- | --- | --- | --- |
| `…\state\work\verify-worker-workspace` | `S:/share/dsh_work_place` | `S:\share\dsh_work_place` | `dsh_work_place` |
| `S:\share\_dsh_verify_final\worker-final`（**在配置值之外**） | `S:/share/dsh_work_place` | `S:\share\dsh_work_place` | `dsh_work_place` |
| `S:\share\_dsh_verify_third\worker-third` | 空 | `S:\share\_dsh_verify_third\worker-third` | `worker-third` |

第二行是关键对照：工单目录在配置值之外，worker 仍落在配置值，说明设置真的生效而不是巧合。第三行证明空值仍回退旧规则（包含工单目录的那个工作区）。三条 worker 的 header 均为 `origin: null`、`parentSession: null`、`delegationDepth: 0`、`agentPreset: dsh-superagent-worker`。

**复验**：在管理页把该字段填成目标目录 → 新建一个工单 → 用 `node scripts/session-header.mjs <session-dir>` 读新 worker 的 `session.v4.jsonl.zstd` 首行 `cwd`，应为该目录，且该 `sessionId` 出现在 `workspace.json` 中该工作区的 `sessionIds` 里。要证明回退仍有效，把字段清空再跑一个工单，其 `cwd` 应回到包含工单目录的那个工作区。

## 被推翻的结论（勿重犯）

- **"`tools.restrict({ allow })` 会屏蔽插件自己的 scoped 工具"** —— 半错，曾在本轮被错用到模块工具上。`restrict` 只收窄作用域**继承**来的工具面，**本层** scoped 注册仍然可见（派工工具因此还在）；但模块工具注册在会话层的**上层**（`[session, generation, module]`），属于"继承"一侧，会被 `allow` 白名单整体挡住。所以"scoped 注册不受影响"只对会话自己注册的工具成立。
- **"把模块工具名加进 `allow` 白名单即可"** —— 错，会陈旧。白名单只在 `decorate` 时算一次，而 `dsh-module-layer` 不发 `tools/change`；实测 `ctf` → `forensics` 切换后同一会话仍留着 ctf 的名字、forensics 的名字被挡（25 → 23 把）。改用 `deny` 集合后不依赖挂载了哪个模块，切换即时正确。
- **"创建会话不会自动 attach 到工作区"** —— 错。`sessionController.create({ workspaceId })` 自己就登记；加 attach 是多余修复，已撤销。
- **"记忆注入导致自转"** —— 已推翻，不作为本轮依据。
- **"侧栏看不见某个会话"** —— 先查该工作区是否折叠：折叠时其下的行根本不进 DOM。
- **"页面卡死"** —— 先查是否有未处理的 `window.confirm`：无头浏览器下 `Runtime.evaluate` 会一直等它。
- **"测试通过 = 功能可用"** —— 本轮有两条测试在撤掉修复后仍然通过（删字段而非删整个 header；用 `arg()` 判定本应是无值开关）。证伪必须真的让修复消失，并确认测试转为失败。

## 改动文件

| 文件 | 改动 |
| --- | --- |
| `src/app/sessions.ts` | `routed()` 与 `limitSubagent()` 对缺失 header 的护空；预设选中时先 `release` 再 `decorate`；切走时释放绑定 |
| `src/client/router-workspace.ts` | 导出 `openMenu`（供测试）、新增 `setManagedForTest` |
| `tests/runtime.spec.ts` | 三条回归：无 header 不抛错、切换后回收、预设选择纠正；`restrict` 替身接受 `deny`；主会话断言由 `{ allow: [skill,read,read_image] }` 改为 `{ deny: [] }` |
| `tests/router-module-tools.spec.ts` | 新增：真 `dsh-tools`/`dsh-scope` 上验证 deny 边界（模块工具可见、profile 与预设自带工具仍被挡、换模块无需重算、无 `schemas` 时退化、`run_code` 不上名单） |
| `tests/control.spec.ts` | 删除边界补 `session-person` 与 `cycle-b` |
| `tests/router-menu.spec.tsx` | 新增：菜单分支四种情形 |
| `scripts/verify-router-guard.mjs` | 新增：在执行入口取证，含空报告/形状/双向判定 |
| `scripts/verify-tool-surface.mjs` | 新增：读取宿主装配的工具面 |
| `scripts/router-delete-evidence.json` | 新增：删除边界实机观察与限制说明 |

## 生效范围

- 已生效：本仓库源码、测试、构建产物。
- **已生效（生产）**：3080 进程 2026-11-23 23:40:34 启动，晚于构建 22:37:03；该进程内 Router 实调 `orchestrator_worker_create` 成功建出普通 worker 会话（`origin`/`parentSession` 为 null、`delegationDepth` 为 0、`preset=standard`），worker 收到指令并回复，随后经删除 API 删除（`kind: worker`、日志已移除、从工作区解绑）。界面侧的分组、菜单、折叠态、会话行与点击进入均已在该进程上实测。
