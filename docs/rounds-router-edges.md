# 任务板接上真实依赖：轮次、验收与冻结范围

这份文档是这次改造的合同：每一轮的目标、验收标准（可判真假）、验证命令，以及谁在改哪些文件。它按 `src/core/round-iterator.ts` 的语义写——**会话结束不等于验收通过**，只有每个条件都有非空证据的 pass 才算过；同一条件反复不过就走 blocked，而不是无限重试。

## 0. 冻结范围（并行线）

本工作区现在**没有 AgentTeams 成员**；并发来源是另一个 DSH 会话，它留下了这些未提交改动：

| 文件 | 最后改动 | 处置 |
|---|---|---|
| `src/app/coordination.ts` | 13:52 | **冻结**：内容原样保留，本轮任何人不改；快照在 `.artifacts/freeze/parallel-line-20261201.patch` |
| `tests/coordination.spec.ts` | 13:59 | 同上 |
| `scripts/verify-worker-workspace.mjs` | 17:38 | 同上 |

我占用（本轮只允许我改）：`src/app/tasks.ts`、`src/app/router-tasks.ts`、`src/app/http.ts`（只读确认）、`src/client/task-rail-data.ts`、`src/client/workboard.tsx`、`tests/router-ui-defaults.spec.ts`、`tests/workboard.spec.ts`。

冲突面：`src/app/runtime.ts` 是 Router 工具的注册处（并行线 17:12 动过、内容已与 HEAD 一致）。R2 若必须改它，先停下来对齐，不硬闯。

> 「停」的含义：不杀对方的进程、不回滚对方的改动，只保证**同一批文件不会同时被两条线改写**。要硬停那个会话，需要用户在它那边暂停，或给出 session id 由我在 DSH 侧取消。

## 1. 问题陈述

任务板图画的是"谁等谁"，但它画不出来：`RouterTasks.rail()` 对每一行都写死 `blocksIds: [], blockedByIds: []`，`router_task` 表也没有任何关系列。于是 `readGraph` 把全部行放进第 0 列——图退化成单列、零连线，而"可开工"判词会挂在每一行上。

同时要承认：**Router 自己的行之间没有真正的 task→task 依赖**。系统里只有一种被强制执行过的顺序——**轮次**（`nextPending` 只放行前驱全 pass 的那一轮）。所以正确做法不是凭空造边，而是把"轮次"这个真实字段发布出来，让图的横轴等于真实存在的顺序。

## 2. 设计决定（写死在实现里）

1. **横轴 = 权威给出的序列**：`rail()` 把它实际用来排序的序列（`order` 数组，即当前 run 的轮次）一并发布为 `sequence`。有 `sequence` 时，列 = 序列项，行按序列归列；没有 `sequence` 时只有一列，且**不画任何门线**。
2. **门的粒度是列，不是卡片**：轮 i+1 要等轮 i 整轮 pass，所以线画在**列与列之间**，不假装某两张卡片之间有依赖。
3. **`edgeSource` 三态**：`rounds`（有权威序列）、`taskboard`（挂了 Taskboard 的真实 blocks 边）、`none`（谁都没说）。`none` 时一行都不许印「可以开始」——未读到的边是未知，不是没有。
4. **两源不混算**：Taskboard 的 blocks 边与轮次序列各自带 provenance；合并展示时以列分组为准，边的来源写在读数上，绝不把"轮次顺序"说成"依赖边"。

## 3. 轮次与验收

### R0 · 基线（已完成）

目标：右栏任务页从"迭代脊柱"换成节点板，并把诚实门钉住。
验收：`tests/workboard.spec.ts` 11 项、`tests/styles.spec.ts`、`tests/docs.spec.ts`、`tests/router-ui-defaults.spec.ts` 全过；`pnpm typecheck`、`pnpm build` 退出码 0。
验证：`pnpm vitest run tests/workboard.spec.ts tests/styles.spec.ts tests/docs.spec.ts tests/router-ui-defaults.spec.ts && pnpm typecheck && pnpm build`

### R1 · 契约（本轮）

**状态：已完成（2026-12-01 18:34）。证据：`tests/workboard.spec.ts` 15 项、`tests/router-tasks.spec.ts` 7 项、连 `styles`/`docs`/`router-ui-defaults` 共 38 项通过；`pnpm typecheck` 与 `pnpm build` 退出码 0；`lib/client.js` 与 host 产物里都能查到 `sa-board-gate` / `workboardRound` / `sequenceIndex`。**

实现落点：`src/app/tasks.ts`（`RailEdgeSource` + `sequence` + `sequenceIndex`）、`src/app/router-tasks.ts`（去重后的序列逐字发布，不给卡片造边）、`src/app/http.ts` 与测试替身补 `edgeSource: 'none'` 兜底、`src/client/task-rail-data.ts`（透传三字段）、`src/client/workboard.tsx`（`placeOf(tasks, sequence)` 两套网格、列标题只说序号、列间虚线门）、`src/client/locales.ts`、`src/client/client.css`。

目标：把权威序列发布到 rail 契约里，并让客户端按它分列、按它决定敢不敢说"可开工"。
验收：
1. `RailView` 带 `sequence?: readonly string[]` 与 `edgeSource: 'rounds' | 'taskboard' | 'none'`；`router-tasks.ts` 在有 `order` 时发布 `sequence: order`、`edgeSource: 'rounds'`，无 `order` 时 `edgeSource: 'none'` 且 `sequence` 缺省（**不是空数组**）。
2. 客户端 `loadRouterRailTasks` 透传两字段；`Workboard` 在 `sequence` 存在时按列分组（列数 = 去重后的序列项数），行不属于序列时进末列 `未排轮`。
3. 列与列之间画门线，**卡片之间不画**（除非有 taskboard 真边）。
4. `edgeSource === 'none'` 时渲染结果不含「可以开始」（渲染断言）。
5. 旧行为不回归：`router-ui-defaults` 8 项、`workboard` 11 项仍过。
验证：`pnpm vitest run tests/router-ui-defaults.spec.ts tests/workboard.spec.ts tests/tasks.spec.ts && pnpm typecheck`

### R2 · 生产端

**状态：已完成（2026-12-01 18:45）。证据：`tests/router-tasks.spec.ts` 9 项 + `tests/router-tasks-e2e.spec.ts` 2 项（真 Runtime / 真 Store / 真路由），连同 R1 的 4 个 spec 共 42 项通过；`pnpm typecheck`、`pnpm build` 退出码 0。**

实际做法与合同里写的不一样，而且更好：**没有**给 `router_task` 加列、**没有**迁移、**没有**动发布路径。轮次归属用系统里已经存着的事实推导——`RoundRecord.session` 记录了"这个对话是第 2 轮的"，而发布的 task 带着 `sessionId`，两下一对即得列号（`router-tasks.ts` 的 `bySession`）。合同里那条 `upsertWorker` 带 round 的做法会引入一个新字段，还得让发布方知道自己是第几轮，反而更容易说谎。

**过程中挖出的真 bug**：`roundOrder()` 一直只存在于 Runtime 类上，`httpHost()` 拼给路由的那个对象字面量里**根本没有这个成员**，于是 `runtime.roundOrder?.()` 永远是 `undefined`，`GET tasks/rail` 永远回 `status`——存了多少轮都看不见。route 级测试第一次跑就红（`expected 'status' to be 'rounds'`），补上成员后转绿。这条正是"会话结束≠验收通过"的实例：单测全绿时这条线其实是断的。

验收：3 轮 run 的 route 级测试通过，`sequence = ['r1','r2','r3']`、绑定 Session 的 task 落在 `sequenceIndex: 1`、未绑定的一行 `undefined`、卡片边仍为 0。
验证：`pnpm vitest run tests/router-tasks.spec.ts tests/router-tasks-e2e.spec.ts`

### R3 · 两源并存

**状态：已完成（2026-12-01 18:54）。证据：`tests/router-ui-defaults.spec.ts` 9 项（含 `besideOf` 四向）与 `tests/workboard.spec.ts` 16 项（含渲染断言），连同 R1/R2 共 44 项通过；`pnpm typecheck`、`pnpm build` 退出码 0。**

做法与标题里原来的"合并"相反，而且这是有意的：**不合并，只并列**。两边的编号空间不同（`router_task.id` vs Taskboard 的 `identifier`），按 identifier 硬配会把两件不相干的事连成一条边——那正是"互相冒充"。所以：

- Router 的答案**没有轴**时（`edgeSource: 'none'` 且无 `sequence`），额外读一次看板，若它有真实边，就在 `RailResult.beside` 里报"看板另有 N 条边、M 行"，**一行不并、一条边不借**；渲染上只有 `source === 'none'` 时才出现这句话。
- Router 的答案**有轴**时（有 `sequence`）根本不提第二个源：这页能画的它都画了，多一句只是噪音。
- 看板读不出来、或它自己也没边，就不算"第二种说法"，一字不提。

验收：`besideOf` 四向（有边→报数；有轮次→不说；无边的板→不说；读失败→不说）＋渲染断言（报数出现、且**零** `sa-board-line`）。
验证：`pnpm vitest run tests/router-ui-defaults.spec.ts tests/workboard.spec.ts`

### R4 · 视觉验收

**状态：已完成（2026-12-01 19:43），在真 DSH 实例里看的。证据：`.artifacts/shots/r4-03-rail.png`（图）、`r4-04-rail-fixed.png`（修完的排序声明）、`r4-06-rail-list.png`（清单）、`r4-07-rail-zoom.png`（缩放）；另有三张 232/420 静态渲染图 `board-*.png`。**

**一次性实例怎么起的（可复现，且不碰操作者的数据）**：

1. `DSH_HOME=.artifacts/r4`，自建 `profiles/r4`：`package.json` 只声明 `dsh.profile.bundles = [@deepseek-ai/dsh-base, @deepseek-ai/dsh-web-app, dsh-superagent]`，`cordis.yml` 与 `cordis.patch.yml` 都是 `[]`（插件自身 bundle patch 负责挂载，不覆盖任何东西）；
2. `node_modules` 用 **junction** 指向操作者 `profiles/web/node_modules`（只读共享宿主包与本仓的 `link:`，不复制、不安装）；
3. `DSH_HOME=<temp> dsh --profile r4 --port 3099 --no-open` → 真 Web UI，侧栏已经出现「Router」组与「Router 对话 / Router 工作区」两个动作，右栏出现「迭代进度」；
4. 用 seed 脚本往该实例**自己的** `superagent/orchestrator.sqlite` 写 7 条 `router_task` 与一份 3 轮 run（第 1 轮绑 s1、第 2 轮绑 s2），于是 rail 真的按轮次分列，不是摆拍。

**看到的东西（真值，不是替身）**：

1. **一个真 bug**：rail 上写着「看板无依赖边，按状态排序」，可下面的列明明是轮次——排序声明只有两态，漏了"按轮次"。修成三态（有 `sequence` 说「按 N 轮排序」）后重载，`r4-04` 里变成「按 3 轮排序」。**这就是视觉验收的意义：单测和渲染断言都不会替你发现两句自相矛盾的话。**
2. 卡片、五态标记、两种依赖措辞（「等 1 项」真边 vs「等前 1 轮」轮次门）、列间虚线与缩放控件（点「+」：`scale(1)` → `scale(1.2)`，画布 `overflow: hidden`）在真宿主主题下全部正常工作；
3. 清单在真宿主里 7 行齐全，待拍板 → 进行中 → 受阻 → 未开始 → 已交付，`T-XA` 显示「未排轮」而不是「可以开始」；
4. 收尾：先 `cmd /c rmdir` 摘掉 junction（操作者 `node_modules` 前后都是 153 项，一个字节没动），再删临时 home；3099 已无监听、无残留进程。

**静态渲染那套（`tests/workboard-render.spec.ts`）保留**：它能在没有实例的环境里给出几何证据（232px `scrollWidth = clientWidth`，一列卡片占满、门线压在边缘，说明这个宽度该用清单），成本近乎零。

### R5 · 收口

**状态：已完成（2026-12-02 22:35）。证据：`docs/005-panel.md`、`docs/007-architecture.md`、`CHANGELOG.md` 的三处更新与实现同在 `baf154a`；`pnpm exec tsc --noEmit` 退出码 0；`pnpm vitest run` 为 111 个文件 → 105 通过 / 5 失败 / 1 跳过（1727 条用例 → 1687 通过 / 38 失败 / 2 跳过），失败集恰是 R0 基线的 host 侧 5 个 spec（`commands` / `deployment` / `environment` / `service-script` / `sources`，均为 POSIX `sh`/`sleep`/符号链接），无一条来自本轮。**

目标：文档与变更记录同步，全量套件回到基线。
验收：`docs/005-panel.md`、`docs/007-architecture.md`、`CHANGELOG.md` 更新；`pnpm vitest run` 的失败集与 R0 基线一致（只剩 host 侧需要 POSIX `sh`/`sleep`/符号链接的那 5 个 spec）。
验证：`pnpm vitest run 2>&1 | Select-String 'Test Files|Tests '`

## 4. 不做（明确划出边界）

- 不造 task→task 的伪依赖；轮次之外没有真实边就承认没有。
- 不改 `router_task` 表结构（R1 不需要迁移；R2 要加列时单独一轮、单独迁移）。
- 不动并行线占用的三个文件。
- 不把超工的 `CARD_W = 380` 照搬进 232px 的右栏。