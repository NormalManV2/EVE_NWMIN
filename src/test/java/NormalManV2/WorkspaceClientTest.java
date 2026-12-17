package NormalManV2;

import NormalManV2.WorkspaceClient.Board;
import NormalManV2.WorkspaceClient.NewOrder;
import NormalManV2.WorkspaceClient.Order;
import com.google.gson.Gson;
import com.google.gson.JsonObject;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;

import java.net.CookieManager;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Map;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.*;

class WorkspaceClientTest {
    @Test
    void usesLiveWorkspaceUnlessExplicitlyConfigured() {
        String live = "https://nwmin.normalplugins.com";
        String preview = "http://127.0.0.1:8787";
        String other = "https://orders.example.com";
        assertEquals(live, WorkspaceClient.initialOrigin(null, null));
        assertEquals(live, WorkspaceClient.initialOrigin(preview, ""));
        assertEquals(live, WorkspaceClient.initialOrigin("http://localhost:8787/", null));
        assertEquals(other, WorkspaceClient.initialOrigin(other, null));
        assertEquals(preview, WorkspaceClient.initialOrigin(live, preview));
        assertEquals(URI.create(live), new WorkspaceClient(live).origin());
        assertThrows(IllegalArgumentException.class, () -> new WorkspaceClient("http://nwmin.normalplugins.com"));
        assertThrows(IllegalArgumentException.class, () -> new WorkspaceClient(live + "/auth/login"));
    }

    @Test
    @EnabledIfEnvironmentVariable(named = "EVENWMIN_PREVIEW_PORT", matches = "[0-9]{1,5}")
    void browserAndDesktopShareOneRevisionedOrderHistory() throws Exception {
        String origin = "http://127.0.0.1:" + System.getenv("EVENWMIN_PREVIEW_PORT");
        try (var web = new PreviewBrowser(URI.create(origin))) {
            assertTrue(web.get("/api/preview").get("preview").getAsBoolean());
            web.login("/auth/login?member");
            String code = web.post("/api/pair", Map.of()).get("code").getAsString();
            var desktop = new WorkspaceClient(origin);
            desktop.pair(code);
            assertThrows(WorkspaceClient.SessionExpired.class, () -> new WorkspaceClient(origin).pair(code));
            Board before = desktop.board();
            assertFalse(before.member().manager());
            assertSame(before, desktop.board());

            web.login("/auth/login");
            assertTrue(web.board().member().manager());
            var build = request("Retriever");
            web.post("/api/orders", build);
            assertNull(order(desktop.board(), build.id()).history());
            var requested = desktop.detail(build.id(), null).order();
            assertEquals(build.due(), requested.due());
            assertEquals(build.notes(), requested.notes());
            assertTrue(requested.actions().isEmpty());
            web.change(build.id(), "APPROVED");
            var approved = desktop.detail(build.id(), null).order();
            web.change(build.id(), "PRODUCTION");
            assertThrows(WorkspaceClient.Conflict.class, () -> change(desktop, approved, "PRODUCTION"));
            assertEquals("PRODUCTION", order(desktop.board(), build.id()).status());
            web.change(build.id(), "APPROVED");
            change(desktop, desktop.detail(build.id(), null).order(), "PRODUCTION");
            assertEquals(before.member().pilot(), order(web.board(), build.id()).assignee().longValue());
            change(desktop, desktop.detail(build.id(), null).order(), "READY");
            web.change(build.id(), "TRANSIT");
            assertEquals("TRANSIT", order(desktop.board(), build.id()).status());
            web.change(build.id(), "DELIVERED");
            web.change(build.id(), "COMPLETE");
            assertTrue(desktop.board().orders().stream().noneMatch(row -> row.id().equals(build.id())));
            String historyCursor = null;
            boolean foundClosedOrder = false;
            do {
                var page = desktop.history(historyCursor);
                foundClosedOrder = page.board().orders().stream().anyMatch(row -> row.id().equals(build.id()) && row.closed());
                historyCursor = page.next();
            } while (!foundClosedOrder && historyCursor != null);
            assertTrue(foundClosedOrder);
            var completed = desktop.detail(build.id(), null).order();
            assertTrue(completed.closed());
            assertEquals(order(web.board(), build.id()).history(), completed.history());
            assertEquals(9, completed.history().size());

            var delivery = request("Venture");
            desktop.create(delivery);
            desktop.create(delivery);
            assertEquals(1, web.board().orders().stream().filter(o -> o.id().equals(delivery.id())).count());
            assertEquals(delivery.destination(), order(web.board(), delivery.id()).destination());
            change(desktop, desktop.detail(delivery.id(), null).order(), "CANCELLED");
            assertEquals("CANCELLED", order(web.board(), delivery.id()).status());

            String mineral = "Test mineral " + UUID.randomUUID();
            var plan = new WorkspaceClient.Plan("Manufacturing", Map.of(), Map.of(mineral, 10), "",
                    Map.of("Materials", "20.00", "Sale proceeds", "100.00"));
            var planned = new NewOrder(UUID.randomUUID().toString(), "Planned batch", 4, "Jita", "HQ",
                    delivery.due(), "", plan);
            desktop.create(planned);
            web.post("/api/stock", Map.of("item", mineral, "quantity", 3, "previous", 0));
            desktop.reserve(order(desktop.board(), planned.id()));
            var allocated = desktop.detail(planned.id(), null).order();
            assertEquals("20.00", allocated.plan().estimate().get("Materials"));
            assertEquals(3, allocated.reserved().get(mineral));
            javax.swing.SwingUtilities.invokeAndWait(() -> {
                var missing = new java.util.ArrayList<InventoryList.Item>();
                var shortfall = new MaterialsShortfallPanel(missing::addAll);
                shortfall.loadOrder(allocated);
                var quote = PlannerPanelTest.button(shortfall, "Get hub quote");
                quote.doClick();
                assertEquals(InventoryList.parse(mineral + " x7"), missing);
            });
            desktop.logout();
            assertThrows(WorkspaceClient.SessionExpired.class, desktop::board);
            assertTrue(web.board().member().manager());
        }
    }

    private static NewOrder request(String item) {
        return new NewOrder(UUID.randomUUID().toString(), item, 4, "Jita", "HQ",
                "2027-01-20T12:00:00.000Z", "Local preview · shipment");
    }

    private static Order order(Board board, String id) {
        return board.orders().stream().filter(o -> o.id().equals(id)).findFirst().orElseThrow();
    }

    private static void change(WorkspaceClient client, Order order, String next) throws Exception {
        client.change(order, order.actions().stream().filter(a -> a.next().equals(next)).findFirst().orElseThrow());
    }

    private static final class PreviewBrowser implements AutoCloseable {
        private final Gson json = new Gson();
        private final CookieManager cookies = new CookieManager();
        private final HttpClient http = HttpClient.newBuilder().cookieHandler(cookies).build();
        private final URI origin;

        PreviewBrowser(URI origin) {
            this.origin = origin;
        }

        void login(String path) throws Exception {
            assertEquals(303, send(path, null).statusCode());
            cookies.getCookieStore().getCookies().forEach(cookie -> cookie.setVersion(0));
        }

        Board board() throws Exception {
            return json.fromJson(get("/api/board"), Board.class);
        }

        void change(String id, String next) throws Exception {
            post("/api/orders/" + id, Map.of("revision", order(board(), id).revision(), "next", next));
        }

        JsonObject get(String path) throws Exception {
            return post(path, null);
        }

        JsonObject post(String path, Object payload) throws Exception {
            var response = send(path, payload);
            assertEquals(2, response.statusCode() / 100, path + " returned " + response.statusCode());
            return json.fromJson(response.body(), JsonObject.class);
        }

        HttpResponse<String> send(String path, Object payload) throws Exception {
            var builder = HttpRequest.newBuilder(origin.resolve(path)).timeout(Duration.ofSeconds(10));
            if (payload != null) {
                builder.header("Content-Type", "application/json").header("Origin", origin.toString())
                        .POST(HttpRequest.BodyPublishers.ofString(json.toJson(payload)));
            }
            return http.send(builder.build(), HttpResponse.BodyHandlers.ofString());
        }

        @Override public void close() {
            http.close();
        }
    }
}
