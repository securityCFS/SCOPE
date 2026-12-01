---
name: scope-session-handoff
description: Transfer task context seamlessly when switching sessions, changing model providers (Codex / Claude Code / Antigravity), or coordinating sibling agents attached to the same SCOPE task.
---

# SCOPE Session Handoff & Multi-Agent Task Coordination

Use this skill whenever you resume work from a **SCOPE Handoff Capsule** (`~/.local/state/scope/handoffs/<taskId>/latest.md`) or prepare context before handing off to another session or sibling agent.

## 1. Receiving a Handoff (Mandatory First Steps)
1. **Read the Handoff Capsule**: Inspect the full handoff file referenced in your opening prompt (`~/.local/state/scope/handoffs/<taskId>/...md`).
2. **Verify Workspace Ground Truth**: Never assume conversational memory alone matches disk. Before editing code or making claims, verify actual workspace state:
   - Run `git status -sb` and `git log -n 5 --oneline` (if in a Git repository).
   - Read the exact files listed in the handoff before modifying them.
3. **Respect Linked Sibling Agents**: Check the `Linked Task Agents` section of the handoff capsule.
   - If you were dispatched in **Delegate / Sibling mode** (e.g., Code Review, Bug Investigation, Research), focus strictly on your assigned scope and avoid overlapping edits on files another active agent owns unless explicitly asked.
   - If you were dispatched in **Handoff / Continue mode**, take ownership of the remaining objective from the verified workspace state.

## 2. Producing / Updating a Handoff Capsule
When asked to prepare a handoff for another session or provider:
1. Summarize concrete facts only:
   - **Goal & Current Status**: What is completed vs. remaining.
   - **Verified File & Symbol Changes**: Exact file paths, functions, and commands already run (with exact pass/fail outcomes).
   - **Open Decisions / Blockers**: Any unresolved edge cases or user constraints.
   - **Next Concrete Steps**: Ordered actionable checklist for the incoming agent.
2. Save or update `~/.local/state/scope/handoffs/<taskId>/latest.md` (keeping the git working tree clean unless the user explicitly asks to commit a doc inside the repo).
