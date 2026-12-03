# Worker 完成回复通知：阶段二实施设计

状态：阶段一只提供设置、保存和历史；本文件是阶段二设计，不代表自动投递链路已接入。阶段二须等用户协调让出后再实施。

## 边界与接线位置

- 开关：`executor.notifyRouterOnWorkerDone`，默认 `true`；使用现有 Executor 块 revision、SQLite 设置版本和配置历史。
- 当前占用：用户说明 `src/app/sessions.ts` 属于模块 harness 的 role-card 线，`src/app/tools/main.ts`、`src/app/runtime.ts` 有他人改动。未收到让出通知前不修改这些文件。
- 获得窗口后，先重新读取当前文件与 Git diff，再局部修改 `answerLater()`、watchdog 的 `notify` 回调和 `Sessions` 投递方法/relay handler。保留他人改动，不用整文件替换。
- 其他必要接点：`src/app/watch-host.ts` 的完成证据提取、`src/app/worker-watchdog.ts` 的 observation/完成通知元数据；若 relay 增加完成副本标签，则扩展 `src/app/effects.ts` 的 payload 类型。实施前逐一核实占用。
- 既有显式 `orchestrator_report` 状态记录、Ticket 生命周期、异常回流和 round iterator 继续工作。此开关只控制新增/既有自动完成回复副本，不能成为通用 `routerMessage()` 的总开关。

## 一份完成证据与一个去重键

定义两路共用的完成事实：

```ts
interface WorkerCompletion {
  routerId: string
  workerId: string
  title: string
  turn: number
  report: string
}
```

`turn` 必须来自 worker 会话已提交日志的 `turn/end.data.turn`，并与最终 `assistant/message.data.turn`、对应 `turn/start.data.turn` 一致。要求结束原因为 `completed`、最终正文非空、未 interrupted、无 tool-call；不能拿 idle、最后一段 commentary 或旧轮次的回复充当最终报告。

复用并统一 watchdog 当前 `tailOf()` 的证据规则，让快速路径也使用该规则。`probeAgent()` / `WatchObservation` 显式带回完成的 `turn`；watchdog 通知必须把它传给 Runtime，不能在 Runtime 凭 `run.from` 或当前最新 turn 猜测。

两路都调用同一个 `Sessions` 完成副本入口及键生成器：

```text
worker-answer:<routerId>:<workerId>:turn:<turn>
```

- 键内明确包含 `workerId` 和实际 `turn`；Router 标识防止跨 Router 串投。
- 不用 hand-off 的 `from`、时间戳、随机数、标题或正文 hash 代替 turn；同一轮的多个 hand-off 也只生成同一完成副本键。
- 快速路径和 watchdog 不再分别维护 `key('worker-answer', ...)` 与明文键。`Sessions.prompt()` 内部对 requestId 的既有转换保持一致即可。
- 继续使用持久 effect 队列及 `AgentDelivery` 的会话历史/inbox 去重。队列行成功删除后，另一观察者晚到或重启重试，仍不能新增第二条会话消息。
- 投递给原派活 Router；不存在时记录失败，不静默改投 master，也不私自创建替代 Router。若后续需要刷新后继映射，须单独定义目标映射，不能让两路得到不同键。

## 消息格式与截断

两路由同一格式化函数产生普通 Router 消息，例如：

```text
Worker 完成回复
worker: session-...
标题: 修复配置保存
turn: 12

最终报告：
已修复配置保存，并完成验证……
```

正文上限建议 8,000 个 Unicode 码点；标题/workerId/turn 独立保留。超限时在末尾增加明确标记：

```text
[报告已截断：原文 N 字符，保留 M 字符；完整报告见 worker 会话 session-... 的第 12 轮。]
```

按码点截断，避免切断代理对。空正文不发送；边界、超限及包含 emoji 的报告均需验证。worker 标识必须来自会话身份，不能从正文解析。

## 开关语义与状态更新

1. 共同完成入口在入队前读取当前设置。关闭时正常返回“已跳过完成副本”，不创建 relay，不作为失败处理。
2. 给完成副本 relay 加明确的可选 `completion` 元数据，区分人工消息、异常消息和 round 消息；禁止对所有 relay 做统一拦截。
3. 实际投递前再读开关：关闭期间尚未投递的完成副本正常消耗/跳过，不发给 Router、不记录错误；已进入 Router inbox 的消息不撤回。
4. 无论开关开或关、是否跳过副本，watchdog 都应确认本轮 `completed`，任务状态照常更新，`sessionCompleted()` 照常执行。不要 early-return 整个 Runtime `notify` 回调。
5. 重新开启只影响后续完成的轮次，不追发已确认完成且被开关跳过的历史轮次。
6. 完成副本失败不把已完成 worker 改成失败，不阻止既有异常记录/轮次处理；错误由投递队列记录并重试。

当前 Settings.save 在 setup 未 configured 时可能安排插件重启，包括无 Source 部署。测试要兼容现有行为；阶段二不顺手改 setup 或重启策略。

## 首次失败即可观察

在带 `completion` 元数据的 relay 实际投递 handler 中捕获 `Sessions.prompt()` / `resolveAgent()` 的异常，第一次失败就写 `logger.warn`，至少带：

```text
worker-completion delivery failed requestId=... routerId=... workerId=... turn=... code=session/not-found error=...
```

- 日志不能等待 `Effects.FAILURES_BEFORE_ERROR` 的三次门槛，不输出整份报告。
- 记录后原样重抛，让 Effects 的 `error`、`attempts` 和重试时间从第一次失败起持久保存；不能 catch 后返回成功导致队列删除。
- 不存在 Router、已释放目标以及持久化 flush 失败都走同一观察路径；重复尝试可限频，但首次记录必须保留。
- 关闭开关走成功跳过分支，不能触发这类 warn。

## 验收：独立旁路实例

仅用异端口（例如 3099）和独立 `DSH_HOME`，同时确认插件 `stateDir`、会话存储及日志也位于旁路目录。先检查端口可用。禁止向 3080 发请求、改其 profile/patch、重启其进程或共用它的数据库。

旁路可只读复用宿主依赖，但构建产物应隔离，避免覆盖正在使用的链接包产物。若使用 node_modules junction，清理时先删除 junction 本身，绝不能对 junction 递归删除其目标。

| 验收 | 操作 | 必须保存的证据 |
| --- | --- | --- |
| 开 → 收到 | 默认值/显式 true 时完成一轮；让快速路径与 watchdog 都观察同一 workerId+turn，再重跑观察 | 原 Router 恰好一条完成副本；含 workerId、标题和最终报告；两个观察者得到同一键；长文标注截断；另一个 turn 可再收到一条 |
| 关 → 不发不报错 | 保存 false 后完成另一轮，并覆盖“已入队尚未投递时关闭” | 完成副本新增数为 0；无完成投递失败日志；watchdog completed、任务状态与 round 回调仍正常；异常通道仍正常 |
| 重启持久化 | 保存 false，停止并重新启动旁路实例，再读设置并完成一轮；之后 true 再重启复验 | 重启后 false/true 均保留；对应轮次投递行为一致；数据库及日志路径均属于旁路实例 |
| Router 缺失有记录 | 开关为 true，把完成副本指向不存在的 Router | 首次尝试即有带 requestId/routerId/workerId/turn 的 warn；effect 首次 error/attempts 已落盘；无成功回执或静默改投 |

测试补充：中断/错误/blocked 结束、只有 commentary、旧结果、尚有排队输入或后台任务时都不能误报完成；两路先后顺序、重启及模糊投递失败后的重试都不重复。

阶段一的 SQLite close/reopen 测试只证明设置持久化；上述跨实例进程及消息投递验收留到阶段二接线完成后执行。
