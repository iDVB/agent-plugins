---
name: doppler
description: Secrets in a repo with a doppler.yaml: never seeing a value, doppler run, dev vs prod configs, service tokens, saving a dashboard token. Load before any secret, token or deploy work, or on a Doppler auth error.
---

# Doppler secrets

Only when the repo has a `doppler.yaml`; otherwise say so and stop. **Read
[`references/guide.md`](references/guide.md) before changing a secret, logging in, or on an auth error.**

- Setup: `doppler.yaml` (default project/config), then `fleet.config.json` → `doppler` (`helper`, `devConfigs`,
  `prodConfigs`, `loginCommand`, `docs`); the repo's `docs` file wins over defaults.
- Never read, print or paste a value: run under `secret run --` (or the repo's helper) / `doppler run --`.
- Dev configs only (`devConfigs`); never name a prod config, set `DOPPLER_CONFIG` to one, or `STAGE=prod`.
- Never `doppler login` / `setup`; the person runs `loginCommand` once per checkout. `doppler me` shows which
  workplace this folder uses; wrong one or `Unauthorized`: stop and tell the person.
- New secrets: the person creates and copies the value; you save it with the helper's `set NAME --from-clipboard`.
  Never `pbpaste`.
