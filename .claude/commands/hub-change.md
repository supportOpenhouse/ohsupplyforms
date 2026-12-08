---
description: Draft a cross-repo change notice (CHG) and contract update for a change in this repo
---

Draft a cross-repo change notice for: $ARGUMENTS

Read `.hub/PROTOCOL.md` §5, §8 and §9 first.

1. Work out this repo's registry name (CLAUDE.md hub block or `python3 .hub/scripts/hub.py whoami`) and pull the hub: `git -C .hub pull --rebase --quiet`.
2. Work out the interface impact from the code and diff in this repo: endpoints, fields, status codes, events, schemas, env/config, auth, defaults and behaviour.
3. Work out which repos are affected using `python3 .hub/scripts/hub.py deps <repo>` and `registry/repos.yaml` (consumers of the contracts we own). Decide whether it's **breaking**. If it can be made additive, propose that.
4. Create the CHG: `python3 .hub/scripts/hub.py new change --repo <repo> --title "<title>" --affects <a,b>`. Fill in every section: before → after with example payloads, the rollout/deprecation plan, and one concrete Impact line per affected repo. Set `contracts:` and `breaking:`.
5. If a contract changes, update `.hub/contracts/<id>/` (spec, CHANGELOG, version bump) **on a branch** `<repo>/<slug>` in `.hub`, and include the CHG file in that branch.
6. Run `python3 .hub/scripts/hub.py validate`.
7. Show the developer the CHG and the contract diff, and ask before committing or pushing. If you push, open a PR (`gh pr create` if available) titled `[<repo>] change: <title>`.

Remind the developer: a breaking change must not merge to this repo's main branch until the CHG is `accepted`.
