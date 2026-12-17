package NormalManV2;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.*;

class EsiReliabilityTest {
    private static final String BOOK = "[{\"order_id\":1,\"location_id\":60003760,\"is_buy_order\":false,\"volume_remain\":2,\"min_volume\":1,\"price\":3.5}]";

    @Test
    void rejectsMissingAndExcessivePaginationHeadersAndIncorrectFieldTypes() throws Exception {
        for (String pages : new String[]{"", "129", "invalid", "1"}) {
            try (var test = new Server()) {
                test.server.createContext("/markets", e -> reply(e,200,pages,
                        pages.equals("1") ? BOOK.replace("false","\"false\"") : BOOK));
                assertThrows(IOException.class,() -> test.esi.stationOrders(1,60003760,34));
            }
        }
    }

    @Test
    void rejectsRepeatedRowsAndFailedIntermediatePages() throws Exception {
        for (int secondStatus : new int[]{200,500}) {
            try (var test = new Server()) {
                test.server.createContext("/markets", e -> {
                    boolean first = e.getRequestURI().getQuery().endsWith("page=1");
                    reply(e,first ? 200 : secondStatus,"2",BOOK);
                });
                assertThrows(IOException.class,() -> test.esi.stationOrders(1,60003760,34));
            }
        }
    }

    @Test
    void retriesTransientFailuresWithinTheBudgetAndStopsAtPermanentDenials() throws Exception {
        var count = new AtomicInteger();
        try (var test = new Server()) {
            test.server.createContext("/markets", e -> {
                int call=count.incrementAndGet();
                if (call < 3) e.getResponseHeaders().set("Retry-After","0");
                reply(e,call < 3 ? 429 : 200,"1",BOOK);
            });
            assertEquals(1,test.esi.stationOrders(1,60003760,34).size());
            assertEquals(3,count.get());
        }
        count.set(0);
        try (var test = new Server()) {
            test.server.createContext("/markets", e -> {
                count.incrementAndGet();
                e.getResponseHeaders().set("Retry-After","3600");
                reply(e,429,"1","{}");
            });
            assertThrows(IOException.class,() -> test.esi.stationOrders(1,60003760,34));
            assertEquals(1,count.get());
        }
        count.set(0);
        try (var test = new Server()) {
            test.server.createContext("/corporation", e -> {
                count.incrementAndGet();
                reply(e,401,"1","{}");
            });
            assertThrows(IOException.class,() -> test.esi.observers(1));
            assertEquals(1,count.get());
        }
    }

    @Test
    void rejectsOversizedMarketBodyAndNeverCachesAPartialPage() throws Exception {
        AtomicInteger requests=new AtomicInteger();
        try (var test = new Server()) {
            test.server.createContext("/markets", e -> {
                int call=requests.incrementAndGet();
                if (call == 1) reply(e,200,"2",BOOK);
                else if (call == 2) reply(e,200,"2"," ".repeat(2 * 1024 * 1024 + 1));
                else reply(e,200,"1",BOOK);
            });
            assertThrows(IOException.class,() -> test.esi.stationOrders(1,60003760,34));
            assertEquals(1,test.esi.stationOrders(1,60003760,34).size());
            assertEquals(3,requests.get());
        }
    }

    @Test
    void stalledResponseHasABodyDeadlineAndCancellationStopsPagination() throws Exception {
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var calls = new AtomicInteger();
        try (var test = new Server()) {
            test.server.createContext("/markets", e -> {
                calls.incrementAndGet();
                try (e) {
                    e.getResponseHeaders().set("Content-Type","application/json");
                    e.sendResponseHeaders(200,0);
                    e.getResponseBody().write('[');
                    e.getResponseBody().flush();
                    entered.countDown();
                    try { release.await(5,TimeUnit.SECONDS); }
                    catch (InterruptedException stop) { Thread.currentThread().interrupt(); }
                }
            });
            var stopped = new CompletableFuture<Throwable>();
            Thread pending = Thread.startVirtualThread(() -> {
                try {
                    test.esi.stationOrders(1,60003760,34);
                    stopped.complete(null);
                } catch (Exception stop) { stopped.complete(stop); }
            });
            assertTrue(entered.await(3,TimeUnit.SECONDS));
            pending.interrupt();
            assertInstanceOf(InterruptedException.class,stopped.get(3,TimeUnit.SECONDS));
            assertEquals(1,calls.get());
            release.countDown();
            var location = URI.create("http://127.0.0.1:"+test.server.getAddress().getPort()+"/stall");
            var unblock = new CountDownLatch(1);
            test.server.createContext("/stall", e -> {
                try (e) {
                    e.sendResponseHeaders(200,0);
                    e.getResponseBody().write('[');
                    e.getResponseBody().flush();
                    try { unblock.await(4,TimeUnit.SECONDS); }
                    catch (InterruptedException stop) { Thread.currentThread().interrupt(); }
                }
            });
            try {
                assertThrows(IOException.class, () -> test.http.send(HttpRequest.newBuilder(location).GET().build(),
                        BoundedHttpBody.handler(1024,1)));
            } finally { unblock.countDown(); }
        } finally { release.countDown(); }
    }

    private static void reply(HttpExchange e, int status, String pages, String body) throws IOException {
        try (e) {
            e.getResponseHeaders().set("Content-Type","application/json");
            e.getResponseHeaders().set("Last-Modified","Mon, 12 Oct 2026 01:00:00 GMT");
            if (!pages.isEmpty()) e.getResponseHeaders().set("X-Pages",pages);
            byte[] bytes=body.getBytes(StandardCharsets.UTF_8);
            e.sendResponseHeaders(status,bytes.length);
            e.getResponseBody().write(bytes);
        }
    }

    private static final class Server implements AutoCloseable {
        final HttpServer server;
        final HttpClient http=HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build();
        final EsiClient esi;
        Server() throws IOException {
            server=HttpServer.create(new InetSocketAddress("127.0.0.1",0),0);
            server.start();
            esi=new EsiClient(http,URI.create("http://127.0.0.1:"+server.getAddress().getPort()),"fixture-token","Audit test");
        }
        @Override public void close() { server.stop(0); http.close(); }
    }
}
