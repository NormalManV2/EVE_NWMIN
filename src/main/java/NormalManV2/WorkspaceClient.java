package NormalManV2;

import com.google.gson.Gson;
import com.google.gson.JsonObject;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Set;

final class WorkspaceClient {
    static final String LIVE_ORIGIN = "https://nwmin.normalplugins.com";
    private static final Gson JSON = new Gson();
    private static final HttpClient HTTP = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(8)).build();
    private final URI origin;
    private String token;
    private Board snapshot;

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

    void pair(String code) throws IOException, InterruptedException {
        JsonObject result = request("/api/redeem", Map.of("code", code.strip()), JsonObject.class);
        token = result.get("token").getAsString();
        snapshot = null;
    }

    Board board() throws IOException, InterruptedException {
        String path = snapshot == null ? "/api/board" : "/api/board?version=" + snapshot.version();
        Board result = request(path, null, Board.class);
        if (result.orders() != null) {
            snapshot = result;
        }
        if (snapshot == null || !snapshot.version().equals(result.version())) {
            throw new IOException("The server returned an incomplete order board.");
        }
        return snapshot;
    }

    void create(NewOrder order) throws IOException, InterruptedException {
        request("/api/orders", order, JsonObject.class);
    }

    void reserve(Order order) throws IOException, InterruptedException {
        request("/api/orders/" + order.id(), Map.of("revision", order.revision(), "operation", "reserve"), JsonObject.class);
    }

    void change(Order order, Action action) throws IOException, InterruptedException {
        change(order, action, "");
    }

    void change(Order order, Action action, String outcome) throws IOException, InterruptedException {
        request("/api/orders/" + order.id(), Map.of("revision", order.revision(), "next", action.next(), "outcome", outcome), JsonObject.class);
    }

    void logout() throws IOException, InterruptedException {
        request("/api/logout", Map.of(), JsonObject.class);
    }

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
        var response = HTTP.send(builder.build(), HttpResponse.BodyHandlers.ofString());
        if (!response.headers().firstValue("Content-Type").orElse("").startsWith("application/json")) {
            throw new IOException("Check the workspace URL. The server did not return workspace data.");
        }
        if (response.statusCode() == 401 || (response.statusCode() == 403 && path.startsWith("/api/board"))) {
            throw new SessionExpired();
        }
        if (response.statusCode() / 100 != 2) {
            var failure = JSON.fromJson(response.body(), JsonObject.class);
            String message = failure.get("error").getAsString();
            if (response.statusCode() == 409) throw new Conflict(message);
            throw new IOException(message);
        }
        return JSON.fromJson(response.body(), type);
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

    record Board(String version, Member member, List<Order> orders) {}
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
                case "COMPLETE" -> "Completed";
                default -> status.charAt(0) + status.substring(1).toLowerCase(java.util.Locale.ROOT);
            };
        }
    }
}
