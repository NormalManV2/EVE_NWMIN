# WINTERCORE | Nuclear Winter Mining INC

WINTERCORE Industrial Core Beta 1 (`2.0.2-beta.1`) coordinates the Windows desktop app and corporation browser workspace. The desktop app includes moon-mining audits, inventory appraisal, production estimates, hauling plans, and the paired corporation order board. The audit also has a Java 21 command-line interface.

See the [member guide](docs/member-onboarding.md), [changelog](CHANGELOG.md), and [release checklist](docs/release-checklist.md).

## Corporation workspace

1. Open **Corporation** in the Windows app. The default URL is [nwmin.normalplugins.com](https://nwmin.normalplugins.com).
2. Choose **Open workspace in browser** and sign in with your NWMIN character. Select **Pair desktop** and **Copy code**.
3. Paste the code into the app and choose **Connect** within 90 seconds. Check the character, role and last sync time. Pair again after restarting the app or when the eight-hour desktop session expires.

The open board checks for changes every 30 seconds, including while you work in the other window. Switching back to the board also refreshes it. Use **Refresh** for an immediate check. If someone changes an order first, the latest version loads so you can review it before acting. If a submission loses its connection, refresh and check the board before submitting again.

Orders, deadlines, assignments, shipments and history are shared across NWMIN. Mining audit records, personal settings and calculator work stay on your computer.

Open **Producers program** on the corporation board to volunteer for manufacturing. Enter your skill levels manually or join and choose **Import active skills from EVE**. Managers can define manufacturing pools with minimum skill levels, review eligible pilots and their current assignments, and dispatch approved orders. Assigned jobs appear in **My work** on the desktop and browser boards.

Create a **New order** with an item, quantity, pickup location, destination, and UTC deadline. A manager approves it. A member claims production and marks the build ready for pickup. A hauler claims the shipment and marks it delivered. The requester confirms receipt. Open **History** to review completed and cancelled orders. These actions track work that pilots perform in EVE.

The [workspace setup guide](workspace/README.md) covers local preview accounts, EVE sign-in, and Cloudflare deployment.

## Install on Windows

Launch **WINTERCORE** from the Start menu after installing the Windows build. Use the navigation rail to switch tools. At narrower window sizes, hover over an icon for its tool name. **Corporation** opens the paired order board and provides shortcuts to the browser workspace at the configured origin.

## Settings

Open **Settings** and choose **Save settings** to apply your changes. General settings include the light and dark themes, startup page, and window size. The Mining Audit section holds the corporation ID, tax rate, SSO client ID, database location, and startup report option. Existing installations reuse their saved audit connection and database.

Market Appraisal can appraise when you click **Paste items** and list items without a price first. Save reusable sales fee, production cost, and hauling values under the relevant tab. Each planner has a **Use saved defaults** button to restore those values without clearing the current shipment or production batch.

## Tools

- **Market Appraisal** values a pasted EVE inventory list using ESI average prices across New Eden. One item per line and `Tritanium x1000` also work. Unknown and unpriced items are shown separately. Copy recognized entries into in-game Multibuy or send a fully priced list to Production as its materials budget. [ESI API Explorer](https://developers.eveonline.com/api-explorer)
- **Market Calculator** estimates a buy or sell at the NPC stations in Jita, Amarr, Dodixie, Rens, and Hek. Choose items, get a hub quote, and compare the gross price, price with no skill bonus, and total and per-unit amounts after your character’s fees. [Trade hubs and stations](https://wiki.eveuniversity.org/Trade_Hubs)
- **Production** estimates batch profit, profit per unit, and a break-even sale price from your production quantity, materials, job and other costs, expected selling price, and sales fee percentage.
- **Materials Shortfall** compares required materials with your on-hand inventory. Paste requirements for one batch using EVE inventory rows or lines like `Tritanium x1000`. Set **Batches** to the number you plan to build (defaults to one). The tool multiplies the requirements and subtracts your inventory once. Leave inventory blank to buy all required materials. Choose **Calculate shortfall**, then **Copy for Multibuy** to copy the missing quantities. Matching uses item names and ignores capitalization.
- **Hauling** estimates minimum loads, last-load volume, loaded jumps, and cost. Use **Bulk cargo** for a splittable shipment or **Whole items** for equal-sized units. Whole-item estimates also show how many items fit per full load and how many go on the last trip. For example, seven 4 m³ items in a 10 m³ hold take four trips with two items on each of the first three trips and one on the last.
- **Mining Audit** imports the corporation moon-mining ledger and keeps an SQLite history by pilot, recorded corporation, refinery, ore, and date. Find a pilot by name or ID and copy the visible totals as tab-separated text. [EVE mining ledger documentation](https://developers.eveonline.com/blog/mining-ledgers-in-esi)

Market Appraisal uses public ESI data. Materials Shortfall, Production, and Hauling can run offline.

## Quote with the Market Calculator

From **Materials Shortfall**, calculate the missing materials and choose **Get hub quote**. This opens Market Calculator, replaces its item list with the missing quantities across all batches, and fetches prices at the selected hub. A sell mode switches to **Buy now**. If you selected **Place buy order**, the calculator keeps that mode.

1. Use **Find items** to select one or more items from the EVE catalog, or paste inventory. Write `Tritanium x1000` to set a quantity. An item line without a quantity means one unit.
2. Choose a hub and **Buy now**, **Sell now**, **Place buy order**, or **List sell order**, then select **Get hub quote**. Immediate quotes use the posted order depth at that station and show any quantity that could not be matched. Listing estimates use the current best bid for a buy order and the best ask for a sell order.
3. Enter your character’s Accounting and Broker Relations levels and raw faction and station-owner standings. Select **Apply character skills** to recompute against the quote you already loaded. Skills are saved as local defaults, and standings are remembered by hub.

The no-skill comparison applies the same standings. The calculator applies sales tax on sales and broker fees on posted orders, with a 100 ISK minimum broker fee per item order. Quotes cover orders based at the selected NPC station, use a cached market snapshot, and show a partial total when some items or quantities lack quotes. PLEX trades on its own global market. [EVE broker fees and sales tax](https://support.eveonline.com/hc/en-us/articles/203218962-Broker-Fee-and-Sales-Tax), [Minimum broker fee](https://www.eveonline.com/news/view/broker-relations), [Global PLEX market](https://developers.eveonline.com/blog/global-plex-market-and-sde-updates)

## Coordinate corporation industry work

Create a manufacturing, mining, refining, hauling or PI order on the browser board. Use **Producers program** to compare pool requirements with each opted-in pilot's skills, check availability and dispatch the work. Manufacturing runs can be split among several pilots. **PI collections** groups pickups by system and schedules the next recurring pickup after receipt.

To plan a purchase, enter total material requirements on the order and reserve corporation stock. On the paired desktop, select the order in **Corporation** and open **Materials shortfall**. You can quote the missing units at a hub or export them to Multibuy. To start from a calculated production budget, choose **Corporation → Order from Production estimate**. Once delivery is confirmed, record actual costs and sale proceeds in the browser to compare profit with the original estimate. [Workspace guide](workspace/README.md)

## Connect Mining Audit to EVE

1. Open **Mining Audit**, then **Audit settings**. If the app already has your corporation and client ID, use **Sync with EVE**.
2. Register an application in the [EVE Developers Portal](https://developers.eveonline.com/applications). Enable the `esi-industry.read_corporation_mining.v1` scope and register `http://localhost:8765/callback` as the callback URL. [EVE SSO documentation](https://developers.eveonline.com/docs/services/sso/)
3. Enter your corporation ID, outside-mining tax percentage, and EVE developer application client ID. Choose **Save settings**, return to **Mining Audit**, and choose **Sync with EVE**. Your browser opens for EVE sign-in. Choose a character with access to the corporation's ledger, such as an Accountant.
4. Select a pilot in the report to see their mining rows. Use **Load report** to review saved records offline.

The desktop app keeps its database at `%LOCALAPPDATA%\EVENWMIN\data\mining-audit.db`. To open a database from the command-line version, use **Browse** and select the project's `data\mining-audit.db`. The installer keeps the database outside the application directory.

## Build the desktop installer

On Windows, set `JAVA_HOME` to a Java 21 JDK and add the WiX 3.14.1 binaries to `PATH`. Run the command below to put the MSI in `build\installer`. Use `.\gradlew.bat runDesktop` to run the window directly during development. [Java packaging documentation](https://docs.oracle.com/en/java/javase/21/docs/specs/man/jpackage.html) · [WiX 3.14.1 release](https://github.com/wixtoolset/wix3/releases/tag/wix3141rtm)

```powershell
.\gradlew.bat windowsInstaller
```

## Run the command-line audit

From the project directory, replace `98000001` with the corporation ID and `10` with its outside-mining tax percentage.

```powershell
$env:EVE_CLIENT_ID = 'your-developer-application-client-id'
.\gradlew.bat run --args='sync 98000001 10'
.\gradlew.bat run --args='report 98000001'
.\gradlew.bat run --args='details 98000001 90000001'
```

Use a pilot ID from the report for `details`. Reports can run offline after an import. The default database is `data/mining-audit.db`. Set `EVE_AUDIT_DB` to use a different path. Set `EVE_CONTACT` to include a developer contact in the ESI user agent. For a manual import with an existing scoped access token, set `EVE_ACCESS_TOKEN` in the process environment. SSO tokens are held in memory for the command.

## How the figures are calculated

- The audit exempts the mining character's recorded corporation if it matches the audited corporation or if both corporations belonged to the same alliance at the end of the recorded UTC day. ESI supplies the date without a mining timestamp, so alliance changes on the same day use end-of-day membership.
- The import uses ESI's average market price for each ore and calculates tax as ore units × price × tax percentage ÷ 100. Each line's value and tax are rounded to two decimal places. The audit keeps the tax rate assigned at first import and the first available unit price for each row. New rates apply to newly imported rows.
- Ore without an average price still counts toward units. The report marks the row as unpriced and its ISK estimate stays pending until a later sync can price it. The displayed ISK totals include the priced amounts. The tax figures represent estimates of what accrued.
- A repeat sync refreshes the quantity of each previously seen row. The database retains rows after they age out of ESI's rolling window, so run sync periodically to build a complete history from the start of the audit.

Run the tests with `.\gradlew.bat test`.
