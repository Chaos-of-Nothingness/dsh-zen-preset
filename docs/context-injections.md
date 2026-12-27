# 系统注入、角色与Zen模式的清理（1.3.1 / 1.3.2）

> 1.3.2 补充：本文说明的 `runtime-context` / `user-approval` 清理与下面的 system-role 分析是两件事。旧会话真正继续收到旧 `pwsh` persona 的原因是 DSH 追加新 `system/message` 而保留旧 system head，OpenAI 兼容适配器把两者一起发送；这属于系统提示词更新问题，不是 user-role 注入。根因、真实日志与 canonical head 修复见 [stale-system-prompt.md](stale-system-prompt.md)。

适用运行版本：DSH `0.3.0-rc.4`，桌面 profile，模型路由 `openkodo / deepseek-v4.1-flash-1214`（`@deepseek-ai/dsh-llm-pi-ai` 的 `openai-completions` 适配器）。

## 结论

截图里的两块「上下文注入」都不是系统提示词：

| UI 标题 | 实际来源 | 会话角色 | 何时出现 |
|---|---|---|---|
| `上下文注入 · runtime-context` | `dsh-agent-loop` 的 `RuntimeContextProjection` | `user`（`source.kind = "runtime-context"`） | 运行时快照变化时；清空提示只在之前有过快照、现在没有内容时出现 |
| `上下文注入 · user-approval` | `dsh-user-approval` 的 `ApprovalService.setPolicy()` | `user`（`source.kind = "user-approval"`） | 会话的审批策略从 `ask` 切到 `never` 或反向切换时，经 `agent.inject()` 入队一次 |

1.3.1 的Zen模式在 `agent/pre-step` 把截图中的这两类旁白——空的 `runtime-context` 清空提醒和 `user-approval` 策略切换通知——挡在模型准入之前。模型请求不再包含它们，也不为它们付 token；**非空 runtime 快照原样保留**，例如 Timeline 的维护检查点。这里没有改系统提示词，也没有改权限执行。

## 为什么 `runtime-context: none` 会反复出现

`dsh-agent-loop/src/runtime-context.ts` 把上下文做成持久化的 user-role 快照：

- 第一次有内容时发 `<system-reminder>The following information describes your current session…`。
- 内容变化时发“替换先前版本”的快照。
- 之前有快照、现在 `sections` 为空时发：

```text
<system-reminder>
Current runtime context: none. Earlier runtime-context snapshots no longer apply.
</system-reminder>
```

Zen模式的 `truncate` 在每回合第一步把旧快照移出 surface。`RuntimeContextProjection` 听到包含旧快照 seq 的 replacement 后把 `retained` 置空；本回合若又没有新的上下文，`project([])` 就会生成上面这条“已清空”提醒。下一回合再次折叠、再次生成，所以它可以是每回合一次，而不是一次性提示。

`persona.includeRuntimeContext: false` 调用的是 `systemPrompt.suppressRuntimeContext()`，只过滤 `required !== true` 的贡献。DSH 的 `dsh-timeline` 把 `timeline:state` 与 `timeline:maintenance` 注册成 `required: true`，故意绕过该抑制。2026-12-27 在 Work3、Work4 两个真实Zen模式会话日志中分别观察到 16 次、3 次空 `runtime-context`，并与 `timeline:maintenance` 的非空快照交替。`Test` 工作区的 1.3 测试会话从未有过被保留的快照，所以它没有这条；截图来自哪种历史不影响机制。

仅在 `agent/pre-step` 里过滤消息不够：`agent.step()` 在真正发请求前会再次调用 `runtimeContext.project(refreshContext(assembly))`，被过滤的 `context` 仍会被重新 append。因此插件在该 Agent 实例上把 `runtimeContext.project` 包一层：原方法返回的 `source.form === "snapshot"` 且 `source.sections` 为空的提醒被改为 `undefined`；有内容的快照照常返回。插件卸载时恢复原方法。这是对当前 DSH 的 TypeScript-private 字段 `Agent.runtimeContext` 的窄补丁；若升级后字段不存在，插件会记录一次警告，不会假装修好。

所以非空的 runtime-context 快照（Timeline 的 `timeline:maintenance` 进度检查点、subagent 身份、可用的 cwd/审批/沙箱状态等，只要 DSH 实际产出文本）仍按原设计进入模型；只删掉“本来就没有上下文，特此通知”的旁白。DSH 的 `required: true` 语义没有被推翻，实际沙箱、审批、Timeline 数据也没有被删除或放宽。

## 为什么审批通知只是一次性文本

`ApprovalService.setPolicy(agent, policy)` 先写持久事件 `approval/policy`，再执行：

```js
agent.inject(createUserMessage({
  content: [{ type: 'text', text: 'The user changed the approval policy from "…" to "…".' }],
  source: { kind: 'user-approval' },
}))
```

它不是系统段，也不是权限本身。真正的 `approval.request()` 每次都读会话当前策略，`never` 在调度任何 answerer 之前就确定返回 `rejected`。因此隐藏通知不会使工具变成可审批或放宽沙箱；它只让模型不再收到“策略刚被切换”的旁白。Zen模式本来已通过 `complete` + `includeRuntimeContext:false` 隐藏常规的 `approval:policy` 快照，所以这也与原有设计一致。

## 1.3.1 的实现位置

`index.js` 的 `agent/pre-step`：

1. 在每个 step 调用下游 `next()` 之前，为本 Agent 安装幂等的 runtime-context 投影包装：只丢弃原方法生成的空 `sections: []` 提醒，非空快照原样返回。默认 terminal 与后续 `step()` 都经过这层包装。
2. `await next()` 后，只过滤 `source.kind === "user-approval"` 的消息，以及 `source.kind === "runtime-context"`、`form === "snapshot"`、`sections.length === 0` 的消息，再返回 `{ ...decision, messages }`。
3. 普通用户消息、tool 结果、非空 runtime 快照以及其它来源（例如任务、目标、技能等）不在此过滤列表；是否显示由各自原有机制决定。
4. 清理函数只恢复仍指向本插件包装函数的投影；若插件热重载时新实例已接管，不会把新实例的补丁撤掉。

日志只增不减：已经被旧版本写入 `user/message` 的审批旁白仍是历史事件，界面可能仍显示；Zen 的下一回合折叠会把它移出 surface，新版本不会让它进入模型请求。仍在 inbox 中未消费的 `user-approval` 会在被 claim 时过滤掉，不提交成 `user/message`。

## 系统提示词与插件提示词：真正的分界是角色与生命周期

「系统提示词 vs 插件提示词」不是互斥分类。

- **作者**：当前Zen模式的三行 persona 就是插件 `@deepseek-ai/dsh-persona` 写入的。它调用 `systemPrompt.section({ name: 'deployment:persona-prefix', complete: true })`，因此进入 system 槽。
- **角色/通道**：同一插件或核心服务也可以生成 user-role 消息（工具结果、`agent.inject()`、runtime context）。截图的两种注入是核心服务生成的 user 消息，不是另一个“系统提示”。
- **线上位置**：当前路由是 `openai-completions`。`dsh-llm-pi-ai/src/context.ts` 的 `splitSystemPrompt()` 把历史最前面的 system 消息取出来作为 `systemPrompt` 顶层槽，其余 user 消息按顺序留在 `messages`。所以 persona 是稳定、独立的 system 指令；两类通知只是对话里的 user 内容。
- **管理方式**：系统段有注册、替换、退休与 `complete` 语义，DSH 还会记录 `system/message` 的 section 来源；user 注入进入普通消息面，会占对话位置、参与折叠/压缩，也可能被后续内容挤掉。把 persona 搬进 user 消息，就失去了这些明确语义。
- **成本**：计费/上下文占用主要看文本 token，不看“谁写的”。把同样的三行从 system 搬到 user 不会减少 token；删掉 system 再在 user 里写一遍仍是同一笔开销。1.3.0 的固定文本已只剩约 157 个 `o200k` token（含工具 schema），继续动角色不是节省路径。
- **遵循程度**：主流模型通常被训练为对 system 指令给予更高优先级，但这是模型/供应商行为，不是 DSH 强制保证，也没有一个通用的“强多少倍”常数。把指令移到 user 角色可能让它看起来像普通用户内容，更容易被后续用户文本或工具输出覆盖。`openkodo` 后端是否对两种角色做特殊改写无法从这里证明；要做行为层面的定量结论，需做同文本、同任务、随机顺序、多轮重复的 A/B，本次没有做，也不影响上面的结构结论。
- **安全边界**：系统提示词不是权限执行器。无论 persona 在哪个角色，沙箱、审批和工具白名单都由 DSH 代码执行。隐藏通知不会改变它们。

因此建议保留这三行在 system 槽；Zen模式要减噪，应移除的是 user-role 的自动旁白（本次已做），而不是把唯一的系统指令改成用户消息来模拟。

## 验证与边界

- `scripts/smoke.cjs` 用真实安装的 `dsh-llm` 加载插件，验证：空 runtime-context 提醒被投影包装过滤、非空快照原样保留、下游消息数组不被修改、空的 `runtime-context` 与 `user-approval` 被精确过滤、普通用户消息保留、重复调用幂等、清理后恢复原投影方法。
- 既有 `portablegit-test.mjs`、`search-test.mjs`、`preview-request.cjs`、`shield-smoke.mjs` 继续通过；这些清理首次随 `1.3.1` 加入，当前版本为 `1.3.2`（另含旧 system head 修复）。
- 本次修改时 DSH 主进程仍在运行，其他工作区还有活动会话，未强制重启。因此上面的“模型请求不再包含空提醒/审批旁白”由 DSH 0.3.0-rc.4 源码路径与插件回归测试支持；尚未声称已完成重启后的新请求头实测。重启后可用会话日志检索 `user/message` 的 `source.kind` 确认：新回合应无空的 `runtime-context` 和 `user-approval`，非空 `runtime-context`（若 DSH 产出）仍可有；`system/message` 的三行 persona 与 `bash`、`tools` 两个 schema 应保留。旧 `system/message` 的清理与验证以 [stale-system-prompt.md](stale-system-prompt.md) 为准。
