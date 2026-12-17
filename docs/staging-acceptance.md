# WINTERCORE staging acceptance

**NOT READY FOR PRODUCTION RELEASE.** Local preflight completed. The staging D1 database, Worker, and custom domain were provisioned with explicit approval. Hosted acceptance is blocked on database preparation and OAuth setup.

## Industrial Core Beta 1 follow-up

The local beta starts from reviewed master `43a7bd69ec34e7c56431a9e18e039acad510df98`. GitHub verification run 49932957844 passed for that base. The local candidate passes all 42 workspace and 27 Java tests, including loopback pairing. Staging dry runs passed with both the template and ignored custom-domain config.

The ignored config binds only `evenwmin-staging` (`c6f79abc-f9ee-4dcd-aa18-0ec2eceb7e1d`) and differs from the tracked production UUID. The staging homepage returned HTTP 200 and `/auth/login` returned 503. Wrangler had no authenticated session in this run. Live binding, versions, account tier, usage, and hosted migration state are unverified. The three retained SDE artifacts matched the recorded SHA-256 checksums, and the SQL identifies the pinned release and build. No hosted migration, import, OAuth setup, workload, or recovery rehearsal was performed. [Release checklist](release-checklist.md)

Two imports of the retained SQL in a fresh local SQLite database both selected the same snapshot with 54,142 types, 5,164 blueprints, 19,331 activities and 66,015 entries. SQLite quick check returned `ok`, foreign-key check returned no rows, and the migrated schema contained both settlement triggers and the allocation and commitment guards.

## Release baseline

| Check | Evidence |
| --- | --- |
| Local Git | `main` at `61c7ecd5af604b0ed4e1e17307f201bcc887af83`. Tracked files were clean at preflight entry and `.idea/` was untracked. |
| Candidate and CI | Remote `master` at `9f24009b59ca60eac147e0df5d8cfdeab8a3e9b8` is one merge commit ahead. Both commits have tree `7e69ab5bbf8296a927c039265976e8265052ab64`. The merged candidate passed the workspace and Java/pairing CI steps. [GitHub Actions run](https://github.com/NormalManV2/EVE_NWMIN/actions/runs/49924918935) |
| Runtime and dependencies | Local Node 24.24.0, Java 21.0.6. CI uses Node 22 and Java 21. Locked Wrangler 4.173.1, jose 6.3.1, Gradle wrapper 9.8.0. |
| Local migration and SDE | `0013_readiness_guards.sql`. Local SQLite quick check passed. Release `20261215T110706Z`, build `3844434`, has 54,142 types, 5,164 blueprints, 19,331 activities and 66,015 entries. |
| Production Worker | Read-only deployment history shows `evenwmin-workspace` running version `7c528c7d-76c1-44c9-9a32-bdcf95e8ea16` at 100%. Its Git mapping and compatibility with the migrated staging schema remain unverified. |
| Staging inventory | Cloudflare account `NukeCaps` (`03fe1d4ffea910a049b612c2642bf5ec`). Created only the approved D1 database `evenwmin-staging`, UUID `c6f79abc-f9ee-4dcd-aa18-0ec2eceb7e1d`. The production D1 UUID `ce8c1512-fad5-4040-8067-9029e6e1965a` is an exclusion. The staging Worker lookup returned 10007 during preflight. |
| Local verification | 42 workspace tests and 27 Java tests passed with zero failures or skips. Java exercised live loopback desktop pairing. Both Wrangler dry runs passed. The staging dry run used the placeholder template. |
| Staging deployment | `evenwmin-workspace-staging` version `ced5f603-85cd-4b5a-94c8-4b78db5f97f2` deployed from source commit `61c7ecd5af604b0ed4e1e17307f201bcc887af83` with the local staging config. Public DNS returned A records for `workspace-nwmin.normalplugins.com`. HTTPS homepage returned 200 using a publicly resolved address while the local resolver still held the earlier negative result. The OAuth login endpoint returned 503 because EVE sign-in is not configured. Production still reported version `7c528c7d-76c1-44c9-9a32-bdcf95e8ea16` after the deployment. |

The two source files were downloaded from the same verified official release manifest and used to regenerate the import SQL under `workspace/.wrangler/staging-preflight-sde`. Keep these artifacts together when an import is approved. [Official EVE SDE](https://developers.eveonline.com/docs/services/static-data/)

Two successive imports into the separate local readiness D1 database succeeded. The resulting active release, type, blueprint and activity counts matched the baseline. This rehearses local repeatability. The hosted import remains pending.

| Artifact | SHA-256 |
| --- | --- |
| `types.jsonl` | `d9f2d36b5458c1831643174c729fe4b02ee55168dd74d95f86d6730733c9daf7` |
| `blueprints.jsonl` | `eeb235bd28f1de9a91a66fe82a2910d5ba272d9b7a8860d45a319f2fa78b90bd` |
| `catalog.sql` | `3ec24f2707e335a40d986ca44392220131513829d2e637b036a6eea4af819e0a` |

## Approval proposal

1. **Database creation, Worker deployment and custom domain attachment completed.** The ignored `workspace/wrangler.staging.local.jsonc` targets the verified staging UUID and `https://workspace-nwmin.normalplugins.com`. The staging callback is `https://workspace-nwmin.normalplugins.com/auth/callback`.
2. **Separate approval for database preparation and OAuth.** On the staging database, inspect migrations, apply through `0013`, and import the approved pinned SDE. The account plan and import quota still need confirmation. An authorized operator registers a new EVE OAuth client and enters `EVE_CLIENT_ID`, `EVE_CLIENT_SECRET` and `NWMIN_MANAGERS` locally. Use synthetic operational records and record the active staging version and import counts. [Exact rollout commands](deployment.md#staging-setup)
3. **Separate acceptance and recovery approval.** Confirm staging pilot access for a manager, a member and an outside pilot. Approve the workload envelope below, then approve the specific staging bookmark and Worker version before any restore or rollback rehearsal.

Cloudflare lists D1 and Workers allowances for Free and Paid plans. The pinned import contains at least 144,652 base rows before indexes, which exceeds the Free allowance of 100,000 rows written per day. Confirm tier and account headroom before import. On Free, plan a separately reviewed multi-day import with activation last or obtain a separate plan-change approval. Workers Paid starts at US$5/month with included usage and metered overages. Incremental cost may be US$0 on an existing plan with sufficient headroom. The actual plan, available allowances and cost are unverified. No upgrade, paid monitoring or load is proposed for the provisioning step. [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/)

### Beta acceptance import estimate

The retained `catalog.sql` is 22,589,730 bytes. A fresh import is estimated at **259,349 D1 row writes** including the catalog pointer, two item indexes, and 6,412 entries in the partial blueprint-product index. Migrations, pruning an older snapshot, verification reads, and replay can add usage. The SQL skips already-present catalog rows on replay but still checks conflicts and updates the catalog pointer. Capture actual D1 metrics for each operation. If the account already has sufficient Paid allowances, expected incremental cost is US$0. At the published overage rate the estimated first-pass writes alone would cost approximately US$0.26 above the included write allowance. A Free account cannot run the retained import in one day.

The latest probe returned HTTP 200 for the staging homepage and HTTP 503 for `/auth/login`. Authenticated Wrangler reads in NukeCaps confirmed staging version `ced5f603-85cd-4b5a-94c8-4b78db5f97f2` at 100%, the staging origin and marker, and the binding to `c6f79abc-f9ee-4dcd-aa18-0ec2eceb7e1d`.

The operator confirmed Workers Free and authorized staging migrations subject to headroom. Before applying them, the two D1 databases reported 848 rows read, 193 rows written in the preceding 24 hours, and 98,304 bytes stored in total. Staging was empty. All 13 approved migrations applied successfully to the staging UUID. A read-only check confirmed the complete ledger through `0013_readiness_guards.sql`, SQLite quick check `ok`, zero foreign-key violations, and all nine expected allocation, commitment, legacy reservation and settlement triggers. The catalog has zero active rows. Trigger behavior on hosted operational records is still pending.

The operator approved the three-window staging import on Workers Free. The checksum-pinned plan estimates 90,000, 89,890 and 79,458 writes for the data batches, plus one for activation. The batches preserve SQL statement order and retain conflict-safe inserts. Activation is a separate file. The staging database was empty, so older-snapshot cleanup statements were omitted. Local rehearsal verified cumulative counts, zero writes when replaying each data batch, final activation, and approximately 39.1 MB of SQLite storage. [D1 quotas and pricing](https://developers.cloudflare.com/d1/platform/pricing/)

| Batch | Hosted result |
| --- | --- |
| 1 | Verified 2026-12-17 02:03 UTC. 30,000 types, zero blueprints, activities or entries, and zero active catalog rows. Preflight account-wide rolling usage was 1,772 reads, 383 writes and 409,600 bytes stored. The budget included 90,000 estimated indexed writes, 1,000 writes for uncertainty, and an 8,000-write reserve for other activity. The import response was not clean JSON. Read-only verification confirmed the batch and saved the checkpoint without a replay. |
| 2 | Next quota reset 2026-12-18 00:00 UTC (2026-12-17 18:00 CST). Resume only after the shared quota check passes. Rolling 24-hour usage can still include the previous batch immediately after reset. Expected cumulative counts are 54,142 types, 5,164 blueprints, 12,300 activities and zero activity entries. |
| 3 and activation | Wait for a separate quota window. Verify all four cumulative counts and integrity before applying the separate activation statement. |

The manifest, batch SHA-256 hashes, completion checkpoints and resume command are in the ignored `workspace/.wrangler/staging-sde-20261215T110706Z` directory. [Operator runbook](deployment.md#staging-setup)

The post-batch check found all five sampled item names, passed SQLite quick check, and returned zero foreign-key violations. Staging storage was 14,372,864 bytes. The immediate rolling counter still reported 190 staging writes and could not confirm the bulk total. Use the conservative 90,000-write estimate for this window.

The read-only production check found version `a56cd3b9-f6fe-4b7f-8a48-dcebec6e45ac` at 100%. It binds the separate production D1 UUID `ce8c1512-fad5-4040-8067-9029e6e1965a`. Its ledger ends at `0004_industry_operations.sql` and it has no active SDE catalog table. This supersedes the production version recorded in the historical baseline below. Its exact source mapping and rollback compatibility remain unverified.

### Staging OAuth acceptance

The operator registered the staging EVE application and entered its client ID and secret through local Wrangler prompts. Public EVE identity and membership data confirmed **NukeCaps** as a character in NWMIN. That character was configured as the sole staging manager. Verified that all three secret names are active on staging Worker version `da372813-53f6-4d03-8c9d-7e7fe4d4457b` at 100% with the existing isolated staging D1 binding. None of the values were recorded.

The operator reported a branding-only screen on the bare staging homepage. Read-only probes found a cache hit for older HTML missing `commandRefresh` and other IDs required by the served JavaScript. The Work Orders URL and a fresh query-string variant contained the matching elements. The staging sign-in endpoint still returned HTTP 303 and the signed-out finance endpoint returned HTTP 401. For acceptance, start from [direct staging sign-in](https://workspace-nwmin.normalplugins.com/auth/login). After EVE returns to the homepage, open [Staging Work Orders](https://workspace-nwmin.normalplugins.com/?view=orders) in the same browser profile. Bare-homepage acceptance remains open until the exact staging root cache entry is refreshed and the sign-in panel is verified. [Cloudflare single-URL purge](https://developers.cloudflare.com/cache/how-to/purge-cache/purge-by-single-file/)

After the operator purged the exact staging homepage URL, the bare root still returned the older document from the verification connection, including with a revalidation request. The Work Orders and cache-busted URLs returned HTML with the expected bootstrap IDs. No live NWMIN session was recorded at the first recheck, so NukeCaps's Financial access still requires a completed EVE sign-in and a browser check.

The operator reached the staging callback and received “EVE sign-in failed. Please try again.” A fresh callback was observed at 02:41 UTC on December 17 with HTTP 503 and a normal Worker execution outcome. The Worker returns that message during the authorization-code exchange, before EVE character membership and manager checks. The 503 path covers a failed outbound request or timeout, a provider 429 or 5xx response, or an unreadable response. Public probes confirmed the staging callback URI, secure state cookie, and EVE discovery metadata for the token endpoint and Basic client authentication. The public token endpoint returned 401 to an unauthenticated probe. The specific failure from the staging Worker remains unverified. No credentials, codes, or callback URLs were retained.

| Check | Evidence to record |
| --- | --- |
| Redirect and callback | Verified HTTP 303 to the EVE authorization endpoint with the exact staging callback and a state parameter. A callback outside a sign-in flow returned HTTP 400. A successful callback still requires an EVE sign-in by the operator. |
| Roles and membership | Use separate browser profiles. Sign in as an approved manager, an ordinary NWMIN member, and an outsider if available. The manager and member can access the board. The finance endpoint returns 200 for the manager and 403 for the member. The outsider is denied. Record only roles and outcomes. |
| Producer skills | As a test member who has joined Producers, use **Import skills** and authorize the same pilot. The staging EVE application must grant `esi-skills.read_skills.v1`. Verify the displayed skill summary after returning to staging. |
| Desktop pairing | In the Windows test copy, set the Corporation URL to the staging origin. Generate a pairing code from the signed-in staging browser, enter it within 90 seconds, and verify the expected desktop role. Try the same code in a second test instance and verify rejection. Try a fresh code after 90 seconds to check code expiration separately. |
| Desktop navigation | Open all eight shortcuts from the installed desktop candidate. Verify the target stays on the staging origin and reaches the expected module. Direct HTTP preflight already resolved all eight destinations. |
| Logout and expiration | In the same browser profile, sign out and verify the board endpoint returns 401. Test natural session expiration with a separate session retained past its eight-hour lifetime and check that it also requires sign-in. Record the expiry and logout checks separately. |

Acceptance evidence excludes credentials, character IDs, access tokens, browser cookies, callback codes, and pairing codes.

## Hosted gates

| Gate | Status and evidence required |
| --- | --- |
| Isolation and migration | Live isolation, migrations through `0013`, integrity, and trigger presence verified. Snapshot counts and replay, operational constraints and settlement, and corporation-scoped reads and writes still need hosted acceptance. |
| Live EVE SSO and desktop | Blocked. A real authorized operator must sign in with the three roles. Check callback handling, single-use pairing, expiration and revocation, then exercise a real staging desktop session. Coordinate membership revalidation without changing live corporation membership solely for the test. |
| Industrial workflow | Blocked. Run the Rifter workflow through settlement and expenditure, record custody in Stock, and reserve for Wolf. Check repeated conversion and completion, competing stock and blueprint reservations, stale revisions, rollback of rejected allocations and reconciliation. |
| PERF-02 | Blocked. No hosted latency, CPU, D1 row counters or error rates measured. |
| Recovery and version compatibility | Blocked. Record staging Worker version and D1 bookmark, verify recovery of synthetic balances, blueprint capacity, projects, assignments, commitments and costs, and reconcile writes after the bookmark. Test the identified production Worker version on staging only if an authorized reproducible artifact is available. |
| Browser and monitoring | Blocked. Verify hosted navigation, keyboard access, responsive layout, role restrictions and expired sessions. Inspect Cloudflare usage and errors, HTTP 429/503, ESI failures, stale quotes, reservations and custody disputes. Exclude credentials and sensitive payloads from evidence. |

## Proposed hosted performance envelope

Seed 50 producer profiles, 20 active projects, 250 active orders, 250 proposals, 2,000 stock records and 1,000 blueprint records in staging. Use official SDE recipes and a disposable Revelation project per timed proposal-generation attempt. Keep seed writes outside the request cap and approve their separate D1 write budget first.

- Measure the Command Center, inventory, projects, attention queue, department workload, activity, orders, Revelation allocations and report, advanced plan, and proposal generation. Label first-after-idle and warm samples separately. Record sample count, median and p95 latency, bytes, attributable CPU, D1 rows and binding calls, subrequests, throttling and errors. Use Cloudflare metrics and D1 response metadata where available. Mark missing measurements explicitly.
- Proposed limits are 300 timed Worker requests, an average of at most two requests per second, and concurrency stages of one, two and four. Start with sequential smoke checks. Collect 20 warm samples per operation where the cap allows. Use a fresh synthetic case for writes and separate retry checks. Run no ESI refreshes during the measured workload. Stop on unexpected 429/503, resource-limit errors, invariant failures or cost headroom exhaustion.
- Proposed latency gates are warm p95 at or below 1 second for reads and 3 seconds for advanced planning and generation. Require zero unexpected errors and no resource-limit violations. Require measured CPU and subrequests below 80% of the confirmed plan or configured cap. On Workers Free this implies 8 ms CPU and 40 subrequests per invocation. Confirm the actual account plan and thresholds before load testing. Local SQLite timings are preflight evidence only. [Worker execution limits](https://developers.cloudflare.com/workers/platform/limits/) · [D1 execution limits](https://developers.cloudflare.com/d1/platform/limits/)

Existing manual Stock receipt remains the operating procedure. Confirm Cloudflare access, plan and available quota before approving staging database preparation. Production release requires its own decision after the hosted gates pass.
