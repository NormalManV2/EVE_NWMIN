# WINTERCORE staging and deployment

Use Java 21, the Gradle wrapper, Node.js 22.19 or later, and the Wrangler dependency in the workspace lockfile. Run `npm ci` in `workspace`. CI uses the lockfile, workspace tests, both Worker dry runs, and Java tests with loopback D1 for pairing. Local verification requires no Cloudflare or EVE credentials.

Industrial Core Beta 1 uses application version `2.0.2-beta.1` and Windows MSI version `2.0.2`. Record the frozen commit, exact CI run and signed or unsigned status of the tested MSI in the [release checklist](release-checklist.md).

## Staging setup

1. Reuse the existing D1 database `evenwmin-staging` with the ignored `workspace/wrangler.staging.local.jsonc` and existing Worker Custom Domain `https://workspace-nwmin.normalplugins.com`. Compare the UUID and deployed binding in Cloudflare against the production exclusion before any write. [Cloudflare Worker Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
2. Register a separate staging web application through the EVE Developer Portal with the exact callback `https://workspace-nwmin.normalplugins.com/auth/callback`. Enable `esi-skills.read_skills.v1` for the optional skill import. Keep desktop mining and production OAuth registrations separate. After approval, the operator enters the staging application ID, secret and comma-separated manager character IDs in the respective Wrangler prompts below. Keep those values out of chat, files, logs, and command arguments. [EVE Developer Portal](https://developers.eveonline.com/applications)
3. Run workspace tests and both dry runs. Pass the explicit staging config on every later command. The validator checks the staging Worker identity, separate binding, Worker entry point and Workers origin. [Cloudflare Worker configuration](https://developers.cloudflare.com/workers/wrangler/configuration/) · [EVE SSO](https://developers.eveonline.com/docs/services/sso/)

Confirm the account is `NukeCaps` (`03fe1d4ffea910a049b612c2642bf5ec`). In the Cloudflare dashboard, record the Workers plan, remaining D1 daily or monthly row allowances, storage headroom, and CPU and request limits. Review headroom for both import attempts and staging seeds. Obtain separate approval for staging writes and any billing change. [Staging approval proposal and costs](staging-acceptance.md#approval-proposal)

If Wrangler is signed out, run `npx wrangler login` from `workspace` and finish Cloudflare sign-in in the browser. On the preparation machine, where Node is bundled under the local Gradle cache, the equivalent PowerShell command from `workspace` is `& '..\.gradle\node-v22.24.0-win-x64\node.exe' '.\node_modules\wrangler\bin\wrangler.js' login`. Run `wrangler whoami` through the same Node and Wrangler installation to verify the account. In the NukeCaps dashboard, check the **Workers & Pages** plan and **D1 → evenwmin-staging → Metrics**. Use account billing and usage totals for remaining allowances across all databases. Keep credentials and access tokens in the sign-in flow.

```powershell
npm ci
npm test
npm run check
npm run check:staging
npm run check:staging -- wrangler.staging.local.jsonc
```

The following commands require separate authorization for remote staging. Review the Worker name and D1 binding before accepting each prompt.

```powershell
npx wrangler d1 migrations list DB --remote --config wrangler.staging.local.jsonc
npx wrangler d1 migrations apply DB --remote --config wrangler.staging.local.jsonc
```

Reuse the retained SQL and source artifacts for release `20261215T110706Z`, build `3844434`. For the approved Free-plan import, use the statement batches and checksum manifest in `workspace/.wrangler/staging-sde-20261215T110706Z`. Run the next outstanding batch from the repository root in its own UTC quota window. The runner checks account and database identity, reads account-wide D1 usage, verifies cumulative counts, and saves a completion checkpoint. Keep the snapshot inactive until all three batches pass and the final counts, SQLite quick check, and foreign-key integrity are verified. Activate with the saved, checksum-verified `activate.sql` using the same staging config after these checks. [Staging acceptance](staging-acceptance.md#beta-acceptance-import-estimate) · [Official EVE static data](https://developers.eveonline.com/docs/services/static-data/)

```powershell
& '.\workspace\.wrangler\staging-sde-20261215T110706Z\import-window.ps1' -Batch $nextBatch
```

Run the following read checks against the staging binding. Expect 54,142 types, 5,164 blueprints, 19,331 activities, 66,015 entries and no foreign-key violations. Compare the installed trigger definitions with migrations `0010`, `0011` and `0013`, especially stock and blueprint guards, transfer and cancellation, and order settlement. After a quota-approved repeat import, compare the same snapshot and counts.

```sql
SELECT c.release, c.build, c.snapshot,
    (SELECT count(*) FROM sde_types t WHERE t.snapshot = c.snapshot) AS types,
    (SELECT count(*) FROM sde_blueprints b WHERE b.snapshot = c.snapshot) AS blueprints,
    (SELECT count(*) FROM sde_blueprint_activities a WHERE a.snapshot = c.snapshot) AS activities,
    (SELECT count(*) FROM sde_blueprint_entries e WHERE e.snapshot = c.snapshot) AS entries
FROM sde_catalog c WHERE c.id = 1;
PRAGMA quick_check;
PRAGMA foreign_key_check;
SELECT name, sql FROM sqlite_schema WHERE type = 'trigger'
    AND tbl_name IN ('resource_allocations', 'orders', 'stock', 'corporate_blueprints', 'project_activity');
```

### Staging EVE OAuth

1. In **My Applications** on the EVE Developer Portal, create **WINTERCORE Staging** with callback `https://workspace-nwmin.normalplugins.com/auth/callback`. Choose **Authentication Only** if offered for sign-in and pairing alone. For optional skill import choose **Authentication & API Access** with only `esi-skills.read_skills.v1`. [EVE Developer Portal](https://developers.eveonline.com/applications) · [EVE SSO registration](https://developers.eveonline.com/docs/services/sso/)
2. Obtain explicit approval to configure the existing staging Worker. Its authentication source matches the frozen candidate, so initial sign-in tests can use that version. A frozen candidate deployment is a separate release action.
3. In an interactive PowerShell window in `workspace`, enter the staging client ID, client secret, and comma-separated manager character IDs at the Wrangler prompts. Review the staging target for each command. Keep credential values out of chat and logs.

```powershell
$node = '..\.gradle\node-v22.24.0-win-x64\node.exe'
$wrangler = '.\node_modules\wrangler\bin\wrangler.js'
& $node $wrangler secret put EVE_CLIENT_ID --config wrangler.staging.local.jsonc
& $node $wrangler secret put EVE_CLIENT_SECRET --config wrangler.staging.local.jsonc
& $node $wrangler secret put NWMIN_MANAGERS --config wrangler.staging.local.jsonc
```

Secret registration creates staging Worker versions. Include those version changes in rollout approval. After configuration, confirm the active version and the presence of the expected secret names, then check that staging login redirects to EVE with the exact staging callback. Record only the result and version.

4. Sign in from staging in separate browser profiles using a manager and an ordinary NWMIN member. Both should reach the command center and the order board. Check the manager-only financial view at `/api/command-center/financial` on the staging origin. Expect HTTP 200 as manager, HTTP 403 as member, and HTTP 401 after signing out. If available, sign in as a non-NWMIN character and verify the callback denies entry.
5. In the Windows test copy, set **Corporation** to the staging origin. In the signed-in staging browser choose **Pair desktop**, enter the code in the app within 90 seconds, and verify the expected character, role, and board. Verify a used code is rejected and the pairing can be restored with a new code. Record role, result, and timestamps without copying session data, secrets, or pairing codes into evidence.

## Acceptance and monitoring

- Verify the staging label, HTTPS and the callback origin. Sign in with an approved manager and ordinary pilot. Confirm an outside pilot is denied. Exercise session expiry, membership loss after revalidation, temporary ESI failures and single-use desktop pairing.
- Verify import idempotency and the active release. Run the Rifter build through plan, approval, holds, proposal conversion, assignment, receipt and expenses. Record custody in Stock and reserve an intermediate item for its dependent job. Try simultaneous requests for the same stock, copy and proposal. Verify holdings, settlement history, and actual costs.
- Run a large Revelation plan and measure cold and warm CPU, D1 reads, subrequests, response sizes and p95 latency with concurrent desktop and browser traffic. Monitor Worker exceptions, D1 failures, HTTP 429 and 503 responses, stale data and reconciliation disputes. Keep credentials and session or OAuth payloads out of shared logs. [Worker limits](https://developers.cloudflare.com/workers/platform/limits/) · [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)
- Check keyboard navigation, error and empty states, and Stock confirmations. Compare ledger totals and test the currently deployed Worker against migrated staging data before authorizing a production rollout.

## Production rollout and recovery

### Staging-only recovery rehearsal

1. Confirm `evenwmin-staging` by name and UUID, check its database storage version, and record the active Worker version. Pause concurrent staging testing and confirm all records in the rehearsal are synthetic. Agree on the rehearsal window and the exact staging bookmark before approving any restore.
2. Record a baseline of stock and available quantity, blueprint balances and remaining runs, an open work order with a project and task association, held commitments, and recorded project expenditure. Record the bookmark with `npx wrangler d1 time-travel info evenwmin-staging --config wrangler.staging.local.jsonc`. After the bookmark, perform a synthetic settlement and record the resulting stock, blueprint, order and accounting changes plus the IDs needed for reconciliation.
3. After explicit approval, restore using `npx wrangler d1 time-travel restore evenwmin-staging --bookmark $approvedBookmark --config wrangler.staging.local.jsonc`. Record the undo bookmark. Verify the catalog and migration state, compare each recovered value and association against the baseline, and verify post-bookmark changes were reverted. Reconcile or intentionally discard only the recorded synthetic changes before reopening staging.
4. To check compatibility, identify the production version from read-only deployment metadata. If its exact source or deployable artifact can be verified, request approval to test it with the staging binding, origin, and credentials. Capture the staging candidate version before any switch and return staging to it after the check. Keep production bindings out of the rehearsal. [D1 Time Travel and backups](https://developers.cloudflare.com/d1/reference/time-travel/)

### Production cutover

1. Require explicit production approval after staging acceptance. Record the approved commit, currently running Worker version, migration set, database target, active SDE release, cutover window and responsible operator. Confirm recovery capability. Capture a D1 Time Travel bookmark or the available backup for the database storage version. Rehearse restoration on isolated data. [D1 Time Travel and backups](https://developers.cloudflare.com/d1/reference/time-travel/)
2. Pause new commitments during schema and Worker cutover. Review pending migrations against the identified database. Apply authorized migrations, import or verify the approved SDE, and check schema integrity and active snapshot counts before deploying the approved Worker. Smoke-test HTTPS, EVE sign-in, desktop pairing, existing orders, stock and producers, and WINTERCORE views before reopening writes. [D1 migration behavior](https://developers.cloudflare.com/d1/reference/migrations/)
3. For a Worker-only rollback, use an audited version that understands active allocation and proposal records. Representative legacy orders still settle after migrating. Older boards can omit transferred commitments from their UI. Migration `0013` guards legacy stock increases at the database boundary. The exact hosted version and rollback behavior still require rehearsal.
4. For schema or data recovery, pause writes and reconcile post-bookmark commitments and financial changes before an authorized restore. A point-in-time restoration can discard subsequent writes. Record what must be replayed or reconciled, verify stock and copy-run totals, and reopen writes after smoke tests.

Regional top-of-book refresh supports The Forge for published catalog items. Larger trades may execute at different prices. Stock counts are manually maintained. Record physically received outputs in Stock with an order reference before reserving downstream inputs. The Command Center has bounded report windows and the legacy board synchronizes retained order history. [Readiness findings and measured scope](production-readiness.md)

## Worker compatibility and OAuth cutover

Keep `fetch_redirect_error` in both Worker configurations at compatibility date `2026-06-01`. When preparing the ignored staging custom-domain configuration from the template, preserve that flag and verify it on the uploaded version before requesting a cutover. It is required for the EVE identity, reference-feed refresh and market-quote fetches to issue requests while rejecting redirects. The EVE JWKS client separately uses manual redirects and requires a successful HTTP response. [Cloudflare compatibility flag](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#reject-redirects-in-fetch)

The release Worker requests no ESI scopes during ordinary sign-in. The explicit Producers skill-import flow requests only `esi-skills.read_skills.v1`. Keep temporary OAuth experiments and callback diagnostics out of release versions. Use the replacement staging registration and existing Custom Domain. Keep query-value redaction enabled if retaining custom staging logs, and keep callback request exports and invocation logging disabled during OAuth acceptance. Follow the [staging acceptance matrix](staging-acceptance.md#version-9-hosted-sign-in-and-successor-acceptance) only on an authorized, schema-compatible deployment.

## Resumable SDE imports

Use `workspace/scripts/sde-deploy.js` for new plans. The legacy `import-sde.js` generates SQL with activation and cleanup for compatibility with existing fixtures. Use the resumable tool for isolated import and activation operations. It writes only inactive catalog rows during import and retains older snapshots for rollback.

From the repository root, use Node 22.19 or later and choose a new plan directory. The database file in the following example is a dedicated local SQLite database with the workspace migrations applied. Its basename becomes the local target identity. Use a disposable copy of a migrated local D1 SQLite file or create a dedicated local fixture.

```powershell
$tool = 'workspace/scripts/sde-deploy.js'
$plan = 'workspace/.wrangler/new-local-sde-plan'
$db = 'workspace/.wrangler/sde-test.sqlite'
$target = @('--database', 'sde-test.sqlite', '--db-file', $db)
node $tool plan --plan-dir $plan --database sde-test.sqlite --release 20261215T110706Z --build 3844434 --types workspace/.wrangler/staging-preflight-sde/types.jsonl --blueprints workspace/.wrangler/staging-preflight-sde/blueprints.jsonl
node $tool dry-run --plan-dir $plan
node $tool status --plan-dir $plan
node $tool run --plan-dir $plan @target
node $tool verify --plan-dir $plan @target
node $tool activate --plan-dir $plan @target --authorize activate --expected-active none
```

`plan` checks source schemas and identity, hashes both input files, and emits an ordered plan for types, blueprints, activities and entries. Store the trusted plan checksum with its source evidence. `dry-run` checks each batch checksum, lists the estimated reads, writes and storage, and reports the minimum number of Free-plan write windows implied by the estimate. These operations and `status` use local files only. Each `run` verifies the next relevant ranges against the planned rows and executes at most one batch of missing rows. Repeat until it reports `ready-to-verify`. A lost response or missing checkpoint can be resolved with row-by-row readback. `verify` checks exact counts, exact records, database integrity and blueprint foreign keys. This compares every manufacturing, reaction, invention and research relationship against the parsed inputs. The pinned December source has 21 missing item references on unpublished blueprints. The planner records their identities and permits the exception for the two reviewed source checksums.

For recovery, stop other operators and confirm any started Cloudflare import is no longer running before clearing a stale lock directory. Use `recover` with the same plan and target. It archives the checkpoint and reconstructs progress through the first incomplete range without writing catalog rows. A valid checkpoint is bound to the canonical local database path. A corrupt manifest or altered batch requires restoring trusted plan files or generating a fresh plan directory from the pinned inputs. Stop when stored values differ from the manifest. Capture the affected keys and investigate provenance before any data correction. Never edit checkpoint hashes to advance an import.

Activation requires a separate authorization and the exact current active snapshot (use `none` only for an empty pointer). It reruns content verification and uses a guarded pointer write. Coordinate exclusive catalog writers on one operator workstation during imports and verification, including legacy scripts and console SQL. The file lock coordinates importer processes on that workstation and the pointer update checks the expected active snapshot and exact counts. To roll back after activation, select the retained older plan and target, run `verify`, then use the same command shape with `rollback --authorize rollback --expected-active <new-snapshot>`. If the older content or a trusted manifest is unavailable, stop and follow the authorized backup or Time Travel procedure. Import and rollback leave corporate stock, orders and receipts intact.

### Authorized hosted usage

Hosted runs require the reviewed Wrangler configuration, authentication for the intended account and D1 database, the matching `CLOUDFLARE_ACCOUNT_ID` environment variable, and explicit approval per operation. Keep authentication within the Wrangler sign-in flow or authorized secret store. Set `$target` to `@('--environment','staging','--database',$stagingUuid,'--account',$accountId)` before planning in a new directory. Pass the same target arguments plus `--remote --config workspace/wrangler.staging.local.jsonc --authorize run` to an approved `run`. For approved `verify`, `recover`, `activate`, or `rollback`, set `--authorize` to the exact operation. Activate or roll back only after approval for the catalog pointer change.

The runner inventories all visible D1 databases in the selected account and sums Wrangler's rolling 24-hour usage and current storage. It rechecks immediately before each write. The default reserve is 15% of each quota and `--margin` accepts 10–50%. The account-wide local quota journal also reserves estimates for earlier attempts that day because metrics can lag. A write whose result is uncertain pauses subsequent writes in the UTC window. If the quota journal is corrupt, preserve it and recheck account consumption and any pending import after the next UTC reset before an authorized operator archives it. Compare the observed totals against the Cloudflare dashboard before authorizing a window. If visibility is incomplete or conflicting, stop. There is no automatic scheduling or retry at UTC midnight. Estimates include index writes and storage headroom. Hosted consumption and performance require account observations. Cloudflare documents Free limits of 100,000 daily writes, 5 million daily reads, 500 MB per database and 5 GB account storage, with row quotas resetting at 00:00 UTC. [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) · [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) · [D1 import and export](https://developers.cloudflare.com/d1/best-practices/import-export-data/)

Keep the existing staging manifest and checkpoint directory unchanged. To continue that import, first compare the verified batch 1 evidence with a separately authorized read-only count and account-capacity check. Continue with the next eligible legacy batch under its existing approval process. For a separately approved transition to the new tool, plan the exact same pinned inputs and target in a different directory. Confirm the snapshot identity matches and use `recover` to read back existing content. The new batch boundaries differ from the old ones. Preserve the old checkpoint and the verified database evidence, and choose one runner going forward.

## Windows candidate build and validation

The **Verify Windows installer** workflow uses an x64 Windows runner, checksum-pinned Temurin 21.0.13.1+2, the Gradle wrapper and checksum-pinned WiX 3.14.1. It runs Java tests with local D1 pairing, packages the MSI, verifies its upgrade and installation metadata, and uploads a workflow artifact subject to repository access. The artifact contains the MSI, checksum, source and toolchain evidence, and JUnit XML. Workflow action commits and the Gradle distribution are pinned. The workflow has read-only repository permissions and performs no release publication. [Eclipse Temurin release](https://github.com/adoptium/temurin21-binaries/releases/tag/jdk-21.0.13.1%2B2) · [WiX release](https://github.com/wixtoolset/wix3/releases/tag/wix3141rtm)

On Windows x64 with Java 21 and WiX 3.14.1 on `PATH`, start `npm --prefix workspace run dev` in a separate terminal. Then run the following from the repository root.

```powershell
$env:EVENWMIN_PREVIEW_PORT = '8787'
.\gradlew.bat --no-daemon test windowsInstaller "-PwindowsInstallerOutput=build/windows-candidate"
.\packaging\Verify-WindowsInstaller.ps1 -Msi build/windows-candidate/WINTERCORE-2.0.2.msi -OutputDirectory build/windows-evidence
```

Use a new output folder for a new candidate, and retain the exact MSI and evidence together. The verifier uses administrative extraction into its evidence directory and exercises the bundled AMD64 Java runtime and SQLite against a synthetic database. Its MSI checks cover per-user installation, the unchanged upgrade code, a lower-version upgrade rule, and the Start menu destination. The current application version is `2.0.2-beta.1` and jpackage uses numeric MSI version `2.0.2`. Replacing a previously packaged `2.0.2` is a same-version case. Establish an approved higher numeric MSI version for a later supported in-place upgrade, since changing only the beta suffix keeps the MSI version the same.

In a disposable Windows x64 VM, use a fresh Windows profile and synthetic records to verify fresh install, launch, runtime, Start menu shortcut, upgrade from a supported numeric predecessor, preference and mining-data retention, launch after upgrade, uninstall, and reinstall. Check the existing registry preferences under `HKCU\Software\JavaSoft\Prefs` and the configured mining database, which defaults to `%LOCALAPPDATA%\EVENWMIN\data\mining-audit.db`. Record the prior and successor MSI hashes and the resulting installed product and shortcuts. The unsigned candidate can show Windows publisher warnings or be blocked by policy. The workflow and local extraction exercise packaging and runtime integrity. The VM installation matrix and hosted workflow execution are separate release gates.

### Freeze handoff

The local freeze receipt at `build/wintercore-freeze/candidate.json` records the branch, exact commit and tree, MSI checksum and verification baseline. Confirm `git rev-parse HEAD` equals the receipt before proposing the push. The approved push of `remediation/wintercore-audit` to `https://github.com/NormalManV2/EVE_NWMIN` triggers **Verify Windows installer**. Its Windows job checks the checkout against `GITHUB_SHA`. The existing **Verify WINTERCORE** Ubuntu workflow runs on master pushes and pull requests. If an open pull request follows this remediation branch, its update can also trigger the Ubuntu check. Expect no deployment or release publication from either workflow. After the run, verify its head SHA and retain JUnit XML, installer evidence, MSI and SHA-256 from the same run. Save the run identifier with the frozen source receipt.

The verified baseline is Node 22.24.0, Wrangler 4.173.1, jose 6.3.1, Gradle 9.8.0, Temurin 21.0.13.1+2, WiX 3.14.1.8722, FlatLaf 3.7.2, Gson 2.13.2 and SQLite JDBC 3.47.0.0. The local MSI companion SHA-256 is `35acc4f876585113c966f52a1b8fffa30c31246f3e74f903552ee80451c5bcd6`. Download and hash-check the CI artifact separately when it exists.

### Disposable Windows procedure

Copy the CI-generated MSI, checksum, `installer-evidence.json`, and the verified supported MSI 2.0.1 into a disposable Windows x64 VM. Take a VM checkpoint. Use ordinary fresh test accounts and Windows Installer logs. Never reuse a live audit database, OAuth token or real profile. Record each row independently.

| Gate | Procedure | Current status |
| --- | --- | --- |
| Fresh install and launch | Run `msiexec.exe /i "WINTERCORE-2.0.2.msi" /l*v fresh.log`. Verify install in the test user's local application directory and a Start menu shortcut pointing to `WINTERCORE.exe`. Launch from the shortcut, check settings and navigation, select an isolated audit DB path, and use the local audit feature to initialize and read that DB. Confirm the bundled Java image and record any unsigned Windows prompt exactly. | Blocked pending CI MSI and disposable VM. |
| Upgrade and migration | Revert to a clean VM checkpoint or use a fresh profile. Install the 2.0.1 MSI and create synthetic mining rows with known totals and representative settings. Record the database and preference locations and application identity. Install the CI MSI with `msiexec.exe /i ... /l*v upgrade.log`. Confirm one installed product, same upgrade UUID, expected shortcut and app launch. Compare mining rows and settings and verify any app database schema upgrade. | Blocked. Local MSI metadata identified the same upgrade code and a lower-numeric-version rule. |
| Desktop behavior | On the isolated installation, verify shortcut destinations, successful staging pairing, board snapshot and deltas, role visibility, network failure and recovery, expired cursor recovery and restart. Verify the synthetic mining records persist across restart. Use the staging origin only after the route isolation gate is closed. | Blocked for installed and hosted acceptance. Loopback pairing and board checks passed locally. |
| Uninstall and reinstall | From that same test profile, uninstall the candidate through Installed Apps or `msiexec.exe /x "WINTERCORE-2.0.2.msi" /l*v uninstall.log`. Confirm application files and shortcuts are removed. Verify expected preference and database retention. Reinstall, launch and confirm one installed product and access to the synthetic data. Restore the VM checkpoint upon completion. | Blocked. |

The staging preflight found a competing production-target Route and exhausted write headroom at the selected import safety margin. Resolve and verify isolation first. Then follow the approved recovery, migration, import, activation and deployment order in the [hosted staging plan](staging-acceptance.md#dependency-ordered-hosted-execution).
## Web beta Worker mode

Set the plain-text Worker variable `WEB_BETA_MODE` to `true` on the explicitly approved beta version. Omit it or use `false` for normal operations. Any other value fails closed. When uploading a beta build, check the exact source, binding names and values for nonsecret settings, target D1, hostname, compatibility flags, and that workers.dev and preview entry points are disabled. Keep the older Worker off beta traffic unless the older version enforces the same policy.

Beta mode retains OAuth, membership, session validation, board v2 reads, Command Center overview, item and blueprint lookups, read-only planner dependencies and the planner's calculation POST. It rejects all other API operations, including pending OAuth skill-import callbacks, before operational code runs. Browser controls are shared with normal mode and do not grant permission.

The approved production bootstrap and inactive catalog import are separate from beta traffic cutover. D1 bulk imports block the target database. Use a production-only maintenance window before migrations 0005–0006 and the 38 pinned ranges. Keep the prior Worker and empty active pointer during preparation. Hold for a separate decision on migrations 0007–0019, catalog activation and beta deployment.
