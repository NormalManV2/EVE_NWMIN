package NormalManV2;

import java.io.IOException;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.math.RoundingMode;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.function.Consumer;

final class MarketCalculator {
    private static final long PLEX_TYPE_ID = 44992;
    private static final BigDecimal BASE_TAX = new BigDecimal("0.075");
    private static final BigDecimal ACCOUNTING_REDUCTION = new BigDecimal("0.11");
    private static final BigDecimal BASE_BROKER = new BigDecimal("0.03");
    private static final BigDecimal BROKER_REDUCTION = new BigDecimal("0.003");
    private static final BigDecimal FACTION_REDUCTION = new BigDecimal("0.0003");
    private static final BigDecimal CORP_REDUCTION = new BigDecimal("0.0002");
    private static final BigDecimal MIN_BROKER_RATE = new BigDecimal("0.01");
    private static final BigDecimal MIN_ORDER_FEE = new BigDecimal("100.00");

    private MarketCalculator() {}

    static Snapshot load(EsiClient esi, Hub hub, List<InventoryList.Item> items, Consumer<String> progress)
            throws IOException, InterruptedException {
        var types = esi.resolveItems(items);
        var books = new ArrayList<ItemBook>();
        for (var item : items) {
            var type = types.get(InventoryList.Item.nameKey(item.name()));
            if (type == null) {
                books.add(new ItemBook(item, List.of(), "Item not found"));
                continue;
            }
            var named = item.withName(type.name());
            if (type.id() == PLEX_TYPE_ID) {
                books.add(new ItemBook(named, List.of(), "Uses the global PLEX market"));
                continue;
            }
            progress.accept(type.name());
            books.add(new ItemBook(named, esi.stationOrders(hub.region, hub.station, type.id()), null));
        }
        return new Snapshot(hub, List.copyOf(books), Instant.now());
    }

    static Quote quote(ItemBook book, Mode mode) {
        var item = book.item();
        if (book.unavailable() != null) {
            return new Quote(item, BigInteger.ZERO, null, book.unavailable());
        }
        // Orders based at this station only. Buy orders originating elsewhere can have additional range rules.
        Comparator<BigDecimal> priceOrder = mode.useBids ? Comparator.reverseOrder() : Comparator.naturalOrder();
        var orders = book.orders().stream().filter(order -> order.buy() == mode.useBids
                        && order.available() > 0 && order.price() != null && order.price().signum() > 0)
                .sorted(Comparator.comparing(EsiClient.MarketOrder::price, priceOrder)
                        .thenComparing(EsiClient.MarketOrder::issued, Comparator.nullsLast(Comparator.naturalOrder()))
                        .thenComparingLong(EsiClient.MarketOrder::id)).toList();
        if (orders.isEmpty()) {
            return new Quote(item, BigInteger.ZERO, null, mode.useBids ? "No station bids" : "No station asks");
        }
        if (mode.listed) {
            var gross = orders.getFirst().price().multiply(new BigDecimal(item.quantity()));
            return new Quote(item, item.quantity(), gross, "Listing estimate");
        }
        BigInteger remaining = item.quantity();
        BigDecimal gross = BigDecimal.ZERO;
        for (var order : orders) {
            BigInteger units = remaining.min(BigInteger.valueOf(order.available()));
            if (mode.useBids && units.compareTo(BigInteger.valueOf(Math.min(order.available(), order.minimum()))) < 0) {
                continue;
            }
            gross = gross.add(order.price().multiply(new BigDecimal(units)));
            remaining = remaining.subtract(units);
            if (remaining.signum() == 0) {
                break;
            }
        }
        if (remaining.equals(item.quantity())) {
            return new Quote(item, BigInteger.ZERO, null, "Below buy-order minimums");
        }
        return new Quote(item, item.quantity().subtract(remaining), gross, remaining.signum() == 0 ? "Full quantity" : "Partial quantity");
    }

    static Rates rates(Skills skills) {
        BigDecimal tax = BASE_TAX.multiply(BigDecimal.ONE.subtract(ACCOUNTING_REDUCTION.multiply(BigDecimal.valueOf(skills.accounting()))));
        BigDecimal broker = BASE_BROKER.subtract(BROKER_REDUCTION.multiply(BigDecimal.valueOf(skills.brokerRelations())))
                .subtract(FACTION_REDUCTION.multiply(skills.factionStanding()))
                .subtract(CORP_REDUCTION.multiply(skills.corporationStanding())).max(MIN_BROKER_RATE);
        return new Rates(tax, broker);
    }

    static Amounts amounts(Quote quote, Mode mode, Rates rates) {
        BigDecimal gross = quote.gross();
        BigDecimal tax = mode.selling ? Isk.round(gross.multiply(rates.tax())) : BigDecimal.ZERO;
        BigDecimal broker = mode.listed ? Isk.round(gross.multiply(rates.broker()).max(MIN_ORDER_FEE)) : BigDecimal.ZERO;
        BigDecimal output = mode.selling ? gross.subtract(tax).subtract(broker) : gross.add(broker);
        return new Amounts(tax, broker, Isk.round(output));
    }

    enum Hub {
        JITA("Jita 4-4", "Caldari Navy Assembly Plant", "Caldari State", "Caldari Navy", 10000002, 60003760),
        AMARR("Amarr VIII", "Emperor Family Academy", "Amarr Empire", "Emperor Family", 10000043, 60008494),
        DODIXIE("Dodixie IX-20", "Federation Navy Assembly Plant", "Gallente Federation", "Federation Navy", 10000032, 60011866),
        RENS("Rens VI-8", "Brutor Tribe Treasury", "Minmatar Republic", "Brutor Tribe", 10000030, 60004588),
        HEK("Hek VIII-12", "Boundless Creation Factory", "Minmatar Republic", "Boundless Creation", 10000042, 60005686);

        private final String name;
        final String stationName;
        final String faction;
        final String corporation;
        final long region;
        final long station;

        Hub(String name, String stationName, String faction, String corporation, long region, long station) {
            this.name = name;
            this.stationName = stationName;
            this.faction = faction;
            this.corporation = corporation;
            this.region = region;
            this.station = station;
        }

        @Override public String toString() { return name; }
    }

    enum Mode {
        BUY_NOW("Buy now", false, false, false),
        SELL_NOW("Sell now", true, true, false),
        BUY_ORDER("Place buy order", true, false, true),
        SELL_ORDER("List sell order", false, true, true);

        private final String label;
        final boolean useBids;
        final boolean selling;
        final boolean listed;

        Mode(String label, boolean useBids, boolean selling, boolean listed) {
            this.label = label;
            this.useBids = useBids;
            this.selling = selling;
            this.listed = listed;
        }

        @Override public String toString() { return label; }
    }

    record Skills(int accounting, int brokerRelations, BigDecimal factionStanding, BigDecimal corporationStanding) {
        Skills withoutSkillBonuses() {
            return new Skills(0, 0, factionStanding, corporationStanding);
        }
    }

    record Rates(BigDecimal tax, BigDecimal broker) {}
    record Amounts(BigDecimal tax, BigDecimal broker, BigDecimal output) {}
    record Snapshot(Hub hub, List<ItemBook> books, Instant readAt) {}
    record ItemBook(InventoryList.Item item, List<EsiClient.MarketOrder> orders, String unavailable) {}

    record Quote(InventoryList.Item item, BigInteger priced, BigDecimal gross, String status) {
        BigDecimal perUnit(BigDecimal total) {
            return total.divide(new BigDecimal(priced), 2, RoundingMode.HALF_UP);
        }
    }
}
