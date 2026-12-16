package NormalManV2;

import javax.swing.Icon;
import javax.swing.UIManager;
import java.awt.BasicStroke;
import java.awt.Component;
import java.awt.Graphics;
import java.awt.Graphics2D;
import java.awt.RenderingHints;
import java.awt.geom.Path2D;

enum WorkspaceTool implements Icon {
    HOME("Home"), CORPORATION("Corporation"), AUDIT("Mining Audit"),
    APPRAISAL("Market Appraisal"), MARKET("Market Calculator"), MATERIALS("Materials Shortfall"),
    PRODUCTION("Production"), HAULING("Hauling"), SETTINGS("Settings");

    final String title;

    WorkspaceTool(String title) { this.title = title; }

    @Override public int getIconWidth() { return 20; }
    @Override public int getIconHeight() { return 20; }

    @Override public void paintIcon(Component component, Graphics graphics, int x, int y) {
        Graphics2D g = (Graphics2D) graphics.create();
        try {
            g.translate(x, y);
            g.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON);
            g.setColor(UIManager.getColor("Label.foreground"));
            g.setStroke(new BasicStroke(1.5f, BasicStroke.CAP_ROUND, BasicStroke.JOIN_ROUND));
            switch (this) {
                case HOME -> {
                    for (int dx : new int[]{3, 11}) for (int dy : new int[]{3, 11}) g.drawRoundRect(dx, dy, 5, 5, 1, 1);
                }
                case CORPORATION -> {
                    g.drawRoundRect(2, 6, 16, 11, 2, 2);
                    line(g, 7, 6, 7, 3, 13, 3, 13, 6);
                    line(g, 3, 10, 17, 10);
                }
                case AUDIT -> {
                    line(g, 2, 8, 7, 3, 14, 4, 18, 10, 11, 17, 5, 15, 2, 8);
                    line(g, 7, 3, 8, 10, 18, 10);
                    line(g, 8, 10, 5, 15);
                }
                case APPRAISAL -> {
                    line(g, 3, 3, 11, 3, 18, 10, 10, 18, 3, 11, 3, 3);
                    g.drawOval(6, 6, 2, 2);
                }
                case MARKET -> {
                    line(g, 2, 3, 2, 17, 18, 17);
                    line(g, 5, 12, 9, 8, 12, 10, 17, 4);
                }
                case MATERIALS -> {
                    line(g, 2, 7, 10, 3, 18, 7, 10, 11, 2, 7);
                    line(g, 2, 11, 10, 15, 18, 11);
                    line(g, 3, 15, 10, 18, 17, 15);
                }
                case PRODUCTION -> line(g, 2, 17, 2, 4, 5, 4, 6, 10, 11, 7, 11, 10, 17, 7, 17, 17, 2, 17);
                case HAULING -> {
                    g.drawOval(2, 12, 5, 5);
                    g.drawOval(13, 3, 5, 5);
                    line(g, 5, 12, 5, 6, 12, 6);
                    line(g, 15, 8, 15, 15, 9, 15);
                }
                case SETTINGS -> {
                    for (int i = 0; i < 3; i++) {
                        int left = i == 1 ? 11 : 6;
                        int row = 4 + i * 6;
                        line(g, 2, row, left - 2, row);
                        g.drawOval(left - 2, row - 2, 4, 4);
                        line(g, left + 2, row, 18, row);
                    }
                }
            }
        } finally { g.dispose(); }
    }

    private static void line(Graphics2D g, int... points) {
        var path = new Path2D.Float();
        path.moveTo(points[0], points[1]);
        for (int i = 2; i < points.length; i += 2) path.lineTo(points[i], points[i + 1]);
        g.draw(path);
    }
}
