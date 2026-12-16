package NormalManV2;

import com.formdev.flatlaf.FlatLaf;
import org.junit.jupiter.api.Test;

import javax.swing.JButton;
import javax.swing.JComboBox;
import javax.swing.JLabel;
import javax.swing.JTable;
import javax.swing.JTextField;
import javax.swing.SwingUtilities;
import javax.swing.UIManager;
import java.awt.Color;
import java.awt.Component;
import java.awt.Container;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;
import java.util.prefs.AbstractPreferences;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertTrue;

class DesktopSettingsTest {
    @Test
    void savingAppearanceAndToolDefaultsPreservesTheExistingCorporationConnection() throws Exception {
        var preferences = new MemoryPreferences();
        preferences.put("corporation", "98791779");
        preferences.put("tax", "10");
        preferences.put("client", "public-client-id");
        preferences.put("database", "audit.db");
        var existing = DesktopSettings.read(preferences);
        assertEquals(DesktopSettings.Theme.LIGHT, existing.theme());
        assertTrue(existing.audit().loadOnStartup());
        assertFalse(existing.market().appraiseOnPaste());

        var applied = new AtomicReference<DesktopSettings>();
        SwingUtilities.invokeAndWait(() -> {
            var screen = new SettingsPanel(preferences, existing, applied::set);
            var appearance = (JComboBox<?>) field(screen, "Appearance");
            appearance.setSelectedItem(DesktopSettings.Theme.DARK);
            ((JTextField) field(screen, "Default usable hold capacity (m³)")).setText("12,345");
            var save = descendants(screen).filter(part -> part instanceof JButton button && button.getText().equals("Save settings"))
                    .map(JButton.class::cast).findFirst().orElseThrow();
            save.doClick();

            var saved = DesktopSettings.read(preferences);
            assertEquals(saved, applied.get());
            assertEquals(DesktopSettings.Theme.DARK, saved.theme());
            assertEquals("12345", saved.hauling().capacity());
            assertEquals("98791779", saved.audit().corporation());
            assertEquals("10", saved.audit().tax());
            assertEquals("public-client-id", saved.audit().client());

            var previous = applied.get();
            ((JTextField) field(screen, "Default sales fees (%)")).setText("100");
            save.doClick();
            assertSame(previous, applied.get());
            assertEquals(saved, DesktopSettings.read(preferences));
        });
    }

    @Test
    void switchingThemesUpdatesExistingControlsAndRetainsBrandSelectionColor() throws Exception {
        SwingUtilities.invokeAndWait(() -> {
            NwminBrand.apply(DesktopSettings.Theme.LIGHT);
            var field = new JTextField("Existing input");
            var table = new JTable(1, 1);
            assertEquals(Color.WHITE, field.getBackground());
            assertEquals(new Color(0x145BFF), UIManager.getColor("Table.selectionBackground"));
            assertEquals(new Color(0xDCEBFF), table.getSelectionBackground());

            NwminBrand.apply(DesktopSettings.Theme.DARK);
            SwingUtilities.updateComponentTreeUI(field);
            SwingUtilities.updateComponentTreeUI(table);
            assertTrue(FlatLaf.isLafDark());
            assertEquals(new Color(0x18283B), field.getBackground());
            assertEquals(new Color(0x145BFF), UIManager.getColor("Table.selectionBackground"));
            assertEquals(new Color(0x243D5A), table.getSelectionBackground());
            assertEquals("Existing input", field.getText());
            NwminBrand.apply(DesktopSettings.Theme.LIGHT);
        });
    }

    private static Component field(Container screen, String label) {
        return descendants(screen).filter(part -> part instanceof JLabel title && title.getText().equals(label))
                .map(JLabel.class::cast).findFirst().orElseThrow().getLabelFor();
    }

    private static Stream<Component> descendants(Container parent) {
        return Arrays.stream(parent.getComponents()).flatMap(child -> child instanceof Container nested
                ? Stream.concat(Stream.of(child), descendants(nested)) : Stream.of(child));
    }

    private static final class MemoryPreferences extends AbstractPreferences {
        private final Map<String, String> values = new HashMap<>();

        private MemoryPreferences() { super(null, ""); }
        @Override protected void putSpi(String key, String value) { values.put(key, value); }
        @Override protected String getSpi(String key) { return values.get(key); }
        @Override protected void removeSpi(String key) { values.remove(key); }
        @Override protected void removeNodeSpi() { values.clear(); }
        @Override protected String[] keysSpi() { return values.keySet().toArray(String[]::new); }
        @Override protected String[] childrenNamesSpi() { return new String[0]; }
        @Override protected AbstractPreferences childSpi(String name) { throw new UnsupportedOperationException(); }
        @Override protected void syncSpi() {}
        @Override protected void flushSpi() {}
    }
}
