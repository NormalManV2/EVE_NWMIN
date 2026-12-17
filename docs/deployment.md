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
