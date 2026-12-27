# dsh-zenith-mode

**Zen模式** —— 给 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）的一个 agent 预设：**正常完成的回合之间不携带上下文，也不继承已装载的工具**。每一回合的模型请求只由一小段系统提示 + 本回合的消息组成；之前正常完成的回合都被移出模型可见的 surface，但完整保留在只增不减的会话日志里。1.5.0 起，每回合都从常驻工具重新开始，需要什么就再 `load` 什么。1.6.3 起，若上一回合意外中断（报错、取消、崩溃、token 上限等），模型可能还没来得及写记忆，因此其工作上下文会保留到后续成功接续，再在下一回合恢复正常折叠。

包名与插件标识：**`dsh-zenith-mode`**；模式选择器显示：**Zen模式**。1.4.0 起由 `dsh-zen-preset` 更名；预设内部 id 仍为 `zen`，已有会话与旧日志无需迁移。1.6.0 起记忆文件按 DSH 会话隔离，1.6.1 起目录键去掉 `session-` 前缀并自动迁移 1.6.0 的前缀目录，1.6.2 起修复 system head 写入时机导致的会话日志损坏，1.6.3 起意外中断的未完成回合可以保留工作上下文接续；旧版工作区共享记忆的处置见[记忆](#记忆)。

名字里的 *zen* 不是冥想计时器，而是「空」：极小的上下文底座、极简的默认工具面、按需装载其余能力。

- 常驻上下文只有 **一段短 persona + 两个起手工具**：持久 `bash` 和 `tools`。Windows 的 `bash` 由随包 Git Bash 驱动；1.3.0 起 `pwsh` 不再是常驻工具，也不再挂载它的终端后端。1.3.3 起 persona 第三行为 `bash持久终端；tools查找工具。`。
- 1.3.1 起，Zen模式不再把 DSH 的**空 `runtime-context` 清空提醒**（`Current runtime context: none…`）和 **`user-approval` 策略变更通知**送入模型。它们是 user-role 注入，不是系统提示词；非空 runtime 快照（例如 Timeline 维护检查点）仍保留。详见[系统注入与角色说明](docs/context-injections.md)。
- **1.6.3 意外中断可接续**：旧版在新回合的 `agent/pre-step` 无条件折叠上一回合。若模型在写记忆前就因 502、取消、进程中断或 token 上限停下，重试时它既看不到原任务，也看不到已完成的工具进度。1.6.3 只在上一回合正常 `completed`（或新会话尚无上一回合）时折叠；`error`、`aborted`、`interrupted`、`max-tokens`、`blocked` 等未完成回合的 surface 会原样保留，连续失败也继续保留，直到后续某一回合正常完成，之后的下一个回合再恢复正常遗忘。详见[意外中断与接续](docs/interruption-recovery.md)。
- **1.6.2 修复历史加载失败**：1.3.2–1.6.1 在 `agent/pre-step` 就追加规范化后的 `system/message`，但 DSH 此时尚未写入 `step/start`。运行时能接受，重新加载时却会被格式校验拒绝（`system/message does not match an open turn and step`）。1.6.2 保留 pre-step 的历史折叠，把 canonical system head 的写入移到 `step/start` 之后、DSH 提交 `systemUpdates()` 之前的 `agent/request` 阶段。已损坏日志的修复见[会话日志修复](docs/system-head-lifecycle.md)。
- **1.3.2 修复旧会话的“幽灵提示词”**：DSH 更新 persona 时追加新的 `system/message`，旧 head 仍留在 surface；OpenAI 兼容适配器会把两者一起发送。实测旧 Work3 会话在 1.3.0 下仍收到 `pwsh使用命令`，推理中多次引用旧规则。从 1.3.2 起，Zen模式每回合把 system head 规范化为**当前唯一 persona**，并折叠后来追加的更新；非空历史日志仍保留。1.6.2 修正了这项规范化的写入时机。详见[旧会话提示词未更新报告](docs/stale-system-prompt.md)。
- Windows 的 `bash` 是**真正的 GNU Bash**：插件自带官方 PortableGit，首次使用时复制到用户缓存，经 DSH 官方持久 Bash 工具运行；目录、导出变量、函数和后台作业跨调用保留。只需要一次 Windows/PowerShell 操作时，可从 Bash 调用 `powershell.exe -NoProfile -NonInteractive -Command …` 或已安装的 `pwsh.exe`；它不是常驻工具，状态不跨调用保留。职责与边界见 [Bash-only 1.3 报告](docs/bash-only.md)。
- 其余 40+ 个工具默认**不可见**，由 `tools` 按需 `search` / `load` / `unload`；已装载的工具**只在当前回合有效**，下一回合自动收起，需要时重新 `load`
- 每个 DSH 会话都有独立的工作区记忆文件 `.zen/sessions/<session-uuid>/memory.md`，自动创建，是跨回合唯一的记忆载体（工具装载状态不会写进记忆）
- 会话日志可检索：内置 `session_search` 等五个会话历史工具（默认隐藏，按需加载）
- 历史没有被删除：fork、replay、导出、以及会话历史检索都还能看到它

## 安装

要求：DSH **0.3.0-rc.4**；Windows 为 x64（随包 Git Bash），Linux/macOS 使用系统 Bash。npm 包名为 **`dsh-zenith-mode`**，当前版本 **1.6.3**。

### 通过 DSH CLI（npm）

```powershell
dsh plugin --profile web add dsh-zenith-mode
```

桌面端 profile 把 `web` 换成 `desktop`：

```powershell
dsh plugin --profile desktop add dsh-zenith-mode
```

安装后**重启 DSH**，新建会话时在模式选择器里选 **Zen模式**。

### 通过 DSH 插件管理器（推荐桌面端）

在 DSH 的 **Plugins** 页面安装 `dsh-zenith-mode`；或者让助手调用：

```
plugin_manager  install_bundle  target = "dsh-zenith-mode"
```

也可以在 **Plugins → Add plugin** 里直接填写 `dsh-zenith-mode`。安装后同样需要**重启 DSH**。

### 从源码 / 本地目录

```powershell
git clone https://github.com/Chaos-of-Nothingness/dsh-zenith-mode.git
```

然后在 DSH 里让助手执行 `plugin_manager install_bundle`，`target` 填这个目录；或在 **Plugins → Add plugin** 里选择该目录。

> **权限提示（Windows）**：本预设唯一的持久 `bash` 通过 DSH 官方终端 / ConPTY 运行。DSH 0.3.0-rc.4 在默认 `workspace-write`（工作区内修改）下启动会失败（`PTY shell exited during startup`）；1.2 真实会话中随包 `bash` 在切到完全权限前首次调用即报此错，切到 **danger-full-access / 完全权限** 后正常运行。请只在受信任的会话里使用，并把会话权限预设切到完全权限。详见[已知限制](#已知限制)。

## 快速上手

1. 新建会话，模式选 **Zen模式**。
2. 问它「你现在能看到哪些工具？」——所有平台都是 `bash` 和 `tools`。Windows 的 `bash` 是随包持久 Git Bash；Windows/PowerShell 专用操作可从 Bash 调用一次性的 `powershell.exe` 或 `pwsh.exe`。
3. 需要别的能力时，用 `tools`：

```jsonc
{ "mode": "search", "query": "image picture screenshot" }  // 相关性排序：近义词/中文都能搜
{ "mode": "load",   "names": ["read_image"] }         // 本回合下一步起可见、可调用；下回合要重新 load
{ "mode": "unload", "names": ["read_image"] }         // 本回合内再藏起来
{ "mode": "search" }                                  // 不给 query：列出全部可装载工具
```

4. 发第二条消息——上一回合的对话已经不在模型的上下文里，上一回合装载的工具也已收起；要用图片读取等能力，在新回合重新 `load`。要留下来的东西写进本会话的 `.zen/sessions/<session-uuid>/memory.md`。

## 它长什么样

默认系统提示词（`cordis.patch.yml` 的 `persona.prefix`，`complete: true`，这是**全部**系统提示词）：

```text
我处于极简模式，需要尽可能高效的利用token。
我没有上下文，只能自维护记忆 {{zen_memory_path}}。
bash持久终端；tools查找工具。
```

`{{zen_memory_path}}` 会按每个会话渲染成 `<会话工作目录>/.zen/sessions/<session-uuid>/memory.md` 的绝对路径。不同会话即使共享同一个工作目录，记忆文件也互不相同。

| 部件 | 说明 |
|---|---|
| **persona** | 上面三行。`complete: true` 使其他系统提示段（身份、工具指引、运行时上下文）都不出现 |
| **模型可见的注入** | 本回合的人类消息、工具调用及结果，以及 DSH 认为必要的非空 runtime 快照。空的 `runtime-context` 清空提醒和 `user-approval` 切换通知在模型请求前被丢弃；审批与沙箱仍由 DSH 实际执行，不因通知隐藏而放宽 |
| **常驻工具** | 持久 `bash`、`tools`。Windows 的 `bash` 来自随包 Git Bash；1.3.0 起没有常驻 `pwsh` |
| **可装载工具** | 文件读写、文件搜索、web、todo、jobs、提问，以及五个会话历史工具（见下） |
| **记忆文件** | `.zen/sessions/<session-uuid>/memory.md`：按 DSH 会话隔离；会话建立（或恢复）时自动创建，首次写入内容为 `暂无记忆`，从不覆盖已有内容 |
| **历史折叠** | 每回合 `agent/pre-step` 的 `step === 1`：仅当上一回合正常 `completed`（或尚无上一回合）时，用一条空 `user/message` 的 `replace` 操作把上一回合起的消息移出 surface，并记一条 `compaction/prune`（含被遮蔽的 seq 列表与 token 数）。上一回合若为 `error` / `aborted` / `interrupted` / `max-tokens` / `blocked` 等未完成状态，则保留其 surface，连续失败也继续保留；后续某回合成功完成后，再下一个回合恢复折叠 |
| **system head 规范化** | 每回合 `step === 1`：pre-step 只做折叠并保存该 step 的 `modelSelection`；`step/start` 之后在 `agent/request` 用当前唯一 persona 的干净 `system/message` 替换受保护 head。DSH 自己的 `systemUpdates()` 随后看到无差异；新会话的首个 head 仍由 DSH 写入 |

## 工具按需装载

`tools` 工具只有一个参数面：`mode`（`search` / `load` / `unload`）、`query`、`names`。

- 被遮蔽的工具**仍然在池子里**：`search` 读的是完整池，所以能看到被藏起来的名字和描述
- `search` 是**相关性排序**，不是「全部词都要命中」：
  - 查询按空格拆词，每个词都会投票；**近义词**合并成同一票（`image` / `picture` / `screenshot` / `图片` / `截图` 同组）；
  - **中文查询**会通过同义词表映射到英文工具描述（`读图` / `读取图片` → `read_image`，`搜索会话` → `session_*`，`终端命令` → `terminal_*`……）；
  - 工具名命中比描述命中权重大；整词 > 前缀 > 子串；允许**一个拼写错误或相邻字母颠倒**（`serach` → `search`）；
  - 罕见词权重更高（idf），命中多个查询词的排更前；结果标 `[loaded]` / `[not loaded]`，最多列最相关的 10 个并注明还有多少命中；
  - `query` 为空（或只有标点/停用词）时列出全部可装载工具（上限 80 个）。
- `load` 后**本回合的下一步**起出现在模型的工具列表里，可以调用；`unload` 在本回合下一步起再次隐藏
- **下一回合重新开始**：每个新回合只保留 `bash`、`tools` 和配置的 `pinned`，上一回合 `load` 的工具既不可见也不可调用，需要时重新 `load`；同一回合内跨 step 仍保留，模型不必每一步重复装载
- 固定不可卸载的只有 `tools` 自己与 shell；配置项 `pinned` 可追加，而且跨回合常驻

### 每回合重置（1.5.0）

每回合的 `turn/start` 提交时，插件清空该 agent 上一回合的已装载集合。这个时点早于 DSH 的 `ToolStep.capture`，所以新回合**第一次**模型请求的工具表就只有常驻工具，不存在“第一步还带着旧工具、第二步才消失”的窗口。回合正常结束、用户中止、请求报错，或者排队消息紧接着开启下一个回合，都一样重置；不同 agent 的状态互相隔离。

同回合的 `load` / `unload` 语义不变：只改当前回合的集合，从下一步的工具捕获开始生效；已捕获的当前步不会被中途改写。`tools search` 的 `[loaded]` / `[not loaded]` 也按当前回合显示，搜索池仍是完整工具池，因此上一回合装载过的工具在新回合会回到 `[not loaded]`，仍可直接重新 `load`。工具定义和注册始终留在 DSH 中，重置的只是每个 agent 的可见集合；持久 `bash` 的进程、目录、变量和后台作业不属于工具装载状态，仍按 Bash 自身契约在调用间保留。

**中断接续时保留的是对话上下文，不改变每回合的工具重置。** 1.6.3 在上一回合非正常结束后保留原请求、模型已做的工具调用及结果，但接续回合的第一次工具捕获仍从 `bash`、`tools` 与 `pinned` 开始。例如中断前用了 `read` / `web_search`，模型能在保留的历史里看到这些进度；接续时可先 `tools load` 再继续使用。持久 Bash 的进程与状态仍按自身生命周期保留。这样错误恢复不依赖“上一回合碰巧装载了哪些工具”，进程崩溃重启后的接续也遵循同一工具规则。

实现上，遮蔽不是 `ctx.tools.restrict()`：那个 API 对「查看作用域自己注册的工具」永远豁免（`dsh-cua` 的 `cua_run_code` 就借此绕过，一度占了 1.3K 工具 token）。Zen模式改为在 agent 自己的 scope 上安装一个**过滤 root registry**（`setRoot`），只放行 `pinned ∪ loaded`，因此连 agent 自身 scope 的注册也逃不掉。过滤谓词读取 `loadedOf` 的当前集合：`load` / `unload` 换集合，`turn/start` 换成一个新的空集合；root 不必每回合重装。

## 会话历史工具

预设挂载了 `@deepseek-ai/dsh-tool-session-query`，提供五个默认被遮蔽的模型工具：

| 工具 | 作用 |
|---|---|
| `session_search` | 在工作区范围内的历史会话里做全文搜索，返回每个会话最相关的一条事件 |
| `session_event_search` | 在指定会话里搜事件（当前会话会排除正在发起调用的这一步） |
| `session_trace` | 会话血缘：祖先与后代 |
| `session_event_trace` | 一条事件的替换关系、来源事件等 |
| `session_event_read` | 读一条完整的原始事件，可选带前后若干条邻居事件的摘要 |

它们读的是**只增日志**，不是 message surface，所以被Zen模式折叠掉的回合照样能搜到（`surfaces: ["shadowed"]` 可显式筛）。限制：

- 只能读 `cwd` 与调用方相同的会话（workspace-scoped）
- `query` 必填，不能空串枚举；按 seq/type 过滤也仍需提供查询词
- 一次读一条事件，没有「导出整段 transcript」的现成工具
- 想把内容带回当前上下文，只能由模型自己写摘要；正常完成的回合仍会被折叠，长期保存请写进记忆文件。1.6.3 的例外是上一回合未正常完成：其工作 surface 会保留到成功接续，不会丢给模型一段空白上下文

## 记忆

- **按 DSH 会话隔离**：路径为 `<会话工作目录>/.zen/sessions/<session-uuid>/memory.md`。`<session-uuid>` 是 `Session.id` 去掉开头的 `session-`：例如 `session-13630a4e-…` 对应 `.zen/sessions/13630a4e-…/memory.md`。同一工作区的两个会话各用各的文件，同一会话恢复后仍指回自己的文件。1.5.0 及以前误按工作区共享 `.zen/memory.md`，1.6.0 改为按会话；1.6.1 去掉目录键的 `session-` 前缀。
- **配置**：`memoryPath` 是相对会话工作目录的模板，默认 `.zen/sessions/{{session_id}}/memory.md`；`{{session_id}}` 会替换为安全的规范会话键（不含 `session-` 前缀）。旧配置若不含占位符（例如 `.zen/memory.md`），会自动在扩展名前插入 `.<session-key>`，变成 `.zen/memory.<session-key>.md`，不会再让多个会话共写一个文件。
- **会话键**：正常的 `session-<uuid>` 去掉前缀后作为目录名，纯 `<uuid>` 不变；含大写字母、路径分隔符、尾随点、Windows 保留设备名等异常的 id 会转成 `encoded-<小写十六进制>`，避免路径穿越、大小写不敏感文件系统碰撞或保留名问题。
- **1.6.0 → 1.6.1 自动迁移前缀目录**：若 1.6.0 已创建 `.zen/sessions/session-<uuid>/memory.md`，首次访问该会话时会把整个旧目录改名为 `.zen/sessions/<uuid>`，记忆内容及目录内其它文件原样保留。若新旧路径都已存在，则以无前缀的新文件为准，旧文件保持不动，绝不覆盖。旧配置的自定义路径同理迁移文件名。
- **创建**：`agent/created` 与每回合首个 `agent/pre-step` 时检查；只为本会话创建目录和文件，文件以 `wx` 独占方式写入 `暂无记忆`（4 字，UTF-8 12 字节，无换行）。
- **已有文件（无论空与否）永不覆盖/截断**；创建失败只记日志，不使预设崩溃。拿不到工作目录或会话 id 时不做任何事，不会把 `.zen` 建到进程 cwd 或公共目录。
- **旧版共享文件不删、不自动复制**：升级不会读取或复制工作区原有的 `.zen/memory.md`，也不会把它塞进任何新会话；它原样留在磁盘上供你人工处理。若旧记忆属于某个会话，请手动把它复制到该会话的 `.zen/sessions/<session-uuid>/memory.md`（例如在 Bash 中 `mkdir -p` 后 `cp`），确认后再自行归档或删除旧文件。这样不会因为“谁先打开”而把旧共享内容错配给别的会话。
- 记忆文件**不会**自动读入提示词；模型用持久 `bash`（或 `read` 等装载后的文件工具）自己读、自己写。

## 配置

配置在 `cordis.patch.yml` 的 `zenith-mode` 行：

| 字段 | 默认值 | 含义 |
|---|---|---|
| `memoryPath` | `.zen/sessions/{{session_id}}/memory.md` | 会话专属记忆文件模板，相对会话工作目录；`{{session_id}}` 替换为当前会话键。不含占位符的旧路径会自动插入 `.<session-key>`，不会共享 |
| `truncate` | `true` | 是否在回合边界折叠历史。`false` 时始终保留普通历史；`true` 时也只在上一回合正常 `completed` 后折叠，意外中断的未完成上下文会保留到成功接续。两种设置下 `tools` 与记忆指针都仍在 |
| `pinned` | `[]` | 永远不被遮蔽、`search` 也不列出的工具名（在 `tools`、`bash` 之外追加）；不受每回合重置影响 |
| `psBash.enabled` | `false`（Windows 补丁默认） | 1.1 的实验性 ps-bash 后备开关。1.2 起 Windows `bash` 默认由随包 Git Bash 提供；不要同时启用，二者会注册同名工具 |
| `psBash.timeoutMs` | `300000` | 仅后备 ps-bash 使用：单条命令超时后回收 worker |
| `psBash.maxOutputChars` | `16000` | 仅后备 ps-bash 使用：合并输出字符上限 |

随包 Git Bash 的路径由插件自动解析，无需配置。其他行为细节、设计取舍与已知限制见 [docs/DETAIL.md](docs/DETAIL.md)；1.3 的 Bash-only 变更见 [docs/bash-only.md](docs/bash-only.md)，1.2 的双 shell 历史实测见 [docs/git-bash.md](docs/git-bash.md)。

## 旧会话为何还记着 `pwsh`（1.3.2）

DSH 的 `systemPrompt` 在完整 persona 变更时不会原地改写旧 system head，而是追加一条新的 `system/message`（带 “From this point onward… replaces all earlier…”）。这是为了保留只增日志和会话内更新语义，但当前 `openkodo` 的 `openai-completions` 适配器会拼接所有前导 system 消息。因此旧会话重启后的实际请求是：

```text
旧 persona（仍含 pwsh使用命令）
From this point onward… replaces all earlier…
新 persona（bash执行命令）
```

工具 schema 已是新的 `bash, tools`，模型却仍可能按旧系统指令尝试 PowerShell cmdlet。真实日志中 Work3 在 1.3.0 后两次直接引用 `pwsh使用命令`；Work4 恰好按新句执行，说明这是模型面对冲突提示的随机结果，不是工具没更新。

从 1.3.2 起，Zen模式用当前 `systemPrompt.assemble()` 实际渲染出的 persona 替换旧 head，并折叠后来追加的 system 更新。**1.3.2–1.6.1 把这个替换放在 `agent/pre-step`，写出的 `system/message` 在 `step/start` 之前，这是非法的持久生命周期，会让重启加载失败。** 1.6.2 保留 pre-step 的折叠，但在 `step/start` 之后、DSH 自己提交 `systemUpdates()` 之前的 `agent/request` 阶段才追加替换事件。新消息带 `reset:true, complete:true`，只替换受保护的 node 0；准入投影同步更新，所以 `systemUpdates()` 不再追加旧式替换通知。新会话的首个 head 仍由 DSH 自己写入。该操作幂等：后续回合 head 已是当前唯一文本时不再写日志。完整根因、日志修复方式与验证见[system head 生命周期与会话日志修复](docs/system-head-lifecycle.md)。

## 系统注入与角色（1.3.1）

**“系统提示词”与“插件提示词”不是对立分类。** persona 本身就是插件 `@deepseek-ai/dsh-persona` 注册进系统槽的内容；决定位置的是注册到 `systemPrompt.section()` 还是作为 user-role 消息送入。`runtime-context` 和 `user-approval` 是 DSH 核心子系统生成的 user-role 文本，不是额外系统段。

1.3.1 在Zen模式的 `agent/pre-step` 中只丢弃空的 `runtime-context` 清空提醒和 `user-approval` 通知；非空 runtime 快照保留，包括 Timeline 的维护检查点。插件还会包一层该 Agent 的 runtime-context 投影，避免历史折叠后反复生成 “runtime context: none”。实际权限、审批和沙箱逻辑不变，只是不再把这两类旁白作为模型文本注入。模型仍保留那三行真正的系统 persona。不要把系统提示词搬进 user 消息来“模拟”：角色不同，token 也不会因此减少；完整比较见[系统注入与角色说明](docs/context-injections.md)。

## Bash-only（1.3.0）：唯一默认 shell

1.3.0 起，Windows Zen模式默认只有 **持久 `bash` + `tools`**。`pwsh` 工具、`terminal-pwsh` 后端和 `shell-shield` 行都已从预设移除；模型不会再收到 `pwsh` 的 schema。

- **persona**：1.3.0 把第三行改为 `bash执行命令；tools查找工具。`，不再向模型解释两条 shell 的分工；1.3.3 起进一步改为 `bash持久终端；tools查找工具。`。
- **更短的 bash schema**：仍由已安装的 `@deepseek-ai/dsh-tool-bash-persistent` 注册，保留其全部持久会话、超时、重置和输出逻辑。`leanBashTool` 伴生行只在官方 `tools.register()` 调用期间做一次拦截，删除参数 `command` 的自然语言说明，然后立即恢复注册表原方法。
- **不能安全地连结构 schema 一起省略**：DSH 的 `projectToolSchema()` 在 `parameters === undefined` 时直接抛错，DeepSeek 适配器也要求 `input_schema` 是对象；模型仍需要知道参数名是 `command`。最终只发送最小结构：`{"type":"object","properties":{"command":{"type":"string"}},"required":["command"]}`，没有描述、标题、默认值或示例。工具级描述仍是最短的 `.`。
- **PowerShell 需要时仍可调用**：在 Bash 里执行 `powershell.exe -NoProfile -NonInteractive -Command '…'` 或已安装的 `pwsh.exe`。这是一次性子进程，不是常驻工具；变量、函数和对象不会跨调用保留。
- **更轻的常驻资源**：不再启动常驻 pwsh。1.2 实测空闲 pwsh 树约 103–108 MB 工作集 / 35 MB 私有；随包 Bash 树约 23 MB / 11 MB。首次启动、超时、取消与完全权限边界见 [Bash-only 报告](docs/bash-only.md)。

## Windows Bash：随包 PortableGit

Windows 的 `bash` 是**真正的 GNU Bash**，由 DSH 自带的持久 Bash 工具驱动。插件不要求机器预装 Git，也不改全局 PATH、注册表或 PowerShell profile。

- **随包内容**：`vendor/portablegit/runtime/` 是官方 Git for Windows `PortableGit-2.56.1.2-64-bit.7z.exe`（发布标签 `v2.56.1.windows.2`）按官方 `post-install` 初始化后的完整树，约 9542 个文件、441 MB；固定 x64。归档 SHA-256 `61c3b282…f326f391` 与 Authenticode 签名均已核对，来源、组件版本和第三方许可见 [PROVENANCE.md](vendor/portablegit/PROVENANCE.md)。
- **首次使用**：`portable-git.js` 用 Node 文件 API 把随包树复制到 `%LOCALAPPDATA%\dsh-zen-preset\portablegit\portablegit-2.56.1.2-x64`，在 PATH 只含系统目录的环境里探测 Bash/Git 和临时文件写入，成功后原子发布缓存。实测首次复制+探测约 12.2 秒，以后直接复用；缓存可随时删除重建。缓存目录保留旧名 `dsh-zen-preset`，让升级不用重新复制 441 MB，也避免影响仍在运行的旧进程。放在用户缓存而不是插件目录，也让 MSYS 工具不受开发目录继承的 DSH 沙箱 ACL 影响。
- **后端与工具**：隔离组内的伴生行 `git-bash-runtime` 调用已安装 DSH 的 `dsh-terminal-bash`，动态传入 `shellPath` 与完整默认配置，注册后端 `zen-git-bash`；`shell-gitbash` 行通过 `leanBashTool` 调用官方 `dsh-tool-bash-persistent` 并精简 schema。模型只看到 `bash`、`tools`。
- **状态与输出**：每个 agent 一条独立持久 Bash，目录、导出变量、函数和后台作业跨调用保留；同一 agent 的命令串行，`exit`、超时或取消会重置并在下次重建。官方工具返回清理后的文本，并追加退出码状态；任意二进制 stdout 不适合经工具结果返回，需要时写文件或 base64。
- **权限**：实测只在**完全权限**下可用；默认 `workspace-write` 下首次 `bash` 调用会在 PTY 启动阶段失败。它通过 DSH 官方终端后端运行，但 Git Bash 本身不是沙箱。
- **实测语义**：随包 Bash `5.3.20(1)-release`、Git `2.56.1.windows.2`，带 GNU coreutils、grep 3.12、GNU Awk 5.4.2、sed、find、tar 等。直接执行与真实会话验证了 `select`、`coproc`、`EXIT`/`USR1` trap、`yes | FOO=1 head -n1`、后台作业、数组与 Unicode、`set -euo pipefail`、超时 124、递归 grep 包含 `node_modules`、CRLF 和二进制文件的 `cat`/`cp`/`head` 读写。**不含 `jq`**。
- **仍然是 Windows 上的 MSYS**：路径有 `/c/...` 与 `C:/...` 两种形态；实测 Git Bash 的 `sed` 在文本模式下会把 CRLF 改成 LF（Linux GNU sed 不会），`cat`/`cp`/`head` 和二进制读写则保留原始字节。完整 Bash 语义不等于完整 Linux 内核语义。
- **许可**：Git for Windows 及各组件保留自己的 GPL/LGPL 等许可，不因插件是 AGPL 而改变；详见 [PROVENANCE.md](vendor/portablegit/PROVENANCE.md)。1.1 的 ps-bash 代码与报告保留在 [docs/ps-bash.md](docs/ps-bash.md)，默认已关闭。

## 实测

### 1.6.3：意外中断后的上下文接续

- 实际中断会话只读核对：某 Zen 会话的 turn 9 从 `17:58:48Z` 持续到 `19:02:30Z`，共 74 个 step、89 次 `bash` 调用，最后在第 74 步请求时收到 `SERVER/502` 并以 `turn/end error` 结束；该会话记忆文件的最后修改时间为 `17:48:54Z`，早于本回合开始，说明模型确实没来得及更新记忆。旧 1.6.2 的下一次 `agent/pre-step` 会无条件折叠这整个未完成回合。
- 新回归 `scripts/interruption-resume-test.cjs`：真实 DSH SessionStore/Session、SystemPrompt、JSONL-zstd persistence 下验证 `error(502)`、`aborted`、`interrupted`、`max-tokens`、`blocked`，以及连续两次 502。每种情况下一次尝试都保留原任务与进度、不产生 `compaction/prune`；恢复回合正常完成后，下一回合才执行原折叠并把中断期间的全部消息列入 `shadowedSeqs`；全部日志由全新真实 DSH 服务图重开通过。用修复前 1.6.2 代码运行该回归会在“中断回合不得被折叠”断言处失败。
- 对实际受影响日志的临时副本运行新插件：恢复前 surface 为 166 个节点；新回合 `pre-step` 添加 0 条事件、节点仍为 166；随后请求正常进入，系统 head 无需重写，DSH `systemUpdates(false)` 返回 0 条。真实日志本身未被该探针修改。
- 原有 smoke、system-head 生命周期、memory 12 项、turn-tools 8 项、search、shield、PortableGit 27/27、语法与打包检查继续通过。

### 1.6.2：修复 system head 写入时机与会话日志损坏

- `scripts/system-head-lifecycle-test.cjs`：在真实 DSH `SessionStore`/`Session`、`SystemPrompt`、投影与 JSONL-zstd persistence 中验证：pre-step 只折叠、不写 `system/message`；`step/start` 后的 `agent/request` 才替换旧 `pwsh` head；DSH 自己的 `systemUpdates(false)` 不再追加替换通知；下一回合不重写；新会话首个 head 仍由 DSH 写入；销毁服务图后用全新的真实 DSH 服务图重开两份持久化日志全部通过。
- `scripts/smoke.cjs`、`scripts/memory-session-test.mjs`、`scripts/turn-tools-test.mjs` 及相关语法/打包检查通过。
- 只读扫描本机 142 份 v4 zstd 会话日志，发现 4 份同因损坏（Work3 一份与另一工作区的三份 Zen 会话）；全部逐文件只读备份、核对哈希后以相邻 `step/start` 与 `system/message` 换位修复，未删除任何事件。替换后四份均由真实 DSH 从实际 sessions 根重新打开，随后全量重扫 142/142 通过。修复工具为 `scripts/repair-system-head-log.cjs`，默认 dry-run，`--apply` 必须指定备份目录。详见[system head 生命周期与会话日志修复](docs/system-head-lifecycle.md)。

### 1.6.1：目录键去掉 session- 前缀

- `scripts/memory-session-test.mjs`：**12 项通过**。在原有 8 项会话隔离、旧共享文件保留、无 cwd、异常 id、旧配置和自定义模板检查之上，新增：1.6.0 前缀目录整体迁移并保留记忆及同目录文件；新旧路径并存时保留两者且以新路径为准；纯 UUID 会话不会误认领另一个带前缀的会话目录；旧式自定义文件名也迁移后缀。
- 使用 1.6.0 的前缀目录结构在临时目录验证整体迁移，未修改工作区中已有记忆。旧版共享 `.zen/memory.md` 仍不读取、不复制、不删除。

### 1.6.0：记忆按会话隔离

- `scripts/memory-session-test.mjs`：覆盖同工作区两会话路径与内容隔离、同一会话幂等恢复、已有记忆不被覆盖、旧共享 `.zen/memory.md` 不被读取/复制/改写、无 cwd 时延迟创建、异常 session id 不逃逸目录、旧配置无占位符自动加会话后缀、自定义模板。
- 1.6.0 修正 1.5.0 的存储作用域错误：旧版 `memoryPathFor(session)` 只取 `cwd`，所有会话共用 `<cwd>/.zen/memory.md`；现在由 `session.id` 派生独立文件。1.6.1 将最初带 `session-` 前缀的目录键规范化为纯 UUID，并自动迁移已有前缀目录。

### 1.5.0：工具每回合重新装载

- `scripts/turn-tools-test.mjs`：**8 项通过**。使用 DSH 0.3.0-rc.4 真实的 `NativeToolRegistry` 与 `ToolStep.capture` 验证：新回合只有 `bash` + `tools`；同回合 `load` / `unload` 从下一步生效且不改写已捕获的当前步；普通 `step/start` 不清空；排队消息直接开启下一回合、正常结束或中止/报错后的下一回合都会清空；重新 `load` 正常；不同 agent 隔离；`pinned` 跨回合保留；已释放 agent 不再参与回合追踪。
- `scripts/smoke.cjs`、`scripts/preview-request.cjs`、`scripts/search-test.mjs` 均通过。请求预览的固定底座仍是 persona + `bash` + `tools`，没有因按需重置而增加常驻 schema。

### 1.3.0：仅保留 Bash

- 最终验证数据见 [docs/bash-only.md](docs/bash-only.md)；1.2 的双 shell 报告作为历史保留在 [docs/git-bash.md](docs/git-bash.md)。

### 1.2.0 历史实测：随包 PortableGit 与 pwsh 双 shell

- `node scripts/portablegit-test.mjs`：**27/27 通过**。真实 Git Bash `5.3.20(1)-release` / Git `2.56.1.windows.2` 在 PATH 仅含系统目录的环境里独立运行；`select`、`coproc`、trap、管道赋值、后台作业、`set -euo pipefail`、超时、GNU grep、CRLF 与二进制文件检查见报告。
- 运行时缓存首次复制+探测实测约 **12.2 秒**，第二次命中缓存；缓存 9542 个文件、约 441 MB。npm 包 `1.2.0` 最终清单 9579 个文件，约 **169 MiB**（177.2 MB）压缩、约 **427 MiB**（447.6 MB）解压。
- 直接 Bash 回归也固定了 Windows/MSYS 的真实差异：`sed` 文本模式会把 CRLF 改成 LF；`jq` 不在随包工具里。
- **重启后的真实Zen模式会话**（DSH 0.3.0-rc.4，`session-5fc680bf-319e-4c6d-8e82-a3e1c2234b62`，完全权限）：共 23 次调用，20 次正常返回（18 次 `bash`、2 次 `pwsh`），另 1 次启动失败、1 次 300 秒超时、1 次 Stop 取消。真实请求工具集为 `bash`、`pwsh`、`tools`。随包 Bash `5.3.20(1)-release` / Git `2.56.1.windows.2` 首调 **730 ms**；13 次常规暖调 **198–495 ms**；cwd、export、函数与 MSYS PID `1597` 跨调用保留，且与 `pwsh` 互不污染。
- 同一真实会话中，`select`、`coproc`、`USR1`/`EXIT` trap、`yes | FOO=bar head -n 1`、后台 `wait`、GNU grep（含 `node_modules`）均成功；`cat`/`head` 保留 CRLF，`sed` 把 CRLF 转 LF；二进制 `00 01 FF FE 0D 0A` 经 `cat`/`cp`/`head` 保留。`exit 3` 后下一次调用 **550 ms** 自动重建，Stop 取消后 **580 ms** 重建，`sleep 310` 真实达到 300 秒截止（**300210 ms**，带部分输出与超时标记）后 **600 ms** 重建；三种情况都清空旧状态并回收进程。
- 默认 `workspace-write` 下首次调用 **271 ms** 返回 `Error: PTY shell exited during startup`（`STARTUP_EXITED`）；用户把同一会话切到完全权限后上述测试全部成功。这是当前 Windows 官方终端后端的权限边界，Git Bash 不是沙箱。
- 固定可见前缀（system + 工具 schema，用 gpt-tokenizer o200k 近似）为 **239 tokens**，比 1.1 ps-bash 的 213 多 26；真实首请求日志 `inputTokens=638` 包含用户消息与协议包装，不能与这个近似值直接等同。完整方法与逐次数据见 [docs/git-bash.md](docs/git-bash.md)。

### 1.1.0 历史实测：ps-bash（1.2 默认关闭）

### 1.0.2 历史实测

一场真实的三回合测试（查 MC 1.21.1 NeoForge 血肉模组 → 下载非官方版 → 装入；模型 `deepseek-v4.1-flash-1214`，reasoning max）：

| 指标 | 数值 |
|---|---:|
| 回合 / LLM 请求 | 3 / 49 |
| 输入 prompt（未缓存 + 缓存命中） | 699,029（189,416 + 509,613，命中率 72.9%） |
| 输出 | 13,899 |
| 合计 | **712,928 tokens** |
| 平均每次请求 prompt | 14,266 tokens（中位 11,851，最大 49,527） |
| 会话结束时的上下文占用 | 2,671 tokens（system 38 + tools 561 + messages 2,633，窗口 1M） |

- 初始工具面 131 tokens；load 了 `read_page` 与 `web_search` 之后为 561
- 两轮折叠分别移除了 40,985 与 17,250 tokens 的旧消息（日志里仍完整保留）
- 同一流程若用 standard 预设：固定底座 21,862/次（system 7,736 + tools 14,126）加上不回卷的历史，估算输入约 3.38M tokens——**约省 79% 的 input tokens**；费用受缓存命中率影响（该场 zen 为 72.9%，低于 standard 的约 92%），估算约省 35%–75%，实测费用约 **$0.038**（off-peak，官方 V4.1 Flash 价）

## 已知限制

- **Windows 的 PTY 与权限**：DSH 0.3.0-rc.4 在 Windows 默认 `workspace-write` 沙盒下启动官方持久终端会失败（`PTY shell exited during startup`）。1.2 的随包 `bash` 已在真实会话中复现（271 ms 内 `STARTUP_EXITED`），切到完全权限（`danger-full-access`）后正常。**当前请只在完全权限的受信任会话里使用 Windows 的 `bash`**；Git Bash 经官方后端受会话策略约束，但它本身不是沙箱。
- **只剩 Bash，不是 PowerShell 的等价替代**：1.3.0 不再提供常驻 `pwsh` 工具。COM、.NET、注册表、服务、CIM 等任务需要从 Bash 调用一次性的 `powershell.exe` / `pwsh.exe`，并把结果转成文本或 JSON；变量、函数、模块与对象不跨调用保留。Windows 的 `powershell.exe` 可用性取决于系统，`pwsh.exe` 取决于是否安装 PowerShell 7。
- **随包 Git Bash 的体积与边界**：压缩约 169 MiB、解压约 427 MiB，只支持 Windows x64；首次使用需要约 12 秒复制缓存。它是 MSYS 上的真实 GNU Bash，不是 Linux：`jq` 未附带，`sed` 会把 CRLF 转成 LF，路径可能是 `/c/...` 或 `C:/...`，任意二进制 stdout 不应经工具文本返回。需要 Linux 内核语义时仍应使用 WSL。
- **没有跨回合 KV cache 复用**：每回合都会改写请求前缀，长对话的缓存命中率低于常规模式；省的是上下文 token，不一定等比例省钱。
- **折叠需要干净的切点**：它从尾部往回找，保证每个 tool-call 与对应 tool-result 成对完整后才切；若回合以半截调用结束，会多留一点历史。
- **版本耦合**：插件依赖 DSH 的内部包与 API（`dsh-tools`、`dsh-scope`、`dsh-tool-registry-native`、`dsh-llm` 等，经安装目录解析），在 DSH 0.3.0-rc.4 上测试通过。DSH 升级后可能需要跟进适配。
- **会话历史工具是工作区作用域的**：跨工作区的会话读不到。
- **一次只读一条事件**：没有整段 transcript 导出工具；要带回上下文得自己摘要。
- `tools` 的 `search` 是词法相关性排序（同义词表 + 子串/前缀/拼写容错 + idf），不是语义向量搜索：非常口语化的说法仍可能命中不到，多试一两个关键词或直接用空 query 浏览全部即可。同义词表是内置的通用词表，新增工具名不需要登记，靠名字本身就能被搜到。

## 历史：Windows pwsh 首字符垫片（1.0.1–1.2）

> 1.3.0 已从预设移除 `pwsh` 工具、`terminal-pwsh` 后端与 `shell-shield` 行；下面记录的是 1.0.1–1.2 的历史设计与保留在源码里的休眠兼容代码。

Windows 的 ConPTY 在新建 pwsh 会话时偶尔会吞掉写入的第一个字符。持久 `pwsh` 工具把每条命令包成一行外壳，第一条语句是 `Write-Output '<起始标记>'`；丢掉开头的 `W` 就变成 `rite-Output`（CommandNotFound）。外壳后面的 `Invoke-Expression` 与结束标记照常执行，所以工具「正常完成」，只是把这段报错混进命令输出交给模型——既污染上下文、多花 token，也容易让模型误以为命令失败而重试。

1.0.1 起，预设的 `persistent-shell` 隔离组里多了一行 `shell-shield`（同一插件的 `terminalShield: true` 模式）：

- 只做一件事：把发给 pwsh 的**外壳文本**（以 `Write-Output '__DSH_PERSISTENT_PWSH_START_` 开头）和 **pwsh 启动前言**（以 `[Console]::OutputEncoding = [System.Text.UTF8Encoding]` 开头）前面加一个无害的空格；
- 正常情况下 PowerShell 忽略行首空白，行为不变；若首字符被吞，被吞的是这个空格，`Write-Output` 完整到达；
- 其他任何发送内容原样放行；
- 必须在隔离组内部安装，因为只有同一作用域的插件行才拿得到 `pwsh` 工具写入的那个 `terminals` 服务实例；
- 这是对 DSH 终端层竞态的插件侧兜底，不修改 DSH 安装包；上游修好后可以移除（删掉 `shell-shield` 行即可）。

## 开发

```powershell
# 用 DSH 自带的 Electron 运行（脚本会从安装目录 require 模块）
$env:DSH_INSTALL_DIR = "C:\...\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh"
& "C:\...\DeepSeek Harness.exe" scripts\smoke.cjs        # 最小冒烟、pre-step/request 分工与 lean bash schema 断言
& "C:\...\DeepSeek Harness.exe" scripts\system-head-lifecycle-test.cjs # 真实 DSH Session/persistence 的 system head 生命周期与重载回归
& "C:\...\DeepSeek Harness.exe" scripts\interruption-resume-test.cjs # 真实 DSH 下验证 502/取消/中断/上限/blocked 后保留上下文、恢复后再折叠
& "C:\...\DeepSeek Harness.exe" scripts\repair-system-head-log.cjs <log> # 只读检查旧版损坏日志；--apply --backup-dir <dir> 才写入
& "C:\...\DeepSeek Harness.exe" scripts\preview-request.cjs  # 预览渲染后的系统提示词与工具
& "C:\...\DeepSeek Harness.exe" scripts\turn-tools-test.mjs # 每回合工具重置与 ToolStep.capture 回归
& "C:\...\DeepSeek Harness.exe" scripts\memory-session-test.mjs # 每会话记忆隔离、旧共享文件保留与路径安全
node scripts\shield-smoke.mjs                            # 休眠垫片兼容代码的单元测试
node scripts\search-test.mjs                             # tools search 相关性排序测试（可加 --show 看排名）
node scripts\portablegit-test.mjs                        # 随包 PortableGit、真实 Git Bash 与边界回归
node scripts\psbash-test.mjs                             # 1.1 ps-bash 后备回归（默认不启用）
```

`portablegit-test.mjs` 只依赖 Node 和已就绪的随包运行时；设 `DSH_ZEN_TEST_COLD=1` 会另在临时目录验证一次首次复制。`psbash-test.mjs` 需要系统 `pwsh` 7，可设 `PSBASH_TEST_RESULT_PATH` / `PSBASH_TEST_WARM_PATH`。

| 文件 | 作用 |
|---|---|
| `index.js` | 插件本体：系统提示词变量、`tools` 注册、过滤 root 遮蔽、历史折叠、记忆文件创建、随包 Git Bash 后端注册、`leanBashTool` 最小 schema 注册；含休眠的历史垫片代码 |
| `portable-git.js` | 固定 PortableGit 的来源校验、首次复制缓存、隔离探测与原子发布 |
| `vendor/portablegit/runtime/` | 官方 PortableGit 2.56.1.2 x64 初始化树及 79 份组件许可文件；`PROVENANCE.md` 记录来源与 GPL 源码提供承诺 |
| `docs/bash-only.md` | 1.3.0 仅保留 Bash、persona 与 schema 精简的实测、token 与边界 |
| `docs/git-bash.md` | 1.2 双 shell 随包 Git Bash 的历史实测、架构、性能与边界 |
| `ps-bash.js` / `ps-bash-worker.ps1` / `vendor/PsBash/0.15.15/` | 1.1 实验性后备，默认关闭；实测见 `docs/ps-bash.md` |
| `cordis.patch.yml` | 插入 `zen` 预设与它的所有插件行（隔离组内仅 `git-bash-runtime` 与经 `leanBashTool` 包装的 Bash 工具；没有 pwsh 行） |
| `docs/DETAIL.md` | 行为、配置与取舍的详细说明 |
| `locale/` | 插件管理器的标题、描述、详情页 |
| `icon.svg` | 圆相（Ensō）图标 |
| `docs/system-head-lifecycle.md` | 1.6.2 system head 写入时机根因、真实 DSH 回归、旧日志修复算法与本地事故验证 |
| `docs/interruption-recovery.md` | 1.6.3 意外中断时为何保留工作上下文、成功接续后的折叠时机、实际 502 会话证据与回归 |
| `scripts/` | 冒烟、请求预览、每回合工具生命周期、system head 生命周期、中断接续、每会话记忆隔离、垫片、搜索相关性及 PortableGit 测试；其中仅 `repair-system-head-log.cjs` 随 npm 包发布用于修复旧日志，其余测试脚本只在仓库里 |
| `LICENSE` | AGPL-3.0-or-later；随包 Git for Windows 及其他组件保留各自许可，见 `vendor/portablegit/PROVENANCE.md` |

## 许可证

**GNU Affero General Public License v3.0 or later**（AGPL-3.0-or-later），见 [LICENSE](LICENSE)。

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.

- 你可以使用、修改、分发本软件；分发或修改后的版本必须同样以 AGPL 开源
- 如果你把修改后的版本作为网络服务提供给他人使用，必须向用户提供对应的完整源码
- 本软件不提供任何担保

插件本体的许可不覆盖随包第三方运行时。`vendor/portablegit/runtime/` 中的 Git for Windows、Bash、MSYS2、GNU 工具等保留各自许可，分发时请同时遵守 [vendor/portablegit/PROVENANCE.md](vendor/portablegit/PROVENANCE.md) 中的来源、通知与源码提供说明。

> 这是比 MIT 更严格的强著佐权许可：不允许闭源再分发。若你需要商业授权或其它许可安排，请通过 [GitHub Issues](https://github.com/Chaos-of-Nothingness/dsh-zenith-mode/issues) 联系。
