# Zen模式 1.2.0（历史）：随包 PortableGit / Git Bash 双 shell 实测报告

> **1.3.0 已改为 Bash-only**：Windows 默认只保留随包持久 `bash` 与 `tools`，不再注册 `pwsh` 工具、`terminal-pwsh` 后端或 `shell-shield`；1.3.0 时 persona 改为 `bash执行命令；tools查找工具。`，bash 参数描述已删除（当前 1.3.3 为 `bash持久终端；tools查找工具。`）。本文保留为 1.2.0 的双 shell 历史报告；当前行为与 1.3 实测见 [bash-only.md](bash-only.md)。

状态：已完成。2026-12-27 05:59:58（Asia/Shanghai）DSH 客户端重启后，在新的真实Zen模式会话里完成了启动、持久状态、双 shell 隔离、Bash 语义、字节差异、退出重建、Stop 取消与 300 秒超时回收验证。直接回归 27/27；真实会话见第 6 节。

## 1. 结论

Windows 的 `bash` 已从实验性 ps-bash 换成**真正的 GNU Bash 5.3**。插件携带固定版本的官方 Git for Windows PortableGit，首次使用时复制到用户缓存，由 DSH 自带的 `dsh-terminal-bash` 与 `dsh-tool-bash-persistent` 提供持久 Bash。`pwsh` 保持不变；两条 shell 各自持久、互不污染。

- 运行时：Git for Windows `v2.56.1.windows.2`，Bash `5.3.20(1)-release`，Git `2.56.1.windows.2`。
- 随包树：9542 个文件、约 441 MB；最终 npm `1.2.0` 清单 9579 个文件，压缩约 169 MiB（177.2 MB）、解压约 427 MiB（447.6 MB），含休眠的 ps-bash 后备代码。
- 首次缓存复制+隔离探测实测 12.2 秒；第二次调用 `cacheHit: true`。真实会话首调时缓存已就绪，不含这 12.2 秒。
- 直接回归 **27/27**。重启后的真实Zen模式会话共 23 次工具调用：**20 次正常返回**（18 次 `bash`、2 次 `pwsh`）、1 次默认权限下启动失败、1 次真实 300 秒超时、1 次主动取消。
- 完全权限下首次成功 `bash` 调用 **730 ms**；13 次常规暖调 **198–495 ms**（中位 259 ms）；`exit 3` 后重建 550 ms，Stop 取消后重建 580 ms，300 秒超时后重建 600 ms。
- `select`、`coproc`、EXIT/USR1 trap、管道赋值、后台作业、GNU 工具在真实 DSH 工具结果里均成功。
- **权限是硬边界**：默认 `workspace-write` 下首次调用 271 ms 返回 `PTY shell exited during startup`；用户把同一会话切到完全权限后全部成功。Git Bash 不是沙箱，当前只在完全权限的受信任会话里使用。
- 已知平台边界：`jq` 未附带；Git Bash 的 `sed` 会把 CRLF 改成 LF；路径是 `/c/...` 或 `C:/...`；任意二进制 stdout 仍不应作为工具文本返回。

## 2. 来源、完整性与许可

| 项目 | 记录 |
|---|---|
| 上游资产 | `PortableGit-2.56.1.2-64-bit.7z.exe` |
| 发布 | https://github.com/git-for-windows/git/releases/tag/v2.56.1.windows.2 |
| SHA-256 | `61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391` |
| Authenticode | `Valid`，签署者 `CN=Johannes Schindelin, O=Johannes Schindelin, L=Bruehl, C=DE` |
| 导入过程 | 官方 7-Zip 26.06 解压；在 PATH 仅含随包目录的环境执行官方 `post-install.bat`；脚本按设计删除自身与 `etc/post-install` |
| 随包位置 | `vendor/portablegit/runtime/`、`LICENSE.txt`、`README.portable`、`PROVENANCE.md` |

未改动任何二进制。Git for Windows 与 Bash、GNU 工具、MSYS2 等组件保留各自 GPL/LGPL 等许可；79 份许可/声明文件随树保留，组件版本在 `runtime/etc/package-versions.txt`。对外分发需遵守 `PROVENANCE.md` 中的通知与对应源码义务；它们不因插件本身是 AGPL 而变成 AGPL。

## 3. 架构

```
Zen 持久 shell 隔离组
├─ @deepseek-ai/dsh-terminal               ctx.terminals
├─ shell-pwsh / terminal-pwsh              既有持久 PowerShell
├─ git-bash-runtime (dsh-zen-preset)
│    ├─ ensurePortableGit()
│    │    %LOCALAPPDATA%\dsh-zen-preset\portablegit\portablegit-2.56.1.2-x64\bin\bash.exe
│    └─ 动态调用 dsh-terminal-bash.apply({ backendType: 'zen-git-bash', shellPath: 计算值, … })
├─ shell-gitbash (@deepseek-ai/dsh-tool-bash-persistent)
│    └─ 注册模型工具 bash，backendType: zen-git-bash
└─ shell-shield                           既有 pwsh 首字符垫片
```

### 为什么先复制到用户缓存

开发时插件通过 junction 指向工作区。工作区及其子目录继承了 DSH 沙箱的 Windows 权限项，MSYS 程序在其中创建临时文件会得到 `Permission denied`；把同一棵树用 Node 文件 API 复制到普通的 `%LOCALAPPDATA%` 目录后继承正常权限，Bash 可正常写临时文件。缓存也不在 `node_modules` 内，插件升级不会替换正在运行的 shell 可执行文件。删除缓存安全，下一次调用会重建。

### 首次调用流程

1. `ensurePortableGit()` 检查 `%LOCALAPPDATA%\dsh-zen-preset\portablegit\portablegit-2.56.1.2-x64\.dsh-portablegit.json` 与必需入口；完整则直接返回。
2. 否则检查随包运行时的版本、摘要、架构标记和必需文件，以 `fs.promises.cp` 复制到同卷唯一 `.staging-*` 目录。
3. 用 PATH 只含系统目录的隔离环境运行 `bin\bash.exe --noprofile --norc -c`，检查 `BASH_VERSION`、随包 `git --version`、`git --exec-path` 位于缓存内，并实际写入/删除临时文件。
4. 写入新的来源标记，确认无 `post-install.bat` / `etc/post-install` 且入口齐全，再原子重命名为正式缓存目录；并发时若另一个进程先发布有效缓存则复用它并删除自己的 staging。
5. 伴生行把 `runtime.bashPath` 传给官方后端；`shell-gitbash` 行注册 `bash`。`psBash.enabled` 为 `false`，不会出现第二个同名工具。

### 为什么直接调用官方后端

DSH 已提供 `@deepseek-ai/dsh-terminal-bash`（配置可指定 `shellPath`）与 `@deepseek-ai/dsh-tool-bash-persistent`。插件不再维护自己的终端协议。由于直接调用已安装包的 `apply()` 绕过 Cordis schema 默认值，`index.js` 明确传入该版本解析后的全部字段（终端尺寸、scrollback、轮询/静默阈值、超时等）；仅 `backendType`、`shellPath`、`shellArgs`、`timeoutMs` 与官方默认不同。DSH 升级若改变这些默认值需同步复核。

## 4. 直接回归：27/27

复现：`node scripts/portablegit-test.mjs`。测试进程不把系统已安装 Git 放进 PATH，Bash 与 Git 均解析到随包运行时。

| 类别 | 通过项 |
|---|---|
| 运行时 | 缓存命中；9542 文件 / 441 MB；隔离探针；无效随包源被拒绝 |
| Bash 语义 | Bash 5.3；`select` 选择；`coproc`；EXIT trap；USR1 trap；`yes \| FOO=1 head -n1`；后台作业与 wait；数组/引号/Unicode；awk/sort/wc；sed -i；命令替换；含空格/中文 glob；`set -euo pipefail`；非零退出与 stderr；GNU timeout 124 |
| 工具与路径 | Git 来自随包 `/ucrt64/bin/git`；`jq` 不存在；GNU grep 递归包含 `node_modules`；以给定 cwd 启动；显式子环境传入 |
| 字节与已知差异 | `printf`/`cat`/`cp`/`head` 保留 CRLF；二进制 00 01 FF FE 0D 0A 经 printf/cat/cp/head 保留；**记录 MSYS sed 将 CRLF 变 LF** |

关键实测输出：

```text
BASH=5.3.20(1)-release
GIT=git version 2.56.1.windows.2
EXEC=C:/Users/admin/AppData/Local/dsh-zen-preset/portablegit/portablegit-2.56.1.2-x64/ucrt64/libexec/git-core
```

与 ps-bash 1.1 的差异：`select`、`coproc`、trap、管道赋值不再缺失或挂死；`grep -r` 不再默认跳过 `node_modules`；Git Bash 是实际 GNU 工具。代价是包体、首次复制时间、MSYS 路径/文本模式差异，且不含 `jq`。

## 5. 官方 node-pty 预检

用 DSH 安装内的 `node-pty` 直接启动缓存里的 `bin\bash.exe --noprofile --norc -i`，注入官方后端的 `PS1`、`PROMPT_COMMAND`、`TERM=dumb` 等环境，再发送官方持久工具相同的初始化与标记包装：

- 启动产生 OSC `133;D;0` 提示符标记；ConPTY 首屏把提示符尾随空格渲染成 CSI Cursor Forward，官方 sanitizer 去掉 CSI 后，首屏不能走精确 `dsh> ` 匹配。按源码保守推断可能走 `inferred_idle` 并等约 3.5 秒。
- `stty -echo; set +H` 生效；命令包装输出了 `__DSH_START__`、`PTY_OK`、cwd、`y`、`__DSH_END__:0`，预检脚本约 0.65 秒看到结束标记（未等待官方完整静默窗口）。
- **真实后端没有出现 3.5 秒等待**：见第 6 节，真实首次成功调用总计 730 ms。预检脚本不是产品代码，其保守推断被真实测量取代；不能把预检的 0.65 秒或推断的 3.5 秒当作 DSH 工具延迟。

## 6. 真实 DSH 会话验证

证据：`_pwsh-alternatives/portablegit/live-verification.json`（逐次工具调用、结果、耗时、usage、内存样本）与 `live-request.json`（真实请求的 system/tools 与 o200k 计数）。它们是开发工作区里的证据，不随 npm 包分发。

### 6.1 环境、请求与权限

- 客户端：DSH `0.3.0-rc.4`，主进程于 2026-12-27 05:59:58 重启。新会话 `session-5fc680bf-319e-4c6d-8e82-a3e1c2234b62`，预设 `zen`，cwd `C:\Users\admin\Documents\WORKSPACES\Test`；模型 `deepseek-v4.1-flash-1214`，reasoning max。
- 真实请求头 `tools` 的实际顺序是 **`bash`、`pwsh`、`tools`**。`bash` 描述为 `.`，参数 `command` 的描述是官方英文句；`pwsh`、`tools` 的 schema 与 1.1 相同。system 为 171 字符：`pwsh用于 Windows/PowerShell（持久）；bash用于内置 Git Bash（持久，状态与 pwsh 独立）；tools查找工具。`
- 会话创建时记录 `permission/preset: workspace-write`。第一次只调用 `bash`，271 ms 后返回 `Error: PTY shell exited during startup`（`TerminalError` / `STARTUP_EXITED`），没有可用的 Bash 进程。原因归属 Windows 官方持久终端的受限启动路径；同一限制既有 `pwsh` 已记录在 [ps-bash.md](ps-bash.md) §7。
- 06:12:51 用户在界面把该会话切为 `danger-full-access`（会话日志有对应 `permission/preset`、`sandbox/mode` 事件）；随后首次成功调用 `bash`，再测 `pwsh` 也正常。插件没有修改权限设置。**结论：本机 DSH 0.3.0-rc.4 上这条随包 Bash 路径只在完全权限下验证可用。**

### 6.2 逐次工具耗时

耗时取会话日志的 `tool/call → tool/result` 时间差，包含 DSH 工具包装与官方 PTY 后端开销，不含模型推理。表内为 `isError=false` 的正常返回；首行失败与取消单列。

| 验证内容 | 工具 | 耗时 |
|---|---|---:|
| 默认 workspace-write 首次启动（失败） | `bash` | 271 ms |
| 完全权限首次成功：版本、cwd、Git | `bash` | **730 ms** |
| 设置 cwd、export、函数 | `bash` | 210 ms |
| 读回 cwd、export、函数、PID | `bash` | 208 ms |
| `seq 1 5 \| awk` 求和 | `bash` | 259 ms |
| 首次设置 pwsh 环境/函数/目录/alias | `pwsh` | 1012 ms |
| pwsh 设置后读取 bash 状态 | `bash` | 204 ms |
| bash 操作后读回 pwsh 状态 | `pwsh` | 212 ms |
| 工具路径、Git exec-path、jq | `bash` | 356 ms |
| `select` 选 beta | `bash` | 198 ms |
| 命名 `coproc` | `bash` | 201 ms |
| USR1 trap | `bash` | 199 ms |
| `yes \| head -n1` + 后台作业/wait（含 sleep 0.2） | `bash` | 495 ms |
| mktemp/写入/node_modules grep/awk | `bash` | 412 ms |
| CRLF 的 printf/cat/head/sed + od | `bash` | 468 ms |
| 二进制 printf/cat/cp/head + od | `bash` | 413 ms |
| stdout/stderr 与子 shell exit 7 | `bash` | 205 ms |
| `exit 3`（含 EXIT trap） | `bash` | 318 ms |
| 退出后下一次调用自动重建 | `bash` | 550 ms |
| `sleep 310` 实际达到官方 300 秒命令截止（timeout，非正常耗时） | `bash` | 300210 ms 后返回 |
| `sleep 20` 执行中被用户 Stop（aborted，非正常耗时） | `bash` | 17236 ms 后中止 |
| 取消后下一次调用自动重建 | `bash` | 580 ms |
| 超时后下一次调用自动重建 | `bash` | 600 ms |

18 次正常返回的 `bash`：最小 198 ms、最大 730 ms、中位 318 ms。其中 13 次常规暖调（不含首调、显式 exit、三次重建）为 198–495 ms，中位 259 ms；含 0.2 秒后台等待或 mktemp/grep/od 的调用自然更慢。两次 `pwsh`：首次 1012 ms、暖调 212 ms。三次重建分别发生在 `exit 3`、Stop 取消、300 秒超时之后，为 550、580、600 ms。用户从点击发送首条成功指令到收到工具结果约 4.6 秒，其中大部分是模型请求与推理，不是 shell 启动。

### 6.3 持久状态与 pwsh 隔离

首次成功调用原始输出：

```text
GB_T2_START
/c/Users/admin/Documents/WORKSPACES/Test
bash=5.3.20(1)-release
pid=1597 ppid=1
MINGW64_NT-10.0-19045
git version 2.56.1.windows.2
GB_T2_END
[Command finished with exit code 0]
```

`$$=1597` 是 MSYS PID；Windows 进程是 `bin\bash.exe` 包装进程 PID 28648 及其子进程 `usr\bin\bash.exe` PID 29700。

- 第 1 次 `bash`：`cd .../live-state/sub`，`export GB_KEEP='alpha 中文'`，定义函数 `gb_fn`。输出 `SET cwd=/c/.../live-state/sub env=alpha 中文 pid=1597`。
- 第 2 次独立调用：`KEEP cwd=.../live-state/sub env=alpha 中文 fn=fn:alpha 中文:ok`，`pid=1597`，`type -t gb_fn` 为 `function`。
- 第 3 次独立调用：`WARM 15`，`pid=1597`。状态与进程跨三个工具调用保留。
- `pwsh` 设置 `GB_PWSH='pwsh-值'`、函数 `gb_pw_fn`、`ls` 别名，并 `Set-Location` 到父目录 `live-state`。随后 `bash` 输出仍是自己的子目录、`GB_KEEP=alpha 中文`、`gb_fn` 可调用、`pid=1597`；`GB_PWSH` 为空、`gb_pw_fn` 不存在。再读 `pwsh`：cwd 仍是 `live-state`，环境、函数、`Get-ChildItem` 别名都保留，`GB_KEEP` 为空。两者 cwd、环境、函数独立。

### 6.4 真实工具结果里的语义与字节

- 路径检查：`bash=/usr/bin/bash git=/ucrt64/bin/git sed=/usr/bin/sed grep=/usr/bin/grep awk=/usr/bin/awk`；`git --exec-path` 指向缓存的 `.../portablegit-2.56.1.2-x64/ucrt64/libexec/git-core`；`JQ=absent`。
- `select item in alpha beta` 从 here-string 选 `2`：输出菜单与 `SELECT=beta REPLY=2`，退出码 0。
- 命名 `coproc GBTEST` 输出 `COPROC=coproc-ok pid=1597`、`COPROC_RC=0`；后台作业显示 `[1] 1609 ... Done`。
- `trap` 设置 `EXIT` 与 `USR1`，`kill -USR1 $$` 后输出 `USR1_RAN pid=1597`、`AFTER_USR1 pid=1597`；EXIT trap 在后来 `exit 3` 时执行（见 6.5）。
- `yes | FOO=bar head -n 1` 返回 `y`、`PIPE_RC=0 FOO=unset`，未挂死，管道中的赋值没有泄漏到父 shell。后台 `(sleep 0.2; printf 'BG_DONE\n') &` 后 `wait` 返回 `WAIT_RC=0 pid=1597`。
- 在 mktemp 临时目录创建 `node_modules/pkg/hit.txt`，`grep -rl NEEDLE_GB` 找到该文件，`GREP_RC=0`；`seq 1 5 | awk` 得 `AWK_SUM=15`。GNU grep 不会像 ripgrep 那样默认跳过 `node_modules`。
- CRLF 文件由 `printf 'a\r\nb\r\n'` 写出，经 `od -An -tx1 -v` 观察：`SRC=610d0a620d0a`、`CAT=610d0a620d0a`、`HEAD=610d0a620d0a`；`sed 's/a/A/'` 后为 **`SED=410a620a`**，CR 被 MSYS sed 的文本模式去掉。真实 PTY 工具下同样复现直接回归记录的差异，不能宣称 Git Bash 全部字节透明。
- 二进制文件由 `printf '\x00\x01\xFF\xFE\r\n'` 写出：`BIN_SRC=0001fffe0d0a`、`BIN_CAT=0001fffe0d0a`、`BIN_CP_HEAD=0001fffe0d0a`（`cp` 后用 `head -c 6` 读回）。字节保真是在 shell 内用 `od` 验证并以十六进制文本报告；没有把原始 NUL/非 UTF-8 直接作为模型工具文本返回。
- `printf 'OUT_OK\n'; printf 'ERR_OK\n' >&2; (exit 7); printf 'SUBSHELL_RC=%s pid=%s\n' "$?" "$$"` 返回 `OUT_OK`、`ERR_OK`、`SUBSHELL_RC=7 pid=1597`，最终工具退出码 0。stderr 可见，子 shell 非零退出不杀持久 shell。

### 6.5 退出重建、取消与超时

- **显式退出**：调用 `exit 3`，工具结果包含 `EXIT_TRAP_RAN pid=1597`、`[shell exited: code 3]` 和官方提示 `The persistent bash shell was reset; the next bash call starts from the workspace with a fresh current directory and environment.`。下一次独立调用 550 ms 成功：`RESET cwd=/c/Users/admin/Documents/WORKSPACES/Test pid=834 env=unset`，`fn=absent`、`exitTrap=absent`。Windows 进程变为新的包装/子进程 PID 36932/3476；EXIT trap 确实运行，新 shell 没有旧状态。
- **用户取消**：运行 `export GB_CANCEL_KEEP=stale; printf 'CANCEL_START...'; sleep 20; printf 'CANCEL_AFTER_SLEEP'`。06:19:54.008 工具调用开始；06:20:10.866 在测试会话点击界面 Stop；06:20:11.244 结果为 `Error: tool call aborted`（`isError=true`、`AbortError` / `ABORTED`），随后 `turn/end` 原因 `aborted/user`。检查时 `sleep.exe`、Bash 包装/子进程及其 `OpenConsole.exe` 已消失；既有 `pwsh` PID 6904 仍存活。下一次调用 580 ms 新建 shell：`AFTER_ABORT cwd=/c/Users/admin/Documents/WORKSPACES/Test pid=615 env=unset`、`fn=absent`、`exitTrap=absent`，新 Windows 子进程 PID 19360。取消路径会清掉整个 Bash 会话而不是只中断前台子进程。
- **真实 300 秒超时**：运行 `export GB_TIMEOUT_KEEP=stale; printf 'TIMEOUT_START pid=%s\n' "$$"; sleep 310; printf 'TIMEOUT_AFTER_SLEEP\n'`。`tool/call` 在 06:25:05.700，`tool/result` 在 06:30:05.910，实际 **300210 ms** 后返回，`isError=false`（是工具输出里的超时状态，不是协议异常）。结果包含 `TIMEOUT_START pid=615`、`[Command timed out or OOM]` 与官方重置提示；`sleep 310` 未跑完，没有 `TIMEOUT_AFTER_SLEEP`。检查时 `sleep.exe`、Bash 包装/子进程及其 `OpenConsole.exe` 已全部回收，pwsh PID 6904 仍存活。下一次调用 600 ms 成功重建：`AFTER_TIMEOUT cwd=/c/Users/admin/Documents/WORKSPACES/Test pid=338 env=unset`、`fn=absent`、`exitTrap=absent`，新 Windows 子进程 PID 19252。超时与取消的提示不同：取消是 `ABORTED` 且不返回普通工具输出，超时是带部分输出与 `[Command timed out or OOM]` 的正常结果字符串；两者都重置会话并清空状态。

### 6.6 内存与进程

`Get-Process` 采样的 WorkingSet64 / PrivateMemorySize64（MB，包含各自的 `OpenConsole.exe`；工作集求和会重复计算共享页，只是近似占用）：

| 时点 | Bash 进程树 | pwsh 进程树 |
|---|---:|---:|
| 首次成功 Bash 后、尚未用 pwsh | 23.20 / 11.25 | 未启动 |
| 状态与隔离测试后，两者空闲 | 23.27 / 11.08 | 102.78 / 35.41 |
| Stop 取消恢复后，新 Bash 空闲 | 23.29 / 11.07 | 108.38 / 35.21 |
| 300 秒超时恢复后，新 Bash 空闲 | 23.39 / 11.25 | 107.92 / 35.14 |

Bash 约 23 MB 工作集 / 11 MB 私有内存；pwsh 约 103–108 MB 工作集 / 35 MB 私有内存。首次 Bash 的 Windows 进程为包装 28648 → 子进程 29700，MSYS PID 1597；重建三次后分别为 36932 → 3476（MSYS 834）、25964 → 19360（MSYS 615）、25176 → 19252（MSYS 338）。会话退出、取消或超时只回收该 Bash 树，未影响 pwsh PID 6904 或 DSH 宿主。

### 6.7 请求 schema 与 token

对真实 `request/header.tools` 与 `system/message` 使用与 1.1 报告相同的 `gpt-tokenizer` 4.1.2 `o200k_base` 近似计数（不是 DeepSeek 真实计费 tokenizer）：

| 项 | v1.0.2 | v1.1 ps-bash | v1.2 PortableGit |
|---|---:|---:|---:|
| system persona | 116 字符 / 54 | 160 字符 / 68 | 171 字符 / 77 |
| `pwsh` schema | 220 字符 / 48 | 220 / 48 | 220 / 48 |
| `tools` schema | 285 字符 / 68 | 285 / 68 | 285 / 68 |
| `bash` schema | — | 130 / 29 | 214 / **46** |
| **固定可见部分** | **170** | **213** | **239** |

1.2 的 `bash` schema 比 ps-bash 多 17 tokens，主要是官方英文参数描述。固定可见前缀比 1.1 多 26 tokens，比 1.0.2 多 69 tokens。真实会话日志另记首条成功请求 `inputTokens=638, outputTokens=259, totalTokens=897`；它包含用户消息与协议包装，不能拿 638 与上表的 239 直接混为一谈。所有 usage 原始记录保存在 `live-verification.json` 的 `tokenUsage`。

## 7. 已知边界与未测项

- **权限/沙箱**：本次真实会话证明默认 `workspace-write` 启动失败、完全权限成功；未发现可用的受限模式配置，也不应把它当作沙箱。Git Bash/MSYS 拥有启动它的用户权限。仅在完全权限的受信任会话中使用。
- **包体**：最终 npm 包压缩约 169 MiB（177.2 MB）、解压约 427 MiB（447.6 MB）；9579 个文件（其中运行时树 9542 个）。若发布到有体积限制的渠道需另评估。本次未发布、未提交。
- **仅 Windows x64**：ARM64 需要另一份官方构建；Linux/macOS 继续用系统 Bash，不走此运行时。
- **首次使用成本**：约 12 秒复制缓存，另加首次 Bash 启动约 0.7 秒；之后复用。缓存删除后下一次调用会重建。
- **`jq` 缺失**：随包工具中没有 jq；真实会话的 PATH 检查也是 `JQ=absent`。可另装原生 jq 或完整 MSYS2，本次未安装。
- **MSYS 文本模式**：实测 `sed` 与 `sed -i` 会把 CRLF 改为 LF；`cat`/`cp`/`head` 与二进制文件读写通过。若需要逐字节文本处理，使用能保留字节的工具或显式转换。
- **工具结果是文本**：DSH 官方持久工具经 PTY、控制序列清理、字符截断与退出码包装；不要把任意二进制 stdout 直接作为工具结果。本次二进制验证在 shell 内用 `od` 查看十六进制。
- **交互式前台程序**：官方持久工具面向有界命令；Windows 上精确 stdin-wait 探测不可用。完整交互使用终端工具。`select` 用 here-string、coproc 用有界读取验证；没有把全屏 TUI/REPL 作为支持范围。
- **超时/取消语义**：取消返回 `ABORTED` 且重置；真实 300 秒命令截止返回部分输出、`[Command timed out or OOM]` 与重置提示；显式退出返回 shell exit code 与 reset 提示。三种情况下一次调用都会重建全新 shell，不保留旧状态，这是设计行为。只有工具自身的有界截止被验证；前台交互式程序、全屏 TUI/REPL 不在支持范围。
- **许可**：随包 GPL/LGPL 等组件的分发义务由分发者承担；`PROVENANCE.md` 提供来源、通知位置和源码提供承诺文本。正式发布前应复核该承诺与渠道。
