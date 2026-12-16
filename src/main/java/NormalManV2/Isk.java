package NormalManV2;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.Locale;

final class Isk {
    private Isk() {}

    static BigDecimal round(BigDecimal amount) {
        return amount.setScale(2, RoundingMode.HALF_UP);
    }

    static String format(BigDecimal amount) {
        return String.format(Locale.US, "%,.2f", amount);
    }
}
