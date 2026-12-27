# system head 的生命周期与会话日志修复（1.6.2）

适用：DSH `0.3.0-rc.4`，`dsh-zenith-mode` 1.3.2–1.6.1 写出的受影响会话。1.6.2 起新回合不再产生这类损坏。

## 症状

打开某个使用过 Zen模式的旧会话时，历史加载失败：

```text
stored session "<id>" is corrupt:
stored log is corrupt: SessionFormatError: system/message does not match an open turn and step
(raw log: .../session.v4.jsonl.zstd)
```

日志本身没有截断，问题也不是记忆迁移造成的。错误来自规范 system head 的写入时机。

## 根因

`system/message` 是持久格式中的 **step-owned** 事件：校验器要求它带有当前已打开 turn/step 的编号。DSH `ReactLoopAgent.turn()` 的实际顺序是：

1. `turn/start` 已提交；
2. `agent/pre-step` waterfall 运行，此时 `step` 仍为 `null`；
3. pre-step 返回后，DSH 才提交 `step/start`；
4. `step()` → `prepareRequest()` → `agent/request` waterfall；
5. 循环提交自己的 `assembly.systemUpdates()`（包括合法的 `system/message`）和用户消息；
6. 构造请求。

1.3.2–1.6.1 的 `normalizeSystemHead()` 在第 2 步直接 `session.append('system/message', …)`。运行时 `Session.append` 只验证 surface 操作，能把它写入；恢复路径使用流式 V4 关系校验，在 `requireStep()` 处拒绝这条记录。所以同一个日志在运行中看似正常，重启或重新打开却失败。

这不是偶发文件损坏，也不是每次 Zen 回合都会发生：只有需要重写旧/非 canonical head 的回合（例如 persona 从 `pwsh使用命令` 更新到 `bash持久终端`，且恢复旧会话）才写入这条非法事件。日志中它表现为：

```text
seq N     system/message { turn: T, step: 1, surfaceOp: replace oldHead }
seq N+1   step/start     { turn: T, step: 1 }
```

后续 N+2 起的用户消息、请求头、数百个工具调用/结果、后续回合与 compaction 都是合法的，不能简单截断到 N。

## 1.6.2 的修复

- `agent/pre-step` 的 `step === 1` **只**做原有历史折叠（`compaction/prune` + 空 user replacement；它们不是 step-owned 事件）、记忆文件检查，并保存该 step 的 `modelSelection`。
- 新增的 `agent/request` listener 只在 `(agent, turn, step)` 与本次 pre-step 捕获值匹配时调用 `normalizeSystemHead()`。DSH 的该 hook 文档明确其运行于 step 已准入、`step/start` 之后，且早于循环提交 system prompt 和用户消息；`agent/request` 虽被标记为对新增配置 listener 弃用，但正是现有 listener 可依赖的这一顺序契约。
- 规范化仍用当前 `systemPrompt.assemble()` + `renderPrompt()` 生成唯一、干净、`reset:true, complete:true` 的 persona，以 `surfaceOp.replace` 只替换 node 0。真实 Session 的投影会同步更新 admission；随后 DSH 自己的 `systemUpdates()` 看到零差异，不会追加旧式替换通知。
- 新会话尚无 system head，Zen 不写任何事件；首个 head 继续由 DSH 自己的 `systemUpdates()` 在 step 内写入。
- 下一回合 head 已 canonical，规范化是 no-op。失败仍只记 warn，不阻断回合。

## 已损坏日志的修复方式

1.6.2 不会、也不能在加载前自动改文件；DSH 在恢复前就已拒绝日志。仓库提供受限的修复工具 `scripts/repair-system-head-log.cjs`，只处理能证明为上述相邻顺序异常的日志：

1. 用当前 DSH 的同一流式恢复器解码全部 checksummed zstd frame；当前解码器会把旧版容忍的某些行形状规范化。
2. 确认只有一个非法 step-owned 事件，且它是 `system/message`，下一条正是同 turn/step 的 `step/start`；两条记录都未被其他事件显式引用。其他损坏一律拒绝处理。
3. 保留全部事件、载荷与时间戳，把相邻两条的先后顺序改为 `step/start`、`system/message`；只更新二者的 `seq` 字段。总事件数不变，因此后续 seq 与 compaction 引用无需重编号。
4. 按原 frame 边界把全部事件重新编码为独立、带 checksum 的 zstd frame，写出同目录临时文件并 fsync。
5. 用真实 DSH 格式恢复器/关系校验器验证候选、回读验证、再原子 rename 到原路径；替换前将原件复制到备份目录、设为只读并核对 SHA-256，替换后再核对备份与候选哈希。
6. 工具的 `--apply` 需要显式 `--backup-dir`；默认 dry-run 不写任何文件。仅支持完整 frame 的 v4 `.jsonl.zstd`，不会尝试修复截断尾部或其他格式版本。

在 Windows PowerShell 中可从包目录运行（先把 DSH 可执行文件路径换成实际安装位置）：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
$dsh = '<DeepSeek 安装目录>\DeepSeek Harness.exe'
$tool = '<DSH profile 目录>\node_modules\dsh-zenith-mode\scripts\repair-system-head-log.cjs'
$log = '<DSH sessions 根>\<project>\<session>\session.v4.jsonl.zstd'
$backup = '<备份目录>'

# 先只读检查，不写文件
& $dsh $tool $log

# 备份并修复
& $dsh $tool $log --apply --backup-dir $backup
```

运行前先关闭或重启 DSH，避免旧进程仍持有该会话的写句柄。升级到 1.6.2 并重启后，新的 Zen 回合才会使用合法时机。

## 回归与本地事故验证

- `scripts/smoke.cjs` 的 fake session 回归已更新：pre-step 只折叠且不出现新的 `system/message`；匹配 turn/step 的 `agent/request` 才替换 head；错误 step 不写；下一回合不重复写；DSH 配置仍是透传。
- 新增 `scripts/system-head-lifecycle-test.cjs`，在真实安装的 Cordis 服务中启动真实 `SessionStore`/`Session`、`SystemPrompt` 投影、JSONL-zstd persistence，并用合成数据验证：
  - 旧 `pwsh` head 在 pre-step 后仍为旧值；`step/start` 后 `agent/request` 恰好写一条合法 canonical `system/message`；真实 `assembly.systemUpdates(false)` 返回 0 条；下一回合不重写；
  - 新会话的 pre-step/request 不预留 head，真实 `systemUpdates(false)` 写出一条 append head；
  - flush 后销毁服务图，用全新的真实 DSH 服务图重新打开两份 zstd 日志，全部事件数、事件顺序、head 元数据通过校验。
- 本次事故的实际扫描（修复前）：142 份本地 v4 zstd 会话日志中 138 份通过真实 DSH 恢复/关系校验，4 份报完全相同的 `system/message` 错误，均为 Zen `minimal` 会话：Work3 一份（非法事件 seq 10699，12,533 事件），另一工作区三份（seq 150、804、1013，事件数分别为 2,832、1,732、1,506）。四份均为单条非法 system/message 紧跟对应 step/start，且没有指向这两条 seq 的其他引用。
- 四份均先逐文件备份并核对 SHA-256，再应用上述相邻换位；替换后逐文件与原备份比对，真实 DSH 从实际 sessions 根重新打开四份全部成功；随后全量重扫 142 份全部通过。修复未删除任何事件：四份事件数、frame 数保持原值。原始损坏备份保留且只读。
- 额外核对：受影响的旧日志中有两份的原始行曾出现嵌套的 `sourceEventSeqs`（DSH 当前 `transformed` 解码会将其展平，真实校验不报错）；本次重编码写出的是规范化后的纯数字引用，回读语义与原恢复结果逐事件一致。
