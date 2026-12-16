package NormalManV2;

import javax.swing.JTabbedPane;

final class HaulingPanel extends JTabbedPane {
    private final PlanningPanel bulk;
    private final PlanningPanel wholeItems;

    HaulingPanel(DesktopSettings.Hauling defaults) {
        bulk = PlanningPanel.hauling(defaults);
        wholeItems = PlanningPanel.wholeItemHauling(defaults);
        addTab("Bulk cargo", bulk);
        addTab("Whole items", wholeItems);
    }

    void updateHaulingDefaults(DesktopSettings.Hauling defaults) {
        bulk.updateHaulingDefaults(defaults);
        wholeItems.updateHaulingDefaults(defaults);
    }
}
