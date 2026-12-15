# Legacy flow Run fixtures

Golden records of finished (and some running or abandoned) flow Runs, left on disk by the flow runtime of
memsphere 0.1.5 (commit e519edf) before it was retired. `migrate run-flow-graph` tests and the archive tests read them
through `restore` in `test/helpers/legacy-flow-runs.ts`.

- `<scenario>/manifest.json` lists the recorded Run ids (and names) and the runs folder inside `files/`.
- `<scenario>/files/` holds every file the scenario wrote under the Project root. Absolute paths are stored as
  `{{root}}`, `{{memoryRoot}}`, `{{runsRoot}}` and `{{archiveRoot}}` and rewritten on restore.

The flow runtime no longer exists, so these files cannot be regenerated; edit them only to model an older or damaged
record, the way the tests themselves do.
