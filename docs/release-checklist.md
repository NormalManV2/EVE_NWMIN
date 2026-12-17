# WINTERCORE — Industrial Core Beta 1 release checklist

**Release held.** Application version `2.0.2-beta.1`. Windows Installer product version `2.0.2`.

## Source and Windows preflight

| Check | Result |
| --- | --- |
| Source | Candidate `2d9191e41c75b5fb8333c71705da964465329dc9` on `release/wintercore-2.0.2-beta.1`. Reviewed base `43a7bd69ec34e7c56431a9e18e039acad510df98`. [Verification PR #3](https://github.com/NormalManV2/EVE_NWMIN/pull/3) targets `master`. |
| GitHub Actions | [Verify WINTERCORE run 49953031878](https://github.com/NormalManV2/EVE_NWMIN/actions/runs/49953031878) passed for PR #3. Checkout logs confirm GitHub tested generated merge commit `e8eef04c597e6f57d337bb97e0891bc9894175b7`. Its tree `8236ee8e143260e14969d7ec59aa9051d07a401b` matches the candidate head. The workspace and Java/pairing steps passed. |
| Versions | Existing local MSI packages have product versions `1.3`, `2.0` and `2.0.1`, all with upgrade UUID `71073092-30f9-433d-ac16-41e283f9ca19`. The beta uses `2.0.2` to exceed the existing `2.0.1`. The corporate vendor, upgrade UUID, application icon, settings node, and audit database path are retained. |
| Workspace and pairing | 42 workspace tests and 27 Java tests passed with zero failures or skips. The Java suite used real loopback pairing on local D1 migrated through `0013_readiness_guards.sql`. |
| Worker bundle | Production dry run, staging template dry run, and ignored staging custom domain config dry run passed. |
| Windows MSI | Windows build passed on Java 21.0.13.1 and WiX 3.14.1. The MSI summary specifies x64. Administrative extraction succeeded and verified the launcher targets `NormalManV2.DesktopAudit` and bundles Java 21, SQLite JDBC and the other runtime jars. A disposable extraction ran a SQLite write/read probe on the bundled AMD64 runtime. Authenticode reports `NotSigned`. Windows SmartScreen may warn. |
| Windows acceptance | Use a clean Windows x64 VM or disposable account with no existing user data. Test fresh install, Start menu and launch with no system JDK. Seed a synthetic audit database and preferences in the previous MSI, install the candidate over it, verify a single registered product, and check the database and settings. Test all eight browser links against staging, pair with hosted staging, then uninstall and verify retention of the synthetic data. This installation matrix is pending. |

Frozen-candidate artifact in `build/wintercore-beta1/candidate`

- `WINTERCORE-2.0.2-beta.1-windows-x64.msi` (43,438,913 bytes)
- `WINTERCORE-2.0.2-beta.1-windows-x64.msi.sha256`
- SHA-256 `4696afa648d21fa396d74779103751ae0ba9ccaafc552dd0a11dc2f1f80b1e14`

### Windows acceptance procedure

1. Use a disposable x64 Windows VM and a standard test user. Take a snapshot before setup. Copy the frozen candidate MSI and checksum, and the previous `EVE Mining Audit-2.0.1.msi`, into the VM. Run `Get-FileHash .\WINTERCORE-2.0.2-beta.1-windows-x64.msi -Algorithm SHA256` and compare the full hash above. Confirm Java is absent from `PATH` with `Get-Command java -ErrorAction SilentlyContinue`.
2. Install the candidate using `msiexec.exe /i "WINTERCORE-2.0.2-beta.1-windows-x64.msi" /l*v "fresh-msi.log"`. Launch **WINTERCORE** through Start. Check the beta version in the header and that the product appears in Installed Apps for the test user. While it runs, verify the loaded `jvm.dll` path resolves under the product's `runtime\bin\server` directory with `(Get-Process WINTERCORE).Modules | Where-Object ModuleName -eq 'jvm.dll' | Select-Object FileName`.
3. Open **Corporation**, set the workspace URL to `https://workspace-nwmin.normalplugins.com`, and open each of the eight browser shortcuts. Verify the staging origin and intended path or query. Use an authorized staging browser sign-in to validate the destination views, request a desktop pairing code, and connect. Confirm the correct role and order board, then check that the same code is rejected on reuse.
4. Revert to the clean VM snapshot. Install the previous MSI with `msiexec.exe /i "EVE Mining Audit-2.0.1.msi" /l*v "prior-msi.log"`. In the prior desktop app set a recognizable theme and calculator default. In Mining Audit settings, set test corporation `98000001` and use the default database `%LOCALAPPDATA%\EVENWMIN\data\mining-audit.db`. Close the app and save the SQL below as `fixture.sql` in the VM. Run the PowerShell commands to create the fixture. Reopen and load the report to confirm the fixture. Save a copy and SHA-256 of the database after closing the app.
5. Run the candidate MSI with `msiexec.exe /i "WINTERCORE-2.0.2-beta.1-windows-x64.msi" /l*v "upgrade-msi.log"` over the previous version. Check for a successful upgrade, one installed product, and only the current Start entry. Open **WINTERCORE** and verify the previous theme, calculator default, saved database path, and synthetic report row. Close the app and compare the fixture data with the backup. Record any expected SQLite metadata changes separately.
6. Uninstall **WINTERCORE** through Installed Apps. Verify the executable and Start entry are gone and the SQLite file still contains the synthetic row. Verify the preference values are retained by reinstalling the candidate in the same test account and opening Settings. Record results and MSI logs. Revert the test VM after recording evidence.

```powershell
$auditPath = Join-Path $env:LOCALAPPDATA 'EVENWMIN\data\mining-audit.db'
New-Item -ItemType Directory -Path (Split-Path $auditPath) -Force
Get-Content .\fixture.sql -Raw | sqlite3.exe $auditPath
```

```sql
CREATE TABLE IF NOT EXISTS outside_mining (
    audited_corporation_id INTEGER NOT NULL,
    observer_id INTEGER NOT NULL,
    ledger_date TEXT NOT NULL,
    character_id INTEGER NOT NULL,
    miner_corporation_id INTEGER NOT NULL,
    type_id INTEGER NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity >= 0),
    tax_percent TEXT NOT NULL,
    unit_price_isk TEXT,
    estimated_value_isk TEXT,
    estimated_tax_isk TEXT,
    PRIMARY KEY (audited_corporation_id, observer_id, ledger_date, character_id, miner_corporation_id, type_id)
);
INSERT INTO outside_mining (
    audited_corporation_id, observer_id, ledger_date, character_id, miner_corporation_id,
    type_id, quantity, tax_percent, unit_price_isk, estimated_value_isk, estimated_tax_isk
) VALUES (98000001, 1001, '2026-12-01', 90000001, 98000002, 34, 42, '10', '5', '210', '21');
SELECT character_id, quantity, estimated_tax_isk FROM outside_mining
    WHERE audited_corporation_id = 98000001 AND character_id = 90000001;
```

## Hosted staging gates

- [x] Confirm live staging Worker deployment ID, separate D1 binding, and empty migration inventory with authenticated read-only access.
- [x] Confirm Workers Free and D1 headroom for the staging migrations.
- [x] Apply and verify staging migrations through `0013`. SQLite quick check, foreign-key check, and schema trigger checks passed.
- [ ] Approve and execute a quota-bounded import of the pinned SDE. Verify snapshot counts, safe retries, and guard behavior with staging fixtures.
- [ ] Configure the separate staging EVE OAuth client and test live manager, member and available outsider accounts, session behavior, skill import and desktop pairing.
- [ ] Run the hosted Rifter and Wolf scenario and resource races using synthetic data.
- [ ] Approve the staging seed and request budget, measure PERF-02, and pass the thresholds.
- [ ] Approve an isolated recovery rehearsal and verify production Worker compatibility where the deployed artifact can be reproduced.

[Staging evidence, workload and gates](staging-acceptance.md)

## Production approval record

This is a provisional approval summary. Complete the open fields and attach staging evidence before requesting production rollout approval.

| Field | Candidate or evidence |
| --- | --- |
| Exact source | Frozen candidate `2d9191e41c75b5fb8333c71705da964465329dc9`. PR CI passed with the same tree on generated merge commit `e8eef04c597e6f57d337bb97e0891bc9894175b7`. |
| Target | Worker `evenwmin-workspace`, origin `https://nwmin.normalplugins.com`, D1 `evenwmin` (`ce8c1512-fad5-4040-8067-9029e6e1965a`). |
| Current Worker | Authenticated preflight found version `a56cd3b9-f6fe-4b7f-8a48-dcebec6e45ac` at 100% and verified its production D1 binding. The production homepage returned HTTP 200. Reproducible source and migrated-schema compatibility remain unverified. |
| Current and pending migrations | Production ledger confirmed through `0004_industry_operations.sql`. Pending `0005_sde_catalog.sql` through `0013_readiness_guards.sql` inclusive. Recheck the ledger at cutover. |
| Proposed SDE | `20261215T110706Z`, build `3844434`, subject to comparing the current active production snapshot and confirming capacity. |
| Staging results and open findings | Both staging dry runs passed. Staging homepage returned 200 and OAuth login returned 503. Staging applied all 13 migrations and passed database integrity and trigger presence checks. SDE import, hosted workflow, PERF-02, recovery and rollback compatibility are pending. |
| Recovery point and rollout | Record a D1 Time Travel bookmark and Worker version immediately before cutover. Pause new corporate commitments, apply approved migrations, import or confirm the approved SDE, verify the database, deploy the candidate Worker and smoke-test sign-in, pairing, records and workflows before resuming writes. |
| Expected impact | A coordinated pause on corporate commitments while schema, SDE and Worker versions change. Confirm the window and monitoring owner with the corporation. The audit and offline calculators use local data. |
| Rollback | Stop cutover on a failed check. Keep writes paused. Use a verified compatible Worker version for a Worker-only rollback. For data recovery, obtain restore approval, account for post-bookmark changes, restore the approved point, and reconcile commitments, custody and costs before resuming. |

## GitHub publication gate

Prepare the [prerelease body](github-prerelease.md), [changelog](../CHANGELOG.md) and [member guide](member-onboarding.md). After the production smoke tests and desktop installation matrix pass, obtain explicit publication approval. Create `v2.0.2-beta.1` on the exact tested source commit, attach its tested MSI and SHA-256 file, and mark the GitHub release as a prerelease.
