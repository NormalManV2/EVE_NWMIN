package NormalManV2;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.Strictness;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.Instant;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;

final class WorkspaceClient {
    static final String LIVE_ORIGIN = "https://nwmin.normalplugins.com";
    private static final Gson JSON = new GsonBuilder().setStrictness(Strictness.STRICT).create();
    private static final HttpClient HTTP = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(8)).build();
    private final URI origin;
    private String token;
    private Board snapshot;
    private boolean legacy;

    static String initialOrigin(String saved, String override) {
        if (override != null && !override.isBlank()) return override.strip();
        if (saved == null || saved.isBlank()) return LIVE_ORIGIN;
        // Migrate the previous preview default, while preserving other corporation URLs.
        return switch (saved.strip()) {
            case "http://127.0.0.1:8787", "http://127.0.0.1:8787/",
                 "http://localhost:8787", "http://localhost:8787/" -> LIVE_ORIGIN;
            default -> saved.strip();
        };
    }

    WorkspaceClient(String address) {
        URI uri = URI.create(address.strip());
        boolean local = Set.of("localhost", "127.0.0.1").contains(String.valueOf(uri.getHost()));
        if (uri.getHost() == null || uri.getUserInfo() != null || uri.getQuery() != null || uri.getFragment() != null
                || !Set.of("", "/").contains(uri.getPath())
                || !("https".equals(uri.getScheme()) || (local && "http".equals(uri.getScheme())))) {
            throw new IllegalArgumentException("Enter an HTTPS workspace URL or the local preview URL.");
        }
        origin = uri;
    }

    URI origin() {
        return origin;
    }

    synchronized void pair(String code) throws IOException, InterruptedException {
        JsonObject result = request("/api/redeem", Map.of("code", code.strip()), JsonObject.class);
        String paired = string(result, "token");
        if (!paired.matches("[a-f0-9-]{72}")) throw invalid();
        token = paired;
        snapshot = null;
        legacy = false;
    }

    synchronized Board board() throws IOException, InterruptedException {
        if (legacy) return legacyBoard();
        try {
            return syncBoard();
        } catch (UnsupportedBoard fallback) {
            legacy = true;
            snapshot = null;
            return legacyBoard();
        }
    }

    private Board legacyBoard() throws IOException, InterruptedException {
        String path = snapshot == null ? "/api/board" : "/api/board?version=" + snapshot.version();
        JsonObject result = request(path, null, JsonObject.class);
        String version = string(result, "version");
        if (result.has("orders")) {
            Board replacement = new Board(version, member(result), orders(result, true));
            snapshot = replacement;
        }
        if (snapshot == null || !snapshot.version().equals(version)) {
            throw new IOException("The server returned an incomplete order board.");
        }
        return snapshot;
    }

    private Board syncBoard() throws IOException, InterruptedException {
        for (int attempt = 0; attempt < 2; attempt++) {
            var active = new LinkedHashMap<String, Order>();
            Board prior = snapshot;
            String cursor = prior == null ? null : prior.version();
            Member viewer = prior == null ? null : prior.member();
            if (prior != null) for (Order order : prior.orders()) active.put(order.id(), order);
            if (cursor == null) {
                String next = null;
                boolean reset = false;
                do {
                    JsonObject page = protocol("/api/board/v2" + (next == null ? "" : "?cursor=" + next));
                    viewer = member(page);
                    if (reset(page)) { reset = true; break; }
                    cursor = cursor(page, "cursor", false);
                    for (Order order : orders(page, false)) {
                        if (order.closed() || active.putIfAbsent(order.id(), order) != null) throw invalid();
                    }
                    String previous = next;
                    next = cursor(page, "next", true);
                    if (next != null && next.equals(previous)) throw invalid();
                } while (next != null);
                if (reset) { snapshot = null; continue; }
            }
            boolean more;
            boolean reset = false;
            do {
                JsonObject delta = protocol("/api/board/v2?mode=delta&cursor=" + cursor);
                Member current = member(delta);
                if (reset(delta)) { reset = true; break; }
                if (current.pilot() != viewer.pilot() || current.manager() != viewer.manager()) {
                    snapshot = null;
                    throw invalid();
                }
                viewer = current;
                for (JsonElement entry : array(delta, "changes", 40)) {
                    JsonObject change = object(entry);
                    String id = orderId(change, "id");
                    JsonElement record = change.get("order");
                    if (record == null) throw invalid();
                    if (record.isJsonNull()) active.remove(id);
                    else {
                        Order order = order(object(record), false);
                        if (!id.equals(order.id()) || order.closed()) throw invalid();
                        active.put(id, order);
                    }
                }
                String next = cursor(delta, "cursor", false);
                more = bool(delta, "more");
                if (more && next.equals(cursor)) throw invalid();
                cursor = next;
            } while (more);
            if (reset) { snapshot = null; continue; }
            if (prior != null && cursor.equals(prior.version()) && viewer.equals(prior.member())) return prior;
            List<Order> sorted = active.values().stream()
                    .sorted(Comparator.comparing(Order::due).thenComparing(Order::id)).toList();
            snapshot = new Board(cursor, viewer, sorted);
            return snapshot;
        }
        throw new IOException("The order board changed during synchronization. Refresh to synchronize again.");
    }

    synchronized HistoryPage history(String after) throws IOException, InterruptedException {
        if (legacy) return new HistoryPage(legacyBoard(), null);
        JsonObject page = protocol("/api/board/v2?mode=history" + (after == null ? "" : "&cursor=" + after));
        if (reset(page)) {
            snapshot = null;
            page = protocol("/api/board/v2?mode=history");
        }
        return new HistoryPage(new Board(cursor(page,"cursor",false), member(page), orders(page,false)), cursor(page,"next",true));
    }

    synchronized OrderDetail detail(String id, Integer before) throws IOException, InterruptedException {
        if (legacy) {
            var order = legacyBoard().orders().stream().filter(row -> row.id().equals(id)).findFirst();
            if (order.isEmpty()) throw new IOException("This order is no longer available.");
            return new OrderDetail(order.get(), null);
        }
        JsonObject result = request("/api/board/v2/orders/" + id + (before == null ? "" : "?before=" + before), null, JsonObject.class);
        member(result);
        Order order = order(object(result.get("order")), true);
        if (!order.id().equals(id) || !result.has("before")) throw invalid();
        return new OrderDetail(order, result.get("before").isJsonNull() ? null : quantity(result, "before"));
    }

    synchronized void create(NewOrder order) throws IOException, InterruptedException {
        request("/api/orders", order, JsonObject.class);
    }

    synchronized void reserve(Order order) throws IOException, InterruptedException {
        request("/api/orders/" + order.id(), Map.of("revision", order.revision(), "operation", "reserve"), JsonObject.class);
    }

    void change(Order order, Action action) throws IOException, InterruptedException {
        change(order, action, "");
    }

    synchronized void change(Order order, Action action, String outcome) throws IOException, InterruptedException {
        request("/api/orders/" + order.id(), Map.of("revision", order.revision(), "next", action.next(), "outcome", outcome), JsonObject.class);
    }

    synchronized void logout() throws IOException, InterruptedException {
        try { request("/api/logout", Map.of(), JsonObject.class); }
        finally { clear(); }
    }

    private void clear() {
        token = null;
        snapshot = null;
    }

    private JsonObject protocol(String path) throws IOException, InterruptedException {
        JsonObject response = request(path, null, JsonObject.class);
        if (quantity(response, "protocol") != 2) throw invalid();
        return response;
    }

    private static IOException invalid() { return new IOException("The workspace returned invalid or incomplete data."); }

    private static JsonObject object(JsonElement value) throws IOException {
        if (value == null || !value.isJsonObject()) throw invalid();
        return value.getAsJsonObject();
    }

    private static String string(JsonObject json, String field) throws IOException {
        JsonElement value = json.get(field);
        if (value == null || !value.isJsonPrimitive() || !value.getAsJsonPrimitive().isString()) throw invalid();
        return value.getAsString();
    }

    private static boolean bool(JsonObject json, String field) throws IOException {
        JsonElement value = json.get(field);
        if (value == null || !value.isJsonPrimitive() || !value.getAsJsonPrimitive().isBoolean()) throw invalid();
        return value.getAsBoolean();
    }

    private static long number(JsonObject json, String field) throws IOException {
        JsonElement value = json.get(field);
        if (value == null || !value.isJsonPrimitive() || !value.getAsJsonPrimitive().isNumber()) throw invalid();
        try {
            long number = value.getAsBigDecimal().longValueExact();
            if (number <= 0 || number > 9_007_199_254_740_991L) throw invalid();
            return number;
        } catch (ArithmeticException | NumberFormatException invalid) { throw invalid(); }
    }

    private static int quantity(JsonObject json, String field) throws IOException {
        long value = number(json,field);
        if (value > Integer.MAX_VALUE) throw invalid();
        return (int) value;
    }

    private static List<JsonElement> array(JsonObject json, String field, int max) throws IOException {
        JsonElement value = json.get(field);
        if (value == null || !value.isJsonArray() || value.getAsJsonArray().size() > max) throw invalid();
        return value.getAsJsonArray().asList();
    }

    private static Member member(JsonObject json) throws IOException {
        JsonObject value = object(json.get("member"));
        String name = string(value,"name");
        if (name.isBlank()) throw invalid();
        return new Member(number(value,"pilot"),name,string(value,"ticker"),bool(value,"manager"));
    }

    private static boolean reset(JsonObject json) throws IOException { return json.has("reset") && bool(json,"reset"); }

    private static String cursor(JsonObject json, String field, boolean optional) throws IOException {
        if (optional && json.has(field) && json.get(field).isJsonNull()) return null;
        String value = string(json,field);
        if (!value.matches("[A-Za-z0-9_-]{1,256}")) throw invalid();
        return value;
    }

    private static String orderId(JsonObject json, String field) throws IOException {
        String value = string(json,field);
        if (!value.matches("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")) throw invalid();
        return value;
    }

    private static List<Order> orders(JsonObject page, boolean detail) throws IOException {
        var orders = new ArrayList<Order>();
        var ids = new java.util.HashSet<String>();
        for (JsonElement entry : array(page, "orders", detail ? Integer.MAX_VALUE : 40)) {
            Order order = order(object(entry),detail);
            if (!ids.add(order.id())) throw invalid();
            orders.add(order);
        }
        return List.copyOf(orders);
    }

    private static Order order(JsonObject json, boolean detail) throws IOException {
        orderId(json,"id");
        quantity(json,"quantity");
        quantity(json,"revision");
        number(json,"requester");
        var status = string(json,"status");
        if (!Set.of("REQUESTED","APPROVED","PRODUCTION","BATCHES","READY","TRANSIT","DELIVERED","COMPLETE","CANCELLED").contains(status)) throw invalid();
        for (String field : List.of("item","destination","pickup","requestedBy")) string(json,field);
        try {
            Instant.parse(string(json,"due"));
            for (JsonElement entry : array(json,"batches",Integer.MAX_VALUE)) {
                JsonObject batch = object(entry);
                number(batch,"pilot");
                quantity(batch,"quantity");
                string(batch,"name");
                bool(batch,"done");
            }
            if (detail) {
                string(json,"notes");
                object(json.get("reserved"));
                object(json.get("plan"));
                for (JsonElement entry : array(json,"actions",Integer.MAX_VALUE)) {
                    JsonObject action = object(entry);
                    string(action,"label");
                    if (!string(action,"next").matches("APPROVED|PRODUCTION|READY|TRANSIT|DELIVERED|COMPLETE|CANCELLED|(finish|release)-[0-9]+")) throw invalid();
                }
                for (JsonElement entry : array(json,"history",Integer.MAX_VALUE)) {
                    JsonObject event=object(entry);
                    Instant.parse(string(event,"at"));
                    string(event,"label");
                    string(event,"name");
                }
            }
            return JSON.fromJson(json,Order.class);
        } catch (RuntimeException invalid) { throw invalid(); }
    }

    private static final class UnsupportedBoard extends IOException {}

    private <T> T request(String path, Object payload, Class<T> type) throws IOException, InterruptedException {
        var builder = HttpRequest.newBuilder(origin.resolve(path)).timeout(Duration.ofSeconds(15))
                .header("Accept", "application/json").header("User-Agent", "EVENWMIN/2.0");
        if (token != null) {
            builder.header("Authorization", "Bearer " + token);
        }
        if (payload != null) {
            builder.header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(JSON.toJson(payload)));
        }
        int limit = legacy && path.startsWith("/api/board") ? 64 * 1024 * 1024 : 4 * 1024 * 1024;
        var denied = new AtomicBoolean();
        HttpResponse<byte[]> response;
        try {
            response = HTTP.send(builder.build(), info -> {
                denied.set(info.statusCode() == 401 || (info.statusCode() == 403 && path.startsWith("/api/board")));
                return BoundedHttpBody.handler(limit, 15).apply(info);
            });
        } catch (IOException | InterruptedException failure) {
            if (denied.get()) clear();
            if (denied.get() && failure instanceof IOException) throw new SessionExpired();
            throw failure;
        }
        if (denied.get()) {
            clear();
            throw new SessionExpired();
        }
        String mediaType = response.headers().firstValue("Content-Type").orElse("").split(";",2)[0].strip();
        if (!mediaType.equalsIgnoreCase("application/json")) throw new IOException("Check the workspace URL. The server did not return workspace data.");
        String body = new String(response.body(), StandardCharsets.UTF_8);
        if (response.statusCode() / 100 != 2) {
            if (response.statusCode() == 404 && path.equals("/api/board/v2") && snapshot == null) {
                try {
                    var failure = JSON.fromJson(body, JsonObject.class);
                    if (failure != null && "Unknown endpoint.".equals(string(failure,"error"))) throw new UnsupportedBoard();
                } catch (RuntimeException malformed) { throw invalid(); }
            }
            if (response.statusCode() == 409) throw new Conflict("The workspace changed. Refresh before trying again.");
            if (response.statusCode() == 403) throw new IOException("You do not have permission to perform this action.");
            throw new IOException("The workspace request failed (HTTP " + response.statusCode() + ").");
        }
        try {
            T value = JSON.fromJson(body,type);
            if (value == null) throw invalid();
            return value;
        } catch (RuntimeException malformed) { throw invalid(); }
    }

    static final class Conflict extends IOException {
        Conflict(String message) {
            super(message);
        }
    }

    static final class SessionExpired extends IOException {
        SessionExpired() {
            super("Session or pairing code expired. Get a new code from Pair desktop.");
        }
    }

    static final class LocalSignOut extends IOException {
        LocalSignOut() {
            super("Signed out here. The server could not confirm session revocation.");
        }
    }

    record Board(String version, Member member, List<Order> orders) {}
    record HistoryPage(Board board, String next) {}
    record OrderDetail(Order order, Integer before) {}
    record Member(long pilot, String name, String ticker, boolean manager) {}
    record NewOrder(String id, String item, int quantity, String pickup, String destination, String due, String notes, Plan plan) {
        NewOrder(String id, String item, int quantity, String pickup, String destination, String due, String notes) {
            this(id, item, quantity, pickup, destination, due, notes, null);
        }
    }
    record Action(String label, String next) {}
    record Event(String at, String name, String label) {}
    record Plan(String kind, Map<String, String> fields, Map<String, Integer> materials, String pool, Map<String, String> estimate) {}
    record Batch(long pilot, String name, int quantity, boolean done) {}
    record Order(String id, String item, int quantity, String pickup, String destination, String due, String notes,
                 String requestedBy, long requester, String assignedTo, Long assignee, String status,
                 int revision, List<Action> actions, List<Event> history, Plan plan, List<Batch> batches,
                 Map<String,Integer> reserved, String outcome) {
        boolean hasBatch(long pilot) {
            return !closed() && batches != null && batches.stream().anyMatch(b -> !b.done() && b.pilot() == pilot);
        }

        boolean needsOutcome(Action action) {
            return plan != null && (("PI".equals(plan.kind()) && action.next().equals("COMPLETE"))
                    || ("Refining".equals(plan.kind()) && status.equals("PRODUCTION") && action.next().equals("READY")));
        }
        boolean closed() {
            return status.equals("COMPLETE") || status.equals("CANCELLED");
        }

        String statusLabel() {
            return switch (status) {
                case "PRODUCTION" -> "In production";
                case "BATCHES" -> "Split production";
                case "READY" -> "Ready for pickup";
                case "TRANSIT" -> "In transit";
                case "COMPLETE" -> "Delivery closed";
                default -> status.charAt(0) + status.substring(1).toLowerCase(java.util.Locale.ROOT);
            };
        }
    }
}
