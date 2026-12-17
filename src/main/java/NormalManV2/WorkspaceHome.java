package NormalManV2;

import javax.swing.*;
import java.awt.*;
import java.util.Objects;
import java.util.function.Consumer;

final class WorkspaceHome extends JPanel {
    WorkspaceHome(JLabel auditSummary, Consumer<WorkspaceTool> navigate) {
        super(new BorderLayout(0, 18));
        setBorder(BorderFactory.createEmptyBorder(18, 22, 18, 22));
        add(feature(navigate), BorderLayout.NORTH);
        var columns = new JPanel(new GridLayout(1, 2, 16, 0));
        columns.add(group("Desktop market & materials",
                shortcut(WorkspaceTool.APPRAISAL, new JLabel("Value an inventory list"), navigate),
                shortcut(WorkspaceTool.MARKET, new JLabel("Compare trade hub prices and fees"), navigate),
                shortcut(WorkspaceTool.MATERIALS, new JLabel("Find missing build materials"), navigate)));
        columns.add(group("Desktop industry tools",
                shortcut(WorkspaceTool.PRODUCTION, new JLabel("Calculate batch costs and profit"), navigate),
                shortcut(WorkspaceTool.HAULING, new JLabel("Plan loads, jumps and trip costs"), navigate),
                shortcut(WorkspaceTool.AUDIT, auditSummary, navigate)));
        var tools = new JPanel(new BorderLayout());
        tools.add(columns, BorderLayout.NORTH);
        add(tools, BorderLayout.CENTER);
    }

    private static JPanel feature(Consumer<WorkspaceTool> navigate) {
        var art = new ImageIcon(Objects.requireNonNull(WorkspaceHome.class.getResource("mining-barge.jpg")));
        var panel = new JPanel(new GridBagLayout()) {
            @Override protected void paintComponent(Graphics graphics) {
                super.paintComponent(graphics);
                Graphics2D g = (Graphics2D) graphics.create();
                try {
                    g.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BILINEAR);
                    double scale = Math.max(getWidth() / (double) art.getIconWidth(), getHeight() / (double) art.getIconHeight());
                    int width = (int) Math.ceil(art.getIconWidth() * scale);
                    int height = (int) Math.ceil(art.getIconHeight() * scale);
                    g.drawImage(art.getImage(), getWidth() - width, (getHeight() - height) / 2, width, height, null);
                    g.setPaint(new GradientPaint(0, 0, new Color(5, 15, 24, 235), getWidth() * .82f, 0, new Color(5, 15, 24, 0)));
                    g.fillRect(0, 0, getWidth(), getHeight());
                } finally { g.dispose(); }
            }
        };
        panel.setBorder(BorderFactory.createEmptyBorder(32, 26, 32, 20));
        var c = new GridBagConstraints();
        c.gridx = 0;
        c.weightx = 1;
        c.anchor = GridBagConstraints.WEST;
        var heading = new JLabel("Corporation operations");
        heading.setForeground(Color.WHITE);
        heading.setFont(heading.getFont().deriveFont(Font.BOLD, 30f));
        panel.add(heading, c);
        var description = new JLabel("Open the paired order board and shortcuts to the browser workspace.");
        description.setBorder(BorderFactory.createEmptyBorder(0, 0, 0, 10));
        description.setForeground(new Color(220, 229, 236));
        c.insets = new Insets(4, 0, 16, 0);
        panel.add(description, c);
        var open = new JButton("Open Corporation");
        open.addActionListener(event -> navigate.accept(WorkspaceTool.CORPORATION));
        NwminBrand.primaryButton(open);
        c.insets = new Insets(0, 0, 0, 0);
        panel.add(open, c);
        return panel;
    }

    private static JPanel group(String name, JButton... shortcuts) {
        var group = new JPanel(new BorderLayout(0, 10));
        var heading = new JLabel(name);
        heading.setFont(heading.getFont().deriveFont(Font.BOLD, 17f));
        group.add(heading, BorderLayout.NORTH);
        var list = new JPanel(new GridLayout(0, 1, 0, 8));
        for (var button : shortcuts) list.add(button);
        group.add(list, BorderLayout.CENTER);
        return group;
    }

    private static JButton shortcut(WorkspaceTool tool, JLabel detail, Consumer<WorkspaceTool> navigate) {
        var button = new JButton();
        button.setLayout(new BorderLayout(12, 0));
        button.setMargin(new Insets(10, 14, 10, 14));
        button.getAccessibleContext().setAccessibleName(tool.title);
        button.addActionListener(event -> navigate.accept(tool));
        button.add(new JLabel(tool), BorderLayout.WEST);
        var copy = new JPanel(new GridLayout(2, 1));
        copy.setOpaque(false);
        var title = new JLabel(tool.title);
        title.setFont(title.getFont().deriveFont(Font.BOLD, 15f));
        copy.add(title);
        detail.putClientProperty("FlatLaf.style", "foreground: $Workspace.secondaryText");
        copy.add(detail);
        button.add(copy, BorderLayout.CENTER);
        button.add(new JLabel("›"), BorderLayout.EAST);
        return button;
    }
}
