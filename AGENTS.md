# Metis development workflow

Use the local Graphify AST indexes to find definitions, callers, affected code and nearby tests before large changes. Query the relevant graph first, then verify the returned locations with `rg` and source reads. Build or refresh the relevant index with:

- `rtk proxy graphify update app/electron --no-cluster`
- `rtk proxy graphify update app/src/app --no-cluster`
- `rtk proxy graphify update lan-sync --no-cluster`

For example, `rtk proxy graphify query "startHost spawnHost" --graph app/electron/graphify-out/graph.json --budget 700`. Use `def`, `callers`, `affected`, and `tests` for narrower lookups. Generated graph directories are local and ignored by Git. Refresh only the relevant graph when it is missing or stale. Follow `app/AGENTS.md` for application validation.
