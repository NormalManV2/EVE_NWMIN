# WINTERCORE — Industrial Core Beta 1 release checklist

**Release held.** Application version `2.0.2-beta.1`. Windows Installer product version `2.0.2`.

## Source and Windows preflight

| Check | Result |
| --- | --- |
| Source | Reviewed base `43a7bd69ec34e7c56431a9e18e039acad510df98`. The MSI below qualifies the release changes locally. Record the frozen candidate commit with the rebuild and CI evidence. |
| GitHub Actions | [Verify WINTERCORE run 49932957844](https://github.com/NormalManV2/EVE_NWMIN/actions/runs/49932957844) succeeded for the reviewed base. Exact release-candidate CI is pending. |
| Versions | Existing local MSI packages have product versions `1.3`, `2.0` and `2.0.1`, all with upgrade UUID `71073092-30f9-433d-ac16-41e283f9ca19`. The beta uses `2.0.2` to exceed the existing `2.0.1`. The corporate vendor, upgrade UUID, application icon, settings node, and audit database path are retained. |
| Workspace and pairing | 42 workspace tests and 27 Java tests passed with zero failures or skips. The Java suite used real loopback pairing on local D1 migrated through `0013_readiness_guards.sql`. |
| Worker bundle | Production dry run, staging template dry run, and ignored staging custom domain config dry run passed. |
| Windows MSI | Windows build passed on Java 21.0.13.1 and WiX 3.14.1. The MSI summary specifies x64. Administrative extraction succeeded and verified the launcher targets `NormalManV2.DesktopAudit` and bundles Java 21, SQLite JDBC and the other runtime jars. A disposable extraction ran a SQLite write/read probe on the bundled AMD64 runtime. Authenticode reports `NotSigned`. Windows SmartScreen may warn. |
| Windows acceptance | Use a clean Windows x64 VM or disposable account with no existing user data. Test fresh install, Start menu and launch with no system JDK. Seed a synthetic audit database and preferences in the previous MSI, install the candidate over it, verify a single registered product, and check the database and settings. Test all eight browser links against staging, pair with hosted staging, then uninstall and verify retention of the synthetic data. This installation matrix is pending. |

Local qualification artifact in `build/wintercore-beta1`

- `WINTERCORE-2.0.2-beta.1-windows-x64.msi` (43,438,913 bytes)
- `WINTERCORE-2.0.2-beta.1-windows-x64.msi.sha256`
- SHA-256 `d626089654acb38670037373ba9ff869d036f097e3238ff114c9ddf69192154a`

Record a new build hash and test the exact binary from the frozen commit before release.

## Hosted staging gates

- [ ] Confirm Worker deployment ID, D1 binding, migration status, Cloudflare plan, and headroom with authenticated read-only access.
- [ ] Approve and apply staging migrations and the pinned SDE. Verify snapshot counts, safe retries, and database guards.
- [ ] Configure the separate staging EVE OAuth client and test live manager, member and available outsider accounts, session behavior, skill import and desktop pairing.
- [ ] Run the hosted Rifter and Wolf scenario and resource races using synthetic data.
- [ ] Approve the staging seed and request budget, measure PERF-02, and pass the thresholds.
- [ ] Approve an isolated recovery rehearsal and verify production Worker compatibility where the deployed artifact can be reproduced.

[Staging evidence, workload and gates](staging-acceptance.md)

## Production approval record

This is a provisional approval summary. Complete the open fields and attach staging evidence before requesting production rollout approval.

| Field | Candidate or evidence |
| --- | --- |
| Exact source | Pending frozen release commit and successful CI on that commit. Reviewed base is recorded above. |
| Target | Worker `evenwmin-workspace`, origin `https://nwmin.normalplugins.com`, D1 `evenwmin` (`ce8c1512-fad5-4040-8067-9029e6e1965a`). |
| Current Worker | Last recorded version `7c528c7d-76c1-44c9-9a32-bdcf95e8ea16`. Reconfirm deployment split, reproducible source and migrated-schema compatibility. The production homepage returned HTTP 200 during preflight. |
| Current and pending migrations | Hosted state unverified. Compare the migration ledger against the repository sequence ending at `0013_readiness_guards.sql` and list the exact pending files before approval. |
| Proposed SDE | `20261215T110706Z`, build `3844434`, subject to comparing the current active production snapshot and confirming capacity. |
| Staging results and open findings | Both staging dry runs passed. Staging homepage returned 200 and OAuth login returned 503. Database preparation, hosted workflow, PERF-02, recovery and rollback compatibility are pending. |
| Recovery point and rollout | Record a D1 Time Travel bookmark and Worker version immediately before cutover. Pause new corporate commitments, apply approved migrations, import or confirm the approved SDE, verify the database, deploy the candidate Worker and smoke-test sign-in, pairing, records and workflows before resuming writes. |
| Expected impact | A coordinated pause on corporate commitments while schema, SDE and Worker versions change. Confirm the window and monitoring owner with the corporation. The audit and offline calculators use local data. |
| Rollback | Stop cutover on a failed check. Keep writes paused. Use a verified compatible Worker version for a Worker-only rollback. For data recovery, obtain restore approval, account for post-bookmark changes, restore the approved point, and reconcile commitments, custody and costs before resuming. |

## GitHub publication gate

Prepare the [prerelease body](github-prerelease.md), [changelog](../CHANGELOG.md) and [member guide](member-onboarding.md). After the production smoke tests and desktop installation matrix pass, obtain explicit publication approval. Create `v2.0.2-beta.1` on the exact tested source commit, attach its tested MSI and SHA-256 file, and mark the GitHub release as a prerelease.
