package com.kalicode.common;

import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/**
 * Lightweight, zero-dependency loopback-only HTTP/1.1 JSON server used by both
 * Channel A (App Bridge :8790) and Channel B (Host Root Daemon :8791).
 */
public class LoopbackHttpServer {
    public interface RequestHandler {
        Response handle(Request req) throws Exception;
    }

    public interface TokenVerifier {
        boolean verify(String bearerToken);
    }

    public static class Request {
        public final String method;
        public final String path;
        public final String rawQuery;
        public final Map<String, String> headers;
        public final byte[] bodyBytes;

        public Request(String method, String path, String rawQuery, Map<String, String> headers, byte[] bodyBytes) {
            this.method = method;
            this.path = path;
            this.rawQuery = rawQuery;
            this.headers = headers;
            this.bodyBytes = bodyBytes;
        }

        public JSONObject jsonBody() {
            if (bodyBytes == null || bodyBytes.length == 0) return new JSONObject();
            String s = new String(bodyBytes, StandardCharsets.UTF_8).trim();
            if (s.isEmpty()) return new JSONObject();
            try {
                return new JSONObject(s);
            } catch (Exception e) {
                return new JSONObject();
            }
        }

        public String getBearerToken() {
            String auth = headers.get("authorization");
            if (auth != null && auth.toLowerCase(Locale.ROOT).startsWith("bearer ")) {
                return auth.substring(7).trim();
            }
            String alt = headers.get("x-kalicode-token");
            return alt != null ? alt.trim() : "";
        }
    }

    public static class Response {
        public final int status;
        public final String contentType;
        public final byte[] body;

        public Response(int status, String contentType, byte[] body) {
            this.status = status;
            this.contentType = contentType;
            this.body = body;
        }

        public static Response json(int status, JSONObject obj) {
            return new Response(status, "application/json; charset=utf-8", obj.toString().getBytes(StandardCharsets.UTF_8));
        }

        public static Response ok(JSONObject obj) {
            return json(200, obj);
        }

        public static Response error(int status, String message) {
            JSONObject o = new JSONObject();
            try {
                o.put("ok", false);
                o.put("error", message != null ? message : "unknown error");
            } catch (Exception ignored) {
            }
            return json(status, o);
        }
    }

    private final int port;
    private final RequestHandler handler;
    private final TokenVerifier tokenVerifier;
    private volatile boolean running = false;
    private ServerSocket serverSocket;
    private Thread acceptThread;
    private ExecutorService pool;

    public LoopbackHttpServer(int port, RequestHandler handler, TokenVerifier tokenVerifier) {
        this.port = port;
        this.handler = handler;
        this.tokenVerifier = tokenVerifier;
    }

    public synchronized void start() throws IOException {
        if (running) return;
        serverSocket = new ServerSocket(port, 32, InetAddress.getByName("127.0.0.1"));
        serverSocket.setReuseAddress(true);
        running = true;
        pool = new ThreadPoolExecutor(
                4,
                16,
                30L,
                TimeUnit.SECONDS,
                new ArrayBlockingQueue<>(32),
                new ThreadPoolExecutor.AbortPolicy()
        );
        acceptThread = new Thread(this::acceptLoop, "kalicode-http-" + port);
        acceptThread.setDaemon(false);
        acceptThread.start();
    }

    public synchronized void stop() {
        running = false;
        try {
            if (serverSocket != null) serverSocket.close();
        } catch (Exception ignored) {
        }
        if (pool != null) pool.shutdownNow();
    }

    public boolean isRunning() {
        return running && serverSocket != null && !serverSocket.isClosed();
    }

    private void acceptLoop() {
        while (running) {
            try {
                Socket client = serverSocket.accept();
                client.setSoTimeout(30_000);
                try {
                    pool.execute(() -> handleClient(client));
                } catch (RejectedExecutionException rej) {
                    try { client.close(); } catch (IOException ignored) {}
                }
            } catch (IOException e) {
                if (!running) break;
            }
        }
    }

    private void handleClient(Socket socket) {
        try (Socket s = socket;
             InputStream in = new BufferedInputStream(s.getInputStream());
             OutputStream out = s.getOutputStream()) {
            Request req = parseRequest(in);
            if (req == null) return;

            Response resp;
            if (!"/health".equals(req.path) && tokenVerifier != null && !tokenVerifier.verify(req.getBearerToken())) {
                resp = Response.error(401, "Unauthorized bridge token");
            } else {
                try {
                    resp = handler.handle(req);
                    if (resp == null) resp = Response.error(404, "Not found: " + req.path);
                } catch (Exception ex) {
                    resp = Response.error(500, ex.getClass().getSimpleName() + ": " + ex.getMessage());
                }
            }
            writeResponse(out, resp);
        } catch (SocketTimeoutException ignored) {
        } catch (Exception ignored) {
        }
    }

    private Request parseRequest(InputStream in) throws IOException {
        String requestLine = readLine(in);
        if (requestLine == null || requestLine.isEmpty()) return null;
        String[] parts = requestLine.split(" ");
        if (parts.length < 2) return null;
        String method = parts[0].trim().toUpperCase(Locale.ROOT);
        String target = parts[1].trim();
        String path = target;
        String query = "";
        int qIdx = target.indexOf('?');
        if (qIdx >= 0) {
            path = target.substring(0, qIdx);
            query = target.substring(qIdx + 1);
        }

        Map<String, String> headers = new HashMap<>();
        int contentLength = 0;
        String line;
        while ((line = readLine(in)) != null && !line.isEmpty()) {
            int colon = line.indexOf(':');
            if (colon > 0) {
                String k = line.substring(0, colon).trim().toLowerCase(Locale.ROOT);
                String v = line.substring(colon + 1).trim();
                headers.put(k, v);
                if ("content-length".equals(k)) {
                    try {
                        contentLength = Integer.parseInt(v);
                    } catch (NumberFormatException ignored) {
                    }
                }
            }
        }

        byte[] body = new byte[0];
        if (contentLength > 25 * 1024 * 1024) {
            throw new IOException("Payload too large");
        }
        if (contentLength > 0) {
            body = new byte[contentLength];
            int offset = 0;
            while (offset < contentLength) {
                int r = in.read(body, offset, contentLength - offset);
                if (r < 0) throw new IOException("Unexpected EOF in request body");
                offset += r;
            }
        }
        return new Request(method, path, query, headers, body);
    }

    private String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream(128);
        int b;
        boolean sawAny = false;
        while ((b = in.read()) != -1) {
            sawAny = true;
            if (b == '\n') break;
            if (b != '\r') buf.write(b);
            if (buf.size() > 16384) break;
        }
        if (!sawAny) return null;
        return buf.toString("UTF-8");
    }

    private void writeResponse(OutputStream out, Response resp) throws IOException {
        String reason = resp.status == 200 ? "OK"
                : resp.status == 400 ? "Bad Request"
                : resp.status == 401 ? "Unauthorized"
                : resp.status == 404 ? "Not Found"
                : resp.status == 413 ? "Payload Too Large"
                : resp.status == 503 ? "Service Unavailable"
                : "Internal Server Error";
        String header = "HTTP/1.1 " + resp.status + " " + reason + "\r\n"
                + "Content-Type: " + resp.contentType + "\r\n"
                + "Content-Length: " + resp.body.length + "\r\n"
                + "Connection: close\r\n\r\n";
        out.write(header.getBytes(StandardCharsets.US_ASCII));
        out.write(resp.body);
        out.flush();
    }
}
