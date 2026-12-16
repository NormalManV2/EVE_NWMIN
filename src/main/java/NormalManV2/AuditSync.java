package NormalManV2;

import java.io.IOException;
import java.math.BigDecimal;
import java.net.URI;
import java.net.http.HttpClient;
import java.nio.channels.FileChannel;
import java.nio.channels.FileLock;
import java.nio.channels.OverlappingFileLockException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.security.NoSuchAlgorithmException;
import java.sql.SQLException;
import java.time.Duration;
import java.util.function.Consumer;

final class AuditSync {
    private AuditSync() {}

    static MiningAudit.ImportResult run(Path path, long corporation, BigDecimal tax, Credentials credentials,
                                        Consumer<URI> signInUrl)
            throws IOException, InterruptedException, SQLException, NoSuchAlgorithmException {
        String token = credentials.accessToken().strip();
        String clientId = credentials.clientId().strip();
        if (token.isEmpty() && clientId.isEmpty()) {
            throw new IllegalArgumentException("Enter an EVE developer application client ID to sign in.");
        }
        path = path.toAbsolutePath().normalize();
        Files.createDirectories(path.getParent());
        Path lockPath = path.resolveSibling(path.getFileName() + ".sync.lock");
        // Serialize imports so an older snapshot cannot overwrite a newer one.
        try (var file = FileChannel.open(lockPath, StandardOpenOption.CREATE, StandardOpenOption.WRITE);
             var lock = acquireLock(file);
             HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build()) {
            if (token.isEmpty()) {
                token = EveLogin.accessToken(http, clientId, signInUrl);
            }
            String contact = credentials.contact().strip();
            String userAgent = contact.isEmpty() ? "EVENWMIN/1.0" : "EVENWMIN/1.0 (" + contact + ")";
            try (var database = new AuditDatabase(path)) {
                return new MiningAudit(new EsiClient(http, EsiClient.TRANQUILITY, token, userAgent), database).sync(corporation, tax);
            }
        }
    }

    private static FileLock acquireLock(FileChannel file) throws IOException {
        try {
            FileLock lock = file.tryLock();
            if (lock != null) {
                return lock;
            }
        } catch (OverlappingFileLockException failure) {
            throw new IOException("An import is already running for this database.", failure);
        }
        throw new IOException("An import is already running for this database.");
    }

    static long parseId(String input, String field) {
        try {
            long value = Long.parseLong(input.strip());
            if (value > 0) {
                return value;
            }
        } catch (NumberFormatException ignored) {
            // Use the same error for malformed and out-of-range IDs.
        }
        throw new IllegalArgumentException(field + " must be a positive integer.");
    }

    static BigDecimal parseTax(String input) {
        String trimmed = input.strip();
        if (trimmed.matches("[0-9]{1,3}(\\.[0-9]{1,6})?")) {
            BigDecimal percent = new BigDecimal(trimmed);
            if (percent.compareTo(BigDecimal.valueOf(100)) <= 0) {
                return percent.stripTrailingZeros();
            }
        }
        throw new IllegalArgumentException("Tax percent must be between 0 and 100, with up to six decimal places.");
    }

    record Credentials(String accessToken, String clientId, String contact) {}
}
