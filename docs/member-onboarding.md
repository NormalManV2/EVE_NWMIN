# Install and get started with WINTERCORE

These instructions apply when Nuclear Winter Mining INC announces Industrial Core Beta 1. The release version is `2.0.2-beta.1`.

## Install or upgrade on Windows

1. Open [GitHub Releases](https://github.com/NormalManV2/EVE_NWMIN/releases) and select **WINTERCORE — Industrial Core Beta 1**. Download the Windows installer for your computer and its SHA-256 file.
2. To check the Windows x64 installer, open PowerShell in the download folder and run `Get-FileHash .\WINTERCORE-2.0.2-beta.1-windows-x64.msi -Algorithm SHA256`. Compare the full result with the checksum file. Download again from GitHub if the hashes differ.
3. Close the earlier desktop app if it is running. Back up your mining audit database before upgrading. Its default location is `%LOCALAPPDATA%\EVENWMIN\data\mining-audit.db`. Check **Mining Audit → Audit settings** for a custom path. Run the new MSI over the prior installation and open **WINTERCORE** from Start. Check your settings and load your audit report before syncing. Contact support if an upgrade leaves both Start menu entries or your settings are missing.
4. An unsigned beta can trigger a Windows SmartScreen warning. Verify the source and checksum and follow your device's installation policy.

## Sign in and pair

1. Open the [NWMIN browser workspace](https://nwmin.normalplugins.com) and choose **Sign in with EVE Online**. Choose an authorized NWMIN character.
2. To use the desktop order board, open **Corporation** in WINTERCORE and check the workspace URL. On the website, choose **Pair desktop** and copy the code. Paste it into WINTERCORE and choose **Connect** within 90 seconds. Confirm the displayed character and role. Pair again after restarting the app or after the eight-hour desktop session expires.
3. The **Industrial Command Center** is the browser home page. Use **Corporate Projects** to check targets, progress and material requirements. Use **Production Planner** and **Blueprint Library** for build planning and blueprint availability.
4. Open **Producers**, join the program, and enter your skills or choose the optional EVE skill import. Report your availability. Use **Work Orders → Available** to find open work and **My work** to see assignments. Record work status and shipments as they progress.

Managers approve projects, budgets and proposals, manage stock, blueprints, facility profiles, departments and producer pools, and dispatch eligible pilots. Members can review relevant work, run plans, and act on orders according to role and assignment. Record physical output receipts in Stock through a manager before committing output to downstream jobs.

Mining Audit and the desktop calculators are native tools. Market quotes and new audit imports require EVE services. Local audit sync may require a separate EVE developer application with callback `http://localhost:8765/callback`, the corporation mining scope, and a character with ledger access. [Mining Audit setup](../README.md#connect-mining-audit-to-eve)

For help, contact an NWMIN manager or open a [GitHub issue](https://github.com/NormalManV2/EVE_NWMIN/issues). Include the app version, Windows version, steps, and error text. Remove pairing codes, tokens, and private corp information from screenshots and logs.
