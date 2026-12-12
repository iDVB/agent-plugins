---
name: idea
description: Record a product or feature idea in the project's plan doc (a short section plus a line in the Later row), reply in one line ending "Agent on it? y/n" — on y, open a new Herdr tab named after the idea with a fresh agent whose only first output is its opinion (feasibility, complexity, worth it, recommendation), then it waits. Use when the user invokes /idea, or says "add this idea to the plan", "put that in the plan as an idea", "note this idea".
argument-hint: "<the idea, in the user's words>"
---

> **Paths:** `${CLAUDE_PLUGIN_ROOT}` is the **extras** plugin root. Claude Code expands it. If you see it unexpanded (Codex or another agent reading this through `.agents/skills/`), it is the folder two levels above this `SKILL.md`.

# Idea → plan → (maybe) an agent's opinion

The user is mid-session and doesn't want a detour. Record the idea, ask one question, get out of the way.

## 1. Find the plan doc

The project the idea is about (usually the one this session is working on). Its plan doc is the
one with the phased scope table and a **Later** row:

- `fleet.config.json` → `planDocs`: a map of project name → plan doc path. Use the entry for the project.
- Otherwise the doc that project's `AGENTS.md` / `docs/README.md` names as its plan; else ask which file, once.

If the idea is already there (same idea, any wording), don't add a second copy: point at the
existing section and go to step 3.

## 2. Record it

Model it on the plan doc's existing idea sections, if any: short, in the user's words, no verdict.

- **Section:** after the last section of the same series (e.g. after the last `## 2x.`, so the next letter), headed `## <n>. <Title> (idea, <YYYY-MM-DD> — not scheduled)`. Body, ≤ 25 lines:
  **Your idea:** two or three lines restating it; then bullets for **What it is**, **Unknowns to
  settle first**, **Where it fits**. Only what the user said or what is plain from the plan; the
  judgement is the evaluator's job.
- **Later row:** add `<Title> (§<n>)` at the front of the Later row's list in the phase table.
- **Commit** that file alone, on the current branch, if the repo's rules let you commit there:
  `git commit -m "docs(<project>): plan idea §<n> <title>" -- <plan doc>`. Don't push or deploy.

## 3. Reply — terse

The whole reply is this one line, nothing before or after it (no status block, and no
"already there" preamble; use `Already in the plan` instead of `In the plan` when step 1 found it):

```
In the plan: <plan doc> §<n> (+ Later). Agent on it? y/n
```

Then stop. Plain text, not a question dialog: a dialog blocks the session, and the user should be
able to just keep talking.

**On the user's next message:** read it for intent, not the letter. Any yes ("y", "yes", "sure",
"go for it", "do it") → step 4. Any no ("n", "nah", "god no", "not now"), a different topic, or
nothing: handle it as a normal message, nothing more about the idea. A yes with extra ("yes, and
look at cost") goes to step 4 with the extra added to the brief. It stays in the plan. A later "get an agent on the
<x> idea" runs step 4 for that section.

## 4. On yes: spawn the evaluator

**Name:** the idea's title in kebab-case, 2–3 words (`remote-sessions`). Must not clash with a live
agent (`herdr agent list`); add `-idea` if it does.

**Brief** at `.fleet/briefs/<name>.md` (gitignored), filled in:

```markdown
# Idea: <Title>

You are `<name>`, in `<absolute worktree path>` on branch `<branch>`.

The idea, in the user's words:
> <idea text verbatim>

Recorded in `<plan doc>` §<n> (and its Later row). Context: `AGENTS.md`, <project AGENTS.md if any>,
<plan doc> (whole), <2–4 docs or code paths the idea touches>.

Your FIRST and ONLY output is your opinion, under 300 words:
- **Feasibility:** can it be built here, and what's the hard part
- **Complexity:** S / M / L / XL, with what drives it
- **Worth it?** for this project now, against its stated priorities
- **Recommendation:** do it / spike first (what to spike) / park / drop, and why

Read and research as much as you need first; change nothing. Then wait for the user. Build, edit,
commit nothing until they tell you to.
```

**Herdr** (`test "${HERDR_ENV:-}" = 1`):

```bash
p=$(herdr tab create --workspace "$HERDR_WORKSPACE_ID" --cwd "$PWD" --label <name> --no-focus | jq -r '.result.root_pane.pane_id')
herdr pane run "$p" "claude --name <name> --model claude-opus-5-5 [--remote-control <name>] 'Read .fleet/briefs/<name>.md and do exactly what it says.'"
herdr agent rename "$p" <name>
herdr agent get <name> | jq -r '.result.agent.agent_status'   # working within ~10 s
```

- If `tab create` fails, split a sibling pane instead: `herdr pane split --current --direction right --cwd "$PWD" --no-focus | jq -r '.result.pane.pane_id'`.
- **Remote Control:** if this session has it on (the user may be on their phone), add
  `--remote-control <name>` and include the new session's link in the reply (`herdr pane read "$p"
  --source recent-unwrapped --lines 80 | grep -o 'https://claude.ai/code/session_[A-Za-z0-9]*' | tail -1`).

Reply in one line: `<name> is evaluating it in tab <name>.` (plus the link if any). Then carry on with what you were doing.

**Outside Herdr:** the `Agent` tool, `name: <name>`, `description: "Opinion on the <Title> idea"`,
prompt = the brief's text. When it returns, relay its opinion verbatim; when the user answers,
pass it on with `SendMessage` to `<name>`. No subagent tool at all: give the opinion yourself, by the brief's rules.
