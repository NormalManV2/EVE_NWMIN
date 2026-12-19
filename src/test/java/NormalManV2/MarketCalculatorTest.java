package NormalManV2;

import NormalManV2.MarketCalculator.Hub;
import NormalManV2.MarketCalculator.ItemBook;
import NormalManV2.MarketCalculator.Mode;
import NormalManV2.MarketCalculator.Skills;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

class MarketCalculatorTest {
    @Test
    void pricesQuantitiesAcrossPagesAndFiltersOrdersToTheSelectedStation() throws Exception {
        var marketRequests = new AtomicInteger();
        HttpServer server = HttpServer.create(new InetSocketAddress("localhost", 0), 0);
        server.createContext("/", exchange -> {
            try (exchange) {
                String body;
                if (exchange.getRequestURI().getPath().equals("/universe/ids")) {
                    body = "{\"inventory_types\":[{\"id\":34,\"name\":\"Tritanium\"}]}";
                } else {
                    assertNull(exchange.getRequestHeaders().getFirst("Authorization"));
                    marketRequests.incrementAndGet();
                    exchange.getResponseHeaders().set("X-Pages", "2");
                    exchange.getResponseHeaders().set("Expires", "Thu, 28 Dec 2090 23:00:00 GMT");
                    String query = exchange.getRequestURI().getQuery();
                    body = query.endsWith("page=1")
                            ? "[" + orderJson(1, 60003761, false, 100, 1, "1") + ","
                            + orderJson(2, Hub.JITA.station, false, 5, 1, "3") + "]"
                            : "[" + orderJson(3, Hub.JITA.station, false, 3, 1, "4") + "]";
                }
                byte[] data = body.getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, data.length);
                exchange.getResponseBody().write(data);
            }
        });
        server.start();
        try {
            var esi = new EsiClient(HttpClient.newHttpClient(), URI.create("http://localhost:" + server.getAddress().getPort()),
                    "", "EVENWMIN test");
            var requested = MarketCalculator.load(esi, Hub.JITA, InventoryList.parse("Tritanium x10"), ignored -> {});
            var quote = MarketCalculator.quote(requested.books().getFirst(), Mode.BUY_NOW);
            assertEquals(BigInteger.valueOf(8), quote.priced());
            assertEquals(new BigDecimal("27"), quote.gross());
            assertEquals("Partial quantity", quote.status());
            MarketCalculator.load(esi, Hub.JITA, InventoryList.parse("Tritanium x5"), ignored -> {});
            assertEquals(2, marketRequests.get());
        } finally {
            server.stop(0);
        }
    }

    @Test
    void rejectsInvalidPaginationInsteadOfReturningAnEmptyOrderBook() throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("localhost", 0), 0);
        server.createContext("/markets", exchange -> {
            try (exchange) {
                exchange.getResponseHeaders().set("X-Pages", "0");
                exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, 2);
                exchange.getResponseBody().write("[]".getBytes(StandardCharsets.UTF_8));
            }
        });
        server.start();
        try (var http = HttpClient.newHttpClient()) {
            var esi = new EsiClient(http, URI.create("http://localhost:" + server.getAddress().getPort()), "", "EVENWMIN test");
            assertThrows(IOException.class, () -> esi.stationOrders(Hub.JITA.region, Hub.JITA.station, 34));
        } finally {
            server.stop(0);
        }
    }

    @Test
    void sellNowSkipsBidsWithAnUnmetMinimumAndChargesOnlySalesTax() {
        var book = new ItemBook(new InventoryList.Item("Pyerite", BigInteger.valueOf(10)),
                List.of(new EsiClient.MarketOrder(1, Hub.JITA.station, true, 20, 11, null, new BigDecimal("15")),
                        new EsiClient.MarketOrder(2, Hub.JITA.station, true, 10, 1, null, new BigDecimal("12"))), null);
        var quote = MarketCalculator.quote(book, Mode.SELL_NOW);
        assertEquals(new BigDecimal("120"), quote.gross());
        var rates = MarketCalculator.rates(new Skills(5, 5, BigDecimal.ZERO, BigDecimal.ZERO));
        var adjusted = MarketCalculator.amounts(quote, Mode.SELL_NOW, rates);
        assertEquals(new BigDecimal("4.05"), adjusted.tax());
        assertEquals(BigDecimal.ZERO, adjusted.broker());
        assertEquals(new BigDecimal("115.95"), adjusted.output());
    }

    @Test
    void listedOrdersApplySkillRatesAndTheHundredIskMinimum() {
        var skills = new Skills(5, 5, new BigDecimal("10"), new BigDecimal("10"));
        var item = new InventoryList.Item("Pyerite", BigInteger.TEN);
        var quote = new MarketCalculator.Quote(item, BigInteger.TEN, new BigDecimal("5000"), "Listing estimate");
        var adjusted = MarketCalculator.amounts(quote, Mode.SELL_ORDER, MarketCalculator.rates(skills));
        var baseline = MarketCalculator.amounts(quote, Mode.SELL_ORDER, MarketCalculator.rates(skills.withoutSkillBonuses()));
        assertEquals(new BigDecimal("168.75"), adjusted.tax());
        assertEquals(new BigDecimal("100.00"), adjusted.broker());
        assertEquals(new BigDecimal("4731.25"), adjusted.output());
        assertEquals(new BigDecimal("4500.00"), baseline.output());
        assertEquals(new BigDecimal("5100.00"), MarketCalculator.amounts(quote, Mode.BUY_ORDER, MarketCalculator.rates(skills)).output());
    }

    private static String orderJson(long id, long station, boolean buy, int available, int minimum, String price) {
        return """
                {"order_id":%d,"location_id":%d,"is_buy_order":%s,"volume_remain":%d,"min_volume":%d,"price":%s}
                """.formatted(id, station, buy, available, minimum, price);
    }
}
