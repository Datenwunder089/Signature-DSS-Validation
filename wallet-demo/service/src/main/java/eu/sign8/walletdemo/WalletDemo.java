package eu.sign8.walletdemo;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.jose4j.json.JsonUtil;
import org.jose4j.lang.JoseException;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import java.util.concurrent.Executors;

/** HTTP-Hülle um {@link CredentialChecker}: POST /validate und GET /health. */
public final class WalletDemo {

    private static final int MAX_BODY = 1024 * 1024;

    public static void main(String[] args) throws Exception {
        CredentialChecker checker;
        try {
            checker = new CredentialChecker(
                    resource("WALLET_TRUST_LIST", "/trust/demo-pid-list.jwt"),
                    resource("WALLET_TRUST_LIST_SIGNER", "/trust/demo-pid-list-signer.der"),
                    resource("WALLET_STATUS_LIST", "/trust/demo-status-list.jwt"));
        } catch (IllegalStateException e) {
            System.err.println(e.getMessage());
            System.exit(1); // sonst halten die Hintergrund-Threads von DSS den Prozess am Leben
            return;
        }

        HttpServer server = HttpServer.create(new InetSocketAddress(env("HOST", "127.0.0.1"), Integer.parseInt(env("PORT", "8090"))), 0);
        server.setExecutor(Executors.newFixedThreadPool(4));
        server.createContext("/health", exchange -> send(exchange, 200, Map.of("status", "ok", "engine", "EU DSS 6.5.2", "mode", "demo")));
        server.createContext("/validate", exchange -> {
            try {
                if (!"POST".equals(exchange.getRequestMethod())) {
                    send(exchange, 405, Map.of("error", "Bitte POST verwenden."));
                    return;
                }
                byte[] body = exchange.getRequestBody().readNBytes(MAX_BODY + 1);
                if (body.length > MAX_BODY) {
                    send(exchange, 413, Map.of("error", "Der Nachweis ist zu groß (maximal 1 MB)."));
                    return;
                }
                send(exchange, 200, checker.check(JsonUtil.parseJson(new String(body, StandardCharsets.UTF_8))));
            } catch (JoseException | IllegalArgumentException e) {
                send(exchange, 400, Map.of("error", e instanceof JoseException ? "Die Anfrage ist kein gültiges JSON." : e.getMessage()));
            } catch (Exception | StackOverflowError e) { // auch JsonUtil kann an tiefer Verschachtelung scheitern
                e.printStackTrace();
                send(exchange, 500, Map.of("error", "Die Prüfung ist fehlgeschlagen."));
            }
        });
        server.start();
        System.out.println("Wallet-Demo bereit: " + server.getAddress());
    }

    private static byte[] resource(String variable, String bundled) throws IOException {
        String path = System.getenv(variable);
        if (path != null) {
            return Files.readAllBytes(Path.of(path));
        }
        try (var in = WalletDemo.class.getResourceAsStream(bundled)) {
            return in.readAllBytes();
        }
    }

    private static String env(String name, String fallback) {
        return System.getenv().getOrDefault(name, fallback);
    }

    private static void send(HttpExchange exchange, int status, Map<String, ?> json) throws IOException {
        byte[] body = JsonUtil.toJson(json).getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        exchange.sendResponseHeaders(status, body.length);
        try (var out = exchange.getResponseBody()) {
            out.write(body);
        }
    }
}
