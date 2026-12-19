package NormalManV2;

import org.junit.jupiter.api.Test;
import com.sun.net.httpserver.HttpServer;

import javax.swing.JButton;
import javax.swing.JLabel;
import javax.swing.JTable;
import javax.swing.JTextArea;
import javax.swing.JTextField;
import javax.swing.SwingUtilities;
import java.awt.Component;
import java.awt.Container;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.prefs.Preferences;

import static org.junit.jupiter.api.Assertions.*;

class PlannerPanelTest {
    @Test
    void productionEstimateCarriesSeparateBatchCostsAndGrossProceeds() throws Exception {
        SwingUtilities.invokeAndWait(() -> {
            var panel = PlanningPanel.production(new DesktopSettings.Production("5", "8", "2"));
            var inputs = components(panel, JTextField.class);
            inputs.get(0).setText("10");
            inputs.get(1).setText("20");
            inputs.get(2).setText("100");
            var estimate = panel.productionEstimate();
            assertEquals(10, estimate.units());
            assertEquals(java.util.Map.of("Materials", "100.00", "Installation", "8.00",
                    "Other costs", "2.00", "Sales fees", "10.00", "Sale proceeds", "200.00"), estimate.amounts());
        });
    }

    @Test
    void shortfallStartsPurchaseQuoteAtSelectedHubWithExactBatchQuantities() throws Exception {
        var hub = MarketCalculator.Hub.AMARR;
        var server = HttpServer.create(new InetSocketAddress("localhost", 0), 0);
        server.createContext("/", exchange -> {
            String response = switch (exchange.getRequestURI().getPath()) {
                case "/universe/ids" -> """
                        {"inventory_types":[{"id":34,"name":"Tritanium"}]}
                        """;
                case "/markets/10000043/orders" -> """
                        [{"order_id":1,"location_id":60008494,"is_buy_order":false,"volume_remain":3,"min_volume":1,"price":2}]
                        """;
                default -> "[]";
            };
            try (exchange) {
                byte[] body = response.getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.getResponseHeaders().set("X-Pages", "1");
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        var preferences = Preferences.userRoot().node("evenwmin-test/" + UUID.randomUUID());
        server.start();
        try {
            preferences.put("hub", hub.name());
            preferences.put("mode", MarketCalculator.Mode.SELL_ORDER.name());
            var quoted = new CountDownLatch(1);
            var table = new AtomicReference<JTable>();
            String perBatch = "9".repeat(30);
            var missing = MaterialsShortfall.calculate("Tritanium x" + perBatch, "Tritanium x1", java.math.BigInteger.TWO);
            SwingUtilities.invokeAndWait(() -> {
                var calculator = new MarketCalculatorPanel(preferences, URI.create("http://localhost:" + server.getAddress().getPort()));
                var editor = components(calculator, JTextArea.class).getFirst();
                editor.setText("Old item x100");
                table.set(components(calculator, JTable.class).getFirst());
                table.get().getModel().addTableModelListener(event -> {
                    if (table.get().getRowCount() > 0) quoted.countDown();
                });
                calculator.quoteShortfall(missing);
                assertEquals(InventoryList.multibuy(missing), editor.getText());
            });
            assertTrue(quoted.await(10, TimeUnit.SECONDS), "Expected a station quote");
            SwingUtilities.invokeAndWait(() -> {
                assertEquals(1, table.get().getRowCount());
                assertEquals("Tritanium", table.get().getValueAt(0, 0));
                assertEquals(missing.getFirst().quantity().toString(), table.get().getValueAt(0, 1).toString().replace(",", ""));
                assertEquals("3", table.get().getValueAt(0, 2));
                assertEquals("Partial quantity", table.get().getValueAt(0, 10));
            });
        } finally {
            server.stop(0);
            preferences.removeNode();
        }
    }

    @Test
    void editingInventoryInvalidatesDisplayedShortfallAndExport() throws Exception {
        SwingUtilities.invokeAndWait(() -> {
            var sent = new ArrayList<InventoryList.Item>();
            var panel = new MaterialsShortfallPanel(sent::addAll);
            var inputs = components(panel, JTextArea.class);
            var table = components(panel, JTable.class).getFirst();
            var copy = button(panel, "Copy for Multibuy");
            var quote = button(panel, "Get hub quote");
            assertFalse(quote.isEnabled());
            inputs.getFirst().setText("Tritanium x10");
            inputs.getLast().setText("Tritanium x3");
            button(panel, "Calculate shortfall").doClick();
            assertEquals("7", table.getValueAt(0, 1));
            assertTrue(copy.isEnabled());
            panel.setCalculatorBusy(true);
            assertFalse(quote.isEnabled());
            assertTrue(copy.isEnabled());
            panel.setCalculatorBusy(false);
            quote.doClick();
            assertEquals(InventoryList.parse("Tritanium x7"), sent);
            var batches = components(panel, JTextField.class).getFirst();
            batches.setText("1.5");
            assertFalse(quote.isEnabled());
            assertFalse(copy.isEnabled());
            button(panel, "Calculate shortfall").doClick();
            assertEquals(0, table.getRowCount());
            batches.setText("2");
            batches.postActionEvent();
            assertEquals("17", table.getValueAt(0, 1));
            batches.setText("1");
            batches.postActionEvent();
            assertTrue(copy.isEnabled());
            inputs.getLast().setText("Tritanium x10");
            assertFalse(quote.isEnabled());
            assertFalse(copy.isEnabled());
            assertEquals(0, table.getRowCount());
            button(panel, "Calculate shortfall").doClick();
            assertFalse(copy.isEnabled());
            assertFalse(quote.isEnabled());
        });
    }

    @Test
    void haulingModesKeepTheirInputsAndApplyUpdatedDefaults() throws Exception {
        SwingUtilities.invokeAndWait(() -> {
            var modes = new HaulingPanel(new DesktopSettings.Hauling("10", "2", "5"));
            var bulk = (Container) modes.getSelectedComponent();
            var bulkVolume = components(bulk, JTextField.class).getFirst();
            bulkVolume.setText("60");
            modes.setSelectedIndex(1);
            var whole = (Container) modes.getSelectedComponent();
            var fields = components(whole, JTextField.class);
            fields.get(0).setText("10");
            fields.get(1).setText("6");
            button(whole, "Calculate").doClick();
            assertTrue(components(whole, JLabel.class).stream().anyMatch(label -> "6 m³".equals(label.getText())));
            var lastCount = components(whole, JLabel.class).stream()
                    .filter(label -> "Items on last load".equals(label.getText())).findFirst().orElseThrow();
            assertEquals("1", ((JLabel) lastCount.getLabelFor()).getText());
            fields.get(2).setText("12");
            modes.updateHaulingDefaults(new DesktopSettings.Hauling("20", "4", "7"));
            assertEquals("12", fields.get(2).getText());
            button(whole, "Use saved defaults").doClick();
            assertEquals(List.of("10", "6", "20", "4", "7"), fields.stream().map(JTextField::getText).toList());
            modes.setSelectedIndex(0);
            assertEquals("60", bulkVolume.getText());
            assertEquals("20", components(bulk, JTextField.class).get(1).getText());
        });
    }

    static JButton button(Container root, String text) {
        return components(root, JButton.class).stream().filter(button -> text.equals(button.getText()))
                .findFirst().orElseThrow();
    }

    private static <T extends Component> List<T> components(Container root, Class<T> type) {
        var found = new ArrayList<T>();
        for (Component child : root.getComponents()) {
            if (type.isInstance(child)) {
                found.add(type.cast(child));
            } else if (child instanceof Container container) {
                found.addAll(components(container, type));
            }
        }
        return found;
    }
}
