# Windows Bash（ps-bash）实测与适配器说明

> 2026-12-27 04:20（Asia/Shanghai）定稿。对象：**dsh-zen-preset 1.1.0** 的 Windows `bash` 工具。
> 环境：DSH 0.3.0-rc.4 Desktop，Windows 10.0.19045 x64，12 逻辑核；系统 `pwsh` 7.7.1；Node 24.14.1；Git Bash 5.2.37（对照）。测试期间桌面有其他程序在跑，绝对毫秒数有噪声，量级和相对差稳定。

## 1. 结论

**值得加，但定位是给Zen模式增加一个可选的、进程隔离的常用 Bash 工具，不是替换 `pwsh`，也不是完整 Bash。**

之前看到的三个“小问题”里，前三个都能在适配器层解决，并且已经实际验证：

| 原问题 | 处理方式 | 结果 |
|---|---|---|
| 裸 `Import-Module PsBash` 往当前 PowerShell 注入 100+ 个 AllScope 别名，`ls`、`cat`、`pwd`、`sleep` 等被改掉 | **每代理独立 `pwsh` worker**，只有该子进程导入 PsBash；模型原来的持久 `pwsh` 从未导入它 | 实测 `pwsh → bash → pwsh` 后，持久 `pwsh` 中 `(Get-Alias ls).Definition` 始终是 `Get-ChildItem`，`$env:ZEN_STATE='kept'` 也仍在 |
| `pwd`、`ls -l`、`stat` 等返回 PSCustomObject / `BashText`，直接给模型会变成 `@{BashText=…}` 或表格 | worker 内统一拆成纯文本行：字符串补行，`BashText` 保留原内容，普通对象才回退 `Out-String` | 实际工具结果只有纯文本，中文、`jq` 输出、stderr 和非零退出码都正确 |
| 超时/挂死后 worker 状态不确定 | 超时、中止、崩溃都会终止该代理的 worker 进程树；下一次调用透明启动新 worker；输出有界 | 回归中 `sleep 30`、已知 `yes \| FOO=1 head -n 1` 卡死、外部 Node 子进程、Abort、外部杀 worker 都能恢复 |

**没有被适配器修好的**是 ps-bash 上游语义本身：不支持 `select`/`coproc`/`trap`（模块模式下 `trap` 依赖的独立 exe host 在本机还因 AF_UNIX bind 失败起不来），已知管道赋值会挂死，文本重定向可能改 CRLF，二进制 stdout 不逐字节保真，`grep -r` 有跳过目录。这些作为明确边界保留，见 §6。

另外，**ps-bash 不是沙箱**。实测在“工作区内修改 / workspace-write”会话里 `pwsh` 因 ConPTY 启动限制失败，而 `bash` worker 仍能执行，因为它是 DSH 宿主进程的普通 Node 子进程，不受 Windows ACL 沙箱约束。这是产品边界，不是可忽略的小 bug；详见 §7。

## 2. 真实Zen模式会话验证

重启 DSH 客户端后，在新建的“Zen模式”会话（标题自动生成为“重启后Zen模式接入测试”，`session-8d1d00fd-1281-4755-9d7b-22ea26d36c5b`，工作目录 `C:\Users\admin\Documents\WORKSPACES\Test`）由真实模型 `deepseek-v4.1-flash-1214` 调用。没有伪造模型结果或直接调用内部工具冒充实测。

会话的 `request/header` 实际工具定义顺序是 **`bash`、`pwsh`、`tools`**，系统提示为：

```text
我处于极简模式，需要尽可能高效的利用token。
我没有上下文，只能自维护记忆 C:\Users\admin\Documents\WORKSPACES\Test/.zen/memory.md。
pwsh用于 Windows/PowerShell（持久）；bash用于 Bash（每次新 shell）；tools查找工具。
```

模型首条回复也明确列出“我当前看到的工具名有：bash、pwsh、tools”，随后发起了 `bash` 调用。以下耗时是会话日志中 `tool/call.time → tool/result.time` 的真实 DSH 端到端工具耗时（含框架/日志开销，不含模型思考时间）：

| # | 权限/阶段 | 工具 | 耗时 | 实际返回给模型的结果 |
|---:|---|---|---:|---|
| 1 | workspace-write，首次调用（冷） | `bash` | 1447 ms | `ZEN_BASH_OK` / `中文` / `[1,2]` / `err-line` / `[exit code: 7]` |
| 2 | 同一会话，已知限制复现 | `pwsh` | 320 ms | `Error: PTY shell exited during startup` |
| 3 | workspace-write，第二次 Bash（暖） | `bash` | 62 ms | `ZEN_WARM` / `3` |
| 4 | 用户把该会话切到完全权限后，首次 `pwsh` | `pwsh` | 1051 ms | `BEFORE_ALIAS=Get-ChildItem` / `PWSH_OK` |
| 5 | 紧接上一步的 Bash | `bash` | 43 ms | `ENV=` / `C:/Users/admin/Documents/WORKSPACES/Test` / `BASH_DONE` |
| 6 | Bash 之后再次调用持久 `pwsh` | `pwsh` | 210 ms | `AFTER_STATE=kept;AFTER_ALIAS=Get-ChildItem` |

第 1 条对应模型发出的原始命令：

```bash
echo ZEN_BASH_OK; printf '中文\n'; printf '{"x":[1,2]}' | jq -c .x; echo err-line >&2; exit 7
```

结果说明：

- stdout 的中文、JSON/jq、stderr 文本都正确进入工具结果；非零退出以 `[exit code: 7]` 追加，且 `tool/result.isError` 为 `false`（命令确实执行并返回退出码，不是工具故障）。
- 首次 Bash 冷启动约 1.45 s；同会话暖调用约 43–62 ms，明显快于旧 Zen 持久 `pwsh` 的历史暖记录 287–383 ms；也在实测的这次 `pwsh` 210 ms 之下。样本量小，只说明量级。
- 持久 `pwsh` 设置的环境变量在自己的下一次调用中保留（`AFTER_STATE=kept`），说明 `pwsh` 的跨调用状态没有被破坏。
- Bash 看不到 `pwsh` 进程内的 `$env:ZEN_STATE`（`ENV=` 为空），且从会话工作目录起跑。这是**有意设计**：`bash` 每次干净、只继承 DSH 宿主环境；需要跨调用状态用 `pwsh`。
- Bash 调用前、调用后持久 `pwsh` 的 `ls` 都是 `Get-ChildItem`。Bash 的别名污染被限制在 worker 进程内。
- `pwsh` 在 workspace-write 下失败是插件原有文档记载的 DSH Windows ConPTY 限制；切到完全权限后成功。本次完全权限由用户在界面切换确认，插件没有改动权限设置。

原始摘录：`_pwsh-alternatives/ps-bash-adapter/live-verification.json`。

## 3. 适配器如何工作

新增文件都在 `plugins/dsh-zen-mode/`：

| 文件 | 作用 |
|---|---|
| `ps-bash.js` | `PsBashSession`（一个 worker + 串行队列 + 超时/中止/重启）、`PsBashPool`（每 owner 一个 session，插件卸载全清） |
| `ps-bash-worker.ps1` | 长驻 `pwsh -NoLogo -NoProfile -NonInteractive -File` 宿主；仅在自身进程内导入 vendored PsBash；从 stdin 读请求、stdout 回响应 |
| `vendor/PsBash/0.15.15/` | PSGallery PsBash 0.15.15 模块文件原件 + 上游 MIT `LICENSE`（`PsBash.psm1` SHA256 `66853a99…50a1c8`） |
| `scripts/psbash-test.mjs` | 40 项适配器回归（纯 Node + 系统 pwsh） |
| `scripts/psbash-bench.mjs` | 可复现的冷/暖/Git Bash 对照基准 |

`index.js` 的 `createPsBashTool()` 注册一个极简工具：`name: bash`、描述 `.`、唯一必需字符串参数 `command`、输出文本、非并发安全、`presentCall` 用终端卡片。`execute` 先 `workingDirectory.ensure(owner)`，再 `pool.run(owner, command, { cwd, signal })`，返回 `result.text`。

### 传输与输出

- Node 和 worker 之间是 **base64 包装的 UTF-8 JSON 行**：请求含 `action/id/command/cwd`，响应含 `output/stdout/stderr/exitCode/truncated/elapsedMs`。响应带每次启动随机 nonce 前缀；用户文本不会成为分帧内容。中文、emoji、引号、反斜杠、多行 heredoc 都经真实 JSON 编解码往返。
- worker 用 `& bash -c $command 2>&1` 在同一 runspace 调用 `Invoke-BashBash`。`$LASTEXITCODE` 决定命令退出码；`echo/printf` 的字符串、带 `BashText` 的 PsBash 对象、`ErrorRecord.Exception.Message` 分别转成文本，保留顺序。模型工具结果是单一字符串；`stdout`/`stderr` 只额外保存在返回对象中供测试。
- 成功且无输出返回 `""`。非零退出追加 `\n[exit code: N]`。`maxOutputChars` 截断后追加 `<response clipped><NOTE>Output was truncated to keep the tool result bounded.</NOTE>`，再追加退出码。
- worker 内部 `$global:LASTEXITCODE=$null` 每请求重置，`$ErrorActionPreference='Continue'` 避免 stderr 记录终止脚本。
- **限制**：原生程序的 stderr 由 PowerShell 异步汇入，和 stdout 的相对顺序在原生子进程场景下不保证与终端逐字节一致（纯 Bash 命令的顺序测试通过）；没有交互式 stdin；输出是解码后的文本，不是原始字节流。

### 生命周期与故障

- 首次 `bash` 调用才 `spawn` worker（约 1.0–1.2 s 冷启动）；同一代理后续调用排队复用同一 PID。不同代理有不同 worker，不共享环境或状态。插件卸载时 `ctx.effect` 清理全部；`agent/disposed` 清该代理的 worker。
- 超时（默认 300000 ms，可配）、AbortSignal、发送失败或 worker 意外退出会淘汰该 worker；Windows 用 `taskkill /PID <pid> /T /F` 结束树，避免 Node/PowerShell 子进程遗留。之后调用自动新建 worker。
- 回归实测：超时在 1.3 s 左右返回；已知挂死被回收；外部 Node 子进程 PID 也确认结束；外部 `process.kill(worker)` 后自动恢复；取消时抛 `AbortError` 并换新 PID；全部测试结束 14 个 worker PID 均已退出。
- **没有**把 Bash 做成持久 shell：`cd`/`export`/函数只在该次命令内有效。`pwsh` 继续负责跨调用持久状态。

## 4. 性能与资源

### 4.1 专用基准（最终插件代码）

`node plugins/dsh-zen-mode/scripts/psbash-bench.mjs`，每任务先预热 5 次再测 25 次；每个样本在独立临时目录内。ps-bash 使用已热 worker 的 Node→worker 往返墙钟；Git Bash 对照是每次新起 `bash.exe --noprofile --norc -c` 的墙钟。原始样本：`_pwsh-alternatives/ps-bash-adapter/final-benchmark.json`。

| 任务 | ps-bash 适配器 中位 / p95 | Git Bash 每次新进程 中位 / p95 | 输出一致 |
|---|---:|---:|---|
| `echo ok` | 11.73 / 21.34 ms | 60.21 / 62.82 ms | 是 |
| `seq 1 3 \| wc -l` | 12.58 / 14.98 ms | 93.83 / 107.46 ms | 是 |
| `ls -1 *.md \| sort` | 11.14 / 17.54 ms | 96.56 / 108.11 ms | 是 |
| `awk -F, 'NR>1{print $2}' data.csv \| sort` | 7.42 / 9.72 ms | 91.35 / 99.06 ms | 是 |
| `grep -n 'line' c.md` | 7.86 / 11.00 ms | 64.83 / 69.83 ms | 是 |
| `sed 's/alpha/ALPHA/' d.md` | 7.21 / 9.61 ms | 64.96 / 68.45 ms | 是 |
| `node -e 'console.log(1+2)'` | 53.67 / 61.86 ms | 97.97 / 102.57 ms | 是 |
| `jq -r '.tags \| join(",")' data.json` | 6.64 / 9.07 ms | 本机 Git Bash 无 jq | — |

- 冷启动（5 个全新 worker 各自首次 `echo ready`，Node 墙钟）：中位 **1142.27 ms**，范围 **1046.86–1222.42 ms**；其中 worker 内首次调用约 0.2 s，其余主要是 `pwsh.exe` 启动 + 导入 PsBash。真实 DSH 首次调用 1447 ms 包含工具管线开销。
- 回归中另一个 60 次混合暖样本（`echo`/`pwd`/`wc`/`jq`/中文）：中位 **8.23 ms**、p95 **17.76 ms**、最大 19.64 ms（`final-warm-latency.json`）。与上表合并看：轻量内置命令通常约 7–13 ms；调用外部 Node 等子进程另加其自身启动时间（约 50–90 ms）。
- 对照解释：Git Bash 表是**每次新进程**；如果模型也把 Git Bash 放进常驻进程，其暖开销另论。此表回答的是“Zen模式现在调用 `bash` 工具比现有可用替代快多少”。历史 Zen `pwsh` 287–383 ms 是另一批日志样本，未在同一轮重新测；真实会话中本次 `pwsh` 首调 1051 ms、暖 210 ms，Bash 首调 1447 ms、暖 62/43 ms。收益在热路径；首调 Bash 比 `pwsh` 更慢。
- 内存：实测一个已调用过 Bash 的 worker 工作集约 **131–136 MB**、私有内存约 **57–58 MB**（随采样略变）。worker 懒启动，仅使用过 `bash` 的代理才付这份内存；代理/插件不释放就一直驻留。未测多代理并发下的总内存曲线。

### 4.2 正确性与恢复回归

`node plugins/dsh-zen-mode/scripts/psbash-test.mjs`：**40/40 通过**（`_pwsh-alternatives/ps-bash-adapter/final-test-results.json`）。覆盖：

- 冷首调、暖复用、pwd 文本、`printf` 换行/无换行、中文/emoji、引号/反斜杠、heredoc、awk、jq、递归 grep、for/glob、进程替换、Git/Node 子进程、父环境继承、`exit 5/7`、`false`、`set -euo pipefail`、命令不存在 127、grep 无匹配 1、stdout/stderr/顺序、`cd` 限单次、cwd 重置、export 不泄漏。
- UTF-8 文本重定向写入文件与 Unicode 文件名；**CRLF 测试单独记录已知差异**（见 §6）；NUL 管道字节计数通过（只证明计数，不证明字节流保真）。
- 同 worker 串行执行（第二个 `echo` 等第一个 `sleep` 完成）、有界输出截断标记且 worker 继续可用。
- 超时换新 PID、已知挂死恢复、超时杀外部子进程树、Abort 后恢复、外部杀 worker 后自动恢复、不同 owner 不同 worker、释放 owner 不影响其它 owner、disposeAll 清理、最终全部测试 PID 退出。
- `createPsBashTool` 胶水：正确调用 `workingDirectory.ensure`、返回类型是 string、非零退出码在字符串中、空命令/无 agent 报错。

## 5. Schema / token 成本（gpt-tokenizer o200k 估算）

对比的是真实会话日志 `request/header.tools` 与 `system/message`。基线来自 v1.0.2 的旧 Zen 会话 `session-f03d6319-c25c-4946-99c7-09acefeb14af`；新值来自上面 1.1.0 实测会话。文件：`baseline-v1.0.2-request.json`、`live-request.json`。o200k 只是公开近似分词器，不是 DeepSeek 实际计费 tokenizer，不能把差值当精确账单。

| 项 | v1.0.2 | v1.1.0 实测 | 增量 |
|---|---:|---:|---:|
| system persona | 116 字符 / 54 tokens | 160 字符 / 68 tokens | +14 |
| `pwsh` schema | 220 字符 / 48 tokens | 220 字符 / 48 tokens | 0 |
| `tools` schema | 285 字符 / 68 tokens | 285 字符 / 68 tokens | 0 |
| 新 `bash` schema | — | 130 字符 / 29 tokens | +29 |
| **固定可见部分合计** | **170 tokens** | **213 tokens** | **+43（约 +25%）** |

实际 `bash` schema：

```json
{"name":"bash","description":".","parameters":{"type":"object","properties":{"command":{"type":"string"}},"required":["command"]}}
```

收益不是省 token（固定面从约 170 涨到 213 个 o200k token），而是模型多了一个熟悉、热调用约 7–13 ms 的文本处理引擎，可能少拆几步、少开子进程。若更在意那 43 tokens，可在 `psBash.enabled: false` 关掉，恢复原工具面。

## 6. 保留的 ps-bash 0.15.15 限制（本机实测/上游已知）

- **独立 exe host 在本机不可用**：`ps-bash-host.exe` 的 `UnixDomainSocketTransport.ListenAsync` 在 `sock.Bind(ep)` 报 `SocketException 10013 WSAEACCES`，父进程收到 `-532462766 (0xE0434352)`。纯 .NET 9 小程序绑 AF_UNIX 同样失败；同机 pwsh 7.7.1 进程内绑同路径成功。具体拦截者未定位，未提权/未改安全软件。适配器只用可工作的模块模式，不依赖 exe host。
- `select`：解析错误（原报告 `Expected 'do' but got …`）；`coproc`：打印 not supported 后继续；`trap`：模块模式报 `ps-bash executable not found`，而 exe host 又被上面问题阻断。因此 `trap` 本机不可用。
- **已知挂死**：`yes | FOO=1 head -n 1` 到 25 s 仍卡住；适配器用超时终止并重启 worker 兜底，但默认 300 s 才会触发，无法把它变成正确执行。
- 文本重定向：`cat sample.txt > roundtrip.txt`，输入字节 `61 6c 70 68 61 0d 0a 62 65 74 61 0d 0a`，输出变为 LF（`…0a…0a`）。CRLF/二进制/精确字节任务用 `pwsh`、`read/write` 等工具或原文件复制；重要文件先核对哈希。
- 二进制 stdout 经 PowerShell 文本管线解码；NUL 计数的管道通过不代表任意二进制可无损往返。
- `grep -r`/`rg` 默认跳过 `.git`、`node_modules`、`bin`、`obj`、二进制文件等；需要时设置 `PSBASH_SEARCH_NO_IGNORE=1`，但请自行验证版本行为。
- 路径为 `C:/…` 风格；`/tmp` 是 TEMP；PATH 用分号；PowerShell 变量大小写不敏感；chmod 模式合成；POSIX 信号/后台 jobs 为模拟，`timeout -s SIG`/`-k` 不全；嵌套 `bash -c` 与 `NAME=value` 在管道 stage 等有上游差异。适配器没有修这些。
- 原始 36 项对照仍保存在 `_pwsh-alternatives/ps-bash/results-all.json`：规范化后 25/36 输出+退出码相同；2 项是 Git Bash 缺 jq 而 ps-bash 自带 jq 且正确；部分差异是格式/路径/测试编码伪影；真实语义缺口是上列 unsupported、trap、挂死、no-match glob stderr 位置等。不要把 40/40 的适配器回归理解为“ps-bash 通过 40 项完整 Bash 一致性测试”——那 40 项测的是工具接入契约与常用任务。
- 本项目 v0.15.15 更新很频繁，插件已**pin vendored 版本**，不自动跟随上游。升级前重跑回归与上游 known issues。

## 7. 沙箱与权限边界

- 持久 `pwsh` 通过 DSH 终端/ConPTY 提供，受 DSH 的权限/沙箱约束；在 Windows workspace-write 下会因 PTY 启动失败（本次真实复现：`Error: PTY shell exited during startup`）。
- ps-bash 适配器是 **DSH 宿主进程的 Node 子进程**（`spawn('pwsh', …)`），不走 `ctx.terminals`，不经过 `dsh-pwsh-sandbox` / Windows ACL restricted token / ConstrainedLanguage。实测 workspace-write 下 `bash` 成功执行、同一会话 `pwsh` 失败，直接证明两者的执行边界不同。上游 README 也声明 ps-bash 不是沙箱。
- 所以 `bash` worker 以 DSH 桌面用户权限运行，可读写该用户能访问的内容，不受会话文件沙箱限制。README、DETAIL 与配置注释都标明此边界；模型可见的 `bash` schema 为了省 token 只有一个点号，不会在每次请求里重复安全说明。当前 Zen 在 Windows 要使用持久 `pwsh` 本来也需 danger-full-access，因此实际建议是**只在完全权限的受信任会话使用 Zen 1.1.0**。若要支持不受信任输入/受限模式，应先把 worker 放进真正的沙箱执行器；本次未实现也未验证。
- `bash` 每次新 shell 只继承 DSH 宿主环境；`pwsh` 的进程内变量不会传给 worker，worker 的 export 也不会回传。不要用两个工具互相传递环境变量；跨调用状态统一放持久 `pwsh` 或显式文件/参数。

## 8. 复现与产物

```powershell
cd C:\Users\admin\Documents\WORKSPACES\Test
node plugins\dsh-zen-mode\scripts\psbash-test.mjs       # 40/40
$env:PSBASH_BENCH_RESULT_PATH = "$PWD\_pwsh-alternatives\ps-bash-adapter\final-benchmark.json"
node plugins\dsh-zen-mode\scripts\psbash-bench.mjs     # 需本机 Git Bash 作对照；可用 PSBASH_GIT_BASH 指定
```

- 插件源码：`plugins/dsh-zen-mode/`（v1.1.0；未发布到 npm，未 git commit/push）。
- 适配器原型与证据：`_pwsh-alternatives/ps-bash-adapter/`（`final-test-results.json`、`final-warm-latency.json`、`final-benchmark.json`、`live-verification.json`、`live-request.json`、`baseline-v1.0.2-request.json`、`probe-result.json` 等）。
- 上一轮原始调研：`_pwsh-alternatives/ps-bash-evaluation.md`、`_pwsh-alternatives/ps-bash/`。本文件是最终接入与实测依据。
