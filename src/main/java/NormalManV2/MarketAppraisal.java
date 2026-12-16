package NormalManV2;

import NormalManV2.InventoryList.Item;

import java.io.IOException;
import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

final class MarketAppraisal {
    private MarketAppraisal() {}

    static Appraisal appraise(EsiClient esi, String input) throws IOException, InterruptedException {
        List<Item> items = InventoryList.parse(input);
        Map<String, EsiClient.ItemType> types = esi.resolveItems(items);
        Map<Long, BigDecimal> prices = types.isEmpty() ? Map.of() : esi.prices();
        List<AppraisalRow> rows = new ArrayList<>();
        BigDecimal total = BigDecimal.ZERO;
        int unknown = 0;
        int unpriced = 0;
        for (Item item : items) {
            var type = types.get(Item.nameKey(item.name()));
            if (type == null) {
                rows.add(new AppraisalRow(item, null, null, Status.UNKNOWN));
                unknown++;
                continue;
            }
            BigDecimal price = prices.get(type.id());
            if (price == null) {
                rows.add(new AppraisalRow(item.withName(type.name()), null, null, Status.UNPRICED));
                unpriced++;
                continue;
            }
            BigDecimal value = Isk.round(price.multiply(new BigDecimal(item.quantity())));
            total = total.add(value);
            rows.add(new AppraisalRow(item.withName(type.name()), price, value, Status.PRICED));
        }
        return new Appraisal(List.copyOf(rows), total, unknown, unpriced);
    }

    enum Status {
        UNKNOWN("Item not found"),
        UNPRICED("No average price"),
        PRICED("Priced");

        private final String label;

        Status(String label) {
            this.label = label;
        }

        @Override
        public String toString() {
            return label;
        }
    }

    record AppraisalRow(Item item, BigDecimal unitPrice, BigDecimal value, Status status) {}
    record Appraisal(List<AppraisalRow> rows, BigDecimal total, int unknown, int unpriced) {}
}
