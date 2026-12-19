package NormalManV2;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.Strictness;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.annotations.SerializedName;
import com.google.gson.reflect.TypeToken;

import java.io.IOException;
import java.math.BigDecimal;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

final class EsiClient {
    private static final Gson JSON = new GsonBuilder().setStrictness(Strictness.STRICT).create();
    private static final int MIB = 1024 * 1024;
    private static final int MAX_PAGES = 128;
    static final URI TRANQUILITY = URI.create("https://esi.evetech.net");
    private final HttpClient http;
    private final URI base;
    private final String token;
    private final String userAgent;
    private final LinkedHashMap<MarketKey, CachedOrders> marketCache = new LinkedHashMap<>(32, 0.75f, true);
    private volatile CachedPrices priceCache = new CachedPrices(Map.of(), Instant.MIN);

    EsiClient(HttpClient http, URI base, String token, String userAgent) {
        this.http = http;
        this.base = base;
        this.token = token;
        this.userAgent = userAgent;
    }

    List<Observer> observers(long corporation) throws IOException, InterruptedException {
        return pages("/corporation/" + corporation + "/mining/observers", true, new TypeToken<List<Observer>>() {}).rows();
    }

    List<Observation> mining(long corporation, long observer) throws IOException, InterruptedException {
        return pages("/corporation/" + corporation + "/mining/observers/" + observer, true,
                new TypeToken<List<Observation>>() {}).rows();
    }

    List<MarketOrder> stationOrders(long region, long station, long type) throws IOException, InterruptedException {
        MarketKey key = new MarketKey(region, station, type);
        CachedOrders cached;
        synchronized (marketCache) { cached = marketCache.get(key); }
        if (cached != null && Instant.now().isBefore(cached.expires())) {
            return cached.orders();
        }
        String path = "/markets/" + region + "/orders?order_type=all&type_id=" + type;
        var book = pages(path, false, new TypeToken<List<MarketOrder>>() {});
        List<MarketOrder> orders = book.rows().stream().filter(order -> order.location() == station).toList();
        if (Instant.now().isBefore(book.expires())) {
            synchronized (marketCache) {
                CachedOrders current = marketCache.get(key);
                if (current == null || !current.expires().isAfter(book.expires())) {
                    marketCache.put(key, new CachedOrders(orders, book.expires()));
                    if (marketCache.size() > 256) marketCache.pollFirstEntry();
                }
            }
        }
        return orders;
    }

    List<AllianceChange> allianceHistory(long corporation) throws IOException, InterruptedException {
        String path = "/corporations/" + corporation + "/alliancehistory";
        List<AllianceChange> history = readList(send(request(path).GET().build()), new TypeToken<>() {});
        history.sort(Comparator.comparing(AllianceChange::start).thenComparingLong(AllianceChange::recordId));
        return history;
    }

    Map<Long, BigDecimal> prices() throws IOException, InterruptedException {
        CachedPrices cached = priceCache;
        if (Instant.now().isBefore(cached.expires())) {
            return cached.prices();
        }
        HttpResponse<byte[]> response = send(request("/markets/prices").GET().build());
        List<MarketPrice> prices = readList(response, new TypeToken<>() {});
        Map<Long, BigDecimal> byType = new HashMap<>();
        for (MarketPrice price : prices) {
            if (price.average() != null && price.average().signum() > 0) {
                byType.put(price.typeId(), price.average());
            }
        }
        CachedPrices refreshed = new CachedPrices(Map.copyOf(byType), expiry(response));
        synchronized (this) {
            if (!priceCache.expires().isAfter(refreshed.expires())) priceCache = refreshed;
        }
        return refreshed.prices();
    }

    Map<String, ItemType> resolveItems(List<InventoryList.Item> items) throws IOException, InterruptedException {
        Set<String> names = new LinkedHashSet<>();
        for (var item : items) {
            names.add(item.name());
        }
        List<String> requested = List.copyOf(names);
        Map<String, ItemType> types = new HashMap<>();
        for (int start = 0; start < requested.size(); start += 500) {
            List<String> batch = requested.subList(start, Math.min(start + 500, requested.size()));
            ItemLookup response = readJson(send(postJson("/universe/ids", batch)), TypeToken.get(ItemLookup.class));
            if (response.items() != null) {
                for (ItemType type : response.items()) {
                    if (type == null || type.id() <= 0 || type.name() == null || type.name().isBlank()) {
                        throw new IOException("ESI returned an invalid item from /universe/ids.");
                    }
                    types.put(InventoryList.Item.nameKey(type.name()), type);
                }
            }
        }
        return types;
    }

    Map<Long, String> names(Set<Long> ids) throws IOException, InterruptedException {
        List<Long> requested = List.copyOf(ids);
        Map<Long, String> names = new HashMap<>();
        for (int start = 0; start < requested.size(); start += 1000) {
            List<Long> batch = requested.subList(start, Math.min(start + 1000, requested.size()));
            resolveNames(batch, names, new int[]{64});
        }
        return names;
    }

    private void resolveNames(List<Long> ids, Map<Long, String> names, int[] remaining) throws IOException, InterruptedException {
        if (--remaining[0] < 0) throw new IOException("ESI name resolution exceeded the retired-ID search limit.");
        HttpRequest lookup = postJson("/universe/names", ids);
        HttpResponse<byte[]> response = http.send(lookup, BoundedHttpBody.handler(2 * MIB, 30));
        if (response.statusCode() == 404) {
            // Isolate retired IDs so they do not hide the names of valid IDs in the same batch.
            if (ids.size() > 1) {
                int middle = ids.size() / 2;
                resolveNames(ids.subList(0, middle), names, remaining);
                resolveNames(ids.subList(middle, ids.size()), names, remaining);
            }
            return;
        }
        List<Name> resolved = readList(check(lookup, response), new TypeToken<>() {});
        for (Name name : resolved) {
            if (name.id() <= 0 || name.name() == null || name.name().isBlank()) {
                throw new IOException("ESI returned an invalid name from /universe/names.");
            }
            names.put(name.id(), name.name());
        }
    }

    private <T> PageResult<T> pages(String path, boolean authenticated, TypeToken<List<T>> type)
            throws IOException, InterruptedException {
        List<T> rows = new ArrayList<>();
        int pages = 1;
        long bytes = 0;
        var orderIds = new java.util.HashSet<Long>();
        Instant deadline = Instant.now().plusSeconds(120);
        String lastModified = null;
        String expiresHeader = null;
        String separator = path.contains("?") ? "&" : "?";
        Instant expires = Instant.MAX;
        for (int page = 1; page <= pages; page++) {
            if (Instant.now().isAfter(deadline)) throw new IOException("ESI pagination exceeded its time budget.");
            HttpRequest.Builder request = request(path + separator + "page=" + page);
            if (authenticated) {
                if (token == null || token.length() > 16384 || !token.matches("[A-Za-z0-9._~-]+")) {
                    throw new IOException("Enter a valid EVE access token or sign in again.");
                }
                request.header("Authorization", "Bearer " + token);
            }
            HttpResponse<byte[]> response = send(request.GET().build());
            bytes += response.body().length;
            if (bytes > 32L * MIB) throw new IOException("The complete ESI dataset exceeds the supported size.");
            int pageCount = pageCount(response);
            String pageModified = response.headers().firstValue("Last-Modified").orElse("");
            String pageExpires = response.headers().firstValue("Expires").orElse("");
            if (page == 1) {
                pages = pageCount;
                lastModified = pageModified;
                expiresHeader = pageExpires;
                if (pages > 1 && pageModified.isEmpty() && pageExpires.isEmpty()) {
                    throw new IOException("ESI omitted the source timestamps for a multi-page dataset.");
                }
            } else if (pageCount != pages || !pageModified.equals(lastModified) ||
                    (lastModified.isEmpty() && !pageExpires.equals(expiresHeader))) {
                throw new IOException("ESI refreshed " + response.uri().getPath() + " before all pages loaded. Try again.");
            }
            Instant pageExpiry = expiry(response);
            if (pageExpiry.isBefore(expires)) {
                expires = pageExpiry;
            }
            var batch = readList(response, type);
            for (T row : batch) {
                if (row instanceof MarketOrder order && !orderIds.add(order.id())) {
                    throw new IOException("ESI repeated an order across pages. Refresh the complete order book.");
                }
            }
            rows.addAll(batch);
        }
        return new PageResult<>(rows, expires);
    }

    private static int pageCount(HttpResponse<?> response) throws IOException {
        try {
            int count = Integer.parseInt(response.headers().firstValue("X-Pages").orElse(""));
            if (count > 0 && count <= MAX_PAGES && response.headers().allValues("X-Pages").size() == 1) {
                return count;
            }
        } catch (NumberFormatException ignored) {
            // Report invalid numeric and non-numeric values in the same way.
        }
        throw new IOException("ESI returned an invalid page count for " + response.uri().getPath() + ".");
    }

    private static Instant expiry(HttpResponse<?> response) {
        String header = response.headers().firstValue("Expires").orElse("");
        try {
            return ZonedDateTime.parse(header, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant();
        } catch (DateTimeParseException ignored) {
            return Instant.MIN;
        }
    }

    private HttpRequest postJson(String path, List<?> batch) {
        return request(path).header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(JSON.toJson(batch))).build();
    }

    private HttpRequest.Builder request(String path) {
        return HttpRequest.newBuilder(base.resolve(path)).timeout(Duration.ofSeconds(30))
                .header("Accept", "application/json").header("User-Agent", userAgent)
                .header("X-Compatibility-Date", "2025-12-16");
    }

    private HttpResponse<byte[]> send(HttpRequest request) throws IOException, InterruptedException {
        String path = request.uri().getPath();
        int limit = path.equals("/markets/prices") ? 8 * MIB : path.startsWith("/corporation/") || path.endsWith("/alliancehistory")
                ? MIB : 2 * MIB;
        for (int attempt = 0; ; attempt++) {
            HttpResponse<byte[]> response = http.send(request, BoundedHttpBody.handler(limit, 30));
            int status = response.statusCode();
            if (!request.method().equals("GET") || attempt == 2 ||
                    !(status == 429 || status == 502 || status == 503 || status == 504)) return check(request,response);
            String remaining = response.headers().firstValue("X-ESI-Error-Limit-Remain").orElse("");
            if (remaining.matches("[01]")) return check(request,response);
            long wait = 250L << attempt;
            String retry = response.headers().firstValue("Retry-After").orElse("");
            if (!retry.isEmpty()) {
                if (!retry.matches("[0-9]{1,2}") || Integer.parseInt(retry) > 2) return check(request,response);
                wait = Math.max(wait, 1000L * Integer.parseInt(retry));
            } else if (status == 429) return check(request,response);
            Thread.sleep(wait);
        }
    }

    private static HttpResponse<byte[]> check(HttpRequest request, HttpResponse<byte[]> response) throws IOException {
        if (response.statusCode() == 200) {
            return response;
        }
        String message = "ESI returned HTTP " + response.statusCode() + " for " + request.uri().getPath() + ".";
        if (response.statusCode() == 429) {
            String retry = response.headers().firstValue("Retry-After").orElse("");
            message += retry.matches("[0-9]+") ? " Wait " + retry + " seconds before retrying." : " Try again later.";
        }
        if ((response.statusCode() == 401 || response.statusCode() == 403)
                && request.headers().firstValue("Authorization").isPresent()) {
            message += " Check the selected corporation, character role, and mining ledger scope.";
        }
        throw new IOException(message);
    }

    private static <T> List<T> readList(HttpResponse<byte[]> response, TypeToken<List<T>> type) throws IOException {
        List<T> data = readJson(response, type);
        if (data.contains(null)) {
            throw new IOException("ESI returned an incomplete response for " + response.uri().getPath() + ".");
        }
        return data;
    }

    private static <T> T readJson(HttpResponse<byte[]> response, TypeToken<T> type) throws IOException {
        try {
            String media = response.headers().firstValue("Content-Type").orElse("").split(";",2)[0].strip();
            if (!media.equalsIgnoreCase("application/json")) throw new IOException("ESI did not return JSON.");
            JsonElement tree = JSON.fromJson(new String(response.body(), StandardCharsets.UTF_8),JsonElement.class);
            validateResponse(response.uri().getPath(), tree);
            T data = JSON.fromJson(tree, type);
            if (data != null) {
                return data;
            }
        } catch (RuntimeException failure) {
            throw new IOException("ESI returned invalid JSON for " + response.uri().getPath() + ".");
        }
        throw new IOException("ESI returned an empty response for " + response.uri().getPath() + ".");
    }

    private static void validateResponse(String path, JsonElement tree) throws IOException {
        if (tree == null || tree.isJsonNull()) throw new IOException("ESI returned an empty response.");
        JsonElement rows = tree;
        if (path.endsWith("/universe/ids")) {
            if (!tree.isJsonObject()) throw new IOException("ESI returned an invalid item lookup.");
            rows = tree.getAsJsonObject().get("inventory_types");
            if (rows == null) return; // ESI can omit categories without matches.
        }
        if (!rows.isJsonArray()) throw new IOException("ESI returned an invalid list.");
        for (JsonElement entry : rows.getAsJsonArray()) {
            if (!entry.isJsonObject()) throw new IOException("ESI returned an invalid record.");
            JsonObject row = entry.getAsJsonObject();
            if (path.endsWith("/orders")) {
                integers(row,"order_id","location_id","volume_remain","min_volume");
                field(row,"price",0);
                field(row,"is_buy_order",2);
            } else if (path.endsWith("/mining/observers")) integers(row,"observer_id");
            else if (path.contains("/mining/observers/")) {
                integers(row,"character_id","recorded_corporation_id","type_id","quantity");
                field(row,"last_updated",1);
            } else if (path.endsWith("/alliancehistory")) {
                integers(row,"record_id");
                field(row,"start_date",1);
                if (row.has("alliance_id") && !row.get("alliance_id").isJsonNull()) integers(row,"alliance_id");
            } else if (path.endsWith("/markets/prices")) {
                integers(row,"type_id");
                if (row.has("average_price") && !row.get("average_price").isJsonNull()) field(row,"average_price",0);
            } else {
                integers(row,"id");
                field(row,"name",1);
            }
        }
    }

    private static void integers(JsonObject row, String... names) throws IOException {
        for (String name : names) {
            try { field(row,name,0).getAsBigDecimal().longValueExact(); }
            catch (ArithmeticException | NumberFormatException invalid) { throw new IOException("ESI returned an invalid integer field."); }
        }
    }

    private static JsonElement field(JsonObject row, String name, int kind) throws IOException {
        var value = row.get(name);
        if (value == null || !value.isJsonPrimitive()) throw new IOException("ESI omitted a required field.");
        var primitive = value.getAsJsonPrimitive();
        if (!(kind == 0 ? primitive.isNumber() : kind == 1 ? primitive.isString() : primitive.isBoolean())) {
            throw new IOException("ESI returned an unexpected field type.");
        }
        return value;
    }

    record Observer(@SerializedName("observer_id") long id) {
        Observer {
            if (id <= 0) throw new IllegalArgumentException("ESI returned an invalid observer ID.");
        }
    }

    record Observation(@SerializedName("character_id") long characterId,
                       @SerializedName("recorded_corporation_id") long minerCorporationId,
                       @SerializedName("type_id") long typeId,
                       @SerializedName("quantity") Long quantity,
                       @SerializedName("last_updated") String date) {
        Observation {
            if (characterId <= 0 || minerCorporationId <= 0 || typeId <= 0 || quantity == null || quantity < 0) {
                throw new IllegalArgumentException("ESI returned an invalid mining observation.");
            }
            LocalDate.parse(date);
        }
    }

    record AllianceChange(@SerializedName("start_date") String date,
                          @SerializedName("record_id") long recordId,
                          @SerializedName("alliance_id") Long allianceId) {
        AllianceChange {
            if (recordId <= 0 || allianceId != null && allianceId <= 0) throw new IllegalArgumentException("Invalid alliance history.");
            Instant.parse(date);
        }
        Instant start() {
            return Instant.parse(date);
        }
    }

    private record MarketPrice(@SerializedName("type_id") long typeId,
                               @SerializedName("average_price") BigDecimal average) {
        MarketPrice { if (typeId <= 0) throw new IllegalArgumentException("Invalid price identity."); }
    }

    record ItemType(long id, String name) {}

    record MarketOrder(@SerializedName("order_id") long id,
                       @SerializedName("location_id") long location,
                       @SerializedName("is_buy_order") boolean buy,
                       @SerializedName("volume_remain") long available,
                       @SerializedName("min_volume") long minimum,
                       String issued, BigDecimal price) {
        MarketOrder {
            if (id <= 0 || location <= 0 || available < 0 || minimum <= 0 || price == null || price.signum() <= 0) {
                throw new IllegalArgumentException("Invalid market order.");
            }
        }
    }

    private record MarketKey(long region, long station, long type) {}
    private record CachedOrders(List<MarketOrder> orders, Instant expires) {}
    private record CachedPrices(Map<Long, BigDecimal> prices, Instant expires) {}
    private record PageResult<T>(List<T> rows, Instant expires) {}

    private record ItemLookup(@SerializedName("inventory_types") List<ItemType> items) {}

    private record Name(long id, String name) {}
}
