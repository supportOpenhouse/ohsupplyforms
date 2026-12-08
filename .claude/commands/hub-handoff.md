---
description: Hand off a request, bug, question or context to another repo via the coordination hub
---

Create a handoff via the coordination hub for: $ARGUMENTS

1. Work out this repo's registry name and pull the hub: `git -C .hub pull --rebase --quiet`.
2. Work out the receiving repo (check `registry/repos.yaml` and `hub.py deps`) and the kind: `request`, `bug`, `info` or `question`. If the receiver is unclear, ask the developer.
3. Check for an existing open handoff on the same topic (`python3 .hub/scripts/hub.py inbox <receiver>`). If there is one, update it instead of creating a duplicate.
4. Create it: `python3 .hub/scripts/hub.py new handoff --repo <repo> --to <receiver> --kind <kind> --title "<title>"`.
5. Fill in Context, Ask and Done-when so an agent with **zero context** can act on it. Include exact field/endpoint shapes, contract paths, related CHG/SPEC IDs, and links to our branch or PR.
6. If this blocks us, add it under "Blocked on" in `.hub/state/<repo>.md`.
7. Run `python3 .hub/scripts/hub.py validate`, show the developer the file, then commit with `[<repo>] handoff: <title>` and `git pull --rebase && git push`.
