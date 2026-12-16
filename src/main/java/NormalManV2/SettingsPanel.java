package NormalManV2;

import javax.swing.BorderFactory;
import javax.swing.JButton;
import javax.swing.JCheckBox;
import javax.swing.JComboBox;
import javax.swing.JComponent;
import javax.swing.JFileChooser;
import javax.swing.JLabel;
import javax.swing.JPanel;
import javax.swing.JTabbedPane;
import javax.swing.JTextField;
import javax.swing.filechooser.FileNameExtensionFilter;
import java.awt.BorderLayout;
import java.awt.FlowLayout;
import java.awt.GridBagConstraints;
import java.awt.GridBagLayout;
import java.awt.Insets;
import java.io.IOException;
import java.math.BigDecimal;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.prefs.Preferences;
import java.util.function.Consumer;

final class SettingsPanel extends JPanel {
    private final Preferences preferences;
    private final Consumer<DesktopSettings> apply;
    private final JTabbedPane sections = new JTabbedPane();
    private final JComboBox<DesktopSettings.Theme> theme = new JComboBox<>(DesktopSettings.Theme.values());
    private final JComboBox<DesktopSettings.Startup> startup = new JComboBox<>(DesktopSettings.Startup.values());
    private final JCheckBox windowSize = new JCheckBox("Remember window size");
    private final JTextField corporation = new JTextField(13);
    private final JTextField tax = new JTextField(8);
    private final JTextField client = new JTextField(28);
    private final JTextField database = new JTextField(28);
    private final JCheckBox loadAudit = new JCheckBox("Load the saved report when the app starts");
    private final JCheckBox appraiseOnPaste = new JCheckBox("Appraise when I click Paste items");
    private final JCheckBox unpricedFirst = new JCheckBox("Show unpriced and unrecognized items first");
    private final JTextField salesFee = new JTextField(12);
    private final JTextField jobCost = new JTextField(12);
    private final JTextField otherCost = new JTextField(12);
    private final JTextField capacity = new JTextField(12);
    private final JTextField jumps = new JTextField(12);
    private final JTextField cost = new JTextField(12);
    private final JButton save = new JButton("Save settings");
    private final JLabel status = new JLabel(" ");

    SettingsPanel(Preferences preferences, DesktopSettings current, Consumer<DesktopSettings> apply) {
        super(new BorderLayout(0, 12));
        this.preferences = preferences;
        this.apply = apply;
        setBorder(BorderFactory.createEmptyBorder(16, 20, 16, 20));

        sections.addTab("General", form(
                row("Appearance", theme), row("Open on startup", startup), row("Window", windowSize)));
        var pathPicker = new JPanel(new BorderLayout(8, 0));
        pathPicker.add(database, BorderLayout.CENTER);
        var browse = new JButton("Browse…");
        browse.addActionListener(event -> browse());
        pathPicker.add(browse, BorderLayout.EAST);
        sections.addTab("Mining Audit", form(
                row("Corporation ID", corporation), row("Outside-mining tax (%)", tax), row("EVE client ID", client),
                new Row("SQLite database", pathPicker, database), row("Startup report", loadAudit)));
        sections.addTab("Market Appraisal", form(row("Paste items", appraiseOnPaste), row("Result order", unpricedFirst)));
        sections.addTab("Production", form(row("Default sales fees (%)", salesFee),
                row("Default job installation fee (ISK)", jobCost), row("Default other costs (ISK)", otherCost)));
        sections.addTab("Hauling", form(row("Default usable hold capacity (m³)", capacity),
                row("Default one-way jumps", jumps), row("Default cost per load (ISK)", cost)));
        add(sections, BorderLayout.CENTER);

        var footer = new JPanel(new BorderLayout(12, 0));
        footer.add(status, BorderLayout.CENTER);
        var buttons = new JPanel(new FlowLayout(FlowLayout.RIGHT, 0, 0));
        buttons.add(save);
        footer.add(buttons, BorderLayout.EAST);
        add(footer, BorderLayout.SOUTH);
        NwminBrand.primaryButton(save);
        save.addActionListener(event -> saveSettings());
        display(current);
    }

    void openAudit() {
        sections.setSelectedIndex(1);
    }

    void setSaveEnabled(boolean enabled) {
        save.setEnabled(enabled);
    }

    private void display(DesktopSettings settings) {
        theme.setSelectedItem(settings.theme());
        startup.setSelectedItem(settings.startup());
        windowSize.setSelected(settings.rememberWindowSize());
        corporation.setText(settings.audit().corporation());
        tax.setText(settings.audit().tax());
        client.setText(settings.audit().client());
        database.setText(settings.audit().database());
        loadAudit.setSelected(settings.audit().loadOnStartup());
        appraiseOnPaste.setSelected(settings.market().appraiseOnPaste());
        unpricedFirst.setSelected(settings.market().showUnpricedFirst());
        salesFee.setText(settings.production().salesFee());
        jobCost.setText(settings.production().jobCost());
        otherCost.setText(settings.production().otherCost());
        capacity.setText(settings.hauling().capacity());
        jumps.setText(settings.hauling().jumps());
        cost.setText(settings.hauling().cost());
    }

    private void saveSettings() {
        int errorSection = 1;
        try {
            String corp = corporation.getText().strip();
            if (!corp.isBlank()) {
                corp = Long.toString(AuditSync.parseId(corp, "Corporation ID"));
            }
            String taxRate = tax.getText().strip();
            if (!taxRate.isBlank()) {
                taxRate = AuditSync.parseTax(taxRate).toPlainString();
            }
            if (database.getText().isBlank()) {
                throw new IllegalArgumentException("Choose a SQLite database file.");
            }
            Path path = Path.of(database.getText().strip()).toAbsolutePath().normalize();
            if (Files.isDirectory(path)) {
                throw new IllegalArgumentException("Choose a database file inside that folder.");
            }
            var audit = new DesktopSettings.Audit(corp, taxRate, client.getText().strip(), path.toString(), loadAudit.isSelected());

            errorSection = 3;
            String fee = optionalNumber(salesFee, "default sales fees");
            if (!fee.isBlank()) {
                IndustryPlanning.requireSalesFee(new BigDecimal(fee), "Default sales fees");
            }
            var production = new DesktopSettings.Production(fee, numberOrZero(jobCost, "default job installation fee"),
                    numberOrZero(otherCost, "default other costs"));

            errorSection = 4;
            String hold = optionalNumber(capacity, "default hold capacity");
            if (!hold.isBlank()) {
                IndustryPlanning.requirePositive(new BigDecimal(hold), "Default hold capacity");
            }
            String jumpCount = numberOrZero(jumps, "default one-way jumps");
            IndustryPlanning.requireWhole(new BigDecimal(jumpCount), "Default one-way jumps");
            var hauling = new DesktopSettings.Hauling(hold, jumpCount, numberOrZero(cost, "default cost per load"));

            var settings = new DesktopSettings((DesktopSettings.Theme) theme.getSelectedItem(),
                    (DesktopSettings.Startup) startup.getSelectedItem(), windowSize.isSelected(), audit,
                    new DesktopSettings.Market(appraiseOnPaste.isSelected(), unpricedFirst.isSelected()), production, hauling);
            settings.save(preferences);
            apply.accept(settings);
            display(settings);
            status.setText("Settings saved.");
        } catch (IllegalArgumentException failure) {
            sections.setSelectedIndex(errorSection);
            status.setText(failure.getMessage());
        } catch (IOException failure) {
            status.setText(failure.getMessage());
        }
    }

    private void browse() {
        var picker = new JFileChooser();
        picker.setDialogTitle("Choose the audit database");
        picker.setFileFilter(new FileNameExtensionFilter("SQLite databases", "db", "sqlite", "sqlite3"));
        try {
            picker.setSelectedFile(Path.of(database.getText()).toAbsolutePath().toFile());
        } catch (IllegalArgumentException ignored) {
            // The file chooser can replace an invalid manually entered path.
        }
        if (picker.showDialog(this, "Use database") == JFileChooser.APPROVE_OPTION) {
            database.setText(picker.getSelectedFile().getAbsolutePath());
        }
    }

    private static String optionalNumber(JTextField field, String label) {
        return field.getText().isBlank() ? "" : IndustryPlanning.number(field.getText(), label).stripTrailingZeros().toPlainString();
    }

    private static String numberOrZero(JTextField field, String label) {
        return field.getText().isBlank() ? "0" : optionalNumber(field, label);
    }

    private static Row row(String name, JComponent component) {
        return new Row(name, component, component);
    }

    private static JPanel form(Row... rows) {
        var panel = new JPanel(new FlowLayout(FlowLayout.LEFT, 0, 0));
        var fields = new JPanel(new GridBagLayout());
        fields.setBorder(BorderFactory.createEmptyBorder(14, 16, 10, 16));
        var layout = new GridBagConstraints();
        layout.anchor = GridBagConstraints.WEST;
        layout.insets = new Insets(7, 0, 7, 18);
        for (int index = 0; index < rows.length; index++) {
            var row = rows[index];
            var label = new JLabel(row.name());
            label.setLabelFor(row.target());
            layout.gridx = 0;
            layout.gridy = index;
            fields.add(label, layout);
            layout.gridx = 1;
            fields.add(row.component(), layout);
        }
        panel.add(fields);
        return panel;
    }

    private record Row(String name, JComponent component, JComponent target) {}
}
