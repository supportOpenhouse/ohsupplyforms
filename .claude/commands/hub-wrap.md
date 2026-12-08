---
description: End-of-session write-back to the coordination hub (state, handoffs, checkboxes)
---

Wrap up this session into the coordination hub. Follow `.hub/PROTOCOL.md` §6 and §7. Extra context from the developer: $ARGUMENTS

1. Work out this repo's registry name and pull the hub: `git -C .hub pull --rebase --quiet`.
2. Review what happened this session: the code changes, git log/diff, and decisions made in the conversation.
3. Update `.hub/state/<repo>.md`. Set `updated:` to today, and fix the focus, in-progress items (with PR links), recently shipped items (with contract versions), blockers (with IDs) and heads-ups for other repos. Prune stale lines. Create the file with `hub.py new state --repo <repo>` if it's missing.
4. For each CHG where we're affected and our work merged, tick our `- [ ] <repo>:` line and add the PR link.
5. Update the status of handoffs **to** us that we acted on, with a note. Create new handoffs for anything we need from others.
6. If this session changed an interface other repos rely on and there's no CHG yet, **stop and tell the developer**. Offer to run `/hub-change`.
7. Run `python3 .hub/scripts/hub.py validate` and fix any errors.
8. Show the developer `git -C .hub status` and a short diff summary. On their go-ahead, commit with `[<repo>] state: <summary>` (or the right type) and `git -C .hub pull --rebase && git -C .hub push`.
   Only direct-to-main paths go straight to main (see §7). Anything under contracts/, specs/, decisions/ or registry/ goes on a branch plus PR.
