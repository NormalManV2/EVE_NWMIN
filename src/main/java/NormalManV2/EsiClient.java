package NormalManV2;

import com.google.gson.Gson;
import com.google.gson.JsonParseException;
import com.google.gson.annotations.SerializedName;
import com.google.gson.reflect.TypeToken;

import java.io.IOException;
import java.math.BigDecimal;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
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
    private static final Gson JSON = new Gson();
    static final URI TRANQUILITY = URI.create("https://esi.evetech.net");
    private final HttpClient http;
    private final URI base;
    private final String token;
    private final String userAgent;
    private final LinkedHashMap<MarketKey, CachedOrders> marketCache = new LinkedHashMap<>(32, 0.75f, true);
    private CachedPrices priceCache = new CachedPrices(Map.of(), Instant.MIN);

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
        CachedOrders cached = marketCache.get(key);
        if (cached != null && Instant.now().isBefore(cached.expires())) {
            return cached.orders();
        }
        String path = "/markets/" + region + "/orders?order_type=all&type_id=" + type;
        var book = pages(path, false, new TypeToken<List<MarketOrder>>() {});
        List<MarketOrder> orders = book.rows().stream().filter(order -> order.location() == station).toList();
        if (Instant.now().isBefore(book.expires())) {
            marketCache.put(key, new CachedOrders(orders, book.expires()));
            if (marketCache.size() > 256) {
                marketCache.pollFirstEntry();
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
        if (Instant.now().isBefore(priceCache.expires())) {
            return priceCache.prices();
        }
        HttpResponse<String> response = send(request("/markets/prices").GET().build());
        List<MarketPrice> prices = readList(response, new TypeToken<>() {});
        Map<Long, BigDecimal> byType = new HashMap<>();
        for (MarketPrice price : prices) {
            if (price.average() != null && price.average().signum() > 0) {
                byType.put(price.typeId(), price.average());
            }
        }
        priceCache = new CachedPrices(Map.copyOf(byType), expiry(response));
        return priceCache.prices();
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
            resolveNames(batch, names);
        }
        return names;
    }

    private void resolveNames(List<Long> ids, Map<Long, String> names) throws IOException, InterruptedException {
        HttpRequest lookup = postJson("/universe/names", ids);
        HttpResponse<String> response = http.send(lookup, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() == 404) {
            // Isolate retired IDs so they do not hide the names of valid IDs in the same batch.
            if (ids.size() > 1) {
                int middle = ids.size() / 2;
                resolveNames(ids.subList(0, middle), names);
                resolveNames(ids.subList(middle, ids.size()), names);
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
        String lastModified = null;
        String separator = path.contains("?") ? "&" : "?";
        Instant expires = Instant.MAX;
        for (int page = 1; page <= pages; page++) {
            HttpRequest.Builder request = request(path + separator + "page=" + page);
            if (authenticated) {
                request.header("Authorization", "Bearer " + token);
            }
            HttpResponse<String> response = send(request.GET().build());
            int pageCount = pageCount(response);
            String pageModified = response.headers().firstValue("Last-Modified").orElse("");
            if (page == 1) {
                pages = pageCount;
                lastModified = pageModified;
            } else if (pageCount != pages || !pageModified.equals(lastModified)) {
                throw new IOException("ESI refreshed " + response.uri().getPath() + " before all pages loaded. Try again.");
            }
            Instant pageExpiry = expiry(response);
            if (pageExpiry.isBefore(expires)) {
                expires = pageExpiry;
            }
            rows.addAll(readList(response, type));
        }
        return new PageResult<>(rows, expires);
    }

    private static int pageCount(HttpResponse<?> response) throws IOException {
        try {
            int count = Integer.parseInt(response.headers().firstValue("X-Pages").orElse("1"));
            if (count > 0) {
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

    private HttpResponse<String> send(HttpRequest request) throws IOException, InterruptedException {
        return check(request, http.send(request, HttpResponse.BodyHandlers.ofString()));
    }

    private static HttpResponse<String> check(HttpRequest request, HttpResponse<String> response) throws IOException {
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

    private static <T> List<T> readList(HttpResponse<String> response, TypeToken<List<T>> type) throws IOException {
        List<T> data = readJson(response, type);
        if (data.contains(null)) {
            throw new IOException("ESI returned an incomplete response for " + response.uri().getPath() + ".");
        }
        return data;
    }

    private static <T> T readJson(HttpResponse<String> response, TypeToken<T> type) throws IOException {
        try {
            T data = JSON.fromJson(response.body(), type);
            if (data != null) {
                return data;
            }
        } catch (JsonParseException failure) {
            throw new IOException("ESI returned invalid JSON for " + response.uri().getPath() + ".", failure);
        }
        throw new IOException("ESI returned an empty response for " + response.uri().getPath() + ".");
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
        Instant start() {
            return Instant.parse(date);
        }
    }

    private record MarketPrice(@SerializedName("type_id") long typeId,
                               @SerializedName("average_price") BigDecimal average) {}

    record ItemType(long id, String name) {}

    record MarketOrder(@SerializedName("order_id") long id,
                       @SerializedName("location_id") long location,
                       @SerializedName("is_buy_order") boolean buy,
                       @SerializedName("volume_remain") long available,
                       @SerializedName("min_volume") long minimum,
                       String issued, BigDecimal price) {}

    private record MarketKey(long region, long station, long type) {}
    private record CachedOrders(List<MarketOrder> orders, Instant expires) {}
    private record CachedPrices(Map<Long, BigDecimal> prices, Instant expires) {}
    private record PageResult<T>(List<T> rows, Instant expires) {}

    private record ItemLookup(@SerializedName("inventory_types") List<ItemType> items) {}

    private record Name(long id, String name) {}
}
