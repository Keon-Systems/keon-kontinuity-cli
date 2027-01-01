# Changelog

## 0.4.2

- Scope ordinary pending and review output, MCP pending results and pending counts to the calling role. Owners can explicitly request a combined local review with `review --user-confirmed`. Existing records stay in place.
- Include the CLI update notice and GPU compatibility changes from main. Set `CONTINUITY_NO_UPDATE_CHECK=1` to disable update checks.

## 0.4.1

- Adds `kontinuity gpu`, which lists this computer's GPUs and saves whether the Kontinuity Deck on the same computer may use them, in `~/.config/continuity/gpu.json`. This CLI runs no models, so nothing in it gets faster.
- `gpu on` turns the choice on and keeps the GPUs selected before, or uses every supported GPU when none were selected. `gpu on --device` selects exactly the GPUs named, and `gpu on --all` clears a selection. `gpu off` turns the choice off and keeps the selection for next time.
- `gpu on` and `gpu off` refuse bad requests. A repeated, unknown, malformed or unsupported GPU never widens a choice. A refused command changes nothing and exits 2.
- GPU requests are ordered by when they were made, across every process on the computer. A request that finishes after a newer choice was saved keeps the newer choice and exits 1.
- `gpu off` skips hardware detection and runs no hardware tool.
- A lost or damaged request counter (`gpu.json.requests`) starts a new series of request numbers. Requests made before the counter was lost are refused and save nothing, so an older `gpu on` can no longer undo a later `gpu off`.
