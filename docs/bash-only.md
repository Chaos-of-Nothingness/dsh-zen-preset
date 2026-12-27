# Zen模式 1.3.0：仅保留 Bash 与精简 schema 实测

> **1.4.0 更名**：包名/插件标识改为 `dsh-zenith-mode`，模式选择器显示 `Zen模式`；本报告中的 `dsh-zen-preset` 与 `禅模式`/旧 persona 是历史名称。缓存目录仍保留旧路径。

> **1.3.3 措辞更新**：当前 persona 第三行是 `bash持久终端；tools查找工具。`。本报告与日志中的 `bash执行命令；tools查找工具。` 是 1.3.0–1.3.2 的历史文本，保留用于还原实测。

> **1.3.2 更正（2026-12-27）**：本报告当时只检查了 `request/header` 和新增的 `system/message`，错误地断定旧会话只收到新 persona。后续核对 surface 与适配器源码发现旧 system head 仍在，OpenAI 兼容适配器把旧 `pwsh` persona、替换通知、新 `bash` persona **一起**发送。因此第 3.1 节“只收到更新后的 persona”和第 4 节由此推导的 provider 固定开销 **不再成立**；工具 schema 确实已只剩 `bash, tools`，真实 Bash 调用与持久状态测量仍有效。修复与证据见 [stale-system-prompt.md](stale-system-prompt.md)。

状态：1.3.0 的工具与持久 Bash 实测完成于 2026-12-27 14:23:18（Asia/Shanghai）重启后；prompt 部分已被 1.3.2 更正。测试会话 `session-5fc680bf-319e-4c6d-8e82-a3e1c2234b62` 验证了真实请求头、工具调用、持久状态和 Windows PowerShell 一次性子进程。1.2 的双 shell 实测保留在 [git-bash.md](git-bash.md)。

## 1. 变更结论

- Windows 默认工具从 `bash`、`pwsh`、`tools` 减为 **`bash`、`tools`**。
- 预设移除 `shell-pwsh`、`terminal-pwsh`、`shell-shield` 三行；不注册 `pwsh` 工具，不启动常驻 pwsh 后端。休眠的历史 shield 函数与单元测试保留，但没有挂载。
- persona 第三行从两条 shell 的分工说明改为：

  ```text
  bash执行命令；tools查找工具。
  ```

- `bash` 参数 `command` 的英文描述 **已从实际请求中消失**。最终 schema 只有：

  ```json
  {"type":"object","properties":{"command":{"type":"string"}},"required":["command"]}
  ```

- 工具级描述仍是 `.`。结构 schema 不能安全省略：DSH `projectToolSchema()` 对 `parameters === undefined` 直接抛错，DeepSeek 适配器的 wire type 要求 `input_schema` 为对象，而且模型仍需要参数名 `command`。因此交付的是“无任何自然语言说明的最小结构 schema”，不是零 schema。

## 2. 实现方式

`cordis.patch.yml` 中 Windows 的 `shell-gitbash` 与其它平台的 `shell-bash` 都改为 `dsh-zen-preset` 的 `leanBashTool: true` 伴生模式。`installLeanBashTool()`：

1. 导入已安装的 `@deepseek-ai/dsh-tool-bash-persistent`，显式传入 resolved config 调用其真实 `apply()`；
2. 仅在该同步注册调用期间包装 raw `tools.register()`；
3. 在 `minimizeBashToolSchema()` 中只删除 `parameters.properties.command.description`，保留其余结构；
4. 在 `finally` 立即恢复原来的 `register` 方法；只处理 `name === 'bash'` 的定义。

因此 owner 队列、持久终端、300 秒截止、超时/取消/退出重置、16000 字符输出投影全部仍由官方包实现。1.3 没有重新实现或 fork Bash 工具执行逻辑。

## 3. 重启后的真实请求

客户端重启后的会话日志证据：`_pwsh-alternatives/portablegit/live-13-verification.json` 与 `live-13-session.jsonl`（开发工作区证据，不随包分发）。

### 3.1 System 与新 persona

本次为沿用 1.2 的完全权限测试会话，DSH 在重启后的首次请求加入一条 105 字符的 `From this point onward…` system 替换通知，随后是新 persona。**当时遗漏的是：旧 system head 仍在 surface，适配器会把旧 persona 与新 system 消息一起发送；后续折叠也没有删掉受保护的旧 head。** 下面只列新 persona 的文本，不能据此认为模型只收到它；真实输入包含冲突的旧、新两份。1.3.2 的修复见 [stale-system-prompt.md](stale-system-prompt.md)。新 persona 全文：

```text
我处于极简模式，需要尽可能高效的利用token。
我没有上下文，只能自维护记忆 C:\Users\admin\Documents\WORKSPACES\Test/.zen/memory.md。
bash执行命令；tools查找工具。
```

### 3.2 实际请求头

seq 260（resume）与 seq 285（下一回合 series）两次 `request/header.tools` 都恰好是：

```json
[
  {
    "name": "bash",
    "description": ".",
    "parameters": {
      "type": "object",
      "properties": { "command": { "type": "string" } },
      "required": ["command"]
    }
  },
  {
    "name": "tools",
    "description": "query is for search; names is for load and unload.",
    "parameters": {
      "type": "object",
      "properties": {
        "mode": { "type": "string", "enum": ["search", "load", "unload"] },
        "query": { "type": "string" },
        "names": { "type": "array", "items": { "type": "string" } }
      },
      "required": ["mode"]
    }
  }
]
```

没有 `pwsh`，没有 `The bash command to run…`，没有 title/default/examples。模型实际用 `{"command":"…"}` 成功调用 bash，证明最小结构 schema 被 provider 与模型正确接受。

### 3.3 真实工具结果与耗时

耗时取 `tool/call → tool/result`；DSH 0.3.0-rc.4、`deepseek-v4.1-flash-1214`、完全权限。

| 回合 / 调用 | 实测耗时 | 真实输出与结论 |
|---|---:|---|
| 12 / 重启后首次 `bash` | 1565 ms | `ZEN13_START`、`bash=5.3.20(1)-release`、`git version 2.56.1.windows.2`、`pid=1509 cwd=/c/Users/admin/Documents/WORKSPACES/Test`、`ZEN13_END`，退出码 0 |
| 13 / 设置状态 | 204 ms | `cd .../live-state/sub`、`export ZEN13_KEEP=kept13`、定义 `zen13_fn`；`SET cwd=.../live-state/sub env=kept13 pid=1509` |
| 13 / 读回状态 + PowerShell | 520 ms | `KEEP cwd=.../live-state/sub env=kept13 fn=fn:kept13:ok`、`pid=1509`；随后 `powershell.exe -NoProfile -NonInteractive` 输出 `WINPS=5 env=kept13 pid=17528`，退出码 0 |

- 两次不同 `bash` 工具调用之间，cwd、export、函数和 MSYS PID 1509 保留；1.3 的 lean 注册没有破坏持久状态。
- 从 Bash 调用 Windows PowerShell 5.1 成功；它是每次 spawn 的子进程，PID 17528 与持久 Bash 不同，调用结束即退出。它不是模型可见工具，也没有常驻 pwsh 状态。
- 首次调用 1565 ms 比 1.2 实测的 730 ms 慢；暖调 204 ms 与 1.2 范围一致。本次只测了一个首次启动样本，不据此推断长期分布。
- 运行期间进程表只有：`OpenConsole.exe` 3264、`bash.exe` 包装 14508、子 `bash.exe` 1588；**常驻 pwsh 进程数为 0**。内存采样合计约 **23.68 MB 工作集 / 11.16 MB 私有**（包含控制台）。1.2 双 shell 时 pwsh 树另占约 103–108 MB 工作集 / 35 MB 私有。

## 4. Token 与固定可见前缀

| 口径 | 1.2 双 shell | 1.3 Bash-only | 变化 |
|---|---:|---:|---:|
| 预览脚本 chars/4 固定底座（假定仅新 system + 两个 schema） | 228 | **160** | −68（约 −30%）；仅代表干净的新 prompt |
| `gpt-tokenizer` o200k 新 persona + 两个 schema | 239 | **约 157–159** | −80 至 −82（约 −34%）；仅代表目标文本 |
| 旧会话真实 provider 短回合固定开销 | 约 518–544，典型约 525 | **不成立** | 旧 `pwsh` persona 仍在请求中，实测用量包含旧、新冲突文本，不能当作纯新 persona 的开销 |

1.3 目标文本的 o200k 明细：新 persona 约 60 tokens；bash schema 29；tools schema 68；合计约 157。预览脚本以 `input_schema` 包装得到 159；真实请求头用 `parameters`，按实际 JSON 为约 157。**这些只是干净新 prompt 的计算；1.3.0 的旧会话请求实际还含旧 persona 与替换通知，provider usage 不能反推出“只发新 persona 的固定开销”。** o200k 也不是 DeepSeek 计费 tokenizer，不能把该估算当作真实用量。需在 1.3.2 修复后重新采样真实旧会话请求，再谈节省幅度。

## 5. 回归与边界

- `node scripts/portablegit-test.mjs`：随包 Bash 直接语义回归保持 27/27。
- `scripts/smoke.cjs`：退出码 0、`SMOKE OK`；确认真实官方工具注册后的 schema 恰为最小结构、工具级描述 `.`、`tools.register` 已恢复；预设不再含 pwsh 行或旧 persona。
- `scripts/preview-request.cjs`：退出码 0，渲染新 persona 和两个工具；固定 chars/4 估算 160。
- `scripts/shield-smoke.mjs`、`scripts/search-test.mjs`：通过；前者只覆盖未挂载的历史导出兼容代码。
- 最终 npm `1.3.0` 清单：**9580 个文件**，约 **169.01 MiB / 426.86 MiB**（177.22 MB / 447.59 MB），运行时树仍为 9542 个文件；包含新报告 `docs/bash-only.md`。语法、JSON、`git diff --check` 通过；未 commit、push 或 publish。
- 权限边界未改变：唯一 Bash 仍走官方 ConPTY，Windows 默认 `workspace-write` 的失败证据来自 1.2 的真实会话，1.3 后端未改，继续要求完全权限的受信任会话。1.3 本次沿用并确认旧会话的完全权限；未重新测试受限模式或 300 秒超时（官方工具执行逻辑未改，1.2 已实测）。
- Bash-only 的能力边界：COM/.NET/注册表/服务/CIM 等需从 Bash 调一次性 PowerShell，变量、函数、模块和对象不跨调用保留；Windows PowerShell 是否可用取决于系统，`pwsh.exe` 取决于是否安装。MSYS 路径、`sed` 改 CRLF、无 `jq` 等 1.2 已知边界仍在。
