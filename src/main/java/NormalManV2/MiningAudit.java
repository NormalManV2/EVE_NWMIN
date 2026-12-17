package NormalManV2;

import NormalManV2.EsiClient.AllianceChange;
import NormalManV2.EsiClient.Observation;

import java.io.IOException;
import java.math.BigDecimal;
import java.sql.SQLException;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

final class MiningAudit {
    private final EsiClient esi;
    private final AuditDatabase database;

    MiningAudit(EsiClient esi, AuditDatabase database) {
        this.esi = esi;
        this.database = database;
    }

    ImportResult sync(long corporation, BigDecimal taxPercent) throws IOException, InterruptedException, SQLException {
        Map<Key, Long> observations = new LinkedHashMap<>();
        Set<Long> observers = new HashSet<>();
        for (EsiClient.Observer observer : esi.observers(corporation)) {
            if (observers.add(observer.id())) {
                for (Observation row : esi.mining(corporation, observer.id())) {
                    Key key = new Key(observer.id(), row.date(), row.characterId(), row.minerCorporationId(), row.typeId());
                    Long previous = observations.putIfAbsent(key, row.quantity());
                    if (previous != null && !previous.equals(row.quantity())) {
                        throw new IOException("ESI returned conflicting quantities for " + key + ". Run sync again.");
                    }
                }
            }
        }

        Map<Long, List<AllianceChange>> histories = new HashMap<>();
        List<AllianceChange> homeHistory = observations.isEmpty() ? List.of() : esi.allianceHistory(corporation);
        List<Key> exempt = new ArrayList<>();
        List<AuditDatabase.Entry> outside = new ArrayList<>();
        Set<Long> nameIds = new HashSet<>();
        for (var observation : observations.entrySet()) {
            Key key = observation.getKey();
            if (key.minerCorporation() == corporation) {
                exempt.add(key);
                continue;
            }
            // The ledger gives a UTC date without the time of the mining event.
            Instant nextDay = LocalDate.parse(key.date()).plusDays(1).atStartOfDay().toInstant(ZoneOffset.UTC);
            Long homeAlliance = allianceAtEndOfDay(homeHistory, nextDay);
            if (homeAlliance != null) {
                List<AllianceChange> history = histories.get(key.minerCorporation());
                if (history == null) {
                    history = esi.allianceHistory(key.minerCorporation());
                    histories.put(key.minerCorporation(), history);
                }
                if (homeAlliance.equals(allianceAtEndOfDay(history, nextDay))) {
                    exempt.add(key);
                    continue;
                }
            }
            outside.add(new AuditDatabase.Entry(key, observation.getValue(), taxPercent, null));
            nameIds.add(key.character());
            nameIds.add(key.minerCorporation());
            nameIds.add(key.type());
        }

        Map<Long, BigDecimal> prices = outside.isEmpty() && !database.hasUnpricedEntries(corporation)
                ? Map.of() : esi.prices();
        Map<Long, String> names = esi.names(nameIds);
        if (Thread.currentThread().isInterrupted()) throw new InterruptedException();
        int pending = database.save(corporation, outside, exempt, prices, names);
        return new ImportResult(observers.size(), outside.size(), exempt.size(), pending);
    }

    private static Long allianceAtEndOfDay(List<AllianceChange> history, Instant nextDay) {
        for (int index = history.size() - 1; index >= 0; index--) {
            AllianceChange change = history.get(index);
            if (change.start().isBefore(nextDay)) {
                return change.allianceId();
            }
        }
        return null;
    }

    record Key(long observer, String date, long character, long minerCorporation, long type) {}

    record ImportResult(int observers, int outsideRows, int exemptRows, int unpricedRows) {}
}
