# Zen mode（禅模式）

A DSH agent preset that starts every turn with almost nothing. It appears in the
mode picker as **禅模式**; the shipped `minimal` preset already uses 极简模式.

## What it actually does

`dsh-agent-loop` derives every model request from the session's **message surface** — an ordered list of the events currently visible to the model. Zen mode collapses that surface on the first step of every turn, so each request carries:

- one short system prompt,
- this turn's user message,
- this turn's tool calls and results.

Nothing from earlier turns. Not a summary, not a compressed digest — an empty span.

The session log is untouched. It is append-only and still holds every message, so the transcript you read, `fork`, resume, and replay all keep the full conversation. Only the model's view is narrowed.

## The two tools

`tools` is the only way to widen that view:

| `mode` | What it does |
|---|---|
| `search` | Matches a case-insensitive keyword against tool names and descriptions. Omit the query to list the whole pool. Every line marks the tool `[loaded]` or `[not loaded]`. |
| `load` | Makes the named tools callable, from the next step onward. |
| `unload` | Hides them again. |

Search covers **every tool this session can offer**, not just the ones already loaded — that is what makes it a way to discover what you can ask for.

Alongside it the preset mounts one persistent shell (`pwsh` on Windows, `bash` elsewhere). That shell is how the model touches the world between tool loads, and how it reads its memory.

## Session history tools

The preset also mounts `@deepseek-ai/dsh-tool-session-query`, which registers five model-facing tools over the append-only session log:

| Tool | What it does |
|---|---|
| `session_search` | Full-text search across prior sessions in the caller's workspace. |
| `session_event_search` | Search one session's events (the step making the call is excluded). |
| `session_trace` | Session lineage: ancestors and descendants. |
| `session_event_trace` | Replacement and source relationships of one event. |
| `session_event_read` | One complete raw event, with optional summaries of neighbouring events. |

They start masked like every other optional tool here — `tools` with `query: "session"` lists them, then `load` makes them callable. They read the **raw log**, not the message surface, so turns that zen has collapsed remain searchable (`surfaces: ["shadowed"]` selects them explicitly). Authorization is workspace-scoped: only sessions whose `cwd` equals the caller's are readable, and search queries must be non-empty literal text. Reading is per event; there is no whole-transcript dump tool.

## Memory

The persona names a file:

```
.zen/memory.md
```

It is **not** read into the prompt. The model reads it with the shell when it needs to, and appends to it when it decides something is worth keeping. That keeps the cost at zero on turns where memory is irrelevant, which is most turns.

The plugin itself creates that file, containing `暂无记忆` when freshly made, together with its `.zen` directory. It tries on `agent/created` and again on the first `agent/pre-step` of each turn (the working directory may only be known by then, and a resumed session gets the same treatment). Creation is exclusive: an existing file — empty or not — is never truncated or rewritten, and a failure is only logged. The file is created for every session of this preset, even when `truncate` is off.

Because the persona runs with `complete: true`, it is the only system section the model ever receives — no identity opener, no tool guidance, no runtime context. If you need something in the system prompt permanently, it has to go in the persona prefix.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `memoryPath` | `.zen/memory.md` | Memory file, relative to the session working directory. |
| `truncate` | `true` | Collapse the surface each turn. `false` keeps ordinary history while leaving the `tools` tool and memory pointer in place. |
| `pinned` | `[]` | Tool names the model may never unload and `search` never lists. |

## Windows pwsh first-character shield

On Windows, ConPTY can drop the first character written into a freshly started pwsh session. The persistent `pwsh` tool (`@deepseek-ai/dsh-tool-pwsh-persistent`) wraps every command in one line that begins with `Write-Output '<start marker>'`; when the leading `W` is lost, PowerShell reports `rite-Output` as an unknown command. The rest of the wrapper still runs — `Invoke-Expression` executes the model's command and the end marker is printed — so the tool returns normally and the error text is delivered to the model as part of the command output. That pollutes the turn's context on every following request and invites pointless retries.

Since 1.0.1 the preset mounts a companion row, `shell-shield`, inside its `persistent-shell` group. That group isolates `terminals`, so a row anywhere else would see a different service instance; the shield row calls `installTerminalShield()` and returns. The shield:

- prepends exactly one space to sends whose text starts with `Write-Output '__DSH_PERSISTENT_PWSH_START_` (the per-command wrapper) or `[Console]::OutputEncoding = [System.Text.UTF8Encoding]` (the pwsh startup preamble, written by the backend's own session object — the shield also wraps the backend's session factory for that one);
- leaves every other send untouched;
- is idempotent and removes its own wrapper when the scope disposes.

PowerShell ignores leading whitespace, so an intact send behaves exactly as before; when the first character would be dropped, the space is lost instead. This is a plugin-side workaround for a DSH terminal-layer race; it does not modify the installation and can be removed by deleting the `shell-shield` row once DSH handles the race itself.

## Known limits

- **No cross-turn KV cache reuse.** Every turn rewrites the request prefix, so the provider re-reads what it already had. Zen mode trades cache for a small context; it will not be cheaper per token on a long conversation with a lot of shared prefix.
- **A turn only sees itself.** A tool result the model wants in a later turn has to be written to the memory file. That is the whole design, not a bug to work around.
- **The collapse needs a clean cut.** It walks the range backwards until every tool-call/result pair falls entirely inside it, so a turn that ends mid-call keeps a little more history than usual.
