package NormalManV2;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.math.BigDecimal;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class MiningAuditTest {
    private static final long CORP = 98000001;
    private static final long ALLIED_CORP = 98000002;
    private static final long OUTSIDE_CORP = 98000003;
    private static final long REFINERY = 1025242944478L;

    @TempDir
    Path temporaryDirectory;

    @Test
    void importsOutsidersAndReconcilesRollingLedgerWithoutRepricingSavedRows() throws Exception {
        var revision = new AtomicInteger(1);
        var sawAuthenticatedLedger = new AtomicBoolean();
        HttpServer server = HttpServer.create(new InetSocketAddress("localhost", 0), 0);
        server.createContext("/", exchange -> fixture(exchange, revision.get(), sawAuthenticatedLedger));
        server.start();
        Path path = temporaryDirectory.resolve("audit.db");
        URI base = URI.create("http://localhost:" + server.getAddress().getPort());
        var esi = new EsiClient(HttpClient.newHttpClient(), base, "fixture-token", "EVENWMIN test");
        try (var database = new AuditDatabase(path)) {
            var audit = new MiningAudit(esi, database);

            var first = audit.sync(CORP, new BigDecimal("10"));
            assertEquals(new MiningAudit.ImportResult(1, 2, 2, 1), first);
            assertTrue(sawAuthenticatedLedger.get());
            var pilot = database.report(CORP, 90000001L).getFirst();
            assertEquals("Outside Miner", pilot.pilot());
            assertEquals(new BigDecimal("125.00"), pilot.value());
            assertEquals(new BigDecimal("12.50"), pilot.tax());
            assertNull(database.report(CORP, 90000002L).getFirst().tax());

            revision.set(2);
            var second = audit.sync(CORP, new BigDecimal("20"));
            assertEquals(new MiningAudit.ImportResult(1, 2, 2, 0), second);
            assertEquals(3, database.report(CORP, null).size());

            revision.set(3);
            assertThrows(IOException.class, () -> audit.sync(CORP, new BigDecimal("30")));
        } finally {
            server.stop(0);
        }

        try (var reopened = new AuditDatabase(path)) {
            List<AuditDatabase.ReportRow> pilot = reopened.report(CORP, 90000001L);
            assertEquals(2, pilot.size());
            assertEquals("2026-10-12", pilot.get(0).entry().key().date());
            assertEquals(new BigDecimal("60.00"), pilot.get(0).tax());
            assertEquals(12, pilot.get(1).entry().quantity());
            assertEquals(new BigDecimal("150.00"), pilot.get(1).value());
            assertEquals(new BigDecimal("15.00"), pilot.get(1).tax());
            assertEquals(new BigDecimal("40.00"), reopened.report(CORP, 90000002L).getFirst().tax());
            assertTrue(reopened.report(OUTSIDE_CORP, null).isEmpty());
        }
    }

    @Test
    void resolvesValidNamesWhenOneIdInTheBatchHasRetired() throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("localhost", 0), 0);
        server.createContext("/universe/names", exchange -> {
            try (exchange) {
                String requested = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
                if (requested.contains("90000002")) {
                    exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(404, -1);
                    return;
                }
                byte[] body = "[{\"id\":90000001,\"name\":\"Outside Miner\"}]".getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.start();
        try (var http = HttpClient.newHttpClient()) {
            URI base = URI.create("http://localhost:" + server.getAddress().getPort());
            var esi = new EsiClient(http, base, "", "EVENWMIN test");
            assertEquals(Map.of(90000001L, "Outside Miner"), esi.names(Set.of(90000001L, 90000002L)));
        } finally {
            server.stop(0);
        }
    }

    @Test
    void rejectsAnOverlappingImportBeforeConnectingToEve() throws Exception {
        Path path = temporaryDirectory.resolve("audit.db");
        try (var file = FileChannel.open(temporaryDirectory.resolve("audit.db.sync.lock"),
                     StandardOpenOption.CREATE, StandardOpenOption.WRITE);
             var lock = file.lock()) {
            var credentials = new AuditSync.Credentials("", "test-client", "");
            var failure = assertThrows(IOException.class,
                    () -> AuditSync.run(path, CORP, BigDecimal.TEN, credentials, ignored -> {}));
            assertEquals("An import is already running for this database.", failure.getMessage());
        }
    }

    private static void fixture(HttpExchange exchange, int revision, AtomicBoolean sawAuthenticatedLedger) throws IOException {
        try (exchange) {
            String path = exchange.getRequestURI().getPath();
            String body;
            int status = 200;
            if (path.equals("/corporation/" + CORP + "/mining/observers")) {
                exchange.getResponseHeaders().set("X-Pages", "1");
                sawAuthenticatedLedger.set("Bearer fixture-token".equals(exchange.getRequestHeaders().getFirst("Authorization")));
                body = "[{\"observer_id\": " + REFINERY + "}]";
            } else if (path.equals("/corporation/" + CORP + "/mining/observers/" + REFINERY)) {
                exchange.getResponseHeaders().set("X-Pages", "2");
                boolean firstPage = "page=1".equals(exchange.getRequestURI().getQuery());
                exchange.getResponseHeaders().set("Last-Modified", revision == 3 && !firstPage
                        ? "Mon, 12 Oct 2026 02:00:00 GMT" : "Mon, 12 Oct 2026 01:00:00 GMT");
                if (firstPage) {
                    body = "[" + observation(90000001, OUTSIDE_CORP, 45000, revision == 1 ? 10 : 12, "2026-10-11")
                            + "," + observation(90000003, CORP, 45000, 99, "2026-10-11") + "]";
                } else {
                    String outside = revision == 1 ? observation(90000002, ALLIED_CORP, 45001, 20, "2026-10-12")
                            : observation(90000001, OUTSIDE_CORP, 45000, 10, "2026-10-12");
                    body = "[" + outside + "," + observation(90000002, ALLIED_CORP, 45001, 99, "2026-10-11") + "]";
                }
            } else if (path.equals("/corporations/" + CORP + "/alliancehistory")) {
                body = "[{\"start_date\":\"2026-10-01T00:00:00Z\",\"alliance_id\":99000001,\"record_id\":1}]";
            } else if (path.equals("/corporations/" + ALLIED_CORP + "/alliancehistory")) {
                body = """
                        [{"start_date":"2026-10-12T12:00:00Z","record_id":2},
                         {"start_date":"2026-10-01T00:00:00Z","alliance_id":99000001,"record_id":1}]
                        """;
            } else if (path.equals("/corporations/" + OUTSIDE_CORP + "/alliancehistory")) {
                body = "[]";
            } else if (path.equals("/markets/prices")) {
                body = revision == 1 ? "[{\"type_id\":45000,\"average_price\":12.50},{\"type_id\":45001}]"
                        : "[{\"type_id\":45000,\"average_price\":30.00},{\"type_id\":45001,\"average_price\":20.00}]";
            } else if (path.equals("/universe/names")) {
                body = "[{\"id\":90000001,\"name\":\"Outside Miner\"}]";
            } else {
                status = 404;
                body = "{}";
            }
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(status, bytes.length);
            exchange.getResponseBody().write(bytes);
        }
    }

    private static String observation(long pilot, long corporation, long type, long quantity, String date) {
        return """
                {"character_id":%d,"recorded_corporation_id":%d,"type_id":%d,"quantity":%d,"last_updated":"%s"}
                """.formatted(pilot, corporation, type, quantity, date);
    }
}
