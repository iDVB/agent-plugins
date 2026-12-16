# codex-hooks

Codex only. The Codex hooks of [fleet](../fleet/README.md), [guard](../guard/README.md) and
[extras](../extras/README.md) in one plugin (#472).

Codex trusts a plugin's hooks by the whole plugin's contents, so when the hooks lived in fleet and guard every release
needed a new "Trust all and continue", and until then Codex ran without the guard. This plugin holds only the hook list
and `run.mjs`, which don't change between releases: trust it once. Each hook runs the newest installed fleet, guard or
extras script (`run.mjs <plugin> <script>`); a plugin switched off in `config.toml` is skipped, and a hook never fails
Codex.

`fleet-update` installs it for Codex with the others and says when it changed (then trust it again). Claude Code
doesn't use it.
