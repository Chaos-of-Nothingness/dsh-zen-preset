# 意外中断与接续（1.6.3）

## 结论

**1.6.3 起，上一回合意外中断后，下一次尝试可以接着做。** 原任务、模型已经完成的工具调用及结果仍留在模型可见的 surface 里；模型不必依赖“中断前已经成功写入记忆”。连续失败时上下文继续保留，直到某一回合正常 `completed`；之后的下一个普通回合恢复 Zen 的遗忘规则。

这里保证的是**下一次尝试可接续**，不是替 DSH 自动无限重试 502。上游仍可能在重试后再次失败，但每次重试都保留工作现场。

## 为什么旧行为会丢掉未写记忆的进度

Zen 的跨回合记忆只有工作区里的 `memory.md`。正常回合结束时，模型应把长期信息写进去，下一回合只带这段记忆重新开始。然而模型也可能在工具执行到一半时被外部原因打断：HTTP 502、用户取消、应用退出、崩溃恢复、token 上限等。此时模型没有机会调用 Bash 更新记忆，`memory.md` 还是上一回合的版本。

1.6.2 及更早版本在下一次 `agent/pre-step` 的 `step === 1` 无条件调用 `collapse()`：把 system head 之后的所有 surface 节点替换成一条空 user 消息。如果上一回合未完成，这会把原请求和所有工具结果从模型请求中移走；新用户消息“继续”面对的是空上下文和陈旧记忆，无法保证接着做。

## 1.6.3 的规则

`previousTurnCompleted(session, turn)` 在当前 `turn/start` 已提交后，从日志末尾向前找到最近一条 `turn/end`，要求它属于 `turn - 1` 且 `reason.kind === 'completed'`。只有满足该条件（或尚无上一回合的新会话）才调用原有 `collapse()`。

| 上一回合结束原因 | 下一次尝试是否保留 surface | 说明 |
|---|---|---|
| 无上一回合 / `completed` | 否，正常折叠 | Zen 的正常跨回合遗忘不变 |
| `error` | **是** | 例如 502、网络断开、上游错误、工具/循环异常 |
| `aborted` | **是** | 用户取消、父代理取消、hook 取消、进程处置 |
| `interrupted` | **是** | DSH 恢复时为崩溃遗留的开放回合追加的 synthetic closer |
| `max-tokens` | **是** | 输出达到上限，模型可能没写完计划或记忆 |
| `blocked` | **是** | step 被拒绝；若此前还有未完成上下文，也不能趁机清掉 |
| 其他非 `completed` 原因 | **是** | 采用白名单：只有明确 `completed` 才允许遗忘 |

多个失败连续发生时，每次新回合都看到上一回合不是 `completed`，因此继续保留；失败的尝试本身也追加在同一个 surface 上。接续回合正常完成后的**下一个**回合才折叠：届时被遮蔽的范围包含最初失败的尝试、每次重试以及成功恢复的回合，追加日志仍完整保留全部事件。

## 模型在接续回合看到什么

- 保留的 system head 与原始工作上下文：原用户请求、已产生的 assistant/tool 调用及完整结果。`pairsStayWhole` 的原有约束仍在，不会因折叠切断工具调用/结果配对。
- 当前新的用户消息（例如“继续”或“刚才 502 了，请接着做”）。
- 不额外伪造一条 user/assistant 消息，也不自动改写记忆文件；模型根据已保留的真实进度自行继续，并在合适时更新记忆。

**工具装载仍按回合重置。** 接续回合第一次请求仍只提供 `bash`、`tools` 与 `pinned`；这不会改变 1.5.0 起的按需装载语义。若中断前使用过可选工具（如 `read`、`web_search`），模型在保留历史中能看到之前的调用与结果，需要继续使用时先调用 `tools load`。持久 Bash 的进程、目录、变量和后台作业仍按 Bash 自身生命周期保留。这样无论错误发生在同一进程，还是崩溃后重启、插件内存状态已丢失，接续规则都一致。

## 实际 502 会话的只读核对

本机一个 Zen 会话在 turn 9 运行时遇到上游 502：

- `turn/start 9`：`2026-12-27T17:58:48.578Z`
- 本回合共 74 个 step、89 次 `tool/call`，全部是 `bash`；最后成功完成的 assistant 消息在第 73 步。
- 第 74 步只有 `assistant/attempt`，没有完成的 assistant 消息；随后 `step/end`，最后 `turn/end { turn:9, reason:{ kind:'error' } }`，错误为 `SERVER` / HTTP 502 / `providerRetryAfterMs:60000`，时间 `2026-12-27T19:02:30.797Z`。
- 该会话 `memory.md` 最后修改时间是本地 `2026-12-28 01:48:54`（`17:48:54Z`），早于 turn 9 开始约 10 分钟，说明模型在本回合确实没来得及更新记忆。
- 1.6.2 下一次 `agent/pre-step` 会折叠该回合；1.6.3 在**实际日志的临时副本**上运行：恢复前 surface 166 个节点，新回合 pre-step 添加 0 条事件，surface 仍为 166 个节点；`agent/request` 无需重写 head，DSH `systemUpdates(false)` 返回 0 条。探针只改临时副本，没有写真实会话。

## 回归

新增 `scripts/interruption-resume-test.cjs`，使用真实安装的 DSH Cordis 服务：真实 `SessionStore`/`Session`、`SystemPrompt`、投影与 JSONL-zstd persistence，以及真实插件 `apply()`；只使用合成文本和临时目录。

- 分别验证 `error(502)`、`aborted`、`interrupted`、`max-tokens`、`blocked`，以及连续两次 `error(502)`。
- 每个场景先有一个正常完成的回合，确认它仍按原规则被折叠；随后进入一个或多个失败回合。
- 恢复尝试的 pre-step 不追加 `compaction/prune`，surface 节点逐项不变；原任务和进度文本仍从当前 surface 可见；系统 head 保持 canonical，`systemUpdates(false)` 为 0。
- 恢复回合完成后，下一个普通回合才产生折叠；断言中断期间的所有工作消息都在新 `compaction/prune.shadowedSeqs` 中，surface 只剩 system head 与空 user replacement。
- 全部会话 flush 后销毁服务图，用全新的真实 DSH 服务图重新打开，持久化日志全部通过校验。
- 用修复前 1.6.2 的 `index.js` 跑同一回归，会在 `pre-step must not collapse an interrupted turn before a successful continuation` 断言处失败，证明回归确实覆盖此缺陷。
- 1.6.3 同时重跑既有 smoke、system-head 生命周期、memory 12 项、turn-tools 8 项、search、shield、PortableGit 27/27、语法与 npm pack dry-run，全部通过。
