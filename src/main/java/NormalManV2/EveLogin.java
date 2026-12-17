package NormalManV2;

import com.google.gson.JsonObject;
import com.google.gson.GsonBuilder;
import com.google.gson.Strictness;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.awt.Desktop;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.Base64;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Consumer;
import java.util.stream.Collectors;

final class EveLogin {
    static final String SCOPE = "esi-industry.read_corporation_mining.v1";
    private static final int PORT = 8765;
    private static final String CALLBACK_PATH = "/callback";
    private static final String REDIRECT = "http://localhost:" + PORT + CALLBACK_PATH;
    private static final URI METADATA = URI.create("https://login.eveonline.com/.well-known/oauth-authorization-server");
    private static final Base64.Encoder BASE64_URL = Base64.getUrlEncoder().withoutPadding();
    private static final SecureRandom RANDOM = new SecureRandom();

    private EveLogin() {}

    static String accessToken(HttpClient http, String clientId, Consumer<URI> signInUrl)
            throws IOException, InterruptedException, NoSuchAlgorithmException {
        JsonObject metadata = receive(http, HttpRequest.newBuilder(METADATA).timeout(Duration.ofSeconds(30)).GET().build());
        String verifier = randomParameter();
        String state = randomParameter();
        String challenge = BASE64_URL.encodeToString(MessageDigest.getInstance("SHA-256")
                .digest(verifier.getBytes(StandardCharsets.US_ASCII)));
        URI authorize = URI.create(endpoint(metadata, "authorization_endpoint") + "?" + form(Map.of(
                "response_type", "code", "client_id", clientId, "redirect_uri", REDIRECT, "scope", SCOPE,
                "state", state, "code_challenge", challenge, "code_challenge_method", "S256")));
        String code = waitForCode(authorize, state, signInUrl);
        String payload = form(Map.of("grant_type", "authorization_code", "code", code, "client_id", clientId,
                "code_verifier", verifier, "redirect_uri", REDIRECT));
        HttpRequest exchange = HttpRequest.newBuilder(endpoint(metadata, "token_endpoint"))
                .timeout(Duration.ofSeconds(30)).header("Content-Type", "application/x-www-form-urlencoded")
                .POST(HttpRequest.BodyPublishers.ofString(payload)).build();
        String token = requiredString(receive(http, exchange), "access_token");
        if (token.length() > 16384 || !token.matches("[A-Za-z0-9._~-]+")) throw new IOException("EVE SSO returned an invalid access token.");
        return token;
    }

    private static String waitForCode(URI authorize, String state, Consumer<URI> signInUrl)
            throws IOException, InterruptedException {
        CompletableFuture<String> result = new CompletableFuture<>();
        HttpServer server = HttpServer.create(new InetSocketAddress("localhost", PORT), 0);
        server.createContext(CALLBACK_PATH, exchange -> callback(exchange, state, result));
        server.start();
        try {
            signInUrl.accept(authorize);
            if (Desktop.isDesktopSupported() && Desktop.getDesktop().isSupported(Desktop.Action.BROWSE)) {
                try {
                    Desktop.getDesktop().browse(authorize);
                } catch (IOException | UnsupportedOperationException ignored) {
                    // The printed URL also works on systems without a browser association.
                }
            }
            return result.get(5, TimeUnit.MINUTES);
        } catch (TimeoutException failure) {
            throw new IOException("EVE authorization timed out. Run sync again.");
        } catch (ExecutionException failure) {
            throw new IOException("EVE authorization was declined or failed.");
        } finally {
            server.stop(0);
        }
    }

    private static void callback(HttpExchange exchange, String state, CompletableFuture<String> result) throws IOException {
        try (exchange) {
            if (!exchange.getRequestMethod().equals("GET") || !exchange.getRequestURI().getPath().equals(CALLBACK_PATH)) {
                respond(exchange, 404, "Unknown callback.");
                return;
            }
            Map<String, String> query = new HashMap<>();
            String rawQuery = exchange.getRequestURI().getRawQuery();
            if (rawQuery != null && rawQuery.length() > 8192) {
                respond(exchange, 400, "Sign-in response is too large.");
                return;
            }
            try {
                if (rawQuery != null) {
                    for (String pair : rawQuery.split("&")) {
                        String[] parts = pair.split("=", 2);
                        if (parts.length == 2) {
                            query.put(parts[0], URLDecoder.decode(parts[1], StandardCharsets.UTF_8));
                        }
                    }
                }
            } catch (IllegalArgumentException badEncoding) {
                respond(exchange, 400, "Invalid sign-in response.");
                return;
            }
            if (!state.equals(query.get("state"))) {
                respond(exchange, 400, "Invalid sign-in state. Return to the original sign-in page.");
                return;
            }
            String code = query.get("code");
            if (code == null || code.isBlank() || query.containsKey("error")) {
                respond(exchange, 400, "EVE authorization failed. Return to the audit terminal.");
                result.completeExceptionally(new IOException("Authorization callback returned no code."));
                return;
            }
            respond(exchange, 200, "EVE authorization received. Return to the audit terminal.");
            result.complete(code);
        }
    }

    private static void respond(HttpExchange exchange, int status, String message) throws IOException {
        byte[] body = message.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "text/plain; charset=utf-8");
        exchange.getResponseHeaders().set("Cache-Control", "no-store");
        exchange.sendResponseHeaders(status, body.length);
        exchange.getResponseBody().write(body);
    }

    private static String randomParameter() {
        byte[] bytes = new byte[32];
        RANDOM.nextBytes(bytes);
        return BASE64_URL.encodeToString(bytes);
    }

    private static String form(Map<String, String> parameters) {
        return parameters.entrySet().stream()
                .map(entry -> entry.getKey() + "=" + URLEncoder.encode(entry.getValue(), StandardCharsets.UTF_8))
                .collect(Collectors.joining("&"));
    }

    private static JsonObject receive(HttpClient http, HttpRequest request) throws IOException, InterruptedException {
        HttpResponse<byte[]> response = http.send(request, BoundedHttpBody.handler(64 * 1024,30));
        if (response.statusCode() != 200) {
            throw new IOException("EVE SSO returned HTTP " + response.statusCode() + " for " + request.uri().getPath() + ".");
        }
        String media = response.headers().firstValue("Content-Type").orElse("").split(";",2)[0].strip();
        if (!media.equalsIgnoreCase("application/json")) throw new IOException("EVE SSO did not return JSON.");
        try {
            JsonObject result = new GsonBuilder().setStrictness(Strictness.STRICT).create()
                    .fromJson(new String(response.body(), StandardCharsets.UTF_8), JsonObject.class);
            if (result == null) throw new IOException("EVE SSO returned an empty response.");
            return result;
        } catch (RuntimeException malformed) {
            throw new IOException("EVE SSO returned invalid JSON.");
        }
    }

    private static String requiredString(JsonObject response, String field) throws IOException {
        var value = response.get(field);
        if (value == null || !value.isJsonPrimitive() || !value.getAsJsonPrimitive().isString() || value.getAsString().isBlank()) {
            throw new IOException("EVE SSO omitted a required response field.");
        }
        return value.getAsString();
    }

    private static URI endpoint(JsonObject response, String field) throws IOException {
        try {
            var uri = URI.create(requiredString(response,field));
            if ("https".equals(uri.getScheme()) && "login.eveonline.com".equalsIgnoreCase(uri.getHost()) &&
                    uri.getUserInfo() == null && uri.getRawQuery() == null && uri.getFragment() == null &&
                    (uri.getPort() == -1 || uri.getPort() == 443)) return uri;
        } catch (IllegalArgumentException invalid) {
            // Stop before opening the browser or submitting authorization data.
        }
        throw new IOException("EVE SSO returned an invalid authorization endpoint.");
    }
}
