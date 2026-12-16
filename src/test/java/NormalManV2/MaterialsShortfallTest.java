package NormalManV2;

import org.junit.jupiter.api.Test;
import java.math.BigInteger;
import static org.junit.jupiter.api.Assertions.*;

class MaterialsShortfallTest {
    @Test
    void scalesRequirementsBeforeSubtractingSharedInventory() {
        var missing = MaterialsShortfall.calculate("Ore x4\nore x2\nIce x1", "Ore x10\nIce x3", BigInteger.valueOf(3));
        assertEquals("Ore\t8", InventoryList.multibuy(missing));
        assertThrows(IllegalArgumentException.class,
                () -> MaterialsShortfall.calculate("Ore", "", BigInteger.ZERO));
    }

    @Test
    void exportsOnlyDeficitsInRequirementOrderWithOriginalNames() {
        var missing = MaterialsShortfall.calculate(
                "Tritanium x10\nPyerite x4\ntritanium x2\nIsogen x7\nMexallon x3",
                "Name\tQty\nTRITANIUM\t3\nTritanium x2\nPyerite x5\nMexallon x3\nOther x8");
        assertEquals("Tritanium\t7" + System.lineSeparator() + "Isogen\t7", InventoryList.multibuy(missing));
    }

    @Test
    void acceptsEmptyStockAndLargeQuantities() {
        String list = "Tritanium\t100000000000000000001";
        assertEquals(list, InventoryList.multibuy(MaterialsShortfall.calculate(list, " ")));
        assertTrue(MaterialsShortfall.calculate(list, list).isEmpty());
    }

    @Test
    void identifiesInvalidInput() {
        var required = assertThrows(IllegalArgumentException.class, () -> MaterialsShortfall.calculate("", ""));
        assertTrue(required.getMessage().contains("Required materials"));
        var stock = assertThrows(IllegalArgumentException.class, () -> MaterialsShortfall.calculate("Tritanium", "Ore\t0"));
        assertTrue(stock.getMessage().contains("On-hand inventory"));
    }
}
