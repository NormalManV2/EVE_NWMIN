package NormalManV2;

import NormalManV2.InventoryList.Item;
import java.math.BigInteger;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;

final class MaterialsShortfall {
    private MaterialsShortfall() {}

    static List<Item> calculate(String requirements, String inventory) {
        return calculate(requirements, inventory, BigInteger.ONE);
    }

    static List<Item> calculate(String requirements, String inventory, BigInteger batches) {
        if (batches.signum() <= 0) {
            throw new IllegalArgumentException("Enter at least one batch.");
        }
        var required = parse(requirements, "Required materials");
        var stock = new HashMap<String, BigInteger>();
        if (!inventory.isBlank()) {
            for (Item item : parse(inventory, "On-hand inventory")) {
                stock.put(Item.nameKey(item.name()), item.quantity());
            }
        }
        var missing = new ArrayList<Item>();
        for (Item item : required) {
            var available = stock.getOrDefault(Item.nameKey(item.name()), BigInteger.ZERO);
            var deficit = item.quantity().multiply(batches).subtract(available);
            if (deficit.signum() > 0) {
                missing.add(new Item(item.name(), deficit));
            }
        }
        return List.copyOf(missing);
    }

    private static List<Item> parse(String input, String label) {
        try {
            return InventoryList.parse(input);
        } catch (IllegalArgumentException failure) {
            throw new IllegalArgumentException(label + ": " + failure.getMessage(), failure);
        }
    }
}
