# agent-plugins

Plugins for coding agents. Each folder under `plugins/` holds one plugin: its skills (the open Agent Skills
format, readable by most agent harnesses), scripts and guards. The manifests that package them for a harness
sit beside them; Claude Code's is `.claude-plugin/marketplace.json`.

## Install in Claude Code

```
/plugin marketplace add iDVB/agent-plugins
/plugin install fleet@idvb
/plugin install guard@idvb
/plugin install extras@idvb     # optional
```

## Plugins

| Plugin | What |
| --- | --- |
| [`fleet`](plugins/fleet/README.md) | Run several coding agents at once in Herdr tabs |
| [`guard`](plugins/guard/README.md) | Asks before a merge into main and a repo delete or visibility change; redacts secret values in tool output; a Doppler skill; `secret`, `agent-gh`, `cred-audit` |
| [`extras`](plugins/extras/README.md) | Optional skills: `talk` (spoken replies) and `idea` |

This repo is published from a private monorepo; changes made here directly are overwritten.
