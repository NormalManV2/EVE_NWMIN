# EVENWMIN 2.0 workspace preview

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

Existing deployments require D1 migration `0004_industry_operations.sql` before deploying the updated Worker. Local preview accounts support manual skills. EVE imports require a signed-in character on the configured live workspace.

Active clients check for changes every 30 seconds and after actions. The API returns the authorized actions for each order. A revision check prevents conflicting claims. If a connection fails during a submission, refresh and check the board before submitting again.
