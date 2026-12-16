package NormalManV2;

import java.math.BigInteger;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

final class InventoryList {
    private static final Pattern QUANTITY = Pattern.compile("[0-9]{1,30}|[0-9]{1,3}(,[0-9]{3}){1,9}");
    private static final Pattern PLAIN_LIST = Pattern.compile("^(.+?)\\s+[x×]\\s*([0-9,]+)$", Pattern.CASE_INSENSITIVE);

    private InventoryList() {}

    static String multibuy(List<Item> items) {
        return items.stream().map(item -> item.name() + "\t" + item.quantity())
                .collect(Collectors.joining(System.lineSeparator()));
    }

    static List<Item> parse(String input) {
        Map<String, Item> items = new LinkedHashMap<>();
        int lineNumber = 0;
        for (String line : input.split("\\R")) {
            lineNumber++;
            if (line.isBlank()) {
                continue;
            }
            String name = line.strip();
            String amount = "1";
            if (line.contains("\t")) {
                String[] cells = line.split("\t", -1);
                name = cells[0].strip();
                amount = cells[1].isBlank() ? "1" : cells[1].strip();
                if (name.equalsIgnoreCase("name") && (amount.equalsIgnoreCase("quantity") || amount.equalsIgnoreCase("qty"))) {
                    continue;
                }
            } else {
                var match = PLAIN_LIST.matcher(name);
                if (match.matches()) {
                    name = match.group(1).strip();
                    amount = match.group(2);
                }
            }
            if (name.isEmpty() || name.length() > 200 || !QUANTITY.matcher(amount).matches()) {
                throw new IllegalArgumentException("Line " + lineNumber + " needs an item name and a whole-number quantity.");
            }
            BigInteger quantity = new BigInteger(amount.replace(",", ""));
            if (quantity.signum() <= 0) {
                throw new IllegalArgumentException("Line " + lineNumber + " needs a quantity greater than zero.");
            }
            String key = Item.nameKey(name);
            items.merge(key, new Item(name, quantity),
                    (first, second) -> new Item(first.name(), first.quantity().add(second.quantity())));
        }
        if (items.isEmpty()) {
            throw new IllegalArgumentException("Paste or enter at least one item.");
        }
        return List.copyOf(items.values());
    }

    record Item(String name, BigInteger quantity) {
        static String nameKey(String name) {
            return name.toLowerCase(Locale.ROOT);
        }

        Item withName(String canonicalName) {
            return new Item(canonicalName, quantity);
        }
    }
}
