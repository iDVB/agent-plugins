---
name: usage
description: The usage footer in Herdr's tab bar (each Claude account's 5-hour and weekly limit used): set up, status, doctor, remove. Use for /usage, /fleet:usage, "set up the usage footer", "show my usage", "which account is this pane on", "why does the footer show --", "the footer is wrong / stale / missing", "remove the usage footer".
disable-model-invocation: true
argument-hint: "setup | status | doctor | remove"
---

# usage

Run `node ${CLAUDE_PLUGIN_ROOT}/usage/setup.mjs <status|doctor|detect>` (plugin root = two folders above this file).
For `setup`, `doctor` output or footer questions read [`references/guide.md`](references/guide.md).

- **You never run `apply` or `remove`.** Give the person the one command with its absolute path
  (`… setup.mjs apply --yes` / `remove --yes`). If a guard refuses something, don't try another spelling.
- **Never read** login tokens, `.credentials.json`, the keychain or `.claude.json`; show only what the script prints.
