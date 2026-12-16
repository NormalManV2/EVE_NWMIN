package NormalManV2;

import javax.swing.BorderFactory;
import javax.swing.JButton;
import javax.swing.JComponent;
import javax.swing.JLabel;
import javax.swing.JPanel;
import javax.swing.JScrollPane;
import javax.swing.JSplitPane;
import javax.swing.JTable;
import javax.swing.JTextField;
import javax.swing.ListSelectionModel;
import javax.swing.RowFilter;
import javax.swing.SwingConstants;
import javax.swing.SwingWorker;
import javax.swing.table.DefaultTableCellRenderer;
import javax.swing.table.DefaultTableModel;
import javax.swing.table.TableRowSorter;
import java.awt.BorderLayout;
import java.awt.Dimension;
import java.awt.FlowLayout;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutionException;
import java.util.function.Consumer;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

final class MiningAuditPanel extends JPanel {
    private final Map<String, String> environment;
    private final Consumer<Boolean> busyChanged;
    private DesktopSettings.Audit audit;
    private final JButton load = new JButton("Load report");
    private final JButton sync = new JButton("Sync with EVE");
    private final JButton copyLink = new JButton("Copy sign-in link");
    private final JButton settings = new JButton("Audit settings");
    private final JButton copyTotals = new JButton("Copy pilot totals");
    private final JTextField findPilot = new JTextField(16);
    private final JLabel status = new JLabel("Enter a corporation ID to load or sync its ledger.");
    private final JLabel homeAudit = new JLabel("Set up or open your corporation's mining audit.");
    private final JLabel minersTitle = new JLabel("Outside miners");
    private final JLabel detailsTitle = new JLabel("Mining details");

    private final DefaultTableModel minersModel = SwingSupport.readOnlyModel(
            new String[]{"Pilot", "Ore units", "Priced value (ISK)", "Estimated tax (ISK)", "Unpriced rows"},
            String.class, BigInteger.class, BigDecimal.class, BigDecimal.class, Long.class);
    private final DefaultTableModel detailsModel = SwingSupport.readOnlyModel(
            new String[]{"UTC date", "Refinery ID", "Recorded corporation", "Ore", "Units", "Value (ISK)", "Rate", "Tax (ISK)"});
    private final JTable miners = new JTable(minersModel);
    private final JTable details = new JTable(detailsModel);
    private Map<Long, List<AuditDatabase.ReportRow>> rowsByPilot = Map.of();
    private List<AuditReport.Pilot> pilots = List.of();
    private URI signInUrl;

    MiningAuditPanel(DesktopSettings.Audit audit, Map<String, String> environment,
                     Runnable openSettings, Consumer<Boolean> busyChanged) {
        super(new BorderLayout(0, 14));
        this.audit = audit;
        this.environment = environment;
        this.busyChanged = busyChanged;
        setBorder(BorderFactory.createEmptyBorder(16, 18, 14, 18));
        add(auditToolbar(openSettings), BorderLayout.NORTH);
        add(reports(), BorderLayout.CENTER);
        JPanel footer = new JPanel(new BorderLayout(10, 0));
        footer.add(status, BorderLayout.CENTER);
        footer.add(copyLink, BorderLayout.EAST);
        add(footer, BorderLayout.SOUTH);

        load.addActionListener(event -> loadLedger(false));
        sync.addActionListener(event -> loadLedger(true));
        NwminBrand.primaryButton(sync);
        copyLink.setVisible(false);
        copyLink.addActionListener(event -> {
            if (signInUrl != null) {
                SwingSupport.copyToClipboard(signInUrl.toString());
                showStatus("Sign-in link copied. Open it in your browser to authorize the import.");
            }
        });
    }

    void loadOnStartup() {
        if (audit.loadOnStartup() && !audit.corporation().isBlank()) {
            loadLedger(false);
        }
    }

    JButton defaultButton() {
        return load;
    }

    JLabel homeSummary() {
        return homeAudit;
    }

    void updateSettings(DesktopSettings.Audit updated) {
        var previous = audit;
        audit = updated;
        if (!previous.corporation().equals(updated.corporation()) || !previous.database().equals(updated.database())) {
            miners.clearSelection();
            minersModel.setRowCount(0);
            detailsModel.setRowCount(0);
            rowsByPilot = Map.of();
            pilots = List.of();
            copyTotals.setEnabled(false);
            homeAudit.setText("Open Mining Audit to load the selected report.");
            minersTitle.setText("Outside miners");
            detailsTitle.setText("Mining details");
            showStatus("Audit settings saved. Load the report when you’re ready.");
        }
    }

    private JPanel auditToolbar(Runnable openSettings) {
        var buttons = new JPanel(new FlowLayout(FlowLayout.LEFT, 6, 0));
        buttons.add(sync);
        buttons.add(load);
        buttons.add(settings);
        settings.addActionListener(event -> openSettings.run());
        return buttons;
    }

    private JSplitPane reports() {
        miners.setSelectionMode(ListSelectionModel.SINGLE_SELECTION);
        var sorter = new TableRowSorter<>(minersModel);
        miners.setRowSorter(sorter);
        Runnable applyFilter = () -> {
            String search = findPilot.getText().strip();
            sorter.setRowFilter(search.isEmpty() ? null : RowFilter.regexFilter("(?iu)" + Pattern.quote(search), 0));
            if (miners.getSelectedRow() == -1 && miners.getRowCount() > 0) {
                miners.setRowSelectionInterval(0, 0);
            }
            copyTotals.setEnabled(miners.getRowCount() > 0);
        };
        SwingSupport.onChange(findPilot.getDocument(), applyFilter);
        miners.getSelectionModel().addListSelectionListener(event -> {
            if (!event.getValueIsAdjusting()) {
                showSelectedPilot();
            }
        });
        miners.getColumnModel().getColumn(0).setPreferredWidth(230);
        var numberRenderer = new DefaultTableCellRenderer() {
            @Override
            protected void setValue(Object value) {
                setText(value instanceof BigDecimal amount ? Isk.format(amount) : String.format(Locale.US, "%,d", value));
            }
        };
        numberRenderer.setHorizontalAlignment(SwingConstants.RIGHT);
        for (int index = 1; index < miners.getColumnCount(); index++) {
            miners.getColumnModel().getColumn(index).setCellRenderer(numberRenderer);
        }
        details.getColumnModel().getColumn(1).setPreferredWidth(120);
        details.getColumnModel().getColumn(2).setPreferredWidth(210);
        details.getColumnModel().getColumn(3).setPreferredWidth(185);
        var header = new JPanel(new BorderLayout());
        header.add(minersTitle, BorderLayout.WEST);
        var actions = new JPanel(new FlowLayout(FlowLayout.RIGHT, 6, 0));
        var searchLabel = new JLabel("Find pilot");
        searchLabel.setLabelFor(findPilot);
        actions.add(searchLabel);
        actions.add(findPilot);
        actions.add(copyTotals);
        copyTotals.setEnabled(false);
        copyTotals.addActionListener(event -> copyVisibleTotals());
        header.add(actions, BorderLayout.EAST);
        var split = new JSplitPane(JSplitPane.VERTICAL_SPLIT, tablePanel(header, miners), tablePanel(detailsTitle, details));
        split.setBorder(BorderFactory.createEmptyBorder());
        split.setResizeWeight(0.52);
        split.setDividerLocation(235);
        return split;
    }

    private static JPanel tablePanel(JComponent header, JTable table) {
        var panel = new JPanel(new BorderLayout(0, 6));
        table.setFillsViewportHeight(true);
        table.setRowHeight(Math.max(table.getRowHeight() + 5, 23));
        table.getTableHeader().setReorderingAllowed(false);
        if (header instanceof JLabel title) {
            title.setLabelFor(table);
        }
        panel.add(header, BorderLayout.NORTH);
        panel.add(new JScrollPane(table), BorderLayout.CENTER);
        panel.setMinimumSize(new Dimension(300, 100));
        return panel;
    }

    private void loadLedger(boolean importFromEve) {
        long corporation;
        Path path;
        BigDecimal rate = null;
        String client = environment.getOrDefault("EVE_CLIENT_ID", audit.client()).strip();
        String token = environment.getOrDefault("EVE_ACCESS_TOKEN", "");
        try {
            if (audit.corporation().isBlank()) {
                throw new IllegalArgumentException("Enter your corporation ID in Audit settings.");
            }
            corporation = AuditSync.parseId(audit.corporation(), "Corporation ID");
            String database = environment.getOrDefault("EVE_AUDIT_DB", audit.database()).strip();
            path = database.isEmpty() ? DesktopSettings.defaultDatabase() : Path.of(database).toAbsolutePath().normalize();
            if (Files.isDirectory(path)) {
                throw new IllegalArgumentException("Choose a database file inside that folder.");
            }
            if (importFromEve) {
                if (audit.tax().isBlank()) {
                    throw new IllegalArgumentException("Enter the tax percentage in Audit settings.");
                }
                rate = AuditSync.parseTax(audit.tax());
                if (client.isEmpty() && token.isBlank()) {
                    throw new IllegalArgumentException("Enter your EVE application client ID in Audit settings.");
                }
            }
        } catch (IllegalArgumentException failure) {
            showStatus(failure.getMessage());
            return;
        }

        setBusy(true);
        showStatus(importFromEve ? "Connecting to EVE…" : "Loading the local report…");
        BigDecimal rateForImport = rate;
        var credentials = new AuditSync.Credentials(token, client, environment.getOrDefault("EVE_CONTACT", ""));
        new SwingWorker<Loaded, URI>() {
            @Override
            protected Loaded doInBackground() throws Exception {
                MiningAudit.ImportResult result = importFromEve
                        ? AuditSync.run(path, corporation, rateForImport, credentials, this::publish) : null;
                List<AuditDatabase.ReportRow> rows = List.of();
                if (!Files.notExists(path)) {
                    try (var database = new AuditDatabase(path)) {
                        rows = database.report(corporation, null);
                    }
                }
                var byPilot = rows.stream().collect(Collectors.groupingBy(row -> row.entry().key().character()));
                return new Loaded(rows.size(), byPilot, AuditReport.summarize(rows), result);
            }

            @Override
            protected void process(List<URI> urls) {
                if (!isDone()) {
                    signInUrl = urls.getLast();
                    copyLink.setVisible(true);
                    showStatus("Authorize EVE in your browser. The ledger will sync after you sign in.");
                }
            }

            @Override
            protected void done() {
                setBusy(false);
                signInUrl = null;
                copyLink.setVisible(false);
                try {
                    display(get(), corporation);
                } catch (InterruptedException failure) {
                    Thread.currentThread().interrupt();
                    showStatus("Ledger operation interrupted.");
                } catch (ExecutionException failure) {
                    Throwable cause = failure.getCause();
                    showStatus("Ledger operation failed. " + (cause.getMessage() == null ? cause.getClass().getSimpleName() : cause.getMessage()));
                }
            }
        }.execute();
    }

    private void display(Loaded loaded, long corporation) {
        miners.clearSelection();
        minersModel.setRowCount(0);
        rowsByPilot = loaded.rowsByPilot();
        pilots = loaded.pilots();
        minersTitle.setText("Outside miners for corporation " + corporation);
        for (var pilot : pilots) {
            minersModel.addRow(new Object[]{AuditReport.label(pilot.name(), pilot.id()), pilot.units(), pilot.value(),
                    pilot.tax(), pilot.unpriced()});
        }
        showSelectedPilot();
        if (miners.getRowCount() > 0) {
            miners.setRowSelectionInterval(0, 0);
        }
        copyTotals.setEnabled(miners.getRowCount() > 0);
        homeAudit.setText("Corporation %d · %,d pilots · %,d saved mining rows".formatted(corporation, pilots.size(), loaded.rowCount()));
        var result = loaded.importResult();
        if (result != null) {
            showStatus("Sync complete. %d refineries, %d outside rows, %d exempt rows, %d rows awaiting prices."
                    .formatted(result.observers(), result.outsideRows(), result.exemptRows(), result.unpricedRows()));
        } else if (pilots.isEmpty()) {
            showStatus("No outside mining observations for this corporation.");
        } else {
            showStatus("Loaded %d mining rows for %d pilots.".formatted(loaded.rowCount(), pilots.size()));
        }
    }

    private void copyVisibleTotals() {
        StringBuilder table = new StringBuilder("Pilot\tPilot ID\tOre units\tPriced value (ISK)\tEstimated tax (ISK)\tUnpriced rows\n");
        for (int index = 0; index < miners.getRowCount(); index++) {
            var pilot = pilots.get(miners.convertRowIndexToModel(index));
            table.append(String.join("\t", pilot.name() == null ? "" : pilot.name(), Long.toString(pilot.id()),
                    pilot.units().toString(), pilot.value().toPlainString(), pilot.tax().toPlainString(),
                    Long.toString(pilot.unpriced()))).append('\n');
        }
        SwingSupport.copyToClipboard(table.toString());
        showStatus("Copied %d pilot totals as tab-separated text.".formatted(miners.getRowCount()));
    }

    private void showSelectedPilot() {
        detailsModel.setRowCount(0);
        int rowIndex = miners.getSelectedRow();
        if (rowIndex < 0) {
            detailsTitle.setText("Mining details");
            return;
        }
        var pilot = pilots.get(miners.convertRowIndexToModel(rowIndex));
        detailsTitle.setText("Mining details for " + AuditReport.label(pilot.name(), pilot.id()));
        for (var row : rowsByPilot.get(pilot.id())) {
            var entry = row.entry();
            var key = entry.key();
            detailsModel.addRow(new Object[]{key.date(), Long.toString(key.observer()),
                    AuditReport.label(row.corporation(), key.minerCorporation()), AuditReport.label(row.ore(), key.type()),
                    String.format(Locale.US, "%,d", entry.quantity()), AuditReport.isk(row.value()),
                    entry.taxPercent().toPlainString() + "%", AuditReport.isk(row.tax())});
        }
    }

    private void setBusy(boolean busy) {
        for (var component : List.of(load, sync)) {
            component.setEnabled(!busy);
        }
        busyChanged.accept(busy);
    }

    private void showStatus(String message) {
        SwingSupport.showStatus(status, message);
    }

    private record Loaded(int rowCount, Map<Long, List<AuditDatabase.ReportRow>> rowsByPilot,
                          List<AuditReport.Pilot> pilots,
                          MiningAudit.ImportResult importResult) {}
}
