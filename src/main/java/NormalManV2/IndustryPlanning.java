package NormalManV2;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.regex.Pattern;

final class IndustryPlanning {
    private static final BigDecimal ONE_HUNDRED = BigDecimal.valueOf(100);
    private static final BigDecimal HALF_CENT = new BigDecimal("0.005");
    private static final int MAX_WHOLE_DIGITS = 40;
    private static final Pattern NON_NEGATIVE_DECIMAL =
            Pattern.compile("([0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)(?:\\.[0-9]{1,6})?");

    private IndustryPlanning() {}

    static Production production(BigDecimal units, BigDecimal unitPrice, BigDecimal materials, BigDecimal job,
                                 BigDecimal other, BigDecimal feePercent) {
        requirePositive(units, "Units produced");
        requireWhole(units, "Units produced");
        requireSalesFee(feePercent, "Sales fees");
        BigDecimal feeRate = feePercent.movePointLeft(2);
        BigDecimal cost = materials.add(job).add(other);
        BigDecimal gross = units.multiply(unitPrice);
        BigDecimal fee = Isk.round(gross.multiply(feeRate));
        BigDecimal net = gross.subtract(fee);
        BigDecimal profit = net.subtract(cost);
        BigDecimal breakEven = breakEvenPrice(cost, units, feeRate);
        return new Production(cost, gross, fee, profit, profit.divide(units, 2, RoundingMode.HALF_UP), breakEven);
    }

    private static BigDecimal breakEvenPrice(BigDecimal cost, BigDecimal units, BigDecimal feeRate) {
        if (cost.signum() == 0) {
            return Isk.round(BigDecimal.ZERO);
        }
        // At a whole-cent sale price, net proceeds must reach the next whole cent of cost.
        // A fee exactly half a cent above the amount we can pay rounds up, so the threshold is strict.
        BigDecimal target = cost.setScale(2, RoundingMode.CEILING).subtract(HALF_CENT);
        BigDecimal netPerCent = units.multiply(BigDecimal.ONE.subtract(feeRate)).movePointLeft(2);
        return target.divide(netPerCent, 0, RoundingMode.FLOOR).add(BigDecimal.ONE).movePointLeft(2);
    }

    static Haul haul(BigDecimal volume, BigDecimal capacity, BigDecimal jumps, BigDecimal costPerTrip) {
        requirePositive(volume, "Shipment volume");
        requirePositive(capacity, "Hold capacity");
        return loads(volume, capacity, BigDecimal.ONE, jumps, costPerTrip);
    }

    static Haul haulWholeItems(BigDecimal quantity, BigDecimal unitVolume, BigDecimal capacity,
                               BigDecimal jumps, BigDecimal costPerTrip) {
        requirePositive(quantity, "Item quantity");
        requireWhole(quantity, "Item quantity");
        requirePositive(unitVolume, "Volume per item");
        requirePositive(capacity, "Hold capacity");
        BigDecimal itemsPerLoad = capacity.divide(unitVolume, 0, RoundingMode.DOWN);
        if (itemsPerLoad.signum() == 0) {
            throw new IllegalArgumentException("One item exceeds the usable hold capacity.");
        }
        return loads(quantity, itemsPerLoad, unitVolume, jumps, costPerTrip);
    }

    private static Haul loads(BigDecimal amount, BigDecimal amountPerLoad, BigDecimal unitVolume,
                              BigDecimal jumps, BigDecimal costPerTrip) {
        requireWhole(jumps, "Jumps per load");
        BigDecimal trips = amount.divide(amountPerLoad, 0, RoundingMode.CEILING);
        BigDecimal remaining = amount.subtract(trips.subtract(BigDecimal.ONE).multiply(amountPerLoad));
        return new Haul(trips, remaining.multiply(unitVolume), trips.multiply(jumps), trips.multiply(costPerTrip),
                amountPerLoad, remaining);
    }

    static BigDecimal number(String input, String label) {
        String text = input.strip();
        var match = NON_NEGATIVE_DECIMAL.matcher(text);
        if (!match.matches() || match.group(1).replace(",", "").length() > MAX_WHOLE_DIGITS) {
            throw new IllegalArgumentException("Enter a non-negative number for " + label + ".");
        }
        return new BigDecimal(text.replace(",", ""));
    }

    static void requirePositive(BigDecimal number, String label) {
        if (number.signum() <= 0) {
            throw new IllegalArgumentException(label + " must be greater than zero.");
        }
    }

    static void requireWhole(BigDecimal number, String label) {
        if (number.stripTrailingZeros().scale() > 0) {
            throw new IllegalArgumentException(label + " must be a whole number.");
        }
    }

    static void requireSalesFee(BigDecimal percent, String label) {
        if (percent.signum() < 0) {
            throw new IllegalArgumentException(label + " must be at least 0%.");
        }
        if (percent.compareTo(ONE_HUNDRED) >= 0) {
            throw new IllegalArgumentException(label + " must be below 100%.");
        }
    }

    record Production(BigDecimal cost, BigDecimal gross, BigDecimal fee, BigDecimal profit,
                      BigDecimal profitPerUnit, BigDecimal breakEvenPrice) {}
    // Amounts are measured in m³ for bulk cargo and in units for whole items. finalLoad is always in m³.
    record Haul(BigDecimal trips, BigDecimal finalLoad, BigDecimal loadedJumps, BigDecimal cost,
                BigDecimal amountPerFullLoad, BigDecimal amountOnLastLoad) {}
}
