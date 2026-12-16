package NormalManV2;

import NormalManV2.MiningAudit.Key;

import java.io.IOException;
import java.math.BigDecimal;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

final class AuditDatabase implements AutoCloseable {
    private static final String KEY = "audited_corporation_id, observer_id, ledger_date, character_id, miner_corporation_id, type_id";
    private static final String MATCH_KEY = """
            audited_corporation_id = ? AND observer_id = ? AND ledger_date = ? AND character_id = ?
            AND miner_corporation_id = ? AND type_id = ?
            """;
    private final Connection connection;

    AuditDatabase(Path path) throws IOException, SQLException {
        Files.createDirectories(path.toAbsolutePath().getParent());
        connection = DriverManager.getConnection("jdbc:sqlite:" + path.toAbsolutePath());
        try (var statement = connection.createStatement()) {
            statement.executeUpdate("""
                    CREATE TABLE IF NOT EXISTS outside_mining (
                        audited_corporation_id INTEGER NOT NULL,
                        observer_id INTEGER NOT NULL,
                        ledger_date TEXT NOT NULL,
                        character_id INTEGER NOT NULL,
                        miner_corporation_id INTEGER NOT NULL,
                        type_id INTEGER NOT NULL,
                        quantity INTEGER NOT NULL CHECK (quantity >= 0),
                        tax_percent TEXT NOT NULL,
                        unit_price_isk TEXT,
                        estimated_value_isk TEXT,
                        estimated_tax_isk TEXT,
                        PRIMARY KEY (%s)
                    )
                    """.formatted(KEY));
            statement.executeUpdate("""
                    CREATE INDEX IF NOT EXISTS outside_mining_by_character
                    ON outside_mining (audited_corporation_id, character_id, ledger_date)
                    """);
            statement.executeUpdate("CREATE TABLE IF NOT EXISTS eve_names (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
        } catch (SQLException failure) {
            try {
                connection.close();
            } catch (SQLException closeFailure) {
                failure.addSuppressed(closeFailure);
            }
            throw failure;
        }
    }

    boolean hasUnpricedEntries(long corporation) throws SQLException {
        return countUnpriced(corporation) != 0;
    }

    int save(long corporation, List<Entry> outside, List<Key> exempt, Map<Long, BigDecimal> prices,
             Map<Long, String> names) throws SQLException {
        connection.setAutoCommit(false);
        int pending;
        try {
            reconcileEntries(corporation, outside, exempt, prices);
            saveNames(names);
            pending = countUnpriced(corporation);
            connection.commit();
        } catch (SQLException | RuntimeException failure) {
            try {
                connection.rollback();
                connection.setAutoCommit(true);
            } catch (SQLException rollbackFailure) {
                failure.addSuppressed(rollbackFailure);
            }
            throw failure;
        }
        connection.setAutoCommit(true);
        return pending;
    }

    private void reconcileEntries(long corporation, List<Entry> outside, List<Key> exempt,
                                  Map<Long, BigDecimal> prices) throws SQLException {
        try (var remove = connection.prepareStatement("DELETE FROM outside_mining WHERE " + MATCH_KEY);
             var previous = connection.prepareStatement("SELECT tax_percent, unit_price_isk FROM outside_mining WHERE " + MATCH_KEY);
             var upsert = connection.prepareStatement("""
                     INSERT INTO outside_mining (%s, quantity, tax_percent, unit_price_isk, estimated_value_isk, estimated_tax_isk)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT (%s) DO UPDATE SET quantity = excluded.quantity, unit_price_isk = excluded.unit_price_isk,
                     estimated_value_isk = excluded.estimated_value_isk, estimated_tax_isk = excluded.estimated_tax_isk
                     """.formatted(KEY, KEY))) {
            for (Key key : exempt) {
                bindKey(remove, corporation, key);
                remove.addBatch();
            }
            remove.executeBatch();
            for (Entry entry : outside) {
                Key key = entry.key();
                bindKey(previous, corporation, key);
                BigDecimal rate = entry.taxPercent();
                BigDecimal price = prices.get(key.type());
                try (ResultSet stored = previous.executeQuery()) {
                    if (stored.next()) {
                        rate = decimal(stored, "tax_percent");
                        BigDecimal storedPrice = decimal(stored, "unit_price_isk");
                        if (storedPrice != null) {
                            price = storedPrice;
                        }
                    }
                }
                saveEntry(upsert, corporation, new Entry(key, entry.quantity(), rate, price));
            }

            for (Entry entry : priceOldEntries(corporation, prices)) {
                saveEntry(upsert, corporation, entry);
            }
        }
    }

    private List<Entry> priceOldEntries(long corporation, Map<Long, BigDecimal> prices) throws SQLException {
        // Ore can receive a price after the original observation leaves ESI's rolling window.
        List<Entry> entries = new ArrayList<>();
        try (var query = connection.prepareStatement("""
                SELECT * FROM outside_mining WHERE audited_corporation_id = ? AND unit_price_isk IS NULL
                """)) {
            query.setLong(1, corporation);
            try (ResultSet rows = query.executeQuery()) {
                while (rows.next()) {
                    BigDecimal price = prices.get(rows.getLong("type_id"));
                    if (price != null) {
                        entries.add(new Entry(readKey(rows), rows.getLong("quantity"), decimal(rows, "tax_percent"), price));
                    }
                }
            }
        }
        return entries;
    }

    private int countUnpriced(long corporation) throws SQLException {
        try (var query = connection.prepareStatement("""
                SELECT COUNT(*) FROM outside_mining WHERE audited_corporation_id = ? AND unit_price_isk IS NULL
                """)) {
            query.setLong(1, corporation);
            try (ResultSet result = query.executeQuery()) {
                return result.getInt(1);
            }
        }
    }

    private void saveNames(Map<Long, String> names) throws SQLException {
        try (var statement = connection.prepareStatement("""
                INSERT INTO eve_names (id, name) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name
                """)) {
            for (var name : names.entrySet()) {
                statement.setLong(1, name.getKey());
                statement.setString(2, name.getValue());
                statement.addBatch();
            }
            statement.executeBatch();
        }
    }

    private static void saveEntry(PreparedStatement upsert, long corporation, Entry entry) throws SQLException {
        bindKey(upsert, corporation, entry.key());
        upsert.setLong(7, entry.quantity());
        upsert.setString(8, entry.taxPercent().toPlainString());
        upsert.setString(9, plain(entry.price()));
        upsert.setString(10, plain(entry.value()));
        upsert.setString(11, plain(entry.tax()));
        upsert.executeUpdate();
    }

    List<ReportRow> report(long corporation, Long character) throws SQLException {
        List<ReportRow> results = new ArrayList<>();
        String query = """
                SELECT mining.*, pilot.name AS pilot, corp.name AS corp, ore.name AS ore
                FROM outside_mining mining
                LEFT JOIN eve_names pilot ON pilot.id = mining.character_id
                LEFT JOIN eve_names corp ON corp.id = mining.miner_corporation_id
                LEFT JOIN eve_names ore ON ore.id = mining.type_id
                WHERE mining.audited_corporation_id = ?
                """ + (character == null ? "" : " AND mining.character_id = ?") + """
                 ORDER BY mining.character_id, mining.ledger_date DESC, mining.observer_id, mining.type_id
                """;
        try (var statement = connection.prepareStatement(query)) {
            statement.setLong(1, corporation);
            if (character != null) {
                statement.setLong(2, character);
            }
            try (ResultSet rows = statement.executeQuery()) {
                while (rows.next()) {
                    Entry entry = new Entry(readKey(rows), rows.getLong("quantity"), decimal(rows, "tax_percent"),
                            decimal(rows, "unit_price_isk"));
                    results.add(new ReportRow(entry, rows.getString("pilot"), rows.getString("corp"), rows.getString("ore"),
                            decimal(rows, "estimated_value_isk"), decimal(rows, "estimated_tax_isk")));
                }
            }
        }
        return results;
    }

    private static Key readKey(ResultSet rows) throws SQLException {
        return new Key(rows.getLong("observer_id"), rows.getString("ledger_date"), rows.getLong("character_id"),
                rows.getLong("miner_corporation_id"), rows.getLong("type_id"));
    }

    private static void bindKey(PreparedStatement statement, long corporation, Key key) throws SQLException {
        statement.setLong(1, corporation);
        statement.setLong(2, key.observer());
        statement.setString(3, key.date());
        statement.setLong(4, key.character());
        statement.setLong(5, key.minerCorporation());
        statement.setLong(6, key.type());
    }

    private static BigDecimal decimal(ResultSet row, String column) throws SQLException {
        String value = row.getString(column);
        return value == null ? null : new BigDecimal(value);
    }

    private static String plain(BigDecimal amount) {
        return amount == null ? null : amount.toPlainString();
    }

    @Override
    public void close() throws SQLException {
        connection.close();
    }

    record Entry(Key key, long quantity, BigDecimal taxPercent, BigDecimal price) {
        BigDecimal value() {
            return price == null ? null : Isk.round(unroundedValue());
        }

        BigDecimal tax() {
            if (taxPercent.signum() == 0) {
                return Isk.round(BigDecimal.ZERO);
            }
            return price == null ? null : Isk.round(unroundedValue().multiply(taxPercent).movePointLeft(2));
        }

        private BigDecimal unroundedValue() {
            return price.multiply(BigDecimal.valueOf(quantity));
        }
    }

    record ReportRow(Entry entry, String pilot, String corporation, String ore, BigDecimal value, BigDecimal tax) {}
}
