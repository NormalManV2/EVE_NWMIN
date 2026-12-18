# WINTERCORE browser workspace

Industrial Core Beta 1 is version `2.0.2-beta.1`. See the [member guide](../docs/member-onboarding.md) and [release checklist](../docs/release-checklist.md).

One Cloudflare Worker serves the browser interface and the API used by both clients. D1 stores orders, activity, change counters and hashed session identifiers. The local desktop audit database, personal calculator settings and EVE mining credentials stay on the desktop.

## Run locally

Use Node.js 22.19 or later and npm. Run these commands from the `workspace` directory.

```powershell
npm ci
npm test
npm run check
npm run dev
```

The last command applies migrations to a local D1 database and starts a loopback-only preview at [127.0.0.1:8787](http://127.0.0.1:8787). Keep it running while testing. Choose **Preview as manager** in one browser profile and **Preview as member** in another. These two fictional characters share a local board. Preview login lives in `src/preview.js`. Wrangler deploys `src/worker.js`, which requires EVE sign-in.

The desktop defaults to [NWMIN](https://nwmin.normalplugins.com). To test locally, open **Corporation**, enter the preview URL, and choose **Pair desktop** on the local site. Copy the code to the desktop and press **Connect**. Try submitting a request as the member and approving it as the manager. The previous default preview addresses on port 8787 revert to NWMIN on restart. Other saved URLs are retained. Set `EVENWMIN_URL` to override the saved URL for development.

To run the Java integration test while the preview is running, use a second PowerShell window at the project root. The test uses the preview's two fictional characters, creates two local orders, checks conflicting claims and compares activity history across clients. It only connects to the loopback address.

```powershell
$env:EVENWMIN_PREVIEW_PORT = '8787'
.\gradlew.bat test --tests NormalManV2.WorkspaceClientTest --rerun
Remove-Item Env:EVENWMIN_PREVIEW_PORT
```

## Configure NWMIN on Cloudflare

The Worker configuration sets the custom domain and public origin to `nwmin.normalplugins.com`. Cloudflare provisions DNS and HTTPS when the Worker deploys. Use the Cloudflare account that manages `normalplugins.com`. Run these commands from the `workspace` directory.

1. Run `npm ci`, then `npx wrangler login` and `npx wrangler d1 create evenwmin`. Set the `database_id` in `wrangler.jsonc` to the resulting UUID.
2. Run `npx wrangler d1 migrations apply DB --remote`. Run `npm test` and `npm run check` before deploying.
3. Run `npx wrangler deploy` to create the Worker and connect its custom domain. Verify `nwmin.normalplugins.com` under **Workers & Pages → evenwmin-workspace → Settings → Domains & Routes**.
4. Register a web application in the [EVE Developer Portal](https://developers.eveonline.com/applications). Use `https://nwmin.normalplugins.com/auth/callback` as the callback URL. Enable `esi-skills.read_skills.v1` for the optional producer import. Ordinary workspace sign-in requests identity with an empty scope. Use a separate registration for the desktop mining audit.
5. Set each value using the prompts below. For `NWMIN_MANAGERS`, enter a comma-separated list of the EVE character IDs authorized to approve orders. Set at least one manager before inviting members. Keep the client secret in Cloudflare.

```powershell
npx wrangler secret put NWMIN_MANAGERS
npx wrangler secret put EVE_CLIENT_ID
npx wrangler secret put EVE_CLIENT_SECRET
```

6. Test sign-in with a manager and an ordinary NWMIN character. Verify approval permissions and desktop pairing. Confirm that an outside character is denied access before sharing the URL.

See [Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/), [D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/) and [EVE SSO](https://developers.eveonline.com/docs/services/sso/).

## Access and synchronization

The server validates the signed character identity and checks public ESI membership at login and on the first authenticated request after 15 minutes. ESI caching may delay membership changes. Browser and desktop sessions expire separately after eight hours. Signing out ends the current session. The desktop stores its session in memory.

The only enabled corporation is NWMIN, ID `98791779`. The server derives the corporation and role from the verified session and workspace policy in `src/auth.js`. Orders use a compound corporation and order key. To onboard another corporation, add its own manager configuration and branding and extend the isolation tests. All active members of a corporation can see its orders and notes.

Members can claim or release available work and advance their assignments. Requesters can withdraw pending requests. Managers approve requests, dispatch work, override handoffs and cancel open orders. A manufacturing order can have several production batches and one subsequent shipment.

## Producers program

Open **Producers program** from the board. Members join explicitly, share a manual skill list, and can leave at any time. Leaving deletes the profile and removes eligibility for future assignments. Previously assigned work stays on the board and can be released.

Opted-in pilots can authorize a one-time import for the same character. It replaces the skill snapshot with active levels in Production, Science and Resource Processing and any other trained skills named in corporation pools. Re-import after new PI or hauling requirements are added. The import uses the existing `esi-skills.read_skills.v1` scope and discards the EVE tokens. Manual edits mark the snapshot as self-reported. Members see their own skills and eligibility. Managers see the corporation roster and each producer's workload.

Managers define pools by entering every minimum skill and level. In **Producers program**, select a job and review pilots against the required pool. The comparison shows missing information and reported levels below the minimum. Pilots can publish their base system, simultaneous job capacity and availability expiry in UTC. Existing participants have unspecified capacity until they set it. Managers can filter by base, free slots and availability through the deadline.

For split manufacturing, assign part of the remaining quantity to each pilot. Each unfinished batch occupies one slot. Releasing it returns the units for reassignment. The order becomes ready for pickup once the entire requested quantity is finished. Mining and refining runs use a single producer. Refiners record the actual output before releasing the shipment.

## Materials, collection and settlement

1. Use **New order** on the browser board to choose a work type and optional required pool. Enter locations, total required materials and the original ISK estimate. A PI collection also names the planet, customs office and receiving pilot. Set the repeat interval to zero for a one-time pickup.
2. Managers maintain counts in **Stock**. The requester or a manager selects **Reserve available stock** on an open request or production job. Allocated units become unavailable to other orders. Cancellation releases them and completion deducts them from stock. Top up the reservation after another delivery if needed.
3. Select the order in **Corporation** on the paired desktop and open **Materials shortfall**. The calculator uses total requirements and the order's allocation. Quote the missing quantities in the Market Calculator or export them to Multibuy.
4. Use **PI collections** to review pickups by system and UTC date. The requesting operator marks the batch ready, the hauler claims the shipment and marks delivery, and the receiving pilot records what arrived. Confirmation creates the next approved pickup for a recurring order, using the later of the old deadline and receipt time as the starting point. Cancel the open pickup to end the series.
5. To carry an existing desktop estimate into a new order, enter the batch in **Production**, then choose **Corporation → Order from Production estimate**. The order keeps the batch quantity, materials cost, installation, other costs, sales fees and gross sale proceeds. After completion, the requester or a manager can **Record actual costs** in the browser, including hauling. The order displays line-by-line differences and profit against the saved estimate.

Apply all pending D1 migrations before deploying the updated Worker. Local preview accounts support manual skills. EVE skill imports require a signed-in character on the configured live workspace.

Active clients check for changes every 30 seconds and after actions. The API returns the authorized actions for each order. A revision check prevents conflicting claims. If a connection fails during a submission, refresh and check the board before submitting again.

## Load the shared EVE item catalog

From the `workspace` directory, download the complete `types.jsonl` and `blueprints.jsonl` tables using the same Tranquility release manifest. The release identifier distinguishes successive exports with the same build number. [EVE static data documentation](https://developers.eveonline.com/docs/services/static-data/)

```powershell
$release = Invoke-RestMethod 'https://sde.evetech.net/tranquility/latest/'
$itemFile = ".wrangler/types-$($release.release).jsonl"
$blueprintFile = ".wrangler/blueprints-$($release.release).jsonl"
$sqlFile = ".wrangler/catalog-$($release.release).sql"
npx wrangler d1 migrations apply DB --local
Invoke-WebRequest -UseBasicParsing $release.tables.types.jsonl.url -OutFile $itemFile
Invoke-WebRequest -UseBasicParsing $release.tables.blueprints.jsonl.url -OutFile $blueprintFile
node scripts/import-sde.js $release.buildNumber $itemFile $sqlFile $blueprintFile $release.release
npx wrangler d1 execute DB --local --file $sqlFile
npx wrangler d1 execute DB --local --command "SELECT release, build, (SELECT count(*) FROM sde_types WHERE snapshot=c.snapshot) AS types, (SELECT count(*) FROM sde_blueprints WHERE snapshot=c.snapshot) AS blueprints FROM sde_catalog c"
```

Compare the active release and row counts with the importer output. To retry, run `d1 execute` again with the same generated file. The importer stages a content-addressed snapshot and activates it only after all its rows are present. Once a combined release is active, an older release or a legacy item-only file cannot replace it. The legacy three-argument command still supports item-only initialization. Use `--remote` for an authorized production migration and import. [Wrangler D1 file imports](https://developers.cloudflare.com/d1/best-practices/import-export-data/)

Signed-in members and paired clients can call `GET /api/items?id=587`, `GET /api/items?name=Rifter`, or `GET /api/items?q=Rif`. The response contains `build` and `items`. Exact names ignore case and return all matching IDs. Prefix search returns up to 20 published types. An empty catalog returns `build: null` and an empty result list. Browser order entry uses these prefix suggestions and continues to accept custom build descriptions.

## Blueprint Library

Open **Blueprint Library** from the order board. Search the corporation inventory by name, type ID, location, notes or custodian ID. Filter by original or copy and by availability. The static catalog supports blueprint name or type ID and can find blueprints for a manufactured item by its exact name or type ID. **Details** shows base activity durations and requirements. Use **Check availability** to compare requested runs with available records for the selected activity.

Managers can register a blueprint from a catalog result, then edit or archive it from the inventory. Use one record per copy with a positive remaining-run count. Use quantity to group identical originals in the same location and status. Record reaction formulas as originals. Optional custodians use EVE character IDs and must belong to the corporation when assigned in production. The SDE production limit is displayed as reference data. Copy run counts can exceed the base limit through invention modifiers. [EVE copying rules](https://support.eveonline.com/hc/en-us/articles/203210602-Copying) · [EVE decryptors](https://support.eveonline.com/hc/en-us/articles/203270631-Decryptors)

| Endpoint | Purpose |
| --- | --- |
| `GET /api/blueprints?q=Rifter` | Search official blueprint definitions by name or type ID. |
| `GET /api/blueprints?productId=587` | Find blueprints by output. Defaults to manufacturing. Set `activity=reaction` or `activity=invention` for those outputs. |
| `GET /api/blueprints/691` | Read the definition, release and activity materials, outputs, skills, durations and probabilities. |
| `GET /api/blueprints/691/availability?runs=5` | Compare licensed runs with available corporation records. Set `activity` for reaction or invention. `availableRuns` is null when an eligible original has unlimited licensed runs. |
| `GET /api/blueprint-inventory` | List active corporation records with optional `q`, `kind` and `status` filters. |
| `POST /api/blueprint-inventory` | Register a corporation record as a manager. |
| `POST /api/blueprint-inventory/{id}` | Update a corporation record as a manager using its current `revision`. Send `operation: "archive"` and `revision` to archive it. |

The search and inventory lists return `nextOffset` when another page is available. Availability reflects manually recorded blueprint status and licensed runs. It does not reserve runs or determine whether a facility or pilot can execute a job.

## Production Planner

Open **Production Planner** from the order board. Search the item catalog, choose a target and quantity, then calculate. Expand the dependency branches to see shared production requirements. In the consolidated table, choose an item-specific sourcing strategy or a different published recipe and calculate again. The clock totals are base activity seconds across all runs.

| Strategy | Behavior after stock allocation |
| --- | --- |
| Produce internally | Expand a manufacturing or reaction recipe. If none is supported, report the item as an external requirement. |
| Purchase externally | Propose procurement without expanding a recipe. |
| Inventory only | Use recorded available stock and report any unmet demand. This strategy uses stock even when the general stock option is off. |
| Treat as terminal | End expansion and report the remaining raw or external material requirement. |

The authenticated `POST /api/production-plan` endpoint returns the graph, recipe details, consolidated requirements, blueprint coverage and warnings in one response. For example:

```json
{
  "typeId": 587,
  "quantity": 5,
  "defaultStrategy": "produce",
  "useStock": true,
  "assumedME": 0,
  "overrides": [
    { "typeId": 587, "strategy": "produce", "blueprintTypeId": 691, "activity": "manufacturing" },
    { "typeId": 34, "strategy": "terminal" }
  ]
}
```

`maxDepth` defaults to 12 and accepts values from 1 to 16. `maxNodes` defaults to 300 and accepts values from 1 to 500. Use JSON integers for IDs and quantities. Each `requirements` row has a type ID. `consolidated` lists the type IDs for intermediates, terminal requirements, stock allocations and shortages. A requirement's `productionId` links to a `production` row, whose materials connect back to requirements by type ID. `shortage` is gross demand after stock, while `unresolvedQuantity` is the portion left without any source by the selected strategy. `complete` describes whether the calculation finished, `supplyComplete` is false when an inventory-only requirement is uncovered, and `blueprintsReady` indicates whether owned blueprints cover modeled runs. Graph errors return `complete: false` and structured `issues`. No plan changes corporate stock, reserved materials, blueprints or orders.

### Advanced job plans and valuation

Leave **Propose jobs and estimate costs** enabled. Open **Job and costing parameters** to choose per-activity facilities or producer pools and set run limits, assumed skill levels, fees and prices. Enter an explicit sales tax assumption and selling price for profitability. The **Schedule** view separates the theoretical critical path from a capacity-constrained estimate. Known unscheduled jobs show the blocking resource. The **Costs** and **Profitability** views show unavailable values when inputs are missing. In **Make or buy**, a purchase override recalculates the existing graph. Quoted savings exclude delivery and may depend on missing blueprint or producer capacity.

Managers use **Manage facility profiles** to enter operating capability, security classification, available lanes, modifiers and scoped rig rules. Rig rows use base percentages and a separately entered security multiplier. Each rig row names the blueprint type IDs it applies to. Enter current service capability manually. The planner does not infer rigs, service access, regional security or sovereignty from a structure name.

**Refresh ESI reference data** loads adjusted and average prices and system indices into the shared cache. To use regional bid and ask values, enter a region ID and refresh a quote for each desired type ID. Manual prices can be entered as `type ID, manual, buy bid, sell ask, acquisition, replacement, adjusted`. A manual column overrides the procurement quote for that type. Acquisition is what the corporation paid for allocated stock. Replacement uses a supplied replacement value or the selected quote. Projected cash excludes allocated stock value. Blank values mean unknown. An explicit `0` represents a known zero-cost estimate.

The existing plan endpoint accepts an optional `advanced` object with `facilityIds`, `pools`, `maxRunsPerJob`, `assumedTE`, `skills` (`industry`, `advancedIndustry`, `reactions`) and `costs`. Costs accept decimal strings, `prices` by type ID, `marketMethod`, `marketRegionId`, `inventoryBasis`, `allowStale`, `systemIndices`, `alpha`, `extraExpenses`, `blueprintSourcingCost`, `salePrice`, `salesTax` and `brokerFee`. System index overrides are fractions, such as `"0.05"` for 5%. Fee rates and facility reductions are percentages. Proposed jobs are limited to 500 jobs and 10,000 material lines per plan. Replies carry `jobs`, `schedule`, `facilityProfiles`, `costs` and the original graph. Jobs contain prerequisite recipe IDs, which link to the plan's production groups and their job IDs.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/production-facilities` | List manual profiles for the signed-in corporation. |
| `POST /api/production-facilities` | Register a facility as a manager. |
| `POST /api/production-facilities/{id}` | Edit a manual profile with its current revision. |
| `GET /api/industry-reference` | Read reference data freshness and synchronization timestamps. |
| `POST /api/industry-reference/refresh` | Refresh expired market reference prices and system indices with ESI. |
| `POST /api/industry-reference/market-quote` | Refresh a public regional snapshot using numeric `regionId` and `typeId`. |

## Corporate Projects

Open **Corporate Projects** from Operations. Create a manual project or use **Create project draft** on a calculated Production Planner result. Manual projects can name multiple targets and materials by EVE type ID. Industrial drafts store the recalculated plan and SDE release. Use **Import proposed job drafts** to create task drafts with prerequisites from the selected advanced plan. Add manual tasks for procurement, logistics, and other work.

The usual lifecycle is **Draft → Planning → Pending approval → Approved → Active → Completed → Archived**. An active project can go on hold. Corporation managers can cancel an open project, and can return a held or approved project to planning for scope changes. Reopening clears the current approval and retains its history. Managers approve the selected revision and an explicit ISK budget. The project manager, workspace managers and assigned members have the actions shown for their roles.

**Calculate candidate** uses the saved planner inputs and a new quantity or replacement inputs. Review the material, recipe, capacity, duration and cost changes in **Production plan**. Apply the candidate while the project is in planning and submit it again for approval. In **Tasks**, cancel superseded manual drafts or carry unfinished imported tasks forward with a review note. Completed work and linked orders stay in the history.

Managers can **Link order** on an active project's unused task after its prerequisites are complete. Match an existing manufacturing, mining, planetary, or hauling order with the same unambiguous catalog item and exact quantity. Continue assignment, delivery, receipts, reservations, and linked actuals in Operations. Use a separate expense only for an expenditure outside the linked order and task costs already recorded. Work orders continue to own all confirmed stock reservations in this milestone. The **Resources** view keeps proposed stock, confirmed reservations, expected deliveries and completed requirements separate.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/projects` | List corporation projects with optional `status` and `offset`. |
| `POST /api/projects` | Create a draft with manual targets or `plan` containing Production Planner inputs. |
| `GET /api/projects/{id}` | Read scope, plans, tasks, order links, status, financials, resource balances, and the latest activity. |
| `POST /api/projects/{id}` | Edit scope during draft or planning. |
| `POST /api/projects/{id}/status` | Change status. Approval uses `approvedBudget` and `planRevision` (null for manual scope). |
| `GET /api/projects/{id}/plans/{version}` | Read an immutable plan revision. |
| `POST /api/projects/{id}/plans/recalculate` | Store a candidate using `quantity` or full `plan` inputs. |
| `POST /api/projects/{id}/plans/apply` | Select the reviewed `planRevision` in planning. |
| `POST /api/projects/{id}/tasks` and `/tasks/import` | Create a manual task or import job drafts. |
| `POST /api/projects/{id}/tasks/{taskId}` | Edit task scope or use `operation` of `progress`, `cost`, `link_order`, or `carry_forward`. |
| `GET /api/projects/{id}/activity` | Read activity, optionally with `taskId` or a `before` revision cursor. |
| `POST /api/projects/{id}/notes` and `/expenses` | Add a note, record an expense, or void an expense with `voidId` and a reason. |

Updates include the latest project `revision`. A conflict means the current state should be reloaded before resubmitting. Plan revisions are separate from the project write revision.

### Project resource allocations

Open a project's **Allocations** view after approval. Use **Reserve** or **Propose** for an individual stock type, or **Reserve stock in bulk** for up to 30 distinct lines. Include a reason and confirm. The partial option commits only the available quantity and displays the unfulfilled remainder. The Blueprint Library shows physical originals and licensed copy runs held, usable and consumed. The Stock dialog shows work order holds, project holds and count adjustment history.

Use **Transfer** to move one existing stock reservation to an eligible linked work order with a matching material requirement. A transfer retains the same commitment and moves the entire line. An order receipt consumes it. Cancelling the order releases it to corporation stock. To settle a project-owned reservation, first record fulfillment on the associated task. A stock commitment for a linked work order settles through that work order, and a blueprint original releases back into usable capacity after fulfillment. Cancel or close a project to release its project-owned holds. To lower a stock count below a commitment, resolve the conflicting hold first and record the reason for the corrected count.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/projects/{id}/allocations` | Preview current stock and blueprint capacity, read active and consumed allocations, and report coverage and conflicts. |
| `POST /api/projects/{id}/allocations` | Use `reserve`, `propose`, `resize`, `release`, `transfer`, or `consume`. Send a UUID `requestId`, project `revision`, selected `planRevision` (null for manual scope), and a reason. |
| `GET /api/projects/{id}/allocations/history` | Read append-only allocation activity, optionally with a `before` sequence cursor. |
| `GET /api/stock/history` | Read recent stock count adjustments. |

For a new reservation, `items` contains stock entries with `kind: "stock"`, `typeId`, `quantity`, and `purpose`; provide `stockName` when there is more than one matching physical entry. Blueprint entries use kind `original` or `copy`, a `blueprintId`, and the same quantity and purpose fields. Task and blueprint job IDs are optional. Subsequent operations identify the `allocationId`. Transfers also identify `orderId`. Resend the same request ID with the same payload after an uncertain response. Reuse with different inputs returns a conflict.

### Project work order coordination

1. Save an advanced production plan, approve its revision and budget, then activate the project. For manual work, create tasks and set prerequisites during planning.
2. Open **Coordination** and select **Generate or reconcile proposals**. Open a proposal to see its blockers, prerequisites, estimates and producer recommendations.
3. Commit each job's inputs in **Allocations** using whole stock lines. Reserve one compatible original or the exact copy runs for that job. Select a facility and producer pool compatible with the approved plan, and review routing and deadlines.
4. Approve one proposal or a selected group. When an estimate is incomplete or exceeds the budget, record the review reason. Converting an approved proposal creates a requested, unassigned order and moves the selected stock holds to it. Continue order approval, assignment and receipt in Operations.
5. Review the order and allocation history after receipt. A downstream proposal can proceed after its prerequisites are complete and its inputs are committed. Record materials received into physical stock before committing them to downstream work.

Imported task edits cover the title, assignee, department, priority, deadline and parent. Recalculate and approve a new plan revision for changes to recipe-derived scope. In an approved proposal, **Link existing production order** attaches the same material and blueprint commitments to an unused requested order whose output, inputs, pool, routing and deadline match.

Approved industrial work requires an active project, the current approved revision, completed prerequisites, a compatible operating facility and exact committed inputs and blueprint capacity. Eligible corporation producers can claim approved industrial work, and managers can assign it from **Producers**. Producers must have a skill snapshot refreshed within 30 days, meet the order pool requirements and declare unexpired availability with a free slot. An original can serve successive jobs after release. Reserve a separate compatible job hold for each concurrent job, and treat project-wide blueprint capacity as planning coverage.

Cancel started work from the browser when the order has commitments. A corporation manager records the evidence, physical output custody or discrepancy, and the confirmed consumption for every held stock or copy-run line. Confirm that each remainder is unused or recovered and each blueprint original has returned. Keep the order open while consumption or recovery is uncertain. Reconciliation records settlement without crediting produced stock. Continue to verify and count receipts in **Stock** using the producing order reference.

To complete a planned project, confirm the approved target quantity in available corporate stock and enter the verification reference. A corporation manager can record a reasoned exception when the target was formally waived. Open linked orders and unsettled commitments associated with recorded task work block closure.

Managers edit department names, categories, responsible character IDs, and default priorities in **Departments**. The workload lists open work with current assignments, deadlines and known blockers. Use the project queue for live facility, blueprint, stock and producer checks.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/projects/{id}/proposals` | Read the queue, resource blockers, live readiness, and budget estimates. |
| `GET /api/projects/{id}/proposals/{proposalId}` | Read a proposal, its prerequisite tasks, requirements, and producer recommendations. |
| `GET /api/projects/{id}/proposals/history` | Read the latest proposal events, optionally filtered by proposal `id`. |
| `POST /api/projects/{id}/proposals` | Use `operation: "generate"` with `planRevision`, or `operation: "approve"` with up to 30 proposal IDs and revisions. |
| `POST /api/projects/{id}/proposals/{proposalId}` | Use `edit`, `approve`, `reject`, `cancel` or `convert`. Conversion optionally accepts whole-line `transferIds`. |
| `GET /api/coordination/departments` and `/workload` | Read department settings and corporation workload. |
| `POST /api/coordination/departments/{key}` | Save a department using its current revision, or revision zero for a new or default profile. |

Send the latest project `revision` for proposal writes and the `proposalRevision` for individual review and conversion. For bulk approval, send `proposals: [{ id, revision }]`. Conversion retries return the original order and task IDs.

### Industrial Command Center

Sign in at the workspace root to review corporation totals, work requiring attention, and personal assignments. Use **Projects** for fulfillment and readiness, **Departments** to filter the routing workload, and **Inventory** to inspect corporate stock and active requirements. The navigation opens the established workflows. Work Orders uses `/?view=orders`, individual orders open with `&order=<id>`, and Corporate Stock opens at `/?view=stock`.

When a completed job's output is needed downstream, check the receipt in Stock and enter the count before reserving it. Capacity comes from reported producer availability and locally recorded assignments. Inventory replacement estimates use current cached regional best asks from The Forge. The timestamp and stale status refer to the cached quote.

| Authenticated read | Scope |
| --- | --- |
| `/api/command-center` | Corporation totals, my work, claimable orders, and department summaries. |
| `/api/command-center/projects` | Project reporting with optional `status` and `offset`. |
| `/api/command-center/departments` | Workload grouped by configured departments and existing order categories. |
| `/api/command-center/attention` | Prioritized alerts linking to the workflow that can resolve them. |
| `/api/command-center/inventory` | Balances, commitments, known consumption, and portfolio material demand. Stock rows accept `offset`. |
| `/api/command-center/production` | Saved jobs, recorded facility status, and role-limited producer reporting. |
| `/api/command-center/financial` | Manager-only project budgets, forecasts and recorded expenditures. |
| `/api/command-center/agenda` | UTC events filtered by `when=upcoming`, `overdue` or `completed`. |
| `/api/command-center/activity` | Existing audit records, with optional `kind=project`, `allocation` or `order`. Pass the returned `nextBefore` as `before` to continue. |

The dashboard reads existing records. Make changes in the linked project, work order, allocation or producer workflow, then refresh the dashboard.

Live quote refresh supports The Forge and published items in the active SDE. Cached regional quotes remain readable under the existing expiry policy. A shared refresh budget protects ESI. Record physical stock receipts explicitly before reserving upstream outputs for downstream jobs.

See the [isolated staging and deployment runbook](../docs/deployment.md) and the [production readiness report](../docs/production-readiness.md).

## Order synchronization protocol 2

Previous desktop releases can continue using `GET /api/board?version=...`. An unchanged response carries its existing opaque version. A changed response uses the original full-board shape. The updated desktop falls back after the previous server's explicit JSON 404 for an unknown endpoint.

| Endpoint | Response |
| --- | --- |
| `GET /api/board/v2` | Active page, current member, a snapshot continuation in `next`, and the delta start in `cursor`. |
| `GET /api/board/v2?cursor=...` | Next active page at the original snapshot boundary. |
| `GET /api/board/v2?mode=delta&cursor=...` | Up to 40 change events as deduplicated full row replacements or removal markers, a new cursor, and `more`. |
| `GET /api/board/v2?mode=history&q=...&cursor=...` | Page of completed or cancelled orders. Search can continue through empty pages while `next` is present. |
| `GET /api/board/v2/orders/{id}?before=...` | Current authorized order detail and up to 50 operational history events. A non-null `before` continues to earlier events. |

Initial active synchronization traverses pages in order ID order. After the last page, replay from the initial delta cursor. A creation behind the page cursor arrives in replay. Each delta represents the latest applicable summary for its order. Process removals even if that order was absent from the snapshot. Receipt changes, assignment, settlement and expenditure mutations that advance the order revision enter the same feed. Historic pages use a live keyset and the separate order database. A refreshed search starts at the first page.

Migration 0019 retains the latest 2,048 order change events per corporation. A cursor outside that window or bound to an obsolete manager role returns `reset: true`; discard the prior snapshot and fetch again. Invalid cursors return HTTP 400. Cursors for a different corporation or pilot return HTTP 403. Counts and timestamps in the operational history remain independent of this retention window.

Page and delta responses carry operational summaries. Fetch detail for current eligibility and actions, material reservations, and authorized financial fields. Details join the current project manager and independently enforce corporation scope. The existing expenditure and receipt endpoints remain paginated, and project allocation history retains its existing route. Authenticated responses use `Cache-Control: no-store`.
