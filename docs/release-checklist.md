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

Remaining evidence is an isolated x64 VM fresh install and launch, a version 2.0.1 upgrade with fixture and preferences retained, all eight browser shortcuts, hosted staging pairing, and an uninstall followed by a retention check. The hosted pairing step requires the separately approved staging OAuth setup. Record the VM Windows version, MSI hash, and test results in the acceptance evidence.

- **Package preflight verified.** Both x64 MSIs share upgrade code `{71073092-30F9-433D-AC16-41E283F9CA19}`. The 2.0.2 upgrade table marks earlier versions eligible. Expected installed product changes from `{75C24D81-94A0-3D5A-963E-32726B4D16A0}` to `{05243C40-7D73-31F1-83EB-D2F9C42418CF}`.
- **VM test inputs prepared.** The verified previous MSI is `build/installer/EVE Mining Audit-2.0.1.msi`, SHA-256 `af679dbb87939f90755b9f1af49725c24ada202f4b2685e6b53d187243347657`. The synthetic fixture is `build/wintercore-beta1/windows-acceptance/mining-audit-fixture.db`, SHA-256 `2587c75f3cdf3081c4d89a450c6d9b0608faa255a83ac37714c67c5c350ae034`. No isolated VM was available for this round.
- **Shortcut endpoints verified.** All eight implemented shortcuts resolved to HTTP 200 on the staging origin, including the departmental query. Click-through from the installed candidate and signed-in module behavior remain pending.

1. Use a disposable x64 Windows VM and a standard test user. Take a snapshot before setup. Copy the frozen candidate MSI and checksum, and the previous `EVE Mining Audit-2.0.1.msi`, into the VM. Run `Get-FileHash .\WINTERCORE-2.0.2-beta.1-windows-x64.msi -Algorithm SHA256` and compare the full hash above. Confirm Java is absent from `PATH` with `Get-Command java -ErrorAction SilentlyContinue`.
2. Install the candidate using `msiexec.exe /i "WINTERCORE-2.0.2-beta.1-windows-x64.msi" /l*v "fresh-msi.log"`. Launch **WINTERCORE** through Start. Check the beta version in the header and that the product appears in Installed Apps for the test user. While it runs, verify the loaded `jvm.dll` path resolves under the product's `runtime\bin\server` directory with `(Get-Process WINTERCORE).Modules | Where-Object ModuleName -eq 'jvm.dll' | Select-Object FileName`.
3. Open **Corporation**, set the workspace URL to `https://workspace-nwmin.normalplugins.com`, and open each of the eight browser shortcuts. Verify the staging origin and intended path or query. Use an authorized staging browser sign-in to validate the destination views, request a desktop pairing code, and connect. Confirm the correct role and order board, then check that the same code is rejected on reuse.
4. Revert to the clean VM snapshot. Install the previous MSI with `msiexec.exe /i "EVE Mining Audit-2.0.1.msi" /l*v "prior-msi.log"`. In the prior desktop app set a recognizable theme and calculator default. In Mining Audit settings, set test corporation `98000001` and use the default database `%LOCALAPPDATA%\EVENWMIN\data\mining-audit.db`. Close the app. In the VM, copy the prepared fixture to that location with the PowerShell below. Reopen the app and choose **Load report**. Expect **Staging Acceptance Pilot**, quantity 42 and estimated tax 21 ISK. Close the app and record the database hash.
5. Run the candidate MSI with `msiexec.exe /i "WINTERCORE-2.0.2-beta.1-windows-x64.msi" /l*v "upgrade-msi.log"` over the previous version. Check for a successful upgrade, one installed product, and only the current Start entry. Open **WINTERCORE** and verify the previous theme, calculator default, saved database path, and synthetic report row. Close the app and compare the fixture data with the backup. Record any expected SQLite metadata changes separately.
6. Uninstall **WINTERCORE** through Installed Apps. Verify the executable and Start entry are gone and the SQLite file still contains the synthetic row. Verify the preference values are retained by reinstalling the candidate in the same test account and opening Settings. Record results and MSI logs. Revert the test VM after recording evidence.

```powershell
$auditPath = Join-Path $env:LOCALAPPDATA 'EVENWMIN\data\mining-audit.db'
if (Test-Path -LiteralPath $auditPath) { throw 'Use a clean VM account with no existing audit database.' }
New-Item -ItemType Directory -Path (Split-Path $auditPath) -Force
Copy-Item -LiteralPath .\mining-audit-fixture.db -Destination $auditPath
```

## Hosted staging gates

- [x] Confirm live staging Worker deployment ID, separate D1 binding, and empty migration inventory with authenticated read-only access.
- [x] Confirm Workers Free and D1 headroom for the staging migrations.
- [x] Apply and verify staging migrations through `0013`. SQLite quick check, foreign-key check, and schema trigger checks passed.
- [x] Approve the three-window Free-plan staging import and verify batch 1. Staging has 30,000 item types in the inactive snapshot. [Import checkpoint and next window](staging-acceptance.md#beta-acceptance-import-estimate)
- [ ] Resume batch 2 after 2026-12-18 00:00 UTC and a fresh account quota check. Complete batch 3 in a separate window, verify all counts and integrity, then activate the pinned release.
- [x] Register the separate staging EVE OAuth application and approve the three staging Worker bindings.
- [x] Configure client credentials and the sole staging manager, NukeCaps. Verified active secret names on staging version `da372813-53f6-4d03-8c9d-7e7fe4d4457b`, HTTP 303 to the EVE authorization endpoint with the exact staging callback, and HTTP 400 from a callback outside a sign-in flow.
- [ ] Verify the sign-in panel at the bare staging homepage. After a purge of that URL, the verification connection still received older HTML than the JavaScript expects. Direct staging sign-in and the Work Orders URL provide an alternate path for live acceptance. [Staging OAuth acceptance](staging-acceptance.md#staging-oauth-acceptance)
- [ ] Verify live manager, member and available outsider accounts, finance restrictions, producer skill import, desktop pairing and code replay rejection, and logout and session expiration. Operator reached the staging callback, which reported an authorization-code exchange failure. [Staging OAuth acceptance](staging-acceptance.md#staging-oauth-acceptance)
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
| Staging results and open findings | Both staging dry runs passed. Staging applied all 13 migrations and passed database integrity and trigger presence checks. Staging OAuth now redirects to EVE, and authenticated role and desktop checks are pending. SDE import, hosted workflow, PERF-02, recovery and rollback compatibility are pending. |
| Recovery point and rollout | Record a D1 Time Travel bookmark and Worker version immediately before cutover. Pause new corporate commitments, apply approved migrations, import or confirm the approved SDE, verify the database, deploy the candidate Worker and smoke-test sign-in, pairing, records and workflows before resuming writes. |
| Expected impact | A coordinated pause on corporate commitments while schema, SDE and Worker versions change. Confirm the window and monitoring owner with the corporation. The audit and offline calculators use local data. |
| Rollback | Stop cutover on a failed check. Keep writes paused. Use a verified compatible Worker version for a Worker-only rollback. For data recovery, obtain restore approval, account for post-bookmark changes, restore the approved point, and reconcile commitments, custody and costs before resuming. |

## GitHub publication gate

Prepare the [prerelease body](github-prerelease.md), [changelog](../CHANGELOG.md) and [member guide](member-onboarding.md). After the production smoke tests and desktop installation matrix pass, obtain explicit publication approval. Create `v2.0.2-beta.1` on the exact tested source commit, attach its tested MSI and SHA-256 file, and mark the GitHub release as a prerelease.
