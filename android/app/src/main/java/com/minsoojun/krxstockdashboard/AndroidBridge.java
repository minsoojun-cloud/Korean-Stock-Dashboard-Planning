package com.minsoojun.krxstockdashboard;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.provider.OpenableColumns;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.widget.Toast;

import androidx.core.content.FileProvider;
import androidx.security.crypto.EncryptedSharedPreferences;
import androidx.security.crypto.MasterKey;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.GZIPInputStream;

/**
 * JS ↔ Java bridge exposed as window.AndroidBridge (see ARCHITECTURE.md §1).
 * All arguments are Strings. Async results are delivered on the UI thread via
 * evaluateJavascript("window.__nativeXxx(<quoted requestId>, <quoted resultJson>)").
 */
public class AndroidBridge {
    private static final String TAG = "KrxBridge";
    static final String DEFAULT_UA =
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) "
                    + "Chrome/124.0.0.0 Mobile Safari/537.36";
    private static final int DEFAULT_TIMEOUT_MS = 15000;
    private static final int MAX_REDIRECTS = 8;
    private static final Pattern CHARSET_RE =
            Pattern.compile("charset\\s*=\\s*[\"']?([A-Za-z0-9._:\\-]+)", Pattern.CASE_INSENSITIVE);

    private final MainActivity activity;
    private final WebView webView;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService executor = Executors.newFixedThreadPool(6);
    private SharedPreferences securePrefs;

    // Pending SAF requests (only one of each kind at a time).
    private String pendingSaveId;
    private String pendingSaveContent;
    private String pendingPickId;

    AndroidBridge(MainActivity activity, WebView webView) {
        this.activity = activity;
        this.webView = webView;
    }

    void shutdown() {
        executor.shutdownNow();
    }

    // ------------------------------------------------------------------ helpers

    private void callJs(final String fn, final String requestId, final JSONObject result) {
        final String script = "(function(){try{if(window." + fn + ")window." + fn + "("
                + JSONObject.quote(requestId == null ? "" : requestId) + ","
                + JSONObject.quote(result.toString()) + ");}catch(e){console.error('" + fn
                + " failed: '+e);}})();";
        main.post(() -> {
            try {
                webView.evaluateJavascript(script, null);
            } catch (Exception e) {
                Log.w(TAG, "evaluateJavascript failed", e);
            }
        });
    }

    private static JSONObject obj(Object... kv) {
        JSONObject o = new JSONObject();
        try {
            for (int i = 0; i + 1 < kv.length; i += 2) o.put((String) kv[i], kv[i + 1]);
        } catch (Exception ignored) {
        }
        return o;
    }

    private static String errMsg(Throwable t) {
        String m = t.getMessage();
        return t.getClass().getSimpleName() + (m != null ? ": " + m : "");
    }

    // ------------------------------------------------------------------ HTTP

    @JavascriptInterface
    public void httpRequest(final String requestId, final String optsJson) {
        executor.execute(() -> {
            JSONObject result;
            try {
                result = doHttp(new JSONObject(optsJson == null ? "{}" : optsJson));
            } catch (Throwable t) {
                result = obj("ok", false, "status", 0, "text", "", "error", errMsg(t));
            }
            callJs("__nativeHttpCallback", requestId, result);
        });
    }

    static JSONObject doHttp(JSONObject opts) throws Exception {
        String method = opts.optString("method", "GET").toUpperCase(Locale.ROOT);
        if (method.isEmpty()) method = "GET";
        String urlStr = opts.optString("url", "");
        JSONObject headers = opts.optJSONObject("headers");
        String body = opts.isNull("body") ? null : opts.optString("body", null);
        String forcedCharset = opts.isNull("charset") ? "" : opts.optString("charset", "");
        int timeout = opts.optInt("timeoutMs", DEFAULT_TIMEOUT_MS);
        if (timeout <= 0) timeout = DEFAULT_TIMEOUT_MS;
        if (urlStr.isEmpty()) throw new IllegalArgumentException("url is required");

        URL url = new URL(urlStr);
        HttpURLConnection conn = null;
        int redirects = 0;
        while (true) {
            conn = (HttpURLConnection) url.openConnection();
            // We follow redirects manually so that http<->https hops also work.
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(timeout);
            conn.setReadTimeout(timeout);
            conn.setUseCaches(false);
            conn.setRequestMethod(method);

            boolean hasUa = false, hasAcceptEnc = false;
            if (headers != null) {
                Iterator<String> it = headers.keys();
                while (it.hasNext()) {
                    String k = it.next();
                    if (headers.isNull(k)) continue;
                    String v = headers.optString(k, "");
                    if (k.equalsIgnoreCase("user-agent")) hasUa = true;
                    if (k.equalsIgnoreCase("accept-encoding")) hasAcceptEnc = true;
                    conn.setRequestProperty(k, v);
                }
            }
            if (!hasUa) conn.setRequestProperty("User-Agent", DEFAULT_UA);
            if (!hasAcceptEnc) conn.setRequestProperty("Accept-Encoding", "gzip");

            boolean sendBody = body != null && !method.equals("GET") && !method.equals("HEAD");
            if (sendBody) {
                byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                conn.setDoOutput(true);
                if (conn.getRequestProperty("Content-Type") == null) {
                    conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                }
                conn.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(bytes);
                }
            }

            int status = conn.getResponseCode();
            if (status >= 300 && status < 400 && status != 304) {
                String loc = conn.getHeaderField("Location");
                if (loc != null && redirects < MAX_REDIRECTS) {
                    redirects++;
                    url = new URL(url, loc);
                    conn.disconnect();
                    if (status == 301 || status == 302 || status == 303) {
                        if (!method.equals("GET") && !method.equals("HEAD")) {
                            method = "GET";
                            body = null;
                        }
                    }
                    continue;
                }
            }

            InputStream in = null;
            try {
                in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            } catch (Exception e) {
                in = conn.getErrorStream();
            }
            byte[] raw = new byte[0];
            if (in != null) {
                String enc = conn.getContentEncoding();
                if (enc != null && enc.toLowerCase(Locale.ROOT).contains("gzip")) {
                    in = new GZIPInputStream(in);
                }
                raw = readAll(in);
            }
            Charset cs = pickCharset(forcedCharset, conn.getContentType());
            String text = new String(raw, cs);
            conn.disconnect();
            boolean ok = status >= 200 && status < 300;
            return obj("ok", ok, "status", status, "text", text,
                    "error", ok ? "" : ("HTTP " + status), "url", url.toString());
        }
    }

    static Charset pickCharset(String forced, String contentType) {
        String name = null;
        if (forced != null && !forced.trim().isEmpty()) {
            name = forced.trim();
        } else if (contentType != null) {
            Matcher m = CHARSET_RE.matcher(contentType);
            if (m.find()) name = m.group(1);
        }
        if (name != null) {
            String n = name.toLowerCase(Locale.ROOT);
            if (n.equals("euc-kr") || n.equals("euckr") || n.equals("ks_c_5601-1987")
                    || n.equals("cp949") || n.equals("ms949") || n.equals("x-windows-949")) {
                for (String cand : new String[]{"x-windows-949", "MS949", "EUC-KR"}) {
                    try {
                        if (Charset.isSupported(cand)) return Charset.forName(cand);
                    } catch (Exception ignored) {
                    }
                }
            }
            try {
                if (Charset.isSupported(name)) return Charset.forName(name);
            } catch (Exception ignored) {
            }
        }
        return StandardCharsets.UTF_8;
    }

    private static byte[] readAll(InputStream in) throws Exception {
        try (InputStream is = in; ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
            byte[] buf = new byte[16384];
            int n;
            while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
            return bos.toByteArray();
        }
    }

    // ------------------------------------------------------------------ SAF files

    @JavascriptInterface
    public void saveTextFile(final String requestId, final String filename, final String mimeType,
                             final String content) {
        main.post(() -> {
            if (pendingSaveId != null) {
                callJs("__nativeFileSaved", pendingSaveId,
                        obj("ok", false, "uri", "", "error", "superseded"));
            }
            pendingSaveId = requestId;
            pendingSaveContent = content == null ? "" : content;
            try {
                Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType(mimeType == null || mimeType.isEmpty() ? "application/octet-stream" : mimeType);
                i.putExtra(Intent.EXTRA_TITLE, filename == null || filename.isEmpty() ? "export.txt" : filename);
                activity.startActivityForResult(i, MainActivity.REQ_SAVE_FILE);
            } catch (Exception e) {
                String id = pendingSaveId;
                pendingSaveId = null;
                pendingSaveContent = null;
                callJs("__nativeFileSaved", id, obj("ok", false, "uri", "", "error", errMsg(e)));
            }
        });
    }

    @JavascriptInterface
    public void pickTextFile(final String requestId, final String mimeType) {
        main.post(() -> {
            if (pendingPickId != null) {
                callJs("__nativeFilePicked", pendingPickId,
                        obj("ok", false, "name", "", "text", "", "error", "superseded"));
            }
            pendingPickId = requestId;
            try {
                Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                String mt = mimeType == null || mimeType.isEmpty() ? "*/*" : mimeType;
                if (mt.contains("json")) {
                    // Many file providers report .json as octet-stream/text; allow those too.
                    i.setType("*/*");
                    i.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{
                            "application/json", "text/plain", "text/*", "application/octet-stream"});
                } else {
                    i.setType(mt);
                }
                activity.startActivityForResult(i, MainActivity.REQ_PICK_FILE);
            } catch (Exception e) {
                String id = pendingPickId;
                pendingPickId = null;
                callJs("__nativeFilePicked", id,
                        obj("ok", false, "name", "", "text", "", "error", errMsg(e)));
            }
        });
    }

    void onActivityResult(int requestCode, int resultCode, Intent data) {
        final Uri uri = (resultCode == Activity.RESULT_OK && data != null) ? data.getData() : null;
        if (requestCode == MainActivity.REQ_SAVE_FILE) {
            final String id = pendingSaveId;
            final String content = pendingSaveContent;
            pendingSaveId = null;
            pendingSaveContent = null;
            if (id == null) return;
            if (uri == null) {
                callJs("__nativeFileSaved", id, obj("ok", false, "uri", "", "error", "cancelled"));
                return;
            }
            executor.execute(() -> {
                JSONObject r;
                try (OutputStream os = activity.getContentResolver().openOutputStream(uri, "wt")) {
                    if (os == null) throw new IllegalStateException("cannot open output stream");
                    os.write(content.getBytes(StandardCharsets.UTF_8));
                    os.flush();
                    r = obj("ok", true, "uri", uri.toString(), "error", "");
                } catch (Throwable t) {
                    r = obj("ok", false, "uri", uri.toString(), "error", errMsg(t));
                }
                callJs("__nativeFileSaved", id, r);
            });
        } else if (requestCode == MainActivity.REQ_PICK_FILE) {
            final String id = pendingPickId;
            pendingPickId = null;
            if (id == null) return;
            if (uri == null) {
                callJs("__nativeFilePicked", id,
                        obj("ok", false, "name", "", "text", "", "error", "cancelled"));
                return;
            }
            executor.execute(() -> {
                JSONObject r;
                try (InputStream is = activity.getContentResolver().openInputStream(uri)) {
                    if (is == null) throw new IllegalStateException("cannot open input stream");
                    String text = new String(readAll(is), StandardCharsets.UTF_8);
                    if (text.startsWith("\uFEFF")) text = text.substring(1);
                    r = obj("ok", true, "name", displayName(uri), "text", text, "error", "");
                } catch (Throwable t) {
                    r = obj("ok", false, "name", "", "text", "", "error", errMsg(t));
                }
                callJs("__nativeFilePicked", id, r);
            });
        }
    }

    private String displayName(Uri uri) {
        try (Cursor c = activity.getContentResolver().query(
                uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                String n = c.getString(0);
                if (n != null) return n;
            }
        } catch (Exception ignored) {
        }
        String last = uri.getLastPathSegment();
        return last == null ? "" : last;
    }

    // ------------------------------------------------------------------ e-mail share

    @JavascriptInterface
    public String shareEmail(String to, String subject, String plainText, String html,
                             String attachmentFilename) {
        try {
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType("text/html");
            if (to != null && !to.trim().isEmpty()) {
                String[] list = to.split("[,;\\s]+");
                send.putExtra(Intent.EXTRA_EMAIL, list);
            }
            send.putExtra(Intent.EXTRA_SUBJECT, subject == null ? "" : subject);
            send.putExtra(Intent.EXTRA_TEXT, plainText == null ? "" : plainText);
            if (html != null && !html.isEmpty()) {
                send.putExtra(Intent.EXTRA_HTML_TEXT, html);
                String name = sanitizeFilename(attachmentFilename);
                File dir = new File(activity.getCacheDir(), "reports");
                if (!dir.exists() && !dir.mkdirs()) throw new IllegalStateException("mkdir failed");
                File f = new File(dir, name);
                try (FileOutputStream fos = new FileOutputStream(f)) {
                    fos.write(html.getBytes(StandardCharsets.UTF_8));
                }
                Uri uri = FileProvider.getUriForFile(activity,
                        "com.minsoojun.krxstockdashboard.fileprovider", f);
                send.putExtra(Intent.EXTRA_STREAM, uri);
                send.setClipData(ClipData.newRawUri(name, uri));
                send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            }
            final Intent chooser = Intent.createChooser(send, "메일 앱으로 보내기");
            chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            main.post(() -> {
                try {
                    activity.startActivity(chooser);
                } catch (ActivityNotFoundException e) {
                    Toast.makeText(activity, "메일 앱을 찾을 수 없습니다", Toast.LENGTH_SHORT).show();
                }
            });
            return "ok";
        } catch (Throwable t) {
            Log.w(TAG, "shareEmail failed", t);
            return "error: " + errMsg(t);
        }
    }

    private static String sanitizeFilename(String name) {
        String n = (name == null || name.trim().isEmpty()) ? "report.html" : name.trim();
        n = n.replaceAll("[\\\\/:*?\"<>|\\x00-\\x1f]", "_");
        if (!n.toLowerCase(Locale.ROOT).endsWith(".html") && !n.toLowerCase(Locale.ROOT).endsWith(".htm")) {
            n = n + ".html";
        }
        return n;
    }

    // ------------------------------------------------------------------ secure storage

    private synchronized SharedPreferences prefs() {
        if (securePrefs != null) return securePrefs;
        try {
            MasterKey key = new MasterKey.Builder(activity)
                    .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                    .build();
            securePrefs = EncryptedSharedPreferences.create(
                    activity,
                    "krx_secure_prefs",
                    key,
                    EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                    EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM);
        } catch (Throwable t) {
            Log.w(TAG, "EncryptedSharedPreferences unavailable; falling back", t);
            securePrefs = activity.getSharedPreferences("krx_secure_prefs_fallback", Context.MODE_PRIVATE);
        }
        return securePrefs;
    }

    @JavascriptInterface
    public String secureGet(String key) {
        if (key == null) return "";
        try {
            String v = prefs().getString(key, "");
            return v == null ? "" : v;
        } catch (Throwable t) {
            Log.w(TAG, "secureGet failed", t);
            return "";
        }
    }

    @JavascriptInterface
    public String secureSet(String key, String value) {
        if (key == null) return "error: key required";
        try {
            prefs().edit().putString(key, value == null ? "" : value).apply();
            return "ok";
        } catch (Throwable t) {
            return "error: " + errMsg(t);
        }
    }

    @JavascriptInterface
    public String secureRemove(String key) {
        if (key == null) return "error: key required";
        try {
            prefs().edit().remove(key).apply();
            return "ok";
        } catch (Throwable t) {
            return "error: " + errMsg(t);
        }
    }

    // ------------------------------------------------------------------ misc

    @JavascriptInterface
    public String openExternal(final String url) {
        if (url == null || url.isEmpty()) return "error: url required";
        main.post(() -> activity.openExternal(url));
        return "ok";
    }

    @JavascriptInterface
    public String setTextZoom(String percent) {
        final int pct;
        try {
            pct = Math.max(70, Math.min(200, Integer.parseInt(percent.trim())));
        } catch (Exception e) {
            return "error: invalid";
        }
        activity.getSharedPreferences("krx_ui_prefs", android.content.Context.MODE_PRIVATE)
                .edit().putInt("text_zoom", pct).apply();
        main.post(() -> webView.getSettings().setTextZoom(pct));
        return "ok";
    }

    @JavascriptInterface
    public String checkForUpdate() {
        main.post(() -> activity.checkForAppUpdate(true));
        return "ok";
    }

    @JavascriptInterface
    public String appVersionCode() {
        return String.valueOf(BuildConfig.VERSION_CODE);
    }

    @JavascriptInterface
    public String appVersion() {
        return BuildConfig.VERSION_NAME;
    }

    @JavascriptInterface
    public void toast(final String msg) {
        main.post(() -> Toast.makeText(activity, msg == null ? "" : msg, Toast.LENGTH_SHORT).show());
    }
}
