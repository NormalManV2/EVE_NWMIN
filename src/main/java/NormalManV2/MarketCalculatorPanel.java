package NormalManV2;

import NormalManV2.MarketCalculator.Hub;
import NormalManV2.MarketCalculator.Mode;
import NormalManV2.MarketCalculator.Skills;
import NormalManV2.MarketCalculator.Snapshot;

import javax.swing.BorderFactory;
import javax.swing.JButton;
import javax.swing.JComboBox;
import javax.swing.JComponent;
import javax.swing.JLabel;
import javax.swing.JList;
import javax.swing.JOptionPane;
import javax.swing.JPanel;
import javax.swing.JScrollPane;
import javax.swing.JSplitPane;
import javax.swing.JTable;
import javax.swing.JTextArea;
import javax.swing.JTextField;
import javax.swing.SwingWorker;
import javax.swing.table.DefaultTableModel;
import java.awt.BorderLayout;
import java.awt.Dimension;
import java.awt.FlowLayout;
import java.awt.GridBagConstraints;
import java.awt.GridBagLayout;
import java.awt.Insets;
import java.math.BigDecimal;
import java.net.URI;
import java.net.http.HttpClient;
import java.time.Duration;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutionException;
import java.util.prefs.Preferences;

final class MarketCalculatorPanel extends JPanel {
    private static final Integer[] LEVELS = {0, 1, 2, 3, 4, 5};
    private static final DateTimeFormatter QUOTE_TIME = DateTimeFormatter.ofPattern("HH:mm 'UTC'").withZone(ZoneOffset.UTC);
    private final Preferences preferences;
    private final JTextArea items = new JTextArea(7, 27);
    private final JComboBox<Hub> hub = new JComboBox<>(Hub.values());
    private final JComboBox<Mode> mode = new JComboBox<>(Mode.values());
    private final JComboBox<Integer> accounting = new JComboBox<>(LEVELS);
    private final JComboBox<Integer> broker = new JComboBox<>(LEVELS);
    private final JTextField factionStanding = new JTextField(5);
    private final JTextField corporationStanding = new JTextField(5);
    private final JLabel factionLabel = new JLabel();
    private final JLabel corporationLabel = new JLabel();
    private final JLabel stationName = new JLabel();
    private final JLabel totals = new JLabel(" ");
    private final JLabel rates = new JLabel(" ");
    private final JLabel status = new JLabel("Choose items and a hub, then get a quote.");
    private final JButton getQuote = new JButton("Get hub quote");
    private final JButton applySkills = new JButton("Apply character skills");
    private final JButton findItems = new JButton("Find items…");
    private final JButton pasteItems = new JButton("Paste inventory");
    private final DefaultTableModel rows = SwingSupport.readOnlyModel(new String[]{"Item", "Requested", "Quoted",
            "Hub ISK/unit", "Hub gross", "No skill bonus", "Sales tax", "Broker fee", "Final ISK/unit", "Final ISK", "Quote status"});

    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10))
            .followRedirects(HttpClient.Redirect.NORMAL).build();
    private final EsiClient esi;
    private List<InventoryList.Item> importedItems;
    private Snapshot snapshot;
    private Skills appliedSkills;
    private List<String> catalog;
    private boolean loadingCatalog;
    private boolean openCatalogOnLoad;

    MarketCalculatorPanel(Preferences preferences) {
        this(preferences, EsiClient.TRANQUILITY);
    }

    MarketCalculatorPanel(Preferences preferences, URI esiBase) {
        super(new BorderLayout(0, 10));
        this.preferences = preferences;
        esi = new EsiClient(http, esiBase, "", "EVENWMIN/1.3");
        setBorder(BorderFactory.createEmptyBorder(14, 16, 12, 16));
        selectStoredChoices();
        showHub();

        var top = new JSplitPane(JSplitPane.HORIZONTAL_SPLIT, itemsPanel(), quoteOptions());
        top.setBorder(BorderFactory.createEmptyBorder());
        top.setResizeWeight(0.44);
        top.setDividerLocation(405);
        add(top, BorderLayout.NORTH);

        var table = new JTable(rows);
        table.setAutoResizeMode(JTable.AUTO_RESIZE_OFF);
        table.setFillsViewportHeight(true);
        table.setRowHeight(Math.max(23, table.getRowHeight()));
        table.getTableHeader().setReorderingAllowed(false);
        int[] widths = {142, 70, 68, 82, 89, 90, 73, 73, 90, 91, 137};
        for (int column = 0; column < widths.length; column++) {
            table.getColumnModel().getColumn(column).setPreferredWidth(widths[column]);
        }
        add(new JScrollPane(table), BorderLayout.CENTER);

        var footer = new JPanel(new GridBagLayout());
        var lines = new GridBagConstraints();
        lines.anchor = GridBagConstraints.WEST;
        lines.weightx = 1;
        lines.gridx = 0;
        lines.insets = new Insets(2, 0, 2, 0);
        totals.setFont(totals.getFont().deriveFont(java.awt.Font.BOLD));
        footer.add(totals, lines);
        footer.add(rates, lines);
        footer.add(status, lines);
        add(footer, BorderLayout.SOUTH);

        NwminBrand.primaryButton(getQuote);
        getQuote.addActionListener(event -> fetchQuote());
        hub.addActionListener(event -> {
            preferences.put("hub", selectedHub().name());
            showHub();
            invalidateQuote();
        });
        mode.addActionListener(event -> {
            preferences.put("mode", selectedMode().name());
            if (snapshot != null) {
                render(appliedSkills);
            }
        });
        applySkills.addActionListener(event -> updateQuote());
        factionStanding.addActionListener(event -> updateQuote());
        corporationStanding.addActionListener(event -> updateQuote());
        pasteItems.addActionListener(event -> items.paste());
        findItems.addActionListener(event -> findItems());
        SwingSupport.onChange(items.getDocument(), () -> {
            importedItems = null;
            invalidateQuote();
        });
    }

    void quoteShortfall(List<InventoryList.Item> missing) {
        openCatalogOnLoad = false;
        items.setText(InventoryList.multibuy(missing));
        items.setCaretPosition(0);
        // Batch scaling can produce quantities larger than the manual inventory input limit.
        importedItems = List.copyOf(missing);
        if (selectedMode().selling) {
            mode.setSelectedItem(Mode.BUY_NOW);
        }
        fetchQuote();
    }

    private JPanel itemsPanel() {
        var panel = new JPanel(new BorderLayout(0, 6));
        panel.setBorder(BorderFactory.createTitledBorder("Items"));
        var hint = new JLabel("Add item names and quantities, for example Tritanium x1000.");
        hint.setLabelFor(items);
        panel.add(hint, BorderLayout.NORTH);
        panel.add(new JScrollPane(items), BorderLayout.CENTER);
        var buttons = new JPanel(new FlowLayout(FlowLayout.LEFT, 6, 0));
        buttons.add(findItems);
        buttons.add(pasteItems);
        panel.add(buttons, BorderLayout.SOUTH);
        return panel;
    }

    private JPanel quoteOptions() {
        var options = new JPanel(new BorderLayout(0, 6));
        var market = new JPanel(new GridBagLayout());
        market.setBorder(BorderFactory.createTitledBorder("Hub and order"));
        addField(market, 0, "Trade hub", hub);
        var station = new GridBagConstraints();
        station.gridx = 1;
        station.gridy = 1;
        station.anchor = GridBagConstraints.WEST;
        station.insets = new Insets(1, 6, 5, 6);
        market.add(stationName, station);
        addField(market, 2, "Order", mode);
        options.add(market, BorderLayout.NORTH);

        var skills = new JPanel(new GridBagLayout());
        skills.setBorder(BorderFactory.createTitledBorder("Character skills and raw standings"));
        addField(skills, 0, "Accounting", accounting);
        addField(skills, 1, "Broker Relations", broker);
        addField(skills, 2, factionLabel, factionStanding);
        addField(skills, 3, corporationLabel, corporationStanding);
        options.add(skills, BorderLayout.CENTER);

        var actions = new JPanel(new FlowLayout(FlowLayout.LEFT, 6, 0));
        actions.add(getQuote);
        actions.add(applySkills);
        options.add(actions, BorderLayout.SOUTH);
        return options;
    }

    private static void addField(JPanel panel, int row, String name, JComponent input) {
        addField(panel, row, new JLabel(name), input);
    }

    private static void addField(JPanel panel, int row, JLabel label, JComponent input) {
        var position = new GridBagConstraints();
        position.gridy = row;
        position.anchor = GridBagConstraints.WEST;
        position.insets = new Insets(2, 6, 2, 6);
        label.setLabelFor(input);
        panel.add(label, position);
        position.gridx = 1;
        position.weightx = 1;
        panel.add(input, position);
    }

    private void selectStoredChoices() {
        String previousHub = preferences.get("hub", Hub.JITA.name());
        String previousMode = preferences.get("mode", Mode.SELL_ORDER.name());
        for (Hub option : Hub.values()) {
            if (option.name().equals(previousHub)) hub.setSelectedItem(option);
        }
        mode.setSelectedItem(Mode.SELL_ORDER);
        for (Mode option : Mode.values()) {
            if (option.name().equals(previousMode)) mode.setSelectedItem(option);
        }
        accounting.setSelectedIndex(Math.clamp(preferences.getInt("accounting", 0), 0, 5));
        broker.setSelectedIndex(Math.clamp(preferences.getInt("brokerRelations", 0), 0, 5));
    }

    private void showHub() {
        Hub selected = selectedHub();
        stationName.setText(selected.stationName);
        factionLabel.setText(selected.faction + " standing");
        corporationLabel.setText(selected.corporation + " standing");
        factionStanding.setText(preferences.get("faction-" + selected.name(), "0"));
        corporationStanding.setText(preferences.get("corporation-" + selected.name(), "0"));
    }

    private Skills readSkills() {
        BigDecimal faction = standing(factionStanding.getText());
        BigDecimal corporation = standing(corporationStanding.getText());
        var skills = new Skills(accounting.getSelectedIndex(), broker.getSelectedIndex(), faction, corporation);
        preferences.putInt("accounting", skills.accounting());
        preferences.putInt("brokerRelations", skills.brokerRelations());
        preferences.put("faction-" + selectedHub().name(), faction.toPlainString());
        preferences.put("corporation-" + selectedHub().name(), corporation.toPlainString());
        return skills;
    }

    private static BigDecimal standing(String input) {
        if (input.strip().matches("-?[0-9]{1,2}(\\.[0-9]{1,8})?")) {
            BigDecimal number = new BigDecimal(input.strip());
            if (number.abs().compareTo(BigDecimal.TEN) <= 0) return number;
        }
        throw new IllegalArgumentException("Enter raw standings between -10 and 10, using a decimal point.");
    }

    private void fetchQuote() {
        List<InventoryList.Item> inventory;
        Skills skills;
        try {
            inventory = importedItems == null ? InventoryList.parse(items.getText()) : importedItems;
            skills = readSkills();
        } catch (IllegalArgumentException failure) {
            status.setText(failure.getMessage());
            return;
        }
        Hub selected = selectedHub();
        invalidateQuote();
        setQuoting(true);
        status.setText("Resolving items at " + selected + "…");
        new SwingWorker<Snapshot, String>() {
            @Override protected Snapshot doInBackground() throws Exception {
                return MarketCalculator.load(esi, selected, inventory, this::publish);
            }

            @Override protected void process(List<String> progress) {
                if (!isDone()) status.setText("Reading station orders for " + progress.getLast() + "…");
            }

            @Override protected void done() {
                setQuoting(false);
                try {
                    snapshot = get();
                    appliedSkills = skills;
                    render(appliedSkills);
                } catch (InterruptedException failure) {
                    Thread.currentThread().interrupt();
                    status.setText("Market quote interrupted.");
                } catch (ExecutionException failure) {
                    status.setText(errorMessage(failure, "Market quote failed."));
                }
            }
        }.execute();
    }

    private void updateQuote() {
        try {
            appliedSkills = readSkills();
            if (snapshot == null) {
                status.setText("Character values saved. Get a hub quote to compare prices.");
            } else {
                render(appliedSkills);
            }
        } catch (IllegalArgumentException failure) {
            status.setText(failure.getMessage());
        }
    }

    private void render(Skills skills) {
        Mode trade = selectedMode();
        var baseRates = MarketCalculator.rates(skills.withoutSkillBonuses());
        var adjustedRates = MarketCalculator.rates(skills);
        BigDecimal hubGross = BigDecimal.ZERO;
        BigDecimal withoutSkills = BigDecimal.ZERO;
        BigDecimal output = BigDecimal.ZERO;
        int priced = 0;
        int complete = 0;
        rows.setRowCount(0);
        for (var book : snapshot.books()) {
            var quote = MarketCalculator.quote(book, trade);
            String requested = count(quote.item().quantity());
            String quantity = count(quote.priced());
            if (quote.gross() == null) {
                rows.addRow(new Object[]{quote.item().name(), requested, quantity, "—", "—", "—", "—", "—", "—", "—", quote.status()});
                continue;
            }
            var base = MarketCalculator.amounts(quote, trade, baseRates);
            var adjusted = MarketCalculator.amounts(quote, trade, adjustedRates);
            hubGross = hubGross.add(quote.gross());
            withoutSkills = withoutSkills.add(base.output());
            output = output.add(adjusted.output());
            priced++;
            if (quote.priced().equals(quote.item().quantity())) complete++;
            rows.addRow(new Object[]{quote.item().name(), requested, quantity,
                    Isk.format(quote.perUnit(quote.gross())), Isk.format(quote.gross()), Isk.format(base.output()),
                    Isk.format(adjusted.tax()), Isk.format(adjusted.broker()),
                    Isk.format(quote.perUnit(adjusted.output())), Isk.format(adjusted.output()), quote.status()});
        }
        String outputLabel = trade.selling ? "Net proceeds" : "Total cost";
        boolean partial = complete < snapshot.books().size();
        totals.setText(priced == 0 ? "No station quote available for this list."
                : "%sHub gross %s · No skill bonus %s · %s with skills %s ISK".formatted(
                        partial ? "Partial quote · " : "", Isk.format(hubGross), Isk.format(withoutSkills),
                        outputLabel.toLowerCase(Locale.ROOT), Isk.format(output)));
        rates.setText("Applied rates  ·  Sales tax %s  ·  Broker fee %s%s".formatted(
                percent(trade.selling ? adjustedRates.tax() : BigDecimal.ZERO),
                percent(trade.listed ? adjustedRates.broker() : BigDecimal.ZERO), trade.listed ? " (100 ISK minimum per item order)" : ""));
        status.setText("%s station orders · Read at %s · %s".formatted(snapshot.hub(), QUOTE_TIME.format(snapshot.readAt()),
                trade.listed ? "Uses the current best price as the listing estimate." : "Uses available quantity and order minimums."));
    }

    private void setQuoting(boolean quoting) {
        for (var component : List.of(hub, mode, accounting, broker, factionStanding, corporationStanding, getQuote, applySkills, pasteItems)) {
            component.setEnabled(!quoting);
        }
        items.setEditable(!quoting);
        findItems.setEnabled(!quoting && !loadingCatalog);
        firePropertyChange("quoting", !quoting, quoting);
    }

    private void invalidateQuote() {
        snapshot = null;
        rows.setRowCount(0);
        totals.setText(" ");
        rates.setText(" ");
        status.setText("Get a hub quote for the selected items.");
    }

    private void findItems() {
        if (catalog != null) {
            showPicker();
            return;
        }
        loadingCatalog = true;
        openCatalogOnLoad = true;
        findItems.setEnabled(false);
        status.setText("Loading item names from the EVE Static Data Export…");
        new SwingWorker<List<String>, Void>() {
            @Override protected List<String> doInBackground() throws Exception {
                return MarketItemCatalog.load(http);
            }

            @Override protected void done() {
                loadingCatalog = false;
                findItems.setEnabled(getQuote.isEnabled());
                try {
                    catalog = get();
                    if (openCatalogOnLoad && getQuote.isEnabled() && isShowing()) showPicker();
                } catch (InterruptedException failure) {
                    Thread.currentThread().interrupt();
                    if (openCatalogOnLoad) status.setText("Item catalog interrupted. You can enter an item name directly.");
                } catch (ExecutionException failure) {
                    if (openCatalogOnLoad) {
                        status.setText(errorMessage(failure, "The item catalog is unavailable.") + " You can enter an item name directly.");
                    }
                }
            }
        }.execute();
    }

    private void showPicker() {
        var filter = new JTextField(24);
        var list = new JList<String>();
        Runnable update = () -> {
            String search = filter.getText().strip().toLowerCase(Locale.ROOT);
            list.setListData(catalog.stream().filter(name -> name.toLowerCase(Locale.ROOT).contains(search)).toArray(String[]::new));
        };
        SwingSupport.onChange(filter.getDocument(), update);
        var panel = new JPanel(new BorderLayout(0, 8));
        panel.setPreferredSize(new Dimension(430, 340));
        var header = new JPanel(new BorderLayout(8, 0));
        var label = new JLabel("Search item names");
        label.setLabelFor(filter);
        header.add(label, BorderLayout.WEST);
        header.add(filter, BorderLayout.CENTER);
        panel.add(header, BorderLayout.NORTH);
        panel.add(new JScrollPane(list), BorderLayout.CENTER);
        panel.add(new JLabel("Use Ctrl or Shift to select multiple items."), BorderLayout.SOUTH);
        update.run();
        int chosen = JOptionPane.showOptionDialog(this, panel, "Select market items", JOptionPane.OK_CANCEL_OPTION,
                JOptionPane.PLAIN_MESSAGE, null, new String[]{"Add selected", "Cancel"}, "Add selected");
        if (chosen == 0 && !list.isSelectionEmpty()) {
            if (!items.getText().isBlank() && !items.getText().endsWith("\n")) items.append("\n");
            items.append(String.join("\n", list.getSelectedValuesList()));
        } else if (snapshot == null) {
            status.setText("Enter items and get a hub quote.");
        } else {
            render(appliedSkills);
        }
    }

    private Hub selectedHub() { return (Hub) hub.getSelectedItem(); }
    private Mode selectedMode() { return (Mode) mode.getSelectedItem(); }
    private static String count(java.math.BigInteger number) { return String.format(Locale.US, "%,d", number); }
    private static String percent(BigDecimal rate) { return rate.movePointRight(2).stripTrailingZeros().toPlainString() + "%"; }

    private static String errorMessage(ExecutionException failure, String fallback) {
        String message = failure.getCause().getMessage();
        return message == null ? fallback : message;
    }
}
