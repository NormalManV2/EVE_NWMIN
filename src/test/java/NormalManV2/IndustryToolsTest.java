package NormalManV2;

import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;

import java.math.BigDecimal;
import java.math.BigInteger;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

class IndustryToolsTest {
    @Test
    void parsesEveInventoryAndExplicitQuantitiesWithoutDroppingNumericNameSuffixes() {
        assertEquals(List.of(new InventoryList.Item("Tritanium", BigInteger.valueOf(1250)),
                        new InventoryList.Item("Implant 1003", BigInteger.ONE)),
                InventoryList.parse("Name\tQty\nTritanium\t1,000\tMineral\ntritanium x250\nImplant 1003"));
        assertThrows(IllegalArgumentException.class, () -> InventoryList.parse("Tritanium\t1,5"));
        assertThrows(IllegalArgumentException.class, () -> InventoryList.parse("\t1000"));
        assertEquals(List.of(new InventoryList.Item("Tritanium", BigInteger.ONE)),
                InventoryList.parse("  Tritanium\t\tMineral"));
    }

    @Test
    void pricesKnownItemsAndKeepsUnpricedOrUnknownLinesVisible() throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("localhost", 0), 0);
        server.createContext("/", exchange -> {
            try (exchange) {
                String data = switch (exchange.getRequestURI().getPath()) {
                    case "/universe/ids" -> """
                            {"inventory_types":[{"id":34,"name":"Tritanium"},{"id":35,"name":"Pyerite"}]}
                            """;
                    case "/markets/prices" -> "[{\"type_id\":34,\"average_price\":5.125},{\"type_id\":35}]";
                    default -> throw new IllegalArgumentException(exchange.getRequestURI().getPath());
                };
                byte[] body = data.getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.start();
        try {
            var esi = new EsiClient(HttpClient.newHttpClient(), URI.create("http://localhost:" + server.getAddress().getPort()),
                    "", "EVENWMIN test");
            var result = MarketAppraisal.appraise(esi, "Tritanium\t5\nPyerite\t4\nUnknown mineral\t1");
            assertEquals(new BigDecimal("25.63"), result.total());
            assertEquals(1, result.unknown());
            assertEquals(1, result.unpriced());
            assertEquals(MarketAppraisal.Status.PRICED, result.rows().getFirst().status());
            assertEquals(MarketAppraisal.Status.UNPRICED, result.rows().get(1).status());
            assertEquals(MarketAppraisal.Status.UNKNOWN, result.rows().get(2).status());
            assertNull(result.rows().get(1).value());
            assertNull(result.rows().get(2).value());
        } finally {
            server.stop(0);
        }
    }

    @Test
    void includesSalesFeesInBreakEvenAndRoundsPartialHaulsUp() {
        var production = IndustryPlanning.production(new BigDecimal("10"), new BigDecimal("150"), new BigDecimal("800"),
                new BigDecimal("100"), new BigDecimal("25"), new BigDecimal("10"));
        assertEquals(new BigDecimal("425.00"), production.profit());
        assertEquals(new BigDecimal("102.78"), production.breakEvenPrice());

        var haul = IndustryPlanning.haul(new BigDecimal("10001"), new BigDecimal("5000"), new BigDecimal("7"), new BigDecimal("250"));
        assertEquals(new BigDecimal("3"), haul.trips());
        assertEquals(BigDecimal.ONE, haul.finalLoad());
        assertEquals(new BigDecimal("21"), haul.loadedJumps());
        assertEquals(new BigDecimal("750"), haul.cost());
    }

    @Test
    void acceptsLargeAppraisalTotalsAsProductionMaterialCosts() {
        String cost = "1,234,567,890,123,456,789,012,345.67";
        assertEquals(new BigDecimal(cost.replace(",", "")), IndustryPlanning.number(cost, "Materials for batch"));
        assertThrows(IllegalArgumentException.class, () -> IndustryPlanning.number("1,2345", "Materials for batch"));
    }

    @Test
    void breakEvenPriceAccountsForFeesRoundingUpAtHalfACent() {
        BigDecimal cost = new BigDecimal("0.005");
        BigDecimal feePercent = new BigDecimal("50");
        var below = IndustryPlanning.production(BigDecimal.ONE, new BigDecimal("0.01"), cost,
                BigDecimal.ZERO, BigDecimal.ZERO, feePercent);
        var at = IndustryPlanning.production(BigDecimal.ONE, below.breakEvenPrice(), cost,
                BigDecimal.ZERO, BigDecimal.ZERO, feePercent);
        assertEquals(new BigDecimal("0.02"), below.breakEvenPrice());
        assertEquals(-1, below.profit().signum());
        assertEquals(1, at.profit().signum());
    }
}
