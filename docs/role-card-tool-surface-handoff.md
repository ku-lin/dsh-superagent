# 角色卡 · 模块 · 工具面：交接给「工作区工具面收口」线（2026-12-04）

> 读这份是因为你要动「按任务区/工作区（模块）走」的工具面，而这条线当前由我持有 `sessions.ts` / `role-cards.ts`。
> 以下只描述现状与机制，不是方案建议；我这条线现在只做收尾与文档。

## 1. 现在「模块 → 角色卡 → 工具面」是怎么连的

三层，彼此**没有**硬连接：

| 层 | 落点 | 作用 |
|---|---|---|
| 模块（模块层插件 `dsh-module-layer`） | `S:\模块harness\modules\<id>\module.json` 的 `roleCards` + 同目录 `role-cards.json`，经 `GET /module-layer/state` 出到面板 | **只是登记与展示**：哪张卡归这个模块、它要哪些 skills。它不创建会话，也不改任何工具面 |
| 工作区归属 | `module_layer_assignment` 存储域的 `moduleId → Set<workspaceId>`（多对多） | 只影响「切到该模块时看得到哪些工区 / 侧栏过滤」，与工具面无关 |
| 角色卡 → 工具面（`dsh-superagent`） | `Sessions.createDirectWorker` → `decorateDirectRole` | **唯一真正裁剪工具面的地方**：`tools.presentAs('native')` + `tools.restrict({ allow })` + 每调用的 `tools.guard`（`cardAllows`）+ 卡 JSON 的 system prompt 段 + 卡自己的 `skill` 加载器 |

带卡的直开 worker 现在跑 `dsh-superagent-role` preset（`cordis.patch.yml` 里新加的一条，只挂 fs/shell/jobs/skill 四族，无 delegation/web/todo）；不带卡的仍 `standard`。

**关键事实：模块/工作区这一层改不动工具面。** 想让「朴素工作区」的会话没有 REA 工具，起作用的是**会话自己的 allow-list / preset**，不是模块归属。

## 2. 为什么 `restrict` 清不掉「本层注册」的工具

DSH `@deepseek-ai/dsh-tools` 的 `view(scope)`（`lib/index.js`）：

```
const layers = this.layers.chainLayers(scope)
const own    = this.layers.peek(scope)
for (const [name, def] of inherited) { if (layers.every(l => l.admits(name))) visible.set(name, def) }
if (own !== undefined) for (const [name, def] of own.tools) visible.set(name, def)   // ← 本层无条件可见
```

- `tools.restrict({ allow })` 装的是**层上的 admits 掩码**，只在遍历 `inherited` 时生效；
- 本层（`own`）注册的条目**直接进 `visible`，不经过 admits**，所以 `restrict` 遮不住它；
- 结论：判断"是否真的隔离"只能看**本层**。我在 `sessions.ts` 的 `ownLayerLeaks()` 就是这么判的（父链解析不到 = 本层；`layers.peek()` 只在运行时暴露时用作加速，用来抓"本层 shadow 同名"这一种情况）。

## 3. REA 工具组由哪一层注册

`mcp__rea__*`（`open_binary`/`inspect_pcap_capture`/`adb` 族等）来自 **profile 级挂载的 MCP server**（`S:\deepseek_harness\.dsh\profiles\web` 的 MCP 配置），注册进**全局工具层**，因此对每个会话都是**继承**面——这正是 `restrict` **能**遮住的那一类。

⇒ 要「朴素工作区进对话没有 REA 工具」，可行方向只有两个（供你定位，不是我要改）：
1. **会话层 allow-list**：给朴素/无卡会话一个只含基础工具的 allow（按名字，不依赖挂了哪些模块）；
2. **preset 层**：朴素会话用一个不含 MCP 工具面的 preset。
   注意别用"模块挂载时动态改 allow"——`restrict` 的白名单只在 `decorate` 时算一次，模块挂载/切换不会重算（`dsh-module-layer` 也不发 `tools/change`）。

## 4. 文件归属（避免撞车）

| 文件 | 现在谁持有 | 我下一步还打算动吗 |
|---|---|---|
| `src/app/sessions.ts` | 我（本线），已提交 `04a837b` | **暂时不再动**；若端到端收尾要改，我会先报 |
| `src/app/role-cards.ts` | 我（本线） | 可能要收紧四张取证卡的 `pipeline_tools`（仅数据），动之前报你 |
| `cordis.patch.yml` | 我（本线，只加过 `dsh-superagent-role` 一条） | 暂不动 |
| `docs/role-card-rounds.md`、`docs/role-card-tool-surface-handoff.md`（本文） | 我 | 会继续补文档 |
| `src/app/tools/main.ts`、`runtime.ts`、`worker-watchdog.ts`、`failures.ts`、`executor/dsh.ts`、`docs/007`、`docs/009`、`docs/010`、`tests/router-tasks-e2e.spec.ts`、`turn-recovery.*`、`regions.*` | **不是我的**（其他线未提交） | 我不碰 |

结论：`sessions.ts` 与 `role-cards.ts` 目前**没有**你可以在不影响我的前提下改的窗口；等你定位出方案、我把这两个文件让出来，再动。工具面收口若只涉及 preset/allow-list 的实现位置，也多在这两个文件里。

## 5. 附：角色卡工具面现状（可复现证据）

3081 旁路实例、`card-e2e-10`、`role_card_id="forensics-mobile"`：

```
session: agentPreset=dsh-superagent-role
tools:   7 ['glob','grep','job_output','pwsh','read','read_image','skill']
catalog: ABSENT (没有注入 <available_skills>)
assistant: ctf-forensics          # 只加载了本卡声明的那个 skill
```

即：卡 worker 的模型面 = 卡声明的 7 个工具；`write`/`edit`/`job_list`/`job_kill` 因 `tool-fs`/`tool-jobs` 整族注册而在本层存在，只能列进卡的 `pipeline_tools` 容忍（**调用仍被卡的执行守卫拒绝**），或被 `restrict` 从可见面挡掉之外的部分——这条取舍见 `docs/role-card-rounds.md`。
