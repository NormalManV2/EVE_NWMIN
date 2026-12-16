package NormalManV2;

import javax.swing.BorderFactory;
import javax.swing.JButton;
import javax.swing.JLabel;
import javax.swing.JPanel;
import javax.swing.JScrollPane;
import javax.swing.JTable;
import javax.swing.JTextArea;
import javax.swing.JTextField;
import javax.swing.table.DefaultTableModel;
import java.awt.BorderLayout;
import java.awt.FlowLayout;
import java.awt.GridLayout;
import java.util.List;
import java.util.function.Consumer;

final class MaterialsShortfallPanel extends JPanel {
    private final JTextArea required = new JTextArea(5, 24);
    private final JTextArea inventory = new JTextArea(5, 24);
    private final JTextField batches = new JTextField("1", 7);
    private final DefaultTableModel rows = SwingSupport.readOnlyModel(new String[]{"Material", "Quantity to buy"});
    private final JButton copy = new JButton("Copy for Multibuy");
    private final JButton quote = new JButton("Get hub quote");
    private boolean calculatorBusy;
    private final JLabel status = new JLabel(" ");
    private List<InventoryList.Item> missing = List.of();

    MaterialsShortfallPanel(Consumer<List<InventoryList.Item>> quoteMissing) {
        super(new BorderLayout(0, 8));
        setBorder(BorderFactory.createEmptyBorder(12, 20, 16, 20));
        var inputs = new JPanel(new GridLayout(1, 2, 12, 0));
        inputs.add(editor("Required materials per batch", required));
        inputs.add(editor("On-hand inventory (optional)", inventory));
        var header = new JPanel(new BorderLayout(0, 6));
        header.add(new JLabel("Paste EVE inventory rows or enter one item per line, such as Tritanium x1000."), BorderLayout.NORTH);
        header.add(inputs, BorderLayout.CENTER);
        add(header, BorderLayout.NORTH);
        add(new JScrollPane(new JTable(rows)), BorderLayout.CENTER);

        var calculate = new JButton("Calculate shortfall");
        NwminBrand.primaryButton(calculate);
        calculate.addActionListener(event -> calculate());
        quote.setToolTipText("Replace the Market Calculator item list and quote these missing materials at the selected hub.");
        quote.addActionListener(event -> quoteMissing.accept(missing));
        copy.addActionListener(event -> {
            SwingSupport.copyToClipboard(InventoryList.multibuy(missing));
            status.setText("Copied missing materials for Multibuy.");
        });
        var actions = new JPanel(new FlowLayout(FlowLayout.LEFT, 6, 0));
        var batchLabel = new JLabel("Batches");
        batchLabel.setLabelFor(batches);
        actions.add(batchLabel);
        actions.add(batches);
        actions.add(calculate);
        actions.add(copy);
        actions.add(quote);
        var footer = new JPanel(new BorderLayout(0, 6));
        footer.add(actions, BorderLayout.NORTH);
        footer.add(status, BorderLayout.SOUTH);
        add(footer, BorderLayout.SOUTH);
        SwingSupport.onChange(required.getDocument(), this::reset);
        SwingSupport.onChange(inventory.getDocument(), this::reset);
        SwingSupport.onChange(batches.getDocument(), this::reset);
        batches.addActionListener(event -> calculate());
        reset();
    }

    private static JPanel editor(String title, JTextArea area) {
        var panel = new JPanel(new BorderLayout(0, 4));
        var label = new JLabel(title);
        label.setLabelFor(area);
        panel.add(label, BorderLayout.NORTH);
        panel.add(new JScrollPane(area), BorderLayout.CENTER);
        return panel;
    }

    private void calculate() {
        reset();
        try {
            var count = IndustryPlanning.number(batches.getText(), "Batches");
            IndustryPlanning.requireWhole(count, "Batches");
            missing = MaterialsShortfall.calculate(required.getText(), inventory.getText(), count.toBigIntegerExact());
            for (var item : missing) {
                rows.addRow(new String[]{item.name(), item.quantity().toString()});
            }
            updateActions();
            status.setText(missing.isEmpty() ? "All required materials are on hand." : "Missing material types: " + missing.size());
        } catch (IllegalArgumentException failure) {
            status.setText(failure.getMessage());
        }
    }

    void loadOrder(WorkspaceClient.Order order) {
        batches.setText("1");
        required.setText(itemList(order.plan().materials()));
        inventory.setText(itemList(order.reserved()));
        calculate();
    }

    private static String itemList(java.util.Map<String,Integer> quantities) {
        if (quantities == null) return "";
        var items = quantities.entrySet().stream().filter(entry -> entry.getValue() > 0)
                .map(entry -> new InventoryList.Item(entry.getKey(), java.math.BigInteger.valueOf(entry.getValue()))).toList();
        return InventoryList.multibuy(items);
    }

    private void reset() {
        missing = List.of();
        rows.setRowCount(0);
        updateActions();
        status.setText(" ");
    }

    void setCalculatorBusy(boolean busy) {
        calculatorBusy = busy;
        updateActions();
    }

    private void updateActions() {
        copy.setEnabled(!missing.isEmpty());
        quote.setEnabled(!missing.isEmpty() && !calculatorBusy);
    }
}
