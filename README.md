# dsh-zen-preset

**禅模式** —— 给 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）的一个 agent 预设：**跨回合不携带上下文**。每一回合的模型请求只由一小段系统提示 + 本回合的消息组成；之前所有回合都被移出模型可见的 surface，但完整保留在只增不减的会话日志里。

名字里的 *zen* 不是冥想计时器，而是「空」：极小的上下文底座、极简的默认工具面、按需装载其余能力。

- 常驻上下文只有 **系统提示 38 tokens + 两个工具**（`pwsh`/`bash` 和 `tools`，约 130 tokens）
- 其余 40+ 个工具默认**不可见**，由 `tools` 按需 `search` / `load` / `unload`
- 工作区里的 `.zen/memory.md` 自动创建，是跨回合唯一的记忆载体
- 会话日志可检索：内置 `session_search` 等五个会话历史工具（默认隐藏，按需加载）
- 历史没有被删除：fork、replay、导出、以及会话历史检索都还能看到它

## 安装

### 通过 DSH 插件管理器（推荐）

在 DSH 的 **Plugins** 页面安装 `dsh-zen-preset`；或者让助手调用：

```
plugin_manager  install_bundle  target = "dsh-zen-preset"
```

安装后**重启 DSH**，新建会话时在模式选择器里选 **禅模式**。

### 从源码 / 本地目录

```powershell
git clone https://github.com/Chaos-of-Nothingness/dsh-zen-preset.git
```

然后在 DSH 里让助手执行 `plugin_manager install_bundle`，`target` 填这个目录；或在 **Plugins → Add plugin** 里选择该目录。

> **权限提示（Windows）**：本预设的 `pwsh` 是持久化 PTY shell。DSH 0.3.0-rc.4 在 Windows 的 `workspace-write` 沙盒下启动 ConPTY 会失败（`PTY shell exited during startup`）。请把会话的权限预设切到 **danger-full-access / 完全访问**（approval 可设为 never），`pwsh` 即可正常使用。详见[已知限制](#已知限制)。

## 快速上手

1. 新建会话，模式选 **禅模式**。
2. 问它「你现在能看到哪些工具？」——只会是 `pwsh`（或 `bash`）和 `tools`。
3. 需要别的能力时，用 `tools`：

```jsonc
{ "mode": "search", "query": "image picture screenshot" }  // 相关性排序：近义词/中文都能搜
{ "mode": "load",   "names": ["read_image"] }         // 下一步起可见、可调用
{ "mode": "unload", "names": ["read_image"] }         // 再藏起来
{ "mode": "search" }                                  // 不给 query：列出全部可装载工具
```

4. 发第二条消息——上一回合的对话已经不在模型的上下文里；要留下来的东西写进 `.zen/memory.md`。

## 它长什么样

默认系统提示词（`cordis.patch.yml` 的 `persona.prefix`，`complete: true`，这是**全部**系统提示词）：

```text
我处于极简模式，需要尽可能高效的利用token。
我没有上下文，只能自维护记忆 {{zen_memory_path}}。
pwsh使用命令，tools查找工具。
```

`{{zen_memory_path}}` 会渲染成 `<会话工作目录>/.zen/memory.md` 的绝对路径。

| 部件 | 说明 |
|---|---|
| **persona** | 上面三行。`complete: true` 使其他系统提示段（身份、工具指引、运行时上下文）都不出现 |
| **常驻工具** | 持久化 `pwsh`（Windows）/ `bash`（其他平台），以及 `tools` |
| **可装载工具** | 文件读写、文件搜索、web、todo、jobs、提问，以及五个会话历史工具（见下） |
| **记忆文件** | `.zen/memory.md`：会话建立时自动创建，首次写入内容为 `暂无记忆`，从不覆盖已有内容 |
| **历史折叠** | 每回合 `agent/pre-step` 的 `step === 1` 时，用一条空 `user/message` 的 `replace` 操作把上一回合起的消息移出 surface，并记一条 `compaction/prune`（含被遮蔽的 seq 列表与 token 数） |

## 工具按需装载

`tools` 工具只有一个参数面：`mode`（`search` / `load` / `unload`）、`query`、`names`。

- 被遮蔽的工具**仍然在池子里**：`search` 读的是完整池，所以能看到被藏起来的名字和描述
- `search` 是**相关性排序**，不是「全部词都要命中」：
  - 查询按空格拆词，每个词都会投票；**近义词**合并成同一票（`image` / `picture` / `screenshot` / `图片` / `截图` 同组）；
  - **中文查询**会通过同义词表映射到英文工具描述（`读图` / `读取图片` → `read_image`，`搜索会话` → `session_*`，`终端命令` → `terminal_*`……）；
  - 工具名命中比描述命中权重大；整词 > 前缀 > 子串；允许**一个拼写错误或相邻字母颠倒**（`serach` → `search`）；
  - 罕见词权重更高（idf），命中多个查询词的排更前；结果标 `[loaded]` / `[not loaded]`，最多列最相关的 10 个并注明还有多少命中；
  - `query` 为空（或只有标点/停用词）时列出全部可装载工具（上限 80 个）。
- `load` 后**下一步**起出现在模型的工具列表里，可以调用
- `unload` 再次隐藏
- 固定不可卸载的只有 `tools` 自己与 shell；配置项 `pinned` 可追加

实现上，遮蔽不是 `ctx.tools.restrict()`：那个 API 对「查看作用域自己注册的工具」永远豁免（`dsh-cua` 的 `cua_run_code` 就借此绕过，一度占了 1.3K 工具 token）。禅模式改为在 agent 自己的 scope 上安装一个**过滤 root registry**（`setRoot`），只放行 `pinned ∪ loaded`，因此连 agent 自身 scope 的注册也逃不掉。`load` / `unload` 只改内存里的集合，过滤谓词实时生效。

## 会话历史工具

预设挂载了 `@deepseek-ai/dsh-tool-session-query`，提供五个默认被遮蔽的模型工具：

| 工具 | 作用 |
|---|---|
| `session_search` | 在工作区范围内的历史会话里做全文搜索，返回每个会话最相关的一条事件 |
| `session_event_search` | 在指定会话里搜事件（当前会话会排除正在发起调用的这一步） |
| `session_trace` | 会话血缘：祖先与后代 |
| `session_event_trace` | 一条事件的替换关系、来源事件等 |
| `session_event_read` | 读一条完整的原始事件，可选带前后若干条邻居事件的摘要 |

它们读的是**只增日志**，不是 message surface，所以被禅模式折叠掉的回合照样能搜到（`surfaces: ["shadowed"]` 可显式筛）。限制：

- 只能读 `cwd` 与调用方相同的会话（workspace-scoped）
- `query` 必填，不能空串枚举；按 seq/type 过滤也仍需提供查询词
- 一次读一条事件，没有「导出整段 transcript」的现成工具
- 想把内容带回当前上下文，只能由模型自己写摘要；禅模式每回合仍会折叠，长期保存请写进记忆文件

## 记忆

- 路径：`<会话工作目录>/.zen/memory.md`（由 `memoryPath` 配置，默认 `.zen/memory.md`）
- 创建：`agent/created` 与每回合首个 `agent/pre-step` 时检查；目录与文件不存在才创建，文件以 `wx` 独占方式写入 `暂无记忆`（4 字，UTF-8 12 字节，无换行）
- 已有文件（无论空与否）**永不覆盖/截断**；创建失败只记日志，不使预设崩溃
- 拿不到工作目录时不做任何事（不会把 `.zen` 建到进程 cwd 里）
- 记忆文件**不会**自动读入提示词；模型用 `pwsh`（或 `read` 等装载后的文件工具）自己读、自己写

## 配置

配置在 `cordis.patch.yml` 的 `zen-mode` 行：

| 字段 | 默认值 | 含义 |
|---|---|---|
| `memoryPath` | `.zen/memory.md` | 记忆文件，相对会话工作目录 |
| `truncate` | `true` | 是否每回合折叠历史。`false` 时保留普通历史，`tools` 与记忆指针仍在 |
| `pinned` | `[]` | 永远不被遮蔽、`search` 也不列出的工具名（在 `tools`、`pwsh`、`bash` 之外追加） |

其他行为细节、设计取舍与已知限制见 [docs/DETAIL.md](docs/DETAIL.md)。

## 实测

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

- **Windows + `workspace-write` 沙盒下 PTY 起不来**：`pwsh` 持久 shell 在 `windows-acl` 沙盒里启动 ConPTY 会立刻退出（`TerminalError STARTUP_EXITED` / `PTY shell exited during startup`）。把会话权限设为 `danger-full-access` 即可（此时沙盒不包裹 PTY）。这是 DSH 0.3.0-rc.4 与本机 Windows 的组合问题，非插件逻辑。
- **没有跨回合 KV cache 复用**：每回合都会改写请求前缀，长对话的缓存命中率低于常规模式；省的是上下文 token，不一定等比例省钱。
- **折叠需要干净的切点**：它从尾部往回找，保证每个 tool-call 与对应 tool-result 成对完整后才切；若回合以半截调用结束，会多留一点历史。
- **版本耦合**：插件依赖 DSH 的内部包与 API（`dsh-tools`、`dsh-scope`、`dsh-tool-registry-native`、`dsh-llm` 等，经安装目录解析），在 DSH 0.3.0-rc.4 上测试通过。DSH 升级后可能需要跟进适配。
- **会话历史工具是工作区作用域的**：跨工作区的会话读不到。
- **一次只读一条事件**：没有整段 transcript 导出工具；要带回上下文得自己摘要。
- `tools` 的 `search` 是词法相关性排序（同义词表 + 子串/前缀/拼写容错 + idf），不是语义向量搜索：非常口语化的说法仍可能命中不到，多试一两个关键词或直接用空 query 浏览全部即可。同义词表是内置的通用词表，新增工具名不需要登记，靠名字本身就能被搜到。

## Windows pwsh 首字符垫片（1.0.1）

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
& "C:\...\DeepSeek Harness.exe" scripts\smoke.cjs        # 最小冒烟
& "C:\...\DeepSeek Harness.exe" scripts\preview-request.cjs  # 预览渲染后的系统提示词与工具
& "C:\...\DeepSeek Harness.exe" scripts\cordis-shield-check.mjs  # 用真实 Cordis 验证隔离作用域里的垫片
node scripts\shield-smoke.mjs                            # 垫片单元测试（纯 Node）
node scripts\search-test.mjs                             # tools search 相关性排序测试（可加 --show 看排名）
```

| 文件 | 作用 |
|---|---|
| `index.js` | 插件本体：系统提示词变量、`tools` 工具、过滤 root 遮蔽、历史折叠、记忆文件创建、pwsh 首字符垫片 |
| `cordis.patch.yml` | 插入 `zen` 预设与它的所有插件行（含隔离组里的 `shell-shield`） |
| `docs/DETAIL.md` | 行为、配置与取舍的详细说明 |
| `locale/` | 插件管理器的标题、描述、详情页 |
| `icon.svg` | 圆相（Ensō）图标 |
| `scripts/` | 冒烟测试、请求预览、垫片测试与搜索相关性测试（不随 npm 包发布，但在仓库里） |
| `LICENSE` | AGPL-3.0-or-later |

## 许可证

**GNU Affero General Public License v3.0 or later**（AGPL-3.0-or-later），见 [LICENSE](LICENSE)。

- 你可以使用、修改、分发本软件；分发或修改后的版本必须同样以 AGPL 开源
- 如果你把修改后的版本作为网络服务提供给他人使用，必须向用户提供对应的完整源码
- 本软件不提供任何担保

> 这是比 MIT 更严格的强著佐权许可：不允许闭源再分发。若你需要商业授权或其它许可安排，请通过 [GitHub Issues](https://github.com/Chaos-of-Nothingness/dsh-zen-preset/issues) 联系。
