package NormalManV2;

import java.math.BigDecimal;
import java.math.BigInteger;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;

final class AuditReport {
    private AuditReport() {}

    static List<Pilot> summarize(List<AuditDatabase.ReportRow> rows) {
        var byPilot = new LinkedHashMap<Long, Totals>();
        for (var row : rows) {
            long character = row.entry().key().character();
            byPilot.computeIfAbsent(character, id -> new Totals(id, row.pilot())).add(row);
        }
        return byPilot.values().stream().map(Totals::summary)
                .sorted(Comparator.comparing(Pilot::tax).reversed().thenComparingLong(Pilot::id)).toList();
    }

    static String label(String name, long id) {
        return name == null ? Long.toString(id) : "%s (%d)".formatted(name, id);
    }

    static String isk(BigDecimal amount) {
        return amount == null ? "Pending price" : Isk.format(amount);
    }

    record Pilot(long id, String name, BigInteger units, BigDecimal value, BigDecimal tax, long unpriced) {}

    private static final class Totals {
        private final long id;
        private final String name;
        private BigInteger units = BigInteger.ZERO;
        private BigDecimal value = BigDecimal.ZERO;
        private BigDecimal tax = BigDecimal.ZERO;
        private long unpriced;

        private Totals(long id, String name) {
            this.id = id;
            this.name = name;
        }

        private void add(AuditDatabase.ReportRow row) {
            units = units.add(BigInteger.valueOf(row.entry().quantity()));
            if (row.value() == null) {
                unpriced++;
            } else {
                value = value.add(row.value());
            }
            if (row.tax() != null) {
                tax = tax.add(row.tax());
            }
        }

        private Pilot summary() {
            return new Pilot(id, name, units, value, tax, unpriced);
        }
    }
}
