# WINTERCORE — Industrial Core Beta 1 release checklist

**Release held.** Application version `2.0.2-beta.1`. Windows Installer product version `2.0.2`.

The preflight evidence below identifies the frozen PR #3 source and MSI. Independent audit Groups A through C and checkpoint 1 change the Worker, browser assets and database schema through migration `0017`. The successor candidate requires fresh CI on the exact source, a rebuilt MSI with a new hash, and the installer and hosted acceptance matrices. Include the financial role matrix, cancellation and correction history, allocation recovery at scale, and concurrent budget approval and proposal conversion in staging acceptance. The approved staging import continues under its existing checkpoint and authorization. [Independent audit remediation](independent-audit-remediation.md)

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

### Group D release gates

The local candidate includes additive migration 0018. Fresh and populated 0017 upgrade checks passed locally. Private browser acceptance verified linking and conversion for all seven categories, historical receipt reconciliation, downstream reservation and custody-gated closure. Confirm migration compatibility on the hosted release candidate. Verify category mapping and controls, structured receipts, competing and repeated submissions, historical adjustment attribution, discrepancy resolution, guarded reversals and a downstream reservation on the approved hosted environment. Preserve the independent financial role matrix and the staging SDE import checkpoint. Hosted acceptance, successor installer validation and production approval remain pending. [Group D custody evidence](independent-audit-remediation.md#group-d-custody-checkpoint)

### Application checkpoint release gates

The local application candidate with migration 0019 passed 66 workspace tests, 36 Java 21 tests, both Worker dry runs, and fresh and populated 0018 upgrade checks. On the authorized hosted candidate, measure PERF-02 and verify pagination, delta recovery, authorization changes and legacy desktop compatibility under representative load. Keep the current staging SDE import checkpoint. [Scalability and reliability evidence](independent-audit-remediation.md#application-scalability-and-desktop-reliability)

### Release engineering checkpoint

- [x] Verify WC-18 locally with the pinned full SDE, exact content checks, retry recovery, quota failure cases, separate activation and retained snapshot rollback.
- [x] Rebuild the Windows x64 MSI and verify the application and product versions, upgrade code, per-user shortcut metadata, unsigned status, bundled Java and synthetic SQLite. Preserve the candidate MSI and checksum evidence together.
- [ ] Freeze the reviewed source, obtain authorization to push it, run **Verify Windows installer** on its exact SHA and retain the workflow ID, Java results, MSI checksum and metadata. The existing frozen MSI and earlier PR CI belong to an older tree.
- [ ] Test the artifact in a disposable Windows profile. Install and launch from the Start menu, confirm the bundled runtime, record synthetic preferences and mining records, upgrade from the supported 2.0.1 predecessor, verify retention and launch, then uninstall and reinstall. Verify same-version deployment behavior separately if replacing a 2.0.2 build.
- [ ] Obtain staging-specific approval, confirm account and binding read-only, preserve the verified staging import checkpoint, reconcile the next batch, and check quota and storage. Apply approved migrations or a Worker deployment only when their scope is authorized. Follow the hosted OAuth, custody, pairing and performance checks. [Staging entry procedure](staging-acceptance.md#release-engineering-entry)
- [ ] Record PERF-02 hosted measurements, rehearse recovery and rollback, and request production rollout and publication approval separately.

WC-01–WC-18 and WC-20 have local verification. WC-19 has local packaging and runtime evidence with hosted CI and the Windows installation matrix pending. The production release remains held. [Release engineering evidence](independent-audit-remediation.md#release-engineering-and-deployment-reliability)

### Candidate freeze gates

- [x] Review release inputs and freeze the intended remediation on `remediation/wintercore-audit`. Record its exact commit and tree in `build/wintercore-freeze/candidate.json`.
- [x] Pass 72 workspace and 36 Java tests without failures or skips, both Worker dry runs, fresh and populated migration checks, and complete pinned import verification.
- [x] Confirm the retained local unsigned MSI checksum and desktop input fingerprints. CI still needs to produce its own MSI for the frozen SHA.
- [x] Record authenticated read-only staging metadata, quotas, SDE counts and secret-name readiness. Public sign-in and functional acceptance stay blocked by route isolation and credential rotation.
- [x] Push the authorized frozen commit `5c779a7912d51ec3a13f17e2e5727d6511f107ff` to `remediation/wintercore-audit` on `origin`. Windows CI passed on that SHA with 36 Java tests, zero failures, zero errors and zero skips. PR #3 remains unmerged. [Windows installer run 50183016032](https://github.com/NormalManV2/EVE_NWMIN/actions/runs/50183016032)
- [ ] Execute the disposable Windows install, upgrade, functional, uninstall and reinstall matrix. [VM procedure](deployment.md#disposable-windows-procedure)
- [x] Remove the exact conflicting staging route under its narrow authorization. Confirm both Custom Domains, deployed Worker versions and D1 bindings are unchanged, and match anonymous API requests to each intended Worker. [Isolation evidence](staging-acceptance.md#staging-isolation-and-containment-checkpoint)
- [ ] Complete manual staging OAuth credential rotation and stage the replacement in an undeployed staging version. Verify binding names and obtain separate authorization before deployment. Recheck quota before approving any SDE recovery or writes. [Containment and quota](staging-acceptance.md#manual-credential-containment-and-secret-preparation)
- [ ] Perform hosted identity, custody, reliability, PERF-02 and recovery acceptance, then obtain separate production and publication approval.

### OAuth successor candidate

- [x] Incorporate the verified `fetch_redirect_error` correction in the successor to `5c779a7912d51ec3a13f17e2e5727d6511f107ff`, retaining scope-free ordinary sign-in and explicit skill import. Staging version 9 is a separate diagnostic Worker on migration 0013. [OAuth evidence](staging-acceptance.md#version-9-hosted-sign-in-and-successor-acceptance)
- [x] Pass 80 workspace and 36 Java 21 tests, live loopback pairing, fresh D1 and populated SQLite upgrade checks, and both Wrangler dry runs. Store the exact local successor commit and tree in the local freeze receipt.
- [x] Revalidate the retained unsigned MSI checksum and all 51 recorded source fingerprints, including the Windows workflow. The package is suitable for disposable VM testing with identical desktop inputs. Run 50183016032 still attests only the original commit. Do not relabel its MSI as a build of the successor.
- [ ] Obtain authorization to push the exact successor SHA. Run **Verify Windows installer** for that SHA to collect current Java, pairing, MSI and fingerprint evidence. Verify **Verify WINTERCORE** against the successor in the PR, including the real Workers runtime suite, both dry runs, and the Java pairing job. Record the actual checked-out revision for each run.
- [ ] Complete the Windows VM matrix, authorized staging migration and pinned SDE recovery, successor deployment, role-based OAuth and desktop pairing acceptance, hosted industrial custody, PERF-02 and recovery. Obtain explicit production and publication approval.

### Frozen candidate Windows CI evidence

GitHub Actions run `50183016032`, attempt `1`, job `154760572904` and artifact `17176886453` correspond to commit `5c779a7912d51ec3a13f17e2e5727d6511f107ff`. The developer workstation verified the downloaded ZIP against the Actions SHA-256 digest `543fe1a1d20ed8d8a1bd653a374faaf131c9783f65944c253e6f77aa9cbba35d`. All 10 JUnit XML reports reconcile to the installer evidence and all 51 source fingerprints match the authorized commit, including expected Windows line-ending conversion in 47 files. [GitHub artifact](https://github.com/NormalManV2/EVE_NWMIN/actions/runs/50183016032/artifacts/17176886453)

Use the **CI-generated** unsigned x64 `WINTERCORE-2.0.2.msi`, SHA-256 `391ae48f41c4d1db7d0ef0d1e9457ebe5e650c586b391dc28ff5a7dacdae0eda`. MSI version `2.0.2` wraps application version `2.0.2-beta.1`. The upgrade code remains `{71073092-30F9-433D-AC16-41E283F9CA19}`. CI passed administrative extraction, bundled Java and synthetic SQLite checks. Independent read-only inspection confirmed the MSI identity, architecture, signature state, per-user scope and Start menu flag.

The local VM handoff is in `build/wintercore-ci/50183016032/vm-handoff`. It holds the CI MSI, supported 2.0.1 predecessor, both installer checksums, Windows evidence and redacted run provenance. The interactive VM matrix remains pending. Hosted staging acceptance remains blocked. [VM procedure](deployment.md#disposable-windows-procedure) · [Staging changes awaiting approval](staging-acceptance.md#staging-changes-awaiting-separate-authorization)
## Web beta release gates

- [ ] Approve the bounded production maintenance window. Verify isolation, recovery, the 0004 baseline, and Paid headroom before dispatching only migrations 0005–0006 and the pinned inactive import. Verify exact contents and reopen the existing production Worker after compatibility checks.
- [ ] Run Verify WINTERCORE on the exact frozen beta successor. Require workspace tests, Java and local pairing, and both Worker dry runs. Retain the existing Windows installer artifact and build evidence. Windows installation, hosted desktop acceptance and MSI publication remain deferred.
- [ ] Obtain approval and verify the beta-enabled staging version on migration 0019 and pinned SDE build 3844434. Check EVE membership, the board, planning, catalog and direct server denials using both manager and member roles. Follow [the web beta acceptance matrix](staging-acceptance.md#web-beta-acceptance).
- [ ] Record the hosted producer handoff, costly stock-name scan and broader performance limitations as open risks. Beta traffic may proceed only within the tested server-enforced scope and after explicit acceptance of those risks.
- [ ] Obtain separate production cutover approval for migrations 0007–0019, snapshot activation, exact beta Worker upload and deployment, and focused production smoke. Keep desktop artifacts outside web publication.
