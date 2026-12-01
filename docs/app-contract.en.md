# App Implementation Contract

[简体中文](./app-contract.md) | English

This contract describes local App integration. See [App Design](./app-design.en.md), the [creation and installation guide](./app-guide.en.md), and the executable [expense example](../examples/apps/expense/README.md).

## Distribution

`app.json` is strict JSON with `schemaVersion: 1`. Unknown fields are rejected. Required fields are the stable machine `id`, display `name`, SemVer `version`, and `description`. Paths are relative to the distribution root, or the containing Package where specified. Traversal, symlinks, and special files are rejected. The entire distribution is cached by content digest; users must not edit that cache.

| Field | Contract |
| --- | --- |
| `assets.memories` | `{key,path}[]` of owned Memory YAML. Existing four-kind syntax is unchanged. |
| `assets.viewPackages` | `{key,path}[]` of directories containing `module.json`. |
| `assets.modelPackages` | `{key,path}[]` of directories containing `model-package.json`. |
| `assets.cliDescriptors` | `{key,path}[]` of external tool descriptors. Registration does not install executables. |
| `assets.dataExtensions` | `{id,version,entry}[]`; trusted ESM default exports implement the existing DataExtension interface. |
| `dependencies` | `{kind,id,version?}[]`; kinds are app, viewPackage, modelPackage, dataExtension, cli, and memory. Versions are SemVer ranges; Memory uses canonical references. Missing dependencies are diagnosed, never downloaded. |
| `entrypoints.agent` | Canonical Memory references: read Concepts/Statements/Schemas, start Runs from Procedures. |
| `entrypoints.view` | `{packageKey,instanceId,path?,config?}[]`; path is a Module-relative route beginning with `/`, used by show. |
| `configuration` | Configuration JSON Schema file, validated on install/configure. |
| `stores` | `{key,model,kind,factory,config}[]`; kind is PayloadStore or EntityStore, using existing StoreBinding contracts. |
| `projectStores` | `{key,model,kind,configKey}[]`; declares a Project business Store requirement whose ID is supplied by the named top-level App configuration field. |
| `cliBindings` | `{cli,args?,cwd?,env?}[]`; values may reference installation configuration with `{configKey:"ledgerDirectory"}`. |
| `backend` | `{entry,operations}`; trusted ESM entry and operation-name-to-read/write mapping. |

Model and metamodel IDs end in `.json`, following Project model rules; for example, `example/expense.json` and `json-schema/draft-07.json`. App-owned models are read-only through the general model update/delete commands.

A Model Package requires schemaVersion 1, id, name, version, and models. Each model declares modelRef, metaModel, and path, with optional name, description, and tags. Optional dependencies are model-package `{id,version?}[]`. Existing RuntimeFactories interpret definitions.

The single-field configKey form also works in Store and View instance configurations. Store directories resolve against the Project root. Relative paths in local CLI bindings resolve against the binding file. Keep secrets in host environment variables, outside distributions and examples.

## Installation and Memory

`app install <directory> [--config <file>]` validates metadata, paths, conflicts, and effective Memory before preparing installation. Successful installations start disabled. Identical content/configuration is idempotent; different content is not an implicit upgrade, and local Memory edits are not overwritten.

Home caches distributions at `apps/cache/<digest>`. Project state is `apps/<memory-root-digest>/state.json`, containing installations, ownership, bindings, and pending operations. An Embedded effective worktree is a separate installation scope. An operation cannot be resumed from another worktree; the main worktree never reads another worktree's unmerged candidate. This version does not automatically propagate worktree installation configuration.

Before writing Memory, installation persists reserved paths. Managed stores validate and publish an app_install ChangeSet; Embedded stores apply the validated candidate to the current worktree without committing Git. One atomic state write commits installation and ownership. If Memory publication succeeds but installation commit fails, File/Git Providers filter reserved paths before parsing YAML. Existing Memory remains readable. `app list` reports pending operations; fix the cause and retry identical distribution content. Do not repair by deleting files or editing state. Other Memory checkpoints require completion of a pending installation to avoid importing reserved assets into a candidate.

Writes use the Project App lock. Reads create no lock files: they revalidate state generation and published Store revision before and after materializing a snapshot, retrying on change. This preserves read-only Mounted access. Corrupt state fails explicitly instead of inventing unowned Memory. Mounted write targets are rejected before creating caches, locks, or candidates.

Ownership uses App ID, assetKey, and registered path. Installation preserves the original digest/reference; current references are resolved from Memory content and returned by app show. Edits and canonical renames preserve ownership. Required assets cannot be deleted or moved to another path. Optional ChangeSet app_ownership metadata participates in checkpoint digests. Candidate Runs freeze all four Memory kinds and ownership together; archive/restore retains Run metadata and the existing content manifest instead of consulting current installations.

## External CLI

| Command | Behavior |
| --- | --- |
| `memsphere cli register <descriptor-file>` | Validate/register; identical content is idempotent, conflicts fail. |
| `memsphere cli bind <id> --binding <binding-file> [--app <id>]` | Set an independent Project binding or a local override for one App. |
| `memsphere cli list [--app <id>]` | Discover registered tools, owners, and status without execution. |
| `memsphere cli show <id> [--app <id>]` | Return descriptor and executable/args/cwd/env/envFrom, without running help or business commands. |
| `memsphere cli check <id> [--app <id>]` | Explicitly check declared conditions and execute only a declared version probe. |

App and CLI commands accept global --project and command-level --output text|json. JSON errors contain code/message/details. Failed or unknown checks exit nonzero; malformed input exits 2.

Descriptors require schemaVersion 1, id, name, description, and a nonempty command argv array, such as `["expense"]` or `["node","tool.mjs"]`. Optional help is an argument array; documentation is a link or text. Requirements may declare env names, cwd presence, files, and a version range. A versionProbe is `{args:["--version"],format:"semver"}`; stdout must be one SemVer. Undeclared protocols are never guessed. Probes use no shell, with a 5-second timeout and a 64-KiB combined output limit.

Bindings have schemaVersion 1 and optional executable, args, cwd, env, envFrom, and files. Arguments follow descriptor.command. Local App overrides preserve manifest-derived fields unless explicitly replaced; configure regenerates manifest connections and retains explicit local overrides. env contains non-sensitive constants; envFrom maps child variable names to host environment variable names. Discovery does not expand referenced secrets.

Without --app, an explicit independent Project binding takes precedence. When App contexts exist without an independent binding, select one explicitly. App bindings never borrow another App's or the independent binding. Checks cover declared conditions only, not unverified authentication/network permissions. Agents invoke external programs directly using the structured information.

## View and Backend

Enabled Apps add View instances to their Project's boot composition, preserving Home themes and explicit Slot selections. Identical View/Model Package identities and content can be shared; conflicting content fails. `main.view@1:route:<route-id>` declares an instance's own page portably; the Runtime matches its actual scoped Route key without granting access to another instance's route.

An App-bound View Plugin injects api and calls `ctx.api.invoke(operation,input)`. Requests go to `/api/projects/<project>/apps/<app>/operations/<operation>`. The host resolves the Project, installation, and Stores, rejects undeclared operations, and reuses same-origin JSON and remote operator-token checks. Trusted plugins are not sandboxed.

The backend default export has operations containing `{kind,execute(ctx,input)}`, exactly matching the Manifest. ctx provides project, app, readonly config, signal, and `getStore(key)` restricted to declared App Store keys. Types are exported from `memsphere/app`. Independent CLIs may use public `memsphere/data` and `memsphere/data/extensions` directly without host HTTP.

An App may declare `{ "key": "expenses", "model": "example/expense.json", "kind": "EntityStore", "configKey": "expensesStore" }` in `projectStores`; the Project user supplies `{"expensesStore":"business/expenses"}` at installation or when replacing its configuration. The target must be a registered business Store in the current Project with the specified model and kind. `app show` displays bindings; `app check` and enable validate them. An unbound App may be installed disabled if its configuration schema allows it, but must be configured before enabling.

Within a backend operation, obtain `{storeId, token}` using `ctx.getProjectStoreBinding("expenses")`, then read using `ctx.getStore("expenses", {expectedBinding: token})`. Return the token with the data and pass it back to `getStore` for writes. After rebinding or removal, stale tokens fail and the App should ask the user to refresh. Shared Store handles are valid only during the current operation. Shared operations are serialized per Project; backend code and I/O should respect `ctx.signal` and finish before returning. Trusted code that ignores cancellation and cannot finish can block shared operations until its host is stopped and the data inspected. Do not invoke Project Store registration, App configuration, or model maintenance synchronously inside an operation. Direct edits to Project configuration bypass this coordination.

When an operation is cancelled or fails after its HTTP client disconnects, View logs the Project, App, operation and error category without the request content, configuration or token. Check the underlying data before retrying if a write might have partially completed.

Enable/configure/disable update persistent configuration. View uses a fixed boot composition and requires restart for interface changes. Backend requests read current installation configuration. Disablement immediately blocks new App requests and Procedure Runs; in-flight operations are not automatically rolled back. Memory remains readable, existing Runs retain frozen content, and standalone executables remain independent.

Remote distribution, upgrades, uninstall, adoption of existing Memory, execution gateways, and hot replacement are outside this version.

## App configuration and View extensions

Open **Settings → App configuration** and select an installed App in the current Project. Disabled Apps remain configurable. The page and `app configure` share the installation configuration; browser storage is not authoritative. `app show <id> --output json` returns saved `config` and its `revision`; the existing `configuration` field remains the Schema path. Without a settings contribution, the host renders a common Schema form with JSON fields for complex values and preserves untouched properties.

Declare a standard View Package in `assets.viewPackages`, for example `{"key":"settings","path":"settings"}`, and reference it with `entrypoints.settings: {"packageKey":"settings"}`. Its standard `module.json` declares `view.entry: "./index.js"`, `view.sdk: "^1.1.0"`, and exactly one contribution such as `{"id":"configuration","cell":"org.memsphere.settings.app.configuration@1:app","priority":100}`. Settings packages declare no extra capabilities, styles, themes, or dependencies. They use the existing loader, SDK and lifecycle.

Export a regular `defineViewPlugin({apiVersion:1,inject:['slots','ui'],uiVersion:1,apply(ctx){...}})`. Register `portableSlots.appSettingsConfiguration` with the declared contribution ID and `key:ctx.module.appId`. Its synchronous `render(context)` returns `ctx.ui.settingsForm({context,sections:[...]})`. The host binds App ownership and verifies that the returned root was created by the public form for this presentation. Arbitrary DOM, CSS and previous presentation roots are unsupported. Two Apps sharing a package receive separate bound instances; differing content under the same package ID/version is a conflict, including Home packages.

The framework owns layout, tokens, controls, feedback, save actions and responsive styling. Business descriptors supply sections, labels, paths and fields of kind `text/number/integer/boolean/select/json/projectStore`. `projectStore` refers to a declared App requirement key. Typed select values preserve booleans and numbers. `visible(state)` and `disabled(state)` may add constraints but cannot relax Schema, read-only or busy constraints. `options` accepts an array or `(state,{signal}) => options | Promise<options>`; obsolete requests are cancelled, requests time out after 15 seconds, and choices never silently replace configuration.

`AppSettingsPresentationContext` exposes `projectId/app/canWrite/signal`, `getState/subscribe`, `setValue/removeValue/setText`, `validate/save/reset`, and bound `getStoreChoices(key)`. The shared `AppSettingsStoreChoices` result requires `key/configKey/model/kind/candidates`, with optional `storeId/diagnostic`; kind is EntityStore or PayloadStore. After resolving configKey, the public Store field applies the actual field Schema readOnly/required/enum constraints and stays disabled until constraints and candidates are ready. Snapshots include saved values, draft, Schema, revision, dirty/busy state, issues and raw text buffers. Object properties and array items (including tuples) share one Schema path resolver. Form, full JSON, and context root/ancestor replacement all preserve saved readOnly values while allowing sibling edits. Violations return `APP_SETTINGS_READ_ONLY` without changing the draft; raw text remains as an error buffer and blocks submission. Settings APIs independently compare readOnly values before persistence. Paths are arrays of property segments; `[]` denotes the full JSON object. `setText(path,text,kind?)` accepts json (default), number or integer, supplied by the public field. Invalid JSON and intermediate numeric input remain dirty and block validation/save requests. Active text paths cannot overlap; same-path corrections use `setText`. Saving or explicit reset clears buffers. Removing an array element that would shift any active text buffer rejects with `APP_SETTINGS_TEXT_CONFLICT` before changing the draft or buffers; save or reset before deleting.

Validation/saving locks edits, resets and duplicate submissions with `APP_SETTINGS_BUSY`. Cancelled navigation preserves the route and draft; accepted navigation disposes the presentation. Refresh/close uses the native unsaved prompt. Late responses cannot update another presentation. Validation has a 15-second deadline and saving a 30-second deadline. A save timeout means the outcome is unconfirmed: reload to check persisted state rather than automatically retrying.

The Project API is `/api/projects/:project/settings/apps`: GET list, GET `/:appId`, POST `/:appId/validate`, PUT `/:appId`. Both mutations submit `{config,expectedRevision}`. Save compares the per-App version under the existing locks and returns 409 `APP_CONFIG_CONFLICT` for stale requests, including stale no-op candidates. A valid no-op does not rewrite state or advance revisions. Legacy CLI full replacement remains available and advances the revision on real changes.

Authorization follows existing Settings listener modes: loopback reads require no token; non-loopback requests require the existing Bearer token. Both modes enforce same-origin JSON for validate/PUT. Persisted and running configuration are reported separately: View uses a boot snapshot and may require `view restart`; successful persistence is not proof that an extension applied the configuration.

See `examples/apps/expense/settings` for a standard Slot contribution and `examples/apps/preferences` for Schema-only configuration. Host SDK 1.1.0 preserves Plugin/UI version 1 and compatibility with existing ^1.0.0 packages.

Native reload/close warns for invalid or formatting-only JSON and cancellation preserves raw text and errors. After an explicit discard when switching Projects, the Host disposes the current View and leave listeners before document navigation, avoiding a second native prompt. Clean and disposed presentations do not retain unsaved warnings.

## Migrating from the old Store names

Since Memsphere 0.2.0 the two business Stores are named EntityStore and PayloadStore. An older App's `app.json` still installs and reads, because the platform treats legacy kinds as the new ones; code inside the App that depends on the old names must be updated and republished. An Agent maintaining an App checks each item:

1. `stores[].kind` and `projectStores[].kind` in `app.json`: `ValueStore` → `EntityStore`, `DataStore` → `PayloadStore`. Legacy values remain readable; prefer the new ones.
2. Backend checks on `store.kind`: compare with `"EntityStore"` / `"PayloadStore"`.
3. PayloadStore read results: `stored.data` → `stored.payloadRecord` (for example `stored.payloadRecord.payload.content.stream()`).
4. Data extensions: `DataExtension.valueStoreFactories` / `dataStoreFactories` → `entityStoreFactories` / `payloadStoreFactories`; custom Store objects use the new `kind` literals.
5. Settings views: `AppSettingsStoreChoices.kind` is `"EntityStore"` / `"PayloadStore"`.
6. Custom data extensions and Runtime factories: `Model.data` → `Model.payloadRecord`, `ModelBinding.loadData` → `loadPayloadRecord`, `DataExtensionRegistry.getValueStoreFactory` / `getDataStoreFactory` → `getEntityStoreFactory` / `getPayloadStoreFactory`.
7. Types, classes, npm subpaths and extension IDs:

| Old name | New name |
|---|---|
| `ValueStore` / `DataStore` | `EntityStore` / `PayloadStore` |
| `ValueStoreFactory` / `DataStoreFactory` | `EntityStoreFactory` / `PayloadStoreFactory` |
| `StoredValue` / `StoredData` (field `data`) | `StoredEntity` / `StoredPayload` (field `payloadRecord`) |
| `DeletedStoredData` / `DataStoreReadResult` / `AppendableDataStore` | `DeletedStoredPayload` / `PayloadStoreReadResult` / `AppendablePayloadStore` |
| `Data` | `PayloadRecord` |
| `FilesystemJsonValueStoreFactory` / `FilesystemDataStoreFactory` | `FilesystemJsonEntityStoreFactory` / `FilesystemPayloadStoreFactory` |
| `TosJsonValueStoreFactory` / `TosDataStoreFactory` | `TosJsonEntityStoreFactory` / `TosPayloadStoreFactory` |
| `filesystemJsonValueStoreExtension` / `filesystemDataStoreExtension` | `filesystemJsonEntityStoreExtension` / `filesystemPayloadStoreExtension` |
| `memsphere/data/extensions/filesystem-json-valuestore` | `memsphere/data/extensions/filesystem-json-entitystore` |
| `memsphere/data/extensions/filesystem-datastore` | `memsphere/data/extensions/filesystem-payloadstore` |
| `memsphere/data/extensions/tos-json-valuestore` | `memsphere/data/extensions/tos-json-entitystore` |
| `memsphere/data/extensions/tos-datastore`, `memsphere/tos-datastore` | `memsphere/data/extensions/tos-payloadstore`, `memsphere/tos-payloadstore` (`memsphere/tos` is unchanged) |

Example (backend reading Project Stores):

```js
// old
if (store.kind !== "ValueStore") throw new Error("ledger requires a ValueStore");
const text = await readAll(ctx, (await files.get(ctx, id)).data.payload.content);
// new
if (store.kind !== "EntityStore") throw new Error("ledger requires an EntityStore");
const text = await readAll(ctx, (await files.get(ctx, id)).payloadRecord.payload.content);
```

This section covers code changes only; how an updated App takes effect in a Project where it is already installed follows the existing installation rules.
