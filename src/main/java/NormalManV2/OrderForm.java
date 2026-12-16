package NormalManV2;

import NormalManV2.WorkspaceClient.NewOrder;

import javax.swing.JOptionPane;
import javax.swing.JScrollPane;
import javax.swing.JTextArea;
import javax.swing.JTextField;
import java.awt.Component;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeFormatterBuilder;
import java.time.format.DateTimeParseException;
import java.time.format.ResolverStyle;
import java.util.List;
import java.util.Map;
import java.util.UUID;

final class OrderForm {
    private static final DateTimeFormatter DATE = DateTimeFormatter.ofPattern("uuuu-MM-dd HH:mm")
            .withResolverStyle(ResolverStyle.STRICT);
    private static final DateTimeFormatter UTC_MILLIS = new DateTimeFormatterBuilder().appendInstant(3).toFormatter();

    private OrderForm() {}

    static NewOrder prompt(Component parent, PlanningPanel.ProductionEstimate estimate) {
        var item = new JTextField(25);
        var quantity = new JTextField(estimate == null ? "1" : String.valueOf(estimate.units()));
        quantity.setEditable(estimate == null);
        var pickup = new JTextField();
        var destination = new JTextField();
        var deadline = new JTextField(DATE.format(LocalDateTime.now(ZoneOffset.UTC).plusDays(1)));
        var notes = new JTextArea(3, 25);
        notes.setLineWrap(true);
        Object[] fields = {"Item or build", item, "Quantity", quantity, "Pickup", pickup, "Destination", destination,
                "Deadline in UTC (yyyy-MM-dd HH:mm)", deadline, "Notes", new JScrollPane(notes)};
        String title = estimate == null ? "New order" : "New order from Production estimate";
        while (JOptionPane.showConfirmDialog(parent, fields, title, JOptionPane.OK_CANCEL_OPTION,
                JOptionPane.PLAIN_MESSAGE) == JOptionPane.OK_OPTION) {
            try {
                int units = Integer.parseInt(quantity.getText().strip());
                var due = LocalDateTime.parse(deadline.getText().strip(), DATE).toInstant(ZoneOffset.UTC);
                var locations = List.of(item.getText(), pickup.getText(), destination.getText());
                if (units < 1 || units > 999999999 || notes.getText().length() > 500 ||
                        locations.stream().anyMatch(value -> value.isBlank() || value.length() > 100)) {
                    throw new IllegalArgumentException();
                }
                return new NewOrder(UUID.randomUUID().toString(), item.getText(), units, pickup.getText(),
                        destination.getText(), UTC_MILLIS.format(due), notes.getText(), estimate == null ? null :
                        new WorkspaceClient.Plan("Manufacturing", Map.of(), Map.of(), "", estimate.amounts()));
            } catch (IllegalArgumentException | DateTimeParseException failure) {
                JOptionPane.showMessageDialog(parent, "Check quantity, UTC deadline, and required fields. "
                        + "Use up to 100 characters per field and 500 for notes.");
            }
        }
        return null;
    }
}
