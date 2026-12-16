package NormalManV2;

import javax.swing.BorderFactory;
import javax.swing.JButton;
import javax.swing.JComponent;
import javax.swing.JLabel;
import javax.swing.JPanel;
import javax.swing.JTextField;
import java.awt.BorderLayout;
import java.awt.GridBagConstraints;
import java.awt.GridBagLayout;
import java.awt.Insets;
import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.Locale;
import java.util.Map;
import java.util.function.Function;

final class PlanningPanel extends JPanel {
    private final JTextField[] fields;
    private final JLabel[] outputs;
    private final String[] defaults;
    private final String[] labels;
    private final int firstReusableField;
    private final JLabel status = new JLabel(" ");
    private final Runnable calculate;

    static PlanningPanel production(DesktopSettings.Production defaults) {
        return new PlanningPanel("Compare the cost of a production batch with expected sales after fees.",
                new String[]{"Units produced", "Sale price per unit (ISK)", "Materials for batch (ISK)",
                        "Job installation fee (ISK)", "Other costs (ISK)", "Sales fees (%)"},
                new String[]{"", "", "", defaults.jobCost(), defaults.otherCost(), defaults.salesFee()}, 3,
                new String[]{"Total production cost", "Gross sales", "Sales fees", "Estimated profit",
                        "Profit per unit", "Break-even sale price per unit"}, values -> {
            var plan = IndustryPlanning.production(values[0], values[1], values[2], values[3], values[4], values[5]);
            return new String[]{isk(plan.cost()), isk(plan.gross()), isk(plan.fee()), isk(plan.profit()),
                    isk(plan.profitPerUnit()), isk(plan.breakEvenPrice())};
        });
    }

    static PlanningPanel hauling(DesktopSettings.Hauling defaults) {
        return hauling("Estimate the loads required for a shipment that can be split across trips.",
                new String[]{"Total shipment volume (m³)", "Usable hold capacity (m³)",
                        "One-way jumps per load", "Cost per load (ISK)"},
                new String[]{"", defaults.capacity(), defaults.jumps(), defaults.cost()}, false,
                values -> IndustryPlanning.haul(values[0], values[1], values[2], values[3]));
    }

    static PlanningPanel wholeItemHauling(DesktopSettings.Hauling defaults) {
        return hauling("Estimate loads for whole items of the same volume.",
                new String[]{"Item quantity", "Volume per item (m³)", "Usable hold capacity (m³)",
                        "One-way jumps per load", "Cost per load (ISK)"},
                new String[]{"", "", defaults.capacity(), defaults.jumps(), defaults.cost()}, true,
                values -> IndustryPlanning.haulWholeItems(values[0], values[1], values[2], values[3], values[4]));
    }

    private static PlanningPanel hauling(String description, String[] labels, String[] defaults, boolean wholeItems,
                                         Function<BigDecimal[], IndustryPlanning.Haul> planner) {
        var results = new ArrayList<HaulResult>();
        results.add(new HaulResult("Minimum loads", plan -> count(plan.trips())));
        results.add(new HaulResult("Last load volume", plan -> plan.finalLoad().stripTrailingZeros().toPlainString() + " m³"));
        results.add(new HaulResult("Loaded jumps", plan -> count(plan.loadedJumps())));
        results.add(new HaulResult("Estimated hauling cost", plan -> isk(plan.cost())));
        if (wholeItems) {
            results.add(new HaulResult("Items per full load", plan -> count(plan.amountPerFullLoad())));
            results.add(new HaulResult("Items on last load", plan -> count(plan.amountOnLastLoad())));
        }
        String[] headings = results.stream().map(HaulResult::label).toArray(String[]::new);
        return new PlanningPanel(description, labels, defaults, defaults.length - 3, headings, values -> {
            var plan = planner.apply(values);
            return results.stream().map(result -> result.format().apply(plan)).toArray(String[]::new);
        });
    }

    private record HaulResult(String label, Function<IndustryPlanning.Haul, String> format) {}

    private PlanningPanel(String description, String[] labels, String[] defaults, int firstReusableField, String[] results,
                          Function<BigDecimal[], String[]> planner) {
        super(new BorderLayout(12, 16));
        setBorder(BorderFactory.createEmptyBorder(18, 20, 16, 20));
        add(new JLabel(description), BorderLayout.NORTH);
        fields = new JTextField[labels.length];
        outputs = new JLabel[results.length];
        this.defaults = defaults;
        this.labels = labels;
        this.firstReusableField = firstReusableField;
        JButton button = new JButton("Calculate");
        NwminBrand.primaryButton(button);
        calculate = () -> {
            try {
                String[] calculated = planner.apply(inputValues());
                for (int index = 0; index < outputs.length; index++) {
                    outputs[index].setText(calculated[index]);
                }
                status.setText(" ");
            } catch (IllegalArgumentException failure) {
                clearEstimate();
                status.setText(failure.getMessage());
            }
        };
        var inputForm = new JPanel(new GridBagLayout());
        inputForm.setOpaque(false);
        for (int index = 0; index < fields.length; index++) {
            fields[index] = new JTextField(defaults[index], 14);
            fields[index].addActionListener(event -> calculate.run());
            SwingSupport.onChange(fields[index].getDocument(), this::clearEstimate);
            addRow(inputForm, index, labels[index], fields[index]);
        }
        var actions = new JPanel(new java.awt.FlowLayout(java.awt.FlowLayout.LEFT, 6, 0));
        actions.setOpaque(false);
        actions.add(button);
        var restore = new JButton("Use saved defaults");
        restore.addActionListener(event -> {
            for (int field = firstReusableField; field < fields.length; field++) {
                fields[field].setText(defaults[field]);
            }
            status.setText("Saved defaults applied.");
        });
        actions.add(restore);
        button.addActionListener(event -> calculate.run());
        var resultPanel = new JPanel(new GridBagLayout());
        resultPanel.setOpaque(false);
        for (int index = 0; index < outputs.length; index++) {
            outputs[index] = new JLabel("—");
            outputs[index].setFont(outputs[index].getFont().deriveFont(java.awt.Font.BOLD));
            outputs[index].setHorizontalAlignment(JLabel.TRAILING);
            addRow(resultPanel, index, results[index], outputs[index]);
        }
        var columns = new JPanel(new GridBagLayout());
        var constraints = new GridBagConstraints();
        constraints.anchor = GridBagConstraints.FIRST_LINE_START;
        constraints.weightx = 0.5;
        constraints.weighty = 1;
        constraints.fill = GridBagConstraints.HORIZONTAL;
        constraints.insets = new Insets(0, 0, 0, 12);
        var inputs = section("Inputs", inputForm);
        inputs.add(actions, BorderLayout.SOUTH);
        columns.add(inputs, constraints);
        constraints.gridx = 1;
        constraints.insets = new Insets(0, 0, 0, 0);
        columns.add(section("Estimate", resultPanel), constraints);
        add(columns, BorderLayout.CENTER);
        add(status, BorderLayout.SOUTH);
    }

    private static JPanel section(String title, JPanel content) {
        var panel = new JPanel(new BorderLayout(0, 8));
        panel.putClientProperty("FlatLaf.style", "background: $Workspace.surface");
        panel.setBorder(BorderFactory.createEmptyBorder(14, 10, 12, 10));
        var heading = new JLabel(title);
        heading.setFont(heading.getFont().deriveFont(java.awt.Font.BOLD, 17f));
        heading.setBorder(BorderFactory.createEmptyBorder(0, 10, 2, 0));
        panel.add(heading, BorderLayout.NORTH);
        panel.add(content, BorderLayout.CENTER);
        return panel;
    }

    void useMaterials(BigDecimal cost) {
        fields[2].setText(cost.toPlainString());
        status.setText("Material cost filled from Market Appraisal. Review the other inputs and calculate.");
    }

    private BigDecimal[] inputValues() {
        BigDecimal[] values = new BigDecimal[fields.length];
        for (int index = 0; index < fields.length; index++) {
            values[index] = IndustryPlanning.number(fields[index].getText(), labels[index]);
        }
        return values;
    }

    record ProductionEstimate(int units, Map<String, String> amounts) {}

    ProductionEstimate productionEstimate() {
        var values = inputValues();
        var plan = IndustryPlanning.production(values[0], values[1], values[2], values[3], values[4], values[5]);
        if (values[0].compareTo(BigDecimal.valueOf(999_999_999)) > 0) {
            throw new IllegalArgumentException("Workspace orders support up to 999,999,999 units.");
        }
        return new ProductionEstimate(values[0].intValueExact(), Map.of(
                "Materials", workspaceAmount(values[2]), "Installation", workspaceAmount(values[3]),
                "Other costs", workspaceAmount(values[4]), "Sales fees", workspaceAmount(plan.fee()),
                "Sale proceeds", workspaceAmount(plan.gross())));
    }

    private static String workspaceAmount(BigDecimal amount) {
        BigDecimal rounded = Isk.round(amount);
        if (rounded.precision() > 14) throw new IllegalArgumentException("Each workspace amount must be below one trillion ISK.");
        return rounded.toPlainString();
    }

    void updateProductionDefaults(DesktopSettings.Production values) {
        updateDefault(3, values.jobCost());
        updateDefault(4, values.otherCost());
        updateDefault(5, values.salesFee());
    }

    void updateHaulingDefaults(DesktopSettings.Hauling values) {
        updateDefault(firstReusableField, values.capacity());
        updateDefault(firstReusableField + 1, values.jumps());
        updateDefault(firstReusableField + 2, values.cost());
    }

    private void updateDefault(int index, String value) {
        if (!defaults[index].equals(value) && fields[index].getText().equals(defaults[index])) {
            fields[index].setText(value);
        }
        defaults[index] = value;
    }

    private void clearEstimate() {
        for (JLabel output : outputs) {
            output.setText("—");
        }
        status.setText(" ");
    }

    private static void addRow(JPanel panel, int row, String text, JComponent field) {
        var label = new JLabel(text);
        label.setLabelFor(field);
        var constraints = new GridBagConstraints();
        constraints.gridy = row;
        constraints.anchor = GridBagConstraints.WEST;
        constraints.insets = new Insets(6, 10, 6, 10);
        panel.add(label, constraints);
        constraints.gridx = 1;
        constraints.weightx = 1;
        constraints.fill = GridBagConstraints.HORIZONTAL;
        panel.add(field, constraints);
    }

    private static String isk(BigDecimal amount) {
        return Isk.format(amount) + " ISK";
    }

    private static String count(BigDecimal amount) {
        return String.format(Locale.US, "%,d", amount.toBigIntegerExact());
    }
}
