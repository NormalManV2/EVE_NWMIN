package NormalManV2;

import NormalManV2.WorkspaceClient.Board;
import NormalManV2.WorkspaceClient.NewOrder;
import NormalManV2.WorkspaceClient.Order;

import javax.swing.BorderFactory;
import javax.swing.JButton;
import javax.swing.JComboBox;
import javax.swing.JLabel;
import javax.swing.JOptionPane;
import javax.swing.JPanel;
import javax.swing.JPasswordField;
import javax.swing.JScrollPane;
import javax.swing.JSplitPane;
import javax.swing.JTable;
import javax.swing.JTextArea;
import javax.swing.JTextField;
import javax.swing.ListSelectionModel;
import javax.swing.SwingUtilities;
import javax.swing.Timer;
import javax.swing.table.DefaultTableCellRenderer;
import javax.swing.table.DefaultTableModel;
import java.awt.BorderLayout;
import java.awt.CardLayout;
import java.awt.Desktop;
import java.awt.FlowLayout;
import java.awt.GridLayout;
import java.awt.event.HierarchyEvent;
import java.io.IOException;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.List;
import java.util.function.Supplier;
import java.util.function.Consumer;
import java.util.prefs.Preferences;

final class CorporationPanel extends JPanel {
    private static final DateTimeFormatter DATE = DateTimeFormatter.ofPattern("uuuu-MM-dd HH:mm").withZone(ZoneOffset.UTC);
    private static final DateTimeFormatter CLOCK = DateTimeFormatter.ofPattern("HH:mm:ss").withZone(ZoneOffset.UTC);
    private final CardLayout layout = new CardLayout();
    private final JPanel pages = new JPanel(layout);
    private final JTextField address = new JTextField(34);
    private final JPasswordField code = new JPasswordField(28);
    private final JButton connect = new JButton("Connect");
    private final JButton disconnect = new JButton("Sign out");
    private final JButton refresh = new JButton("Refresh");
    private final JButton create = new JButton("New order");
    private final JButton fromEstimate = new JButton("Order from Production estimate");
    private final JLabel status = new JLabel("Sign in on the website and choose Pair desktop.");
    private final JLabel identity = new JLabel();
    private final JComboBox<String> filter = new JComboBox<>(new String[]{"Active orders", "My work", "Available", "Overdue", "History"});
    private final DefaultTableModel model = SwingSupport.readOnlyModel(
            new String[]{"Order", "Destination", "Status", "Assigned to", "Deadline (UTC)"});
    private final JTable table = new JTable(model);
    private final JTextArea details = new JTextArea(5, 45);
    private final JPanel actions = new JPanel(new FlowLayout(FlowLayout.LEFT));
    private final Preferences preferences;
    private final Timer timer = new Timer(30_000, event -> reload());
    private WorkspaceClient client;
    private Board board;
    private List<Order> visible = List.of();
    private boolean busy;
    private boolean editing;
    private Instant nextDeadline = Instant.MAX;

    private final Consumer<Order> openMaterials;
    private final Supplier<PlanningPanel.ProductionEstimate> productionEstimate;

    CorporationPanel(Preferences preferences, Supplier<PlanningPanel.ProductionEstimate> productionEstimate, Consumer<Order> openMaterials) {
        super(new BorderLayout(0, 10));
        this.preferences = preferences;
        this.openMaterials = openMaterials;
        this.productionEstimate = productionEstimate;
        setBorder(BorderFactory.createEmptyBorder(18, 20, 16, 20));
        pages.add(connectionForm(), "login");
        pages.add(orderBoard(), "board");
        add(browserWorkspace(), BorderLayout.NORTH);
        add(pages, BorderLayout.CENTER);
        add(status, BorderLayout.SOUTH);
        addHierarchyListener(event -> {
            if ((event.getChangeFlags() & HierarchyEvent.SHOWING_CHANGED) == 0) return;
            if (isShowing() && client != null) {
                timer.start();
                reload();
            } else {
                timer.stop();
            }
        });
    }

    private JPanel browserWorkspace() {
        var workspace = new JPanel(new BorderLayout(0, 6));
        workspace.setBorder(BorderFactory.createTitledBorder("Corporate workspace in your browser"));
        workspace.add(new JLabel("Sign in with your NWMIN character. The desktop order board uses pairing."),
                BorderLayout.NORTH);
        var links = new JPanel(new GridLayout(0, 2, 8, 4));
        links.add(workspaceShortcut("Industrial Command Center", "/"));
        links.add(workspaceShortcut("Corporate Projects", "/projects.html"));
        links.add(workspaceShortcut("Production Planner", "/production-planner.html"));
        links.add(workspaceShortcut("Blueprint Library", "/blueprints.html"));
        links.add(workspaceShortcut("Corporate Stock", "/?view=stock"));
        links.add(workspaceShortcut("Work Orders", "/?view=orders"));
        links.add(workspaceShortcut("Producers", "/producers.html"));
        links.add(workspaceShortcut("Departmental coordination", "/projects.html?view=departments"));
        workspace.add(links, BorderLayout.CENTER);
        return workspace;
    }

    private JButton workspaceShortcut(String label, String path) {
        var button = new JButton(label);
        button.addActionListener(event -> openWorkspace(path));
        return button;
    }

    private JPanel connectionForm() {
        var panel = new JPanel(new BorderLayout());
        var form = new JPanel(new GridLayout(0, 1, 0, 8));
        address.setText(WorkspaceClient.initialOrigin(preferences.get("origin", null), System.getenv("EVENWMIN_URL")));
        var open = new JButton("Open workspace in browser");
        open.addActionListener(event -> openWorkspace("/"));
        form.add(new JLabel("Corporation workspace URL"));
        form.add(address);
        form.add(open);
        form.add(new JLabel("Paste the code from Pair desktop within 90 seconds"));
        form.add(code);
        form.add(connect);
        NwminBrand.primaryButton(connect);
        connect.addActionListener(event -> pair());
        code.addActionListener(event -> pair());
        var container = new JPanel(new FlowLayout(FlowLayout.LEFT, 0, 0));
        container.add(form);
        panel.add(container, BorderLayout.NORTH);
        return panel;
    }

    private JPanel orderBoard() {
        var panel = new JPanel(new BorderLayout(0, 10));
        var toolbar = new JPanel(new FlowLayout(FlowLayout.LEFT));
        toolbar.add(filter);
        toolbar.add(create);
        toolbar.add(fromEstimate);
        var producers = new JButton("Producers program");
        producers.addActionListener(event -> openWorkspace("/producers.html"));
        toolbar.add(producers);
        toolbar.add(refresh);
        NwminBrand.primaryButton(create);
        var account = new JPanel(new BorderLayout(12, 0));
        account.add(identity, BorderLayout.WEST);
        account.add(disconnect, BorderLayout.EAST);
        var controls = new JPanel(new BorderLayout(0, 6));
        controls.add(account, BorderLayout.NORTH);
        controls.add(toolbar, BorderLayout.SOUTH);
        panel.add(controls, BorderLayout.NORTH);
        table.setSelectionMode(ListSelectionModel.SINGLE_SELECTION);
        table.setRowHeight(28);
        table.setFillsViewportHeight(true);
        var renderer = new DefaultTableCellRenderer();
        renderer.putClientProperty("html.disable", true);
        table.setDefaultRenderer(String.class, renderer);
        table.getTableHeader().setReorderingAllowed(false);
        table.getSelectionModel().addListSelectionListener(event -> {
            if (!event.getValueIsAdjusting()) showOrder();
        });
        details.setEditable(false);
        details.setLineWrap(true);
        details.setWrapStyleWord(true);
        var lower = new JPanel(new BorderLayout());
        lower.add(new JScrollPane(details), BorderLayout.CENTER);
        lower.add(actions, BorderLayout.SOUTH);
        var split = new JSplitPane(JSplitPane.VERTICAL_SPLIT, new JScrollPane(table), lower);
        split.setResizeWeight(0.65);
        split.setDividerLocation(220);
        panel.add(split, BorderLayout.CENTER);
        filter.addActionListener(event -> render());
        refresh.addActionListener(event -> reload());
        disconnect.addActionListener(event -> runTask(() -> {
            client.logout();
            return null;
        }));
        create.addActionListener(event -> newOrder(null));
        fromEstimate.addActionListener(event -> {
            try {
                newOrder(productionEstimate.get());
            } catch (IllegalArgumentException invalid) {
                message("Check the Production calculator. " + invalid.getMessage());
            }
        });
        return panel;
    }

    private void newOrder(PlanningPanel.ProductionEstimate estimate) {
        NewOrder request = prompt(() -> OrderForm.prompt(this, estimate));
        if (request == null) return;
        filter.setSelectedIndex(0);
        runTask(() -> {
            client.create(request);
            return client;
        });
    }

    private void openWorkspace(String path) {
        try {
            var workspace = client == null ? new WorkspaceClient(address.getText()) : client;
            Desktop.getDesktop().browse(workspace.origin().resolve(path));
        } catch (IOException | RuntimeException failure) {
            message("Check the workspace URL or open it in your browser.");
        }
    }

    // Modal dialogs run a nested Swing event loop. Don't start a poll mid-submission.
    private <T> T prompt(Supplier<T> dialog) {
        editing = true;
        try {
            return dialog.get();
        } finally {
            editing = false;
        }
    }

    private void pair() {
        if (busy) return;
        String origin = address.getText().strip();
        String pairingCode = new String(code.getPassword());
        code.setText("");
        runTask(() -> {
            var workspace = new WorkspaceClient(origin);
            workspace.pair(pairingCode);
            return workspace;
        });
    }

    private void reload() {
        if (client != null && !busy && !editing) {
            runTask(() -> client);
        }
    }

    @FunctionalInterface
    private interface Operation {
        WorkspaceClient execute() throws IOException, InterruptedException;
    }

    private record SyncResult(WorkspaceClient workspace, Board snapshot, String warning) {}

    private SyncResult synchronize(Operation operation) throws IOException, InterruptedException {
        WorkspaceClient workspace;
        String warning = null;
        try {
            workspace = operation.execute();
        } catch (WorkspaceClient.Conflict conflict) {
            if (client == null) throw conflict;
            workspace = client;
            warning = conflict.getMessage();
        }
        return new SyncResult(workspace, workspace == null ? null : workspace.board(), warning);
    }

    private void runTask(Operation operation) {
        if (busy) return;
        setBusy(true);
        message("Syncing workspace…");
        Thread.startVirtualThread(() -> {
            try {
                SyncResult result = synchronize(operation);
                SwingUtilities.invokeLater(() -> apply(result));
            } catch (Exception failure) {
                SwingUtilities.invokeLater(() -> {
                    if (failure instanceof WorkspaceClient.SessionExpired) signOut();
                    message(failure.getMessage() == null ? "Sync failed. Refresh to try again." : failure.getMessage());
                    setBusy(false);
                });
            }
        });
    }

    private void apply(SyncResult result) {
        if (result.workspace() == null) {
            signOut();
            message("Signed out.");
        } else {
            if (client == null) {
                client = result.workspace();
                preferences.put("origin", client.origin().toString());
                layout.show(pages, "board");
                if (isShowing()) timer.start();
            }
            Instant now = Instant.now();
            if (board != result.snapshot() || !now.isBefore(nextDeadline)) {
                board = result.snapshot();
                render();
            }
            String warning = result.warning() == null ? "" : result.warning() + "   ";
            message(warning + "Synced " + CLOCK.format(now) + " UTC · " + client.origin().getHost());
        }
        setBusy(false);
    }

    private void setBusy(boolean value) {
        busy = value;
        for (var button : List.of(connect, create, fromEstimate, refresh, disconnect)) button.setEnabled(!busy);
        address.setEnabled(!busy);
        code.setEnabled(!busy);
        for (var component : actions.getComponents()) component.setEnabled(!busy);
    }

    private void signOut() {
        timer.stop();
        client = null;
        board = null;
        filter.setSelectedIndex(0);
        render();
        layout.show(pages, "login");
    }

    private void render() {
        var selected = selectedOrder();
        table.clearSelection();
        model.setRowCount(0);
        if (board == null) {
            visible = List.of();
            identity.setText("");
            showOrder();
            return;
        }
        var member = board.member();
        Instant now = Instant.now();
        nextDeadline = board.orders().stream().filter(order -> !order.closed())
                .map(order -> Instant.parse(order.due())).filter(now::isBefore)
                .min(Instant::compareTo).orElse(Instant.MAX);
        identity.setText(member.ticker() + " · " + member.name() + (member.manager() ? " · Manager" : ""));
        visible = board.orders().stream().filter(order -> switch (filter.getSelectedIndex()) {
            case 1 -> !order.closed() && (order.requester() == member.pilot() || Long.valueOf(member.pilot()).equals(order.assignee()) || order.hasBatch(member.pilot()));
            case 2 -> order.status().equals("APPROVED") || order.status().equals("READY");
            case 3 -> !order.closed() && !now.isBefore(Instant.parse(order.due()));
            case 4 -> order.closed();
            default -> !order.closed();
        }).toList();
        int selection = 0;
        for (Order order : visible) {
            if (selected != null && selected.id().equals(order.id())) selection = model.getRowCount();
            var due = Instant.parse(order.due());
            String deadline = DATE.format(due);
            if (!order.closed() && !now.isBefore(due)) deadline = "Overdue · " + deadline;
            model.addRow(new Object[]{order.quantity() + " × " + order.item(), order.destination(),
                    order.statusLabel(), order.assignedTo() == null ? "—" : order.assignedTo(), deadline});
        }
        if (!visible.isEmpty()) table.setRowSelectionInterval(selection, selection);
        else showOrder();
    }

    private Order selectedOrder() {
        int index = table.getSelectedRow();
        return index < 0 ? null : visible.get(index);
    }

    private void showOrder() {
        actions.removeAll();
        Order order = selectedOrder();
        if (order == null) {
            details.setText("No order selected.");
        } else {
            var text = new StringBuilder(order.pickup()).append(" → ").append(order.destination())
                    .append("\nRequested by ").append(order.requestedBy()).append("\n").append(order.notes());
            if (order.plan() != null && order.plan().kind() != null) {
                text.append("\n").append(order.plan().kind());
                order.plan().fields().forEach((key,value) -> text.append("\n").append(key).append(": ").append(value));
            }
            if (order.batches() != null) for (var batch : order.batches()) {
                text.append("\n").append(batch.name()).append(" · ").append(batch.quantity()).append(batch.done() ? " finished" : " assigned");
            }
            if (order.outcome() != null && !order.outcome().isBlank()) text.append("\nReceived: ").append(order.outcome());
            for (var event : order.history()) {
                text.append("\n").append(DATE.format(Instant.parse(event.at())))
                        .append(" UTC   ").append(event.name()).append(" · ").append(event.label());
            }
            details.setText(text.toString());
            details.setCaretPosition(0);
            if (order.plan() != null && order.plan().materials() != null && !order.plan().materials().isEmpty()) {
                if ((board.member().manager() || order.requester() == board.member().pilot()) &&
                        List.of("REQUESTED", "APPROVED", "PRODUCTION", "BATCHES").contains(order.status())) {
                    var reserve = new JButton("Reserve available stock");
                    reserve.addActionListener(event -> runTask(() -> {
                        client.reserve(order);
                        return client;
                    }));
                    actions.add(reserve);
                }
                var shortfall = new JButton("Materials shortfall");
                shortfall.addActionListener(event -> openMaterials.accept(order));
                actions.add(shortfall);
            }
            for (var action : order.actions()) {
                var button = new JButton(action.label());
                button.setEnabled(!busy);
                button.addActionListener(event -> {
                    if (action.next().equals("CANCELLED") && prompt(() -> JOptionPane.showConfirmDialog(this,
                            "Cancel this order for everyone?", "Cancel order", JOptionPane.YES_NO_OPTION)) != JOptionPane.YES_OPTION) return;
                    String outcome = order.needsOutcome(action) ? prompt(() -> JOptionPane.showInputDialog(this,
                            "Enter the materials and quantities received.")) : "";
                    if (outcome == null || (order.needsOutcome(action) && outcome.isBlank())) return;
                    runTask(() -> {
                        client.change(order, action, outcome);
                        return client;
                    });
                });
                actions.add(button);
            }
        }
        actions.revalidate();
        actions.repaint();
    }

    private void message(String text) {
        SwingSupport.showStatus(status, text);
    }
}
