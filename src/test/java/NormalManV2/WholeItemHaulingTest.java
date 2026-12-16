package NormalManV2;

import org.junit.jupiter.api.Test;
import java.math.BigDecimal;
import static org.junit.jupiter.api.Assertions.*;

class WholeItemHaulingTest {
    private IndustryPlanning.Haul estimate(String count, String volume, String capacity) {
        return IndustryPlanning.haulWholeItems(new BigDecimal(count), new BigDecimal(volume),
                new BigDecimal(capacity), BigDecimal.valueOf(3), BigDecimal.TEN);
    }

    @Test
    void countsOnlyCompleteItemsPerTrip() {
        var result = estimate("10", "6", "10");
        assertEquals(BigDecimal.TEN, result.trips());
        assertEquals(BigDecimal.valueOf(6), result.finalLoad());
        assertEquals(BigDecimal.valueOf(30), result.loadedJumps());
        assertEquals(BigDecimal.valueOf(100), result.cost());
    }

    @Test
    void calculatesPartialAndFullFinalLoadsWithDecimalVolumes() {
        var partial = estimate("5", "0.3", "0.7");
        assertEquals(BigDecimal.valueOf(3), partial.trips());
        assertEquals(new BigDecimal("0.3"), partial.finalLoad());
        assertEquals(BigDecimal.valueOf(2), partial.amountPerFullLoad());
        assertEquals(BigDecimal.ONE, partial.amountOnLastLoad());
        var exact = estimate("4", "0.3", "0.6");
        assertEquals(BigDecimal.valueOf(2), exact.trips());
        assertEquals(new BigDecimal("0.6"), exact.finalLoad());
        assertEquals(BigDecimal.valueOf(2), exact.amountOnLastLoad());
    }

    @Test
    void rejectsOversizedCargoAndInvalidQuantitiesOrVolumes() {
        assertThrows(IllegalArgumentException.class, () -> estimate("1", "11", "10"));
        assertThrows(IllegalArgumentException.class, () -> estimate("0.5", "1", "10"));
        assertThrows(IllegalArgumentException.class, () -> estimate("0", "1", "10"));
        assertThrows(IllegalArgumentException.class, () -> estimate("1", "0", "10"));
        assertThrows(IllegalArgumentException.class, () -> estimate("1", "1", "0"));
    }
}
