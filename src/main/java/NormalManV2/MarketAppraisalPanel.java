package NormalManV2;

import javax.swing.BorderFactory;
import javax.swing.JButton;
import javax.swing.JLabel;
import javax.swing.JPanel;
import javax.swing.JScrollPane;
import javax.swing.JSplitPane;
import javax.swing.JTable;
import javax.swing.JTextArea;
import javax.swing.SwingWorker;
import javax.swing.table.DefaultTableModel;
import java.awt.BorderLayout;
import java.awt.FlowLayout;
import java.math.BigDecimal;
import java.net.http.HttpClient;
import java.time.Duration;
import java.util.Comparator;
import java.util.Locale;
import java.util.concurrent.ExecutionException;
import java.util.function.Consumer;

final class MarketAppraisalPanel extends JPanel {
    private final JTextArea input = new JTextArea(8, 38);
    private final JButton paste = new JButton("Paste items");
    private final JButton appraise = new JButton("Appraise");
    private final JButton copyList = new JButton("Copy recognized items for Multibuy");
    private final JButton useMaterials = new JButton("Use total as material cost");
    private final JLabel result = new JLabel("Uses ESI average prices across New Eden.");
    private final DefaultTableModel rows = SwingSupport.readOnlyModel(
            new String[]{"Item", "Quantity", "Average ISK / unit", "Estimated value (ISK)", "Price status"});
    private final EsiClient esi;
    private MarketAppraisal.Appraisal appraisal;
    private DesktopSettings.Market settings;

    MarketAppraisalPanel(DesktopSettings.Market settings, Consumer<BigDecimal> sendMaterials) {
        super(new BorderLayout(0, 10));
        this.settings = settings;
        var http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
        esi = new EsiClient(http, EsiClient.TRANQUILITY, "", "EVENWMIN/1.2");
        setBorder(BorderFactory.createEmptyBorder(18, 20, 16, 20));
        var inputPanel = new JPanel(new BorderLayout(0, 8));
        var instructions = new JLabel("Paste from EVE inventory or enter one item per line, for example Tritanium x1000.");
        instructions.setLabelFor(input);
        inputPanel.add(instructions, BorderLayout.NORTH);
        inputPanel.add(new JScrollPane(input), BorderLayout.CENTER);
        var inputActions = new JPanel(new FlowLayout(FlowLayout.LEFT, 5, 0));
        inputActions.add(paste);
        inputActions.add(appraise);
        inputPanel.add(inputActions, BorderLayout.SOUTH);

        var table = new JTable(rows);
        table.setFillsViewportHeight(true);
        table.setRowHeight(Math.max(23, table.getRowHeight()));
        table.getColumnModel().getColumn(0).setPreferredWidth(225);
        var split = new JSplitPane(JSplitPane.VERTICAL_SPLIT, inputPanel, new JScrollPane(table));
        split.setBorder(BorderFactory.createEmptyBorder());
        split.setResizeWeight(0.4);
        split.setDividerLocation(178);
        add(split, BorderLayout.CENTER);

        var footer = new JPanel(new BorderLayout(0, 8));
        var resultActions = new JPanel(new FlowLayout(FlowLayout.LEFT, 5, 0));
        resultActions.add(copyList);
        resultActions.add(useMaterials);
        useMaterials.setToolTipText("Available when every item has an average price.");
        footer.add(result, BorderLayout.NORTH);
        footer.add(resultActions, BorderLayout.SOUTH);
        add(footer, BorderLayout.SOUTH);

        NwminBrand.primaryButton(appraise);
        paste.addActionListener(event -> {
            String previous = input.getText();
            input.paste();
            String pasted = input.getText();
            if (this.settings.appraiseOnPaste() && !pasted.isBlank() && !pasted.equals(previous)) {
                fetch();
            }
        });
        appraise.addActionListener(event -> fetch());
        copyList.addActionListener(event -> {
            var recognized = appraisal.rows().stream().filter(row -> row.status() != MarketAppraisal.Status.UNKNOWN)
                    .map(MarketAppraisal.AppraisalRow::item).toList();
            SwingSupport.copyToClipboard(InventoryList.multibuy(recognized));
        });
        useMaterials.addActionListener(event -> sendMaterials.accept(appraisal.total()));
        SwingSupport.onChange(input.getDocument(), this::reset);
        reset();
    }

    void updateSettings(DesktopSettings.Market settings) {
        boolean orderChanged = this.settings.showUnpricedFirst() != settings.showUnpricedFirst();
        this.settings = settings;
        if (orderChanged && appraisal != null) {
            display(appraisal);
        }
    }

    private void reset() {
        appraisal = null;
        rows.setRowCount(0);
        copyList.setEnabled(false);
        useMaterials.setEnabled(false);
        showResult("Uses ESI average prices across New Eden.");
    }

    private void fetch() {
        reset();
        String inventory = input.getText();
        input.setEditable(false);
        paste.setEnabled(false);
        appraise.setEnabled(false);
        showResult("Looking up items and ESI average prices…");
        new SwingWorker<MarketAppraisal.Appraisal, Void>() {
            @Override
            protected MarketAppraisal.Appraisal doInBackground() throws Exception {
                return MarketAppraisal.appraise(esi, inventory);
            }

            @Override
            protected void done() {
                input.setEditable(true);
                paste.setEnabled(true);
                appraise.setEnabled(true);
                try {
                    display(get());
                } catch (InterruptedException failure) {
                    Thread.currentThread().interrupt();
                    showResult("Appraisal interrupted.");
                } catch (ExecutionException failure) {
                    Throwable cause = failure.getCause();
                    showResult(cause.getMessage() == null ? "Appraisal failed." : cause.getMessage());
                }
            }
        }.execute();
    }

    private void display(MarketAppraisal.Appraisal value) {
        appraisal = value;
        rows.setRowCount(0);
        var items = settings.showUnpricedFirst()
                ? value.rows().stream().sorted(Comparator.comparing(row -> row.value() != null)).toList()
                : value.rows();
        for (var row : items) {
            rows.addRow(new Object[]{row.item().name(), String.format(Locale.US, "%,d", row.item().quantity()),
                    row.unitPrice() == null ? "—" : Isk.format(row.unitPrice()),
                    row.value() == null ? "—" : Isk.format(row.value()), row.status().toString()});
        }
        copyList.setEnabled(value.unknown() < value.rows().size());
        useMaterials.setEnabled(value.unknown() == 0 && value.unpriced() == 0);
        showResult("Priced total %s ISK · %d unrecognized · %d without a price · ESI average prices"
                .formatted(Isk.format(value.total()), value.unknown(), value.unpriced()));
    }

    private void showResult(String message) {
        SwingSupport.showStatus(result, message);
    }
}
