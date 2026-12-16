package NormalManV2;

import javax.swing.BorderFactory;
import javax.swing.JComponent;
import javax.swing.JFrame;
import javax.swing.JLabel;
import javax.swing.JPanel;
import javax.swing.JScrollPane;
import javax.swing.JTabbedPane;
import javax.swing.SwingUtilities;
import java.awt.BorderLayout;
import java.awt.Dimension;
import java.awt.event.ComponentAdapter;
import java.awt.GraphicsEnvironment;
import java.awt.event.ComponentEvent;
import java.awt.event.WindowAdapter;
import java.awt.event.WindowEvent;
import java.util.List;
import java.util.prefs.Preferences;

public final class DesktopAudit {
    private final JFrame frame = new JFrame(NwminBrand.TITLE);
    private final Preferences preferences;
    private final JTabbedPane tabs = new JTabbedPane(JTabbedPane.LEFT);
    private final PlanningPanel production;
    private final HaulingPanel hauling;
    private final MarketAppraisalPanel market;
    private final MarketCalculatorPanel marketCalculator;
    private final SettingsPanel settingsPage;
    private DesktopSettings currentSettings;
    private final MiningAuditPanel audit;

    private DesktopAudit(Preferences preferences, DesktopSettings initial, boolean openCorporation) {
        this.preferences = preferences;
        currentSettings = initial;
        production = PlanningPanel.production(initial.production());
        hauling = new HaulingPanel(initial.hauling());
        market = new MarketAppraisalPanel(initial.market(), cost -> {
            production.useMaterials(cost);
            tabs.setSelectedComponent(production);
        });
        marketCalculator = new MarketCalculatorPanel(preferences.node("marketCalculator"));
        settingsPage = new SettingsPanel(preferences, initial, this::applySettings);

        audit = new MiningAuditPanel(initial.audit(), System.getenv(), () -> {
            settingsPage.openAudit();
            tabs.setSelectedComponent(settingsPage);
        }, busy -> settingsPage.setSaveEnabled(!busy));
        frame.setContentPane(workspace(openCorporation));
        frame.setDefaultCloseOperation(JFrame.EXIT_ON_CLOSE);
        frame.setMinimumSize(new Dimension(850, 540));
        var screen = GraphicsEnvironment.getLocalGraphicsEnvironment().getMaximumWindowBounds();
        int width = initial.rememberWindowSize() ? preferences.getInt("windowWidth", 1120) : 1120;
        int height = initial.rememberWindowSize() ? preferences.getInt("windowHeight", 720) : 720;
        frame.setSize(Math.min(screen.width, Math.max(850, width)), Math.min(screen.height, Math.max(540, height)));
        frame.setLocationRelativeTo(null);
        frame.setIconImages(List.of(NwminBrand.icon(16), NwminBrand.icon(32), NwminBrand.icon(48)));
        frame.addWindowListener(new WindowAdapter() {
            @Override public void windowClosing(WindowEvent event) {
                if (currentSettings.rememberWindowSize()) {
                    preferences.putInt("windowWidth", frame.getWidth());
                    preferences.putInt("windowHeight", frame.getHeight());
                }
            }
        });
        frame.setVisible(true);
        audit.loadOnStartup();
    }

    private JPanel workspace(boolean openCorporation) {
        var shortfall = new MaterialsShortfallPanel(missing -> {
            tabs.setSelectedComponent(marketCalculator);
            marketCalculator.quoteShortfall(missing);
        });
        marketCalculator.addPropertyChangeListener("quoting", event -> shortfall.setCalculatorBusy((boolean) event.getNewValue()));
        var corporation = new CorporationPanel(preferences.node("workspace"), production::productionEstimate, order -> {
            shortfall.loadOrder(order);
            tabs.setSelectedComponent(shortfall);
        });
        var home = new WorkspaceHome(audit.homeSummary(), tool -> tabs.setSelectedIndex(tabs.indexOfTab(tool.title)));
        var homeScroll = new JScrollPane(home);
        homeScroll.setBorder(BorderFactory.createEmptyBorder());
        homeScroll.getVerticalScrollBar().setUnitIncrement(16);
        tabs.setTabLayoutPolicy(JTabbedPane.SCROLL_TAB_LAYOUT);
        tabs.putClientProperty("JTabbedPane.tabAlignment", "leading");
        addPage(WorkspaceTool.HOME, homeScroll);
        addPage(WorkspaceTool.CORPORATION, corporation);
        addPage(WorkspaceTool.AUDIT, audit);
        addPage(WorkspaceTool.APPRAISAL, market);
        addPage(WorkspaceTool.MARKET, marketCalculator);
        addPage(WorkspaceTool.MATERIALS, shortfall);
        addPage(WorkspaceTool.PRODUCTION, production);
        addPage(WorkspaceTool.HAULING, hauling);
        addPage(WorkspaceTool.SETTINGS, settingsPage);
        tabs.addComponentListener(new ComponentAdapter() {
            @Override public void componentResized(ComponentEvent event) {
                boolean compact = tabs.getWidth() < 1040;
                for (int index = 0; index < tabs.getTabCount(); index++) {
                    var label = (JLabel) tabs.getTabComponentAt(index);
                    label.setText(compact ? "" : tabs.getTitleAt(index));
                }
            }
        });
        if (openCorporation) {
            tabs.setSelectedComponent(corporation);
        } else if (currentSettings.startup() == DesktopSettings.Startup.LAST_TOOL) {
            String last = preferences.get("lastTool", "Home");
            for (int index = 0; index < tabs.getTabCount() - 1; index++) {
                if (tabs.getTitleAt(index).equals(last)) {
                    tabs.setSelectedIndex(index);
                    break;
                }
            }
        }
        frame.getRootPane().setDefaultButton(tabs.getSelectedComponent() == audit ? audit.defaultButton() : null);
        tabs.addChangeListener(event -> {
            if (tabs.getSelectedComponent() != settingsPage) {
                preferences.put("lastTool", tabs.getTitleAt(tabs.getSelectedIndex()));
            }
            frame.getRootPane().setDefaultButton(tabs.getSelectedComponent() == audit ? audit.defaultButton() : null);
        });
        var workspace = new JPanel(new BorderLayout(0, 3));
        workspace.add(NwminBrand.header(), BorderLayout.NORTH);
        workspace.add(tabs, BorderLayout.CENTER);
        return workspace;
    }

    private void addPage(WorkspaceTool tool, JComponent page) {
        tabs.addTab(tool.title, tool, page, tool.title);
        var label = new JLabel(tool.title, tool, JLabel.LEADING) {
            // The tab owns the full hit area, including its decorative icon and text.
            @Override public boolean contains(int x, int y) {
                return false;
            }

            @Override public Dimension getPreferredSize() {
                Dimension size = super.getPreferredSize();
                if (!getText().isEmpty()) {
                    size.width = Math.max(size.width, getFontMetrics(getFont()).stringWidth(WorkspaceTool.MATERIALS.title)
                            + tool.getIconWidth() + getIconTextGap() + 6);
                }
                return size;
            }
        };
        label.setIconTextGap(10);
        tabs.setTabComponentAt(tabs.indexOfComponent(page), label);
    }

    public static void main(String[] args) {
        SwingUtilities.invokeLater(() -> {
            var preferences = Preferences.userNodeForPackage(DesktopAudit.class).node("desktop");
            var settings = DesktopSettings.read(preferences);
            NwminBrand.apply(settings.theme());
            new DesktopAudit(preferences, settings, List.of(args).contains("--corporation"));
        });
    }

    private void applySettings(DesktopSettings updated) {
        var previous = currentSettings;
        currentSettings = updated;
        if (previous.theme() != updated.theme()) {
            NwminBrand.apply(updated.theme());
        }
        market.updateSettings(updated.market());
        production.updateProductionDefaults(updated.production());
        hauling.updateHaulingDefaults(updated.hauling());
        audit.updateSettings(updated.audit());
    }
}
