package NormalManV2;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonObject;
import com.google.gson.Strictness;

import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.zip.GZIPInputStream;

final class MarketItemCatalog {
    private static final URI TYPES = URI.create("https://sde.evetech.net/tranquility/latest/types.jsonl");
    private static final int MIB = 1024 * 1024;
    private static final Gson JSON = new GsonBuilder().setStrictness(Strictness.STRICT).create();

    private MarketItemCatalog() {}

    static List<String> load(HttpClient http) throws IOException, InterruptedException {
        var request = HttpRequest.newBuilder(TYPES).timeout(Duration.ofSeconds(60))
                .header("Accept-Encoding", "gzip").header("User-Agent", "EVENWMIN/1.3").GET().build();
        var response = http.send(request, BoundedHttpBody.handler(32 * MIB,60));
        try (InputStream body = new ByteArrayInputStream(response.body())) {
            if (response.statusCode() != 200) {
                throw new IOException("The EVE item catalog returned HTTP " + response.statusCode() + ".");
            }
            String encoding = response.headers().firstValue("Content-Encoding").orElse("identity");
            if (!(encoding.equalsIgnoreCase("identity") || encoding.equalsIgnoreCase("gzip"))) {
                throw new IOException("The EVE item catalog returned an unsupported encoding.");
            }
            boolean compressed = "gzip".equalsIgnoreCase(encoding);
            try (var reader = new BufferedReader(new InputStreamReader(
                    new ExpandedCatalog(compressed ? new GZIPInputStream(body) : body), StandardCharsets.UTF_8))) {
                List<String> names = new ArrayList<>();
                for (String line; (line = reader.readLine()) != null;) {
                    if (Thread.currentThread().isInterrupted()) {
                        throw new InterruptedException();
                    }
                    if (!line.isBlank()) {
                        var item = JSON.fromJson(line, JsonObject.class);
                        if (item.has("marketGroupID") && item.has("published") && item.get("published").getAsBoolean()) {
                            var english = item.getAsJsonObject("name").get("en");
                            if (english == null || !english.isJsonPrimitive() || !english.getAsJsonPrimitive().isString() ||
                                    english.getAsString().isBlank()) throw new IOException("The EVE item catalog has an invalid item name.");
                            names.add(english.getAsString());
                        }
                    }
                }
                if (names.isEmpty()) {
                    throw new IOException("No published market items were found in the EVE catalog.");
                }
                return names.stream().distinct().sorted(String.CASE_INSENSITIVE_ORDER).toList();
            }
        } catch (RuntimeException malformed) { throw new IOException("The EVE item catalog returned invalid records."); }
    }

    private static final class ExpandedCatalog extends FilterInputStream {
        private long size;
        ExpandedCatalog(InputStream source) { super(source); }
        @Override public int read() throws IOException {
            int value = in.read();
            if (value >= 0) count(1);
            return value;
        }
        @Override public int read(byte[] bytes, int offset, int length) throws IOException {
            int count = in.read(bytes,offset,length);
            if (count > 0) count(count);
            return count;
        }
        private void count(int count) throws IOException {
            size += count;
            if (size > 96L * MIB) throw new IOException("The expanded EVE item catalog exceeds the supported size.");
        }
    }
}
