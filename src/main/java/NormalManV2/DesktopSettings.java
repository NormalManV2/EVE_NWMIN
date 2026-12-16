package NormalManV2;

import java.io.IOException;
import java.nio.file.Path;
import java.util.prefs.BackingStoreException;
import java.util.prefs.Preferences;

record DesktopSettings(Theme theme, Startup startup, boolean rememberWindowSize, Audit audit, Market market,
                       Production production, Hauling hauling) {
    static DesktopSettings read(Preferences preferences) {
        return new DesktopSettings(
                preferences.getBoolean("darkTheme", false) ? Theme.DARK : Theme.LIGHT,
                preferences.getBoolean("reopenLastTool", false) ? Startup.LAST_TOOL : Startup.HOME,
                preferences.getBoolean("rememberWindowSize", true),
                new Audit(preferences.get("corporation", ""), preferences.get("tax", ""),
                        preferences.get("client", ""), preferences.get("database", defaultDatabase().toString()),
                        preferences.getBoolean("loadAuditOnStartup", true)),
                new Market(preferences.getBoolean("appraiseOnPaste", false), preferences.getBoolean("showUnpricedFirst", false)),
                new Production(preferences.get("productionSalesFee", ""), preferences.get("productionJobCost", "0"),
                        preferences.get("productionOtherCost", "0")),
                new Hauling(preferences.get("haulingCapacity", ""), preferences.get("haulingJumps", "0"),
                        preferences.get("haulingCost", "0")));
    }

    void save(Preferences preferences) throws IOException {
        preferences.putBoolean("darkTheme", theme == Theme.DARK);
        preferences.putBoolean("reopenLastTool", startup == Startup.LAST_TOOL);
        preferences.putBoolean("rememberWindowSize", rememberWindowSize);
        preferences.put("corporation", audit.corporation);
        preferences.put("tax", audit.tax);
        preferences.put("client", audit.client);
        preferences.put("database", audit.database);
        preferences.putBoolean("loadAuditOnStartup", audit.loadOnStartup);
        preferences.putBoolean("appraiseOnPaste", market.appraiseOnPaste);
        preferences.putBoolean("showUnpricedFirst", market.showUnpricedFirst);
        preferences.put("productionSalesFee", production.salesFee);
        preferences.put("productionJobCost", production.jobCost);
        preferences.put("productionOtherCost", production.otherCost);
        preferences.put("haulingCapacity", hauling.capacity);
        preferences.put("haulingJumps", hauling.jumps);
        preferences.put("haulingCost", hauling.cost);
        try {
            preferences.flush();
        } catch (BackingStoreException failure) {
            throw new IOException("Windows could not save the application settings.", failure);
        }
    }

    static Path defaultDatabase() {
        String local = System.getenv("LOCALAPPDATA");
        Path directory = local == null || local.isBlank() ? Path.of(System.getProperty("user.home"), ".evenwmin")
                : Path.of(local, "EVENWMIN");
        return directory.resolve("data/mining-audit.db");
    }

    enum Theme {
        LIGHT("Light"), DARK("Dark");

        private final String label;

        Theme(String label) { this.label = label; }
        @Override public String toString() { return label; }
    }

    enum Startup {
        HOME("Home"), LAST_TOOL("Last used tool");

        private final String label;

        Startup(String label) { this.label = label; }
        @Override public String toString() { return label; }
    }

    record Audit(String corporation, String tax, String client, String database, boolean loadOnStartup) {}
    record Market(boolean appraiseOnPaste, boolean showUnpricedFirst) {}
    record Production(String salesFee, String jobCost, String otherCost) {}
    record Hauling(String capacity, String jumps, String cost) {}
}
