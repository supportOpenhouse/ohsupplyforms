---
description: Sync with the coordination hub and report anything that affects this repo
---

Sync this repo with the cross-repo coordination hub at `.hub/`. Follow `.hub/PROTOCOL.md` §4.

1. Find this repo's registry name from the hub block in CLAUDE.md or `.cursor/rules/hub.mdc`, or by running `python3 .hub/scripts/hub.py whoami`.
2. Run `git -C .hub pull --rebase --quiet`.
3. Run `python3 .hub/scripts/hub.py inbox <repo>` and `python3 .hub/scripts/hub.py deps <repo>`.
4. Read `.hub/state/<repo>.md` and each open item the inbox lists.
5. Report back briefly:
   - **Action needed by this repo**: CHGs where our box is unticked, and handoffs to us. Note anything breaking or high priority.
   - **Waiting on others**: our CHGs and handoffs still pending.
   - **Relevant to the current task**: $ARGUMENTS (if given).
   - **State file**: is it stale or wrong? Suggest edits, but don't write them yet.

Don't change any files in this step.
