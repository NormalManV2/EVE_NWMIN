package NormalManV2;

import com.formdev.flatlaf.FlatDarkLaf;
import com.formdev.flatlaf.FlatLaf;
import com.formdev.flatlaf.FlatLightLaf;

import javax.swing.BorderFactory;
import javax.swing.ImageIcon;
import javax.swing.JButton;
import javax.swing.JLabel;
import javax.swing.JPanel;
import java.awt.BorderLayout;
import java.awt.Color;
import java.awt.Font;
import java.awt.RenderingHints;
import java.awt.image.BufferedImage;
import java.util.Map;

final class NwminBrand {
    static final String CORPORATION = "Nuclear Winter Mining INC";
    static final String PRODUCT = "WINTERCORE";
    static final String TITLE = PRODUCT + " | " + CORPORATION;

    private static final String PRIMARY = "#42B4FF";
    private static final String SECONDARY = "#145BFF";
    private static final String OFFSET = "#FFFFFF";
    private static final Color NAVY = Color.decode("#0C213B");

    private NwminBrand() {}

    static void apply(DesktopSettings.Theme theme) {
        boolean dark = theme == DesktopSettings.Theme.DARK;
        FlatLaf look = dark ? new FlatDarkLaf() : new FlatLightLaf();
        look.setExtraDefaults(Map.ofEntries(
                Map.entry("defaultFont", "13 \"Segoe UI\""),
                Map.entry("@background", dark ? "#141D28" : "#F4F6F8"),
                Map.entry("Workspace.secondaryText", dark ? "#B8C6D5" : "#506075"),
                Map.entry("Workspace.surface", dark ? "#1D2B3A" : OFFSET),
                Map.entry("@foreground", dark ? "#EAF3FF" : "#142840"),
                Map.entry("@accentColor", dark ? PRIMARY : SECONDARY),
                Map.entry("Component.focusColor", dark ? PRIMARY : SECONDARY),
                Map.entry("Component.focusWidth", "1"),
                Map.entry("Component.arc", "9"),
                Map.entry("Button.arc", "12"),
                Map.entry("Button.margin", "5,11,5,11"),
                Map.entry("Button.background", dark ? "#202E40" : OFFSET),
                Map.entry("Button.borderColor", dark ? "#344457" : "#D7DDE3"),
                Map.entry("Table.rowHeight", "29"),
                Map.entry("ScrollBar.width", "10"),
                Map.entry("ScrollBar.thumbArc", "10"),
                Map.entry("TextComponent.arc", "8"),
                Map.entry("TextField.background", dark ? "#18283B" : OFFSET),
                Map.entry("TextArea.background", dark ? "#18283B" : OFFSET),
                Map.entry("Table.background", dark ? "#152437" : OFFSET),
                Map.entry("Table.alternateRowColor", dark ? "#192A3F" : "#F3F7FE"),
                Map.entry("Table.selectionBackground", SECONDARY),
                Map.entry("Table.selectionForeground", OFFSET),
                Map.entry("Table.selectionInactiveBackground", dark ? "#243D5A" : "#DCEBFF"),
                Map.entry("Table.selectionInactiveForeground", "@foreground"),
                Map.entry("TableHeader.background", dark ? "#22364E" : "#E5F0FC"),
                Map.entry("TabbedPane.underlineColor", dark ? PRIMARY : SECONDARY),
                Map.entry("TabbedPane.selectedBackground", dark ? "#243D5A" : "#E2EBF8"),
                Map.entry("TabbedPane.tabHeight", "38")));
        if (!FlatLaf.setup(look)) {
            throw new IllegalStateException("Unable to apply the " + theme + " theme.");
        }
        FlatLaf.updateUI();
    }

    static JPanel header() {
        var banner = new JPanel(new BorderLayout(12, 0));
        banner.setBackground(NAVY);
        banner.setBorder(BorderFactory.createEmptyBorder(9, 18, 9, 20));
        var mark = new JLabel(new ImageIcon(icon(34)));
        mark.getAccessibleContext().setAccessibleName("NWMIN");
        banner.add(mark, BorderLayout.WEST);
        var title = new JLabel(CORPORATION);
        title.setForeground(Color.decode(OFFSET));
        title.setFont(title.getFont().deriveFont(Font.BOLD, 17f));
        banner.add(title, BorderLayout.CENTER);
        var version = NwminBrand.class.getPackage().getImplementationVersion();
        var subtitle = new JLabel(PRODUCT + " " + (version == null
                ? System.getProperty("wintercore.version", "development") : version));
        subtitle.setForeground(new Color(190, 208, 226));
        banner.add(subtitle, BorderLayout.EAST);
        return banner;
    }

    static BufferedImage icon(int size) {
        var image = new BufferedImage(size, size, BufferedImage.TYPE_INT_ARGB);
        var paint = image.createGraphics();
        try {
            paint.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON);
            paint.setColor(Color.decode(SECONDARY));
            paint.fillRoundRect(0, 0, size, size, size / 4, size / 4);
            paint.setColor(Color.decode(PRIMARY));
            paint.fillRoundRect(size / 8, size * 3 / 4, size * 3 / 4, Math.max(2, size / 12), 4, 4);
            paint.setColor(Color.decode(OFFSET));
            paint.setFont(new Font(Font.SANS_SERIF, Font.BOLD, Math.max(9, size * 45 / 100)));
            int width = paint.getFontMetrics().stringWidth("NW");
            paint.drawString("NW", (size - width) / 2, size * 65 / 100);
        } finally {
            paint.dispose();
        }
        return image;
    }

    static void primaryButton(JButton button) {
        button.putClientProperty("FlatLaf.style", "background: " + SECONDARY + "; foreground: " + OFFSET
                + "; hoverBackground: #0C4DE5; pressedBackground: #0A3BB5; borderColor: " + SECONDARY);
    }
}
