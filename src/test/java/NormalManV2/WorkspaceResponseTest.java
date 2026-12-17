package NormalManV2;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;

import javax.swing.JPasswordField;
import javax.swing.SwingUtilities;
import java.awt.Component;
import java.awt.Container;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.prefs.Preferences;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.*;

class WorkspaceResponseTest {
    private static final String TOKEN = "01234567-89ab-4cde-8f01-23456789abcd".repeat(2);
    private static final String MEMBER = "{\"pilot\":20,\"name\":\"Fixture pilot\",\"ticker\":\"TEST\",\"manager\":false}";
    private static final String EMPTY = "{\"protocol\":2,\"orders\":[],\"member\":" + MEMBER + ",\"cursor\":\"abc\",\"next\":null}";
    private static final String DELTA = "{\"protocol\":2,\"changes\":[],\"member\":" + MEMBER + ",\"cursor\":\"abc\",\"more\":false}";

    @Test
    void rejectsInvalidPairingAndDoesNotSwitchToLegacyAfterBadReplies() throws Exception {
        for (String body : new String[]{"", "{", "null", "{}", "{\"token\":null}", "{\"token\":10}"}) {
            try (var test = new Server()) {
                test.server.createContext("/api/redeem", e -> reply(e, 200,body));
                assertThrows(IOException.class, () -> test.client().pair("fixture"));
            }
        }
        for (String body : new String[]{"<html>", "{", "null", "{}", EMPTY.replace("\"next\":null","\"next\":7"),
                EMPTY.replace("\"pilot\":20","\"pilot\":\"20\""),
                EMPTY.replace("\"orders\":[]", "\"orders\":[{\"id\":\"bad\",\"status\":\"PENDING\"}]")}) {
            var legacyCalls = new AtomicInteger();
            try (var test = new Server()) {
                test.pairing();
                test.server.createContext("/api/board/v2", e -> reply(e,200,body));
                test.server.createContext("/api/board", e -> {
                    legacyCalls.incrementAndGet();
                    reply(e,200,"{}");
                });
                var client = test.client();
                client.pair("fixture");
                assertThrows(IOException.class, client::board);
                assertEquals(0,legacyCalls.get());
            }
        }
    }

    @Test
    void preservesTheGoodSnapshotAndClearsAuthenticationAfterDenial() throws Exception {
        try (var test = new Server()) {
            test.pairing();
            var count = new AtomicInteger();
            test.server.createContext("/api/board/v2", e -> {
                int n = count.incrementAndGet();
                if (n == 1) reply(e,200,EMPTY);
                else if (n == 3) reply(e,200,DELTA.replace("\"more\":false","\"more\":null"));
                else if (n == 5) reply(e,401,"");
                else {
                    if (n == 6) assertNull(e.getRequestHeaders().getFirst("Authorization"));
                    reply(e,n == 6 ? 401 : 200,DELTA);
                }
            });
            var client = test.client();
            client.pair("fixture");
            var snapshot = client.board();
            assertThrows(IOException.class,client::board);
            assertSame(snapshot,client.board());
            assertThrows(WorkspaceClient.SessionExpired.class,client::board);
            assertThrows(WorkspaceClient.SessionExpired.class,client::board);
        }
    }

    @Test
    void requiresExplicitLegacyNegotiationAndRejectsOversizedChunkedBodies() throws Exception {
        try (var test = new Server()) {
            test.pairing();
            test.server.createContext("/api/board/v2", e -> reply(e,404,"{\"error\":\"Unknown endpoint.\"}"));
            test.server.createContext("/api/board", e -> reply(e,200, "{\"version\":\"legacy\",\"orders\":[],\"member\":" + MEMBER + "}"));
            var client=test.client();
            client.pair("fixture");
            assertEquals("legacy",client.board().version());
        }
        try (var test = new Server()) {
            test.server.createContext("/api/redeem", e -> {
                try (e) {
                    e.getResponseHeaders().set("Content-Type","application/json");
                    e.sendResponseHeaders(200,0);
                    byte[] chunk = new byte[64 * 1024];
                    for (int n=0;n<70;n++) e.getResponseBody().write(chunk);
                } catch (IOException aborted) {
                    // The client cancels the body at the limit.
                }
            });
            var error=assertThrows(IOException.class, () -> test.client().pair("fixture"));
            assertTrue(error.getMessage().contains("size"));
        }
    }

    @Test
    void slowBoardRequestLeavesSwingEventDispatchResponsive() throws Exception {
        var started = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var responsive = new CountDownLatch(1);
        var prefs = Preferences.userRoot().node("evenwmin-test/" + UUID.randomUUID());
        try (var test = new Server()) {
            test.pairing();
            test.server.createContext("/api/board/v2", e -> {
                started.countDown();
                try { release.await(5,TimeUnit.SECONDS); }
                catch (InterruptedException stop) { Thread.currentThread().interrupt(); }
                reply(e,503,"{}");
            });
            prefs.put("origin",test.client().origin().toString());
            SwingUtilities.invokeAndWait(() -> {
                var panel = new CorporationPanel(prefs, () -> null, order -> {});
                find(panel,JPasswordField.class).setText("fixture");
                PlannerPanelTest.button(panel,"Connect").doClick();
            });
            assertTrue(started.await(4,TimeUnit.SECONDS));
            SwingUtilities.invokeLater(responsive::countDown);
            assertTrue(responsive.await(1,TimeUnit.SECONDS), "Network request must not block the EDT");
            release.countDown();
        } finally {
            release.countDown();
            prefs.removeNode();
        }
    }

    private static <T extends Component> T find(Container root, Class<T> type) {
        for (Component child : root.getComponents()) {
            if (type.isInstance(child)) return type.cast(child);
            if (child instanceof Container group) {
                T result = find(group,type);
                if (result != null) return result;
            }
        }
        return null;
    }

    private static void reply(HttpExchange exchange, int status, String body) throws IOException {
        try (exchange) {
            exchange.getResponseHeaders().set("Content-Type","application/json");
            byte[] data=body.getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(status,data.length);
            exchange.getResponseBody().write(data);
        }
    }

    private static final class Server implements AutoCloseable {
        final HttpServer server;
        Server() throws IOException {
            server=HttpServer.create(new InetSocketAddress("127.0.0.1",0),0);
            server.start();
        }
        WorkspaceClient client() { return new WorkspaceClient("http://127.0.0.1:"+server.getAddress().getPort()); }
        void pairing() { server.createContext("/api/redeem",e->reply(e,200,"{\"token\":\""+TOKEN+"\"}")); }
        @Override public void close() { server.stop(0); }
    }
}
