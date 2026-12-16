package NormalManV2;

import com.google.gson.JsonParser;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.zip.GZIPInputStream;

final class MarketItemCatalog {
    private static final URI TYPES = URI.create("https://sde.evetech.net/tranquility/latest/types.jsonl");

    private MarketItemCatalog() {}

    static List<String> load(HttpClient http) throws IOException, InterruptedException {
        var request = HttpRequest.newBuilder(TYPES).timeout(Duration.ofSeconds(60))
                .header("Accept-Encoding", "gzip").header("User-Agent", "EVENWMIN/1.3").GET().build();
        var response = http.send(request, HttpResponse.BodyHandlers.ofInputStream());
        try (InputStream body = response.body()) {
            if (response.statusCode() != 200) {
                throw new IOException("The EVE item catalog returned HTTP " + response.statusCode() + ".");
            }
            boolean compressed = "gzip".equalsIgnoreCase(response.headers().firstValue("Content-Encoding").orElse(""));
            try (var reader = new BufferedReader(new InputStreamReader(
                    compressed ? new GZIPInputStream(body) : body, StandardCharsets.UTF_8))) {
                List<String> names = new ArrayList<>();
                for (String line; (line = reader.readLine()) != null;) {
                    if (Thread.currentThread().isInterrupted()) {
                        throw new InterruptedException();
                    }
                    if (!line.isBlank()) {
                        var item = JsonParser.parseString(line).getAsJsonObject();
                        if (item.has("marketGroupID") && item.has("published") && item.get("published").getAsBoolean()) {
                            names.add(item.getAsJsonObject("name").get("en").getAsString());
                        }
                    }
                }
                if (names.isEmpty()) {
                    throw new IOException("No published market items were found in the EVE catalog.");
                }
                return names.stream().distinct().sorted(String.CASE_INSENSITIVE_ORDER).toList();
            }
        }
    }
}
