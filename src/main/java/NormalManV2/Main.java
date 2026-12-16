package NormalManV2;

import java.io.IOException;
import java.nio.file.Path;
import java.security.NoSuchAlgorithmException;
import java.sql.SQLException;
import java.util.List;
import java.util.Locale;
import java.util.Map;

public final class Main {
    private static final String HELP = """
            EVE Industry and Related Tools

            sync <corporation-id> <tax-percent>    Import all refinery ledgers from ESI
            report <corporation-id>                Show accumulated totals by outside miner
            details <corporation-id> <pilot-id>    Show the ledger rows behind a pilot's totals

            Set EVE_CLIENT_ID for EVE SSO, or supply an existing token in EVE_ACCESS_TOKEN.
            EVE_AUDIT_DB overrides the default database path, data/mining-audit.db.
            """;

    private Main() {}

    public static void main(String[] args) {
        try {
            run(args, System.getenv());
        } catch (InterruptedException failure) {
            Thread.currentThread().interrupt();
            System.err.println("Mining audit interrupted.");
            System.exit(1);
        } catch (Exception failure) {
            String message = failure.getMessage();
            System.err.println("Mining audit failed. " + (message == null ? failure.getClass().getSimpleName() : message));
            System.exit(1);
        }
    }

    static void run(String[] args, Map<String, String> environment)
            throws IOException, InterruptedException, SQLException, NoSuchAlgorithmException {
        if (args.length == 0 || (args.length == 1 && List.of("help", "--help", "-h").contains(args[0]))) {
            System.out.print(HELP);
            return;
        }

        String command = args[0];
        int expected = switch (command) {
            case "sync", "details" -> 3;
            case "report" -> 2;
            default -> throw new IllegalArgumentException("Unknown command. Use --help for usage.");
        };
        if (args.length != expected) {
            throw new IllegalArgumentException("Incorrect number of arguments. Use --help for usage.");
        }
        long corporation = AuditSync.parseId(args[1], "Corporation ID");
        Path path = Path.of(environment.getOrDefault("EVE_AUDIT_DB", "data/mining-audit.db")).toAbsolutePath().normalize();
        if (command.equals("sync")) {
            var tax = AuditSync.parseTax(args[2]);
            var credentials = new AuditSync.Credentials(environment.getOrDefault("EVE_ACCESS_TOKEN", ""),
                    environment.getOrDefault("EVE_CLIENT_ID", ""), environment.getOrDefault("EVE_CONTACT", ""));
            System.out.printf("Importing refinery ledgers for corporation %d.%n", corporation);
            var result = AuditSync.run(path, corporation, tax, credentials, url -> {
                System.out.println("Open this URL to authorize the mining ledger import:");
                System.out.println(url);
            });
            System.out.printf("Read %,d refineries and saved or refreshed %,d outside mining rows. Exempt rows %,d.%n",
                    result.observers(), result.outsideRows(), result.exemptRows());
            System.out.printf("Rows awaiting market prices %,d.%nDatabase %s%n", result.unpricedRows(), path);
            return;
        }

        Long character = command.equals("details") ? AuditSync.parseId(args[2], "Pilot ID") : null;
        try (var database = new AuditDatabase(path)) {
            List<AuditDatabase.ReportRow> rows = database.report(corporation, character);
            if (rows.isEmpty()) {
                System.out.println(character == null ? "No outside mining observations for this corporation."
                        : "No outside mining observations for this pilot in the selected corporation's ledger.");
            } else if (character == null) {
                printTotals(rows);
            } else {
                printDetails(rows);
            }
        }
    }

    private static void printTotals(List<AuditDatabase.ReportRow> rows) {
        System.out.println("Pilot | Ore units | Priced value (ISK) | Estimated tax (ISK) | Unpriced rows");
        for (var pilot : AuditReport.summarize(rows)) {
            System.out.printf(Locale.US, "%s | %,d | %,.2f | %,.2f | %,d%n", AuditReport.label(pilot.name(), pilot.id()),
                    pilot.units(), pilot.value(), pilot.tax(), pilot.unpriced());
        }
    }

    private static void printDetails(List<AuditDatabase.ReportRow> rows) {
        var first = rows.getFirst();
        System.out.println(AuditReport.label(first.pilot(), first.entry().key().character()));
        System.out.println("Ledger date (UTC) | Refinery ID | Recorded corporation | Ore | Units | Value (ISK) | Rate | Tax (ISK)");
        for (var row : rows) {
            var entry = row.entry();
            var key = entry.key();
            System.out.printf(Locale.US, "%s | %d | %s | %s | %,d | %s | %s%% | %s%n", key.date(), key.observer(),
                    AuditReport.label(row.corporation(), key.minerCorporation()), AuditReport.label(row.ore(), key.type()),
                    entry.quantity(), AuditReport.isk(row.value()), entry.taxPercent().toPlainString(), AuditReport.isk(row.tax()));
        }
    }

}
