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

## Hosted gates

| Gate | Status and evidence required |
| --- | --- |
| Isolation and migration | Blocked on hosted rollout. The verified staging UUID and exact origin are in the ignored config. Confirm the deployed marker and binding, then check schema, counts, repeated import, constraints, settlement, and corporation-scoped reads and writes. |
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
