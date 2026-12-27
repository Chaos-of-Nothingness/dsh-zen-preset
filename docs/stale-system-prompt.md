# 1.3.2：旧会话仍在使用旧 `pwsh` persona 的原因与修复

适用：DSH `0.3.0-rc.4`，路由 `openkodo / deepseek-v4.1-flash-1214`（`@deepseek-ai/dsh-llm-pi-ai`，`openai-completions`）。

> **1.6.2 更正（2026-12-28）**：本文记录 1.3.2 修复“幽灵提示词”的原始过程。其中把 `normalizeSystemHead()` 放在 `agent/pre-step` 是**生命周期错误**：`system/message` 在持久格式中属于 step，DSH 却要等 pre-step 返回后才写 `step/start`。运行时 `Session.append` 不校验这项关系，因此当时能写入；重启恢复时严格校验会报 `system/message does not match an open turn and step`。1.6.2 保留 pre-step 的 collapse，把 canonical head 的写入移到 `step/start` 之后、`systemUpdates()` 之前的 `agent/request`。下文“1.3.2 的实现”保留历史记录，写入位置以 [system-head-lifecycle.md](system-head-lifecycle.md) 为准。

## 结论与更正

你的观察是对的：**先前创建的会话没有真正只收到新提示词。** 1.3.0/1.3.1 的 `request/header.tools` 确实只剩 `bash, tools`，但模型的 system 槽仍同时包含旧 `pwsh` persona 与新 `bash` persona。之前只看请求头和新增 `system/message`，错误地推断旧会话已经只收到新 persona；这个结论作废。

1.3.2 修复方式是：Zen模式每回合把受保护的 system head 规范化为**当前实际组装的唯一 persona**，并折叠后来追加的 system 更新。追加日志中的旧文本不删除。

## 真实证据：Work3 旧会话（14:43:24）

会话 `session-634f8b74-4809-4ff5-a0b0-3a34d83a12c7`，重启后第一轮（turn 16）的关键事件：

| seq | 事件 | 内容 |
|---:|---|---|
| 15 | 旧 `system/message` | 旧 persona：`pwsh使用命令，tools查找工具。` |
| 9079–9080 | Zen collapse | 只折叠普通消息范围；保留 node 0 的旧 system head |
| 9082 | 新 `system/message` | 追加：`From this point onward… replaces all earlier system-prompt sections.` + 新 persona `bash执行命令；tools查找工具。`，`reset:true, complete:true` |
| 9085 | `request/header` | 工具只有 `bash, tools`；没有 `pwsh` schema |
| 9086 | `developer/message` | 记录 `tool-addition: bash` 与 `tool-removal: pwsh` 等 |
| 9095 | `tool/call` | 模型调用的是 **`bash`**，但命令写成 PowerShell cmdlet：`Get-Process … Select … Format-Table …` |
| 9096 | `tool/result` | `bash: Get-Process: command not found` 等 |
| 9101 | assistant reasoning | **“The system says \\"pwsh使用命令\\" meaning use pwsh for commands. Let me call pwsh -Command.”** |
| 9102 | `tool/call` | 仍调用 `bash`，参数里用 `pwsh -NoProfile -Command …` 一次性子进程 |
| 9782 | turn 17 reasoning | 再次引用：**“The instruction says \\"pwsh使用命令\\" — hmm … Let me try pwsh.”** |
| 10672 | turn 18 | 适应后说 “Switched to the new bash tool (Git Bash) — fine.”，之后正确使用 Bash 语义 |

这说明工具定义已经切换，模型也确实只能调用 `bash`；错的是它看到的指令文本仍冲突。它有时能在几次失败后适应，但并非可靠地立即切换。

## 为什么 Work4 看起来正常

旧会话 `session-18570264-a028-44c1-9b80-8ac2cfaf817b` 在 15:18:26 同样追加了新 system 消息（seq 1060，仍带替换通知），请求头也只有 `bash, tools`（seq 1063）。从 seq 1067 起，它的首个 assistant 就直接调用 `bash` 执行 Bash 命令，没有引用旧 persona。它恰好优先遵循了后出现的新句；这不能证明旧句已消失。同一个适配器和同样的双 system 输入，在 Work3 出现冲突遵循，在 Work4 没有明显发作，属于模型面对冲突提示时的随机性。

## 源码路径

1. `dsh-system-prompt/src/admission.ts` 的 `replaceSystemPrompt()` 在完整 persona 改变时生成新的 `system/message`，带 `reset:true, complete:true` 和 supersession 通知。`systemUpdates()` 把它作为 `append` 写入会话，而不是覆盖旧 head。
2. `dsh-session/src/session.ts` 的 `deriveMessages()` 按 surface 顺序派生所有消息；`deriveEventMessage()` 对每个非空 `system/message` 原样返回，不在这里淘汰旧 system。
3. Zen 的 `collapse()` 只保护 node 0，将其后历史替换为一条空 user 消息。旧 head 因 DSH 保护规则不能用 user replacement 删除，后来追加的新 system 则随历史被折叠；所以每回合留下来的是**旧** head。下一回合 DSH admission 状态已认为新 persona 已提交，不会再追加。
4. `dsh-llm-pi-ai/src/context.ts` 的 `splitSystemPrompt()` 从历史开头收集**所有连续的 system 消息**并 `join('\n\n')`。实际请求因此是旧 persona + 替换通知 + 新 persona。`openai-completions` 的 `supportsMidConvoSystemMessages` 默认不开启，且无论是否开启，最前面的旧 system 都已经进入拼接的 systemPrompt。

## 1.3.2 的实现

`index.js` 在 `agent/pre-step` 的 `step === 1`、Zen collapse 之后调用 `normalizeSystemHead()`：

1. 通过当前 `systemPrompt.assemble({ agent, session, scope: agent, signal, modelSelection })` 取得本次真实组装的最终 sections；要求恰好一个非退休且 `complete: true` 的 section，并调用 DSH 自己的 `renderPrompt()` 解析变量与拼接。
2. 比较当前 surface node 0 的 system 消息：必须同时满足只有一份文本、文本等于当前渲染值、来源是 `system-prompt`、`reset:true, complete:true`、唯一 active section 且 `contentIndex:0`。若 node 0 仍是旧 persona、包含替换通知，或 surface 里还有额外的 system 节点，则执行修复。
3. 用 `createMessage()` 构造干净 system 消息：内容只有当前 persona；来源 `sections` 只有同名/同 order/active/contentIndex0；`reset:true, complete:true`。
4. 以 `surfaceOp: { op: 'replace', startSeq: headSeq, endSeq: headSeq }` 和 `sourceEventSeqs:[headSeq]` 追加新的 `system/message`，满足 DSH “node 0 只能由一条 system/message 原地替换”的保护规则。**（1.6.2 更正：此 append 必须在 `step/start` 之后执行；1.3.2–1.6.1 把它放在 pre-step 是导致日志损坏的缺陷。）**
5. 该事件同时更新 system admission 投影。随后 `agent.step()` 的 `systemUpdates()` 读取到已提交状态与当前 assembly 完全一致，不再追加带替换通知的新消息。
6. 旧的后续 system 更新（以及旧对话）已被 Zen collapse 移出 surface，只留追加日志。下一回合 head 已是 canonical，`normalizeSystemHead()` 不再写入任何事件，也不会每回合重复生成。

这一层只作用于Zen模式 agent 的 step 1；失败只记 warn，不阻断回合。它依赖 DSH 0.3.0-rc.4 的系统段投影与 surface 规则；升级后若 `assemble()` 的形状不再是一个 complete section，会跳过规范化而不是猜测。

## 回归

`scripts/smoke.cjs` 新增真实安装的 `dsh-system-prompt.renderPrompt` 验证，模拟：

- node 0 旧 `pwsh使用命令` persona；
- node 1 DSH 后来追加的新 system 消息（替换通知 + `bash执行命令`）；
- node 2 旧用户消息。

调用真实的插件 `agent/pre-step` 后检查：Zen collapse 把 node 1/2 移出 surface；node 0 被新 `system/message` 替换；最终 surface 只有一个 system 节点，内容严格等于当前渲染的新 persona（没有旧句，没有替换通知）；来源元数据 `reset:true, complete:true, active, contentIndex0` 正确；第二次同回合检查不再写入。其余 smoke、Bash 27/27、搜索、shield 与 preview 继续通过。

**未做重启后的真实请求复测。** 修改时 DSH 主进程仍在运行，Work4 还有长轮询工具调用；没有强制中断。`npm pack --dry-run` 已核对版本 `1.3.2`、9582 个文件，包含本报告。1.3.2 生效需重载/重启 DSH，之后旧 Zen 会话的新回合应从 surface 与请求中彻底移除旧 persona。真实请求体本身 DSH 不写入日志，后续可通过：(a) 看新回合是否出现 Zen 写入的 canonical `system/message`（替换 node 0）；(b) 看模型是否仍引用 `pwsh使用命令`；(c) 必要时在隔离 profile 捕获 wire body 验证 system 文本。旧会话的历史日志和界面旧消息仍会显示过去的 pwsh 行为，那不代表新回合仍收到旧指令。
