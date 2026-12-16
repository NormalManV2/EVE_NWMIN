package NormalManV2;

import javax.swing.JLabel;
import javax.swing.event.DocumentEvent;
import javax.swing.event.DocumentListener;
import javax.swing.table.DefaultTableModel;
import javax.swing.text.Document;
import java.awt.Toolkit;
import java.awt.datatransfer.StringSelection;

final class SwingSupport {
    private SwingSupport() {}

    static void onChange(Document document, Runnable change) {
        document.addDocumentListener(new DocumentListener() {
            @Override public void insertUpdate(DocumentEvent event) { change.run(); }
            @Override public void removeUpdate(DocumentEvent event) { change.run(); }
            @Override public void changedUpdate(DocumentEvent event) { change.run(); }
        });
    }

    static DefaultTableModel readOnlyModel(String[] headings, Class<?>... types) {
        return new DefaultTableModel(headings, 0) {
            @Override public boolean isCellEditable(int row, int column) { return false; }
            @Override public Class<?> getColumnClass(int column) {
                return types.length == 0 ? String.class : types[column];
            }
        };
    }

    static void copyToClipboard(String text) {
        Toolkit.getDefaultToolkit().getSystemClipboard().setContents(new StringSelection(text), null);
    }

    static void showStatus(JLabel label, String message) {
        label.setText(message);
        label.setToolTipText(message);
    }
}
