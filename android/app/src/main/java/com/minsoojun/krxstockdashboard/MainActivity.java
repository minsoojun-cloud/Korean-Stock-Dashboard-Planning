package com.minsoojun.krxstockdashboard;

import android.annotation.SuppressLint;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Message;
import android.util.Log;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.ConsoleMessage;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.IntentSenderRequest;
import androidx.activity.result.contract.ActivityResultContracts;

import com.google.android.play.core.appupdate.AppUpdateInfo;
import com.google.android.play.core.appupdate.AppUpdateManager;
import com.google.android.play.core.appupdate.AppUpdateManagerFactory;
import com.google.android.play.core.appupdate.AppUpdateOptions;
import com.google.android.play.core.install.model.AppUpdateType;
import com.google.android.play.core.install.model.UpdateAvailability;

import org.json.JSONObject;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

/** Full-screen WebView host for the locally bundled dashboard UI (assets/www). */
public class MainActivity extends AppCompatActivity {
    private static final String TAG = "KrxDashboard";
    static final String START_URL = "file:///android_asset/www/index.html";
    static final String FALLBACK_URL = "file:///android_asset/www/bridge_test.html";

    static final int REQ_SAVE_FILE = 4101;
    static final int REQ_PICK_FILE = 4102;

    private WebView webView;
    private AndroidBridge bridge;

    // ---- Google Play In-App Updates (자동 업데이트) ----
    private AppUpdateManager appUpdateManager;
    private boolean manualUpdateCheck = false;
    private final ActivityResultLauncher<IntentSenderRequest> updateLauncher =
            registerForActivityResult(new ActivityResultContracts.StartIntentSenderForResult(), result -> {
                if (result.getResultCode() != RESULT_OK) {
                    notifyUpdateStatus("cancelled", "업데이트가 취소되었습니다. 다음에 앱을 열 때 다시 안내합니다.", 0);
                }
            });

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        final int navy = Color.parseColor("#0f172a");
        Window window = getWindow();
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
        // Ignored on Android 15+ (targetSdk 35 enforces edge-to-edge); there the navy root
        // background below shows through the transparent system bars instead.
        window.setStatusBarColor(navy);
        window.setNavigationBarColor(navy);
        // Draw edge-to-edge on every API level and pad the content by the system bar / cutout /
        // IME insets ourselves, so behaviour is identical with and without enforcement.
        WindowCompat.setDecorFitsSystemWindows(window, false);
        WindowInsetsControllerCompat insetsController =
                WindowCompat.getInsetsController(window, window.getDecorView());
        insetsController.setAppearanceLightStatusBars(false);     // light icons on navy
        insetsController.setAppearanceLightNavigationBars(false);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(navy);

        webView = new WebView(this);
        webView.setBackgroundColor(navy);
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        root.addView(webView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        setContentView(root);

        // Keeps the WebView out from under the status bar, navigation bar, display cutout and
        // soft keyboard (replaces adjustResize, which is a no-op once the decor no longer fits
        // system windows).
        ViewCompat.setOnApplyWindowInsetsListener(root, (v, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars()
                    | WindowInsetsCompat.Type.displayCutout()
                    | WindowInsetsCompat.Type.ime());
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(root);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setAllowFileAccessFromFileURLs(true);
        s.setAllowUniversalAccessFromFileURLs(true);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        // 설정 > 🔠 화면 글자 크기 (저장된 배율을 시작할 때 바로 적용해 깜빡임 방지)
        s.setTextZoom(getSharedPreferences("krx_ui_prefs", MODE_PRIVATE).getInt("text_zoom", 100));
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        s.setSupportMultipleWindows(true);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);

        if (BuildConfig.DEBUG) {
            WebView.setWebContentsDebuggingEnabled(true);
        }

        bridge = new AndroidBridge(this, webView);
        webView.addJavascriptInterface(bridge, "AndroidBridge");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleUrl(request.getUrl());
            }

            @SuppressWarnings("deprecation")
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleUrl(Uri.parse(url));
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage m) {
                Log.d(TAG, "[console:" + m.messageLevel() + "] " + m.message()
                        + " (" + m.sourceId() + ":" + m.lineNumber() + ")");
                return true;
            }

            @Override
            public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setPositiveButton(android.R.string.ok, (d, w) -> result.confirm())
                        .setOnCancelListener(d -> result.cancel())
                        .show();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setPositiveButton(android.R.string.ok, (d, w) -> result.confirm())
                        .setNegativeButton(android.R.string.cancel, (d, w) -> result.cancel())
                        .setOnCancelListener(d -> result.cancel())
                        .show();
                return true;
            }

            @Override
            public boolean onJsPrompt(WebView view, String url, String message, String defaultValue,
                                      JsPromptResult result) {
                final EditText input = new EditText(MainActivity.this);
                if (defaultValue != null) input.setText(defaultValue);
                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setView(input)
                        .setPositiveButton(android.R.string.ok,
                                (d, w) -> result.confirm(input.getText().toString()))
                        .setNegativeButton(android.R.string.cancel, (d, w) -> result.cancel())
                        .setOnCancelListener(d -> result.cancel())
                        .show();
                return true;
            }

            /** window.open / target=_blank: capture the target URL and open it externally. */
            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture,
                                          Message resultMsg) {
                // A throwaway WebView receives the first navigation of the new window,
                // which we forward to the external browser.
                WebView temp = new WebView(MainActivity.this);
                temp.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                        openExternal(req.getUrl().toString());
                        v.destroy();
                        return true;
                    }

                    @SuppressWarnings("deprecation")
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, String url) {
                        openExternal(url);
                        v.destroy();
                        return true;
                    }
                });
                WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
                transport.setWebView(temp);
                resultMsg.sendToTarget();
                return true;
            }
        });

        getOnBackPressedDispatcher().addCallback(this, backCallback);

        // 새 버전이 Play에 올라와 있으면 앱 실행 시 자동으로 업데이트(즉시 업데이트 화면) 진행
        try {
            appUpdateManager = AppUpdateManagerFactory.create(this);
            checkForAppUpdate(false);
        } catch (Exception e) {
            Log.w("KrxDashboard", "in-app update init failed", e);
        }

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            webView.loadUrl(resolveStartUrl());
        }
    }

    private String resolveStartUrl() {
        try {
            getAssets().open("www/index.html").close();
            return START_URL;
        } catch (Exception e) {
            try {
                getAssets().open("www/bridge_test.html").close();
                return FALLBACK_URL;
            } catch (Exception ignored) {
                return START_URL;
            }
        }
    }

    /** Keep file:// (local assets) inside the WebView; send everything else outside. */
    private boolean handleUrl(Uri uri) {
        if (uri == null) return false;
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
        if (scheme.equals("file") || scheme.equals("about") || scheme.equals("data")
                || scheme.equals("javascript") || scheme.equals("blob")) {
            return false;
        }
        openExternal(uri.toString());
        return true;
    }

    void openExternal(String url) {
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
        } catch (ActivityNotFoundException e) {
            Toast.makeText(this, "열 수 있는 앱이 없습니다: " + url, Toast.LENGTH_SHORT).show();
        } catch (Exception e) {
            Log.w(TAG, "openExternal failed", e);
        }
    }

    /**
     * Back handling via OnBackPressedDispatcher. With targetSdk 36 (Android 16) predictive back
     * is on by default and Activity#onBackPressed()/KEYCODE_BACK are no longer delivered, so the
     * legacy override would be dead code. The dispatcher works on every API level (it bridges to
     * OnBackInvokedCallback on API 33+ and to onBackPressed below that).
     *
     * Order: window.__onAndroidBack() (closes modals / drawers in the web UI; returns true when
     * it consumed the event) -> WebView history -> finish the activity.
     */
    private final OnBackPressedCallback backCallback = new OnBackPressedCallback(true) {
        @Override
        public void handleOnBackPressed() {
            if (webView == null) {
                finish();
                return;
            }
            webView.evaluateJavascript(
                    "(function(){try{return !!(window.__onAndroidBack && window.__onAndroidBack());}"
                            + "catch(e){return false;}})()",
                    value -> {
                        if ("true".equals(value) || webView == null) return;
                        if (webView.canGoBack()) {
                            webView.goBack();
                        } else {
                            finish();
                        }
                    });
        }
    };

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (bridge != null && (requestCode == REQ_SAVE_FILE || requestCode == REQ_PICK_FILE)) {
            bridge.onActivityResult(requestCode, resultCode, data);
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (webView != null) webView.saveState(outState);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) webView.onResume();
        // 업데이트 도중 앱을 벗어났다가 돌아오면 업데이트 화면을 다시 이어서 표시
        if (appUpdateManager != null) {
            appUpdateManager.getAppUpdateInfo().addOnSuccessListener(info -> {
                if (info.updateAvailability() == UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS) {
                    startImmediateUpdate(info);
                }
            });
        }
    }

    /** Play 스토어에 새 버전이 있는지 확인하고, 있으면 즉시 업데이트 화면을 띄운다. */
    void checkForAppUpdate(boolean manual) {
        manualUpdateCheck = manual;
        if (appUpdateManager == null) {
            notifyUpdateStatus("unavailable", "업데이트 기능을 초기화하지 못했습니다.", 0);
            return;
        }
        appUpdateManager.getAppUpdateInfo()
                .addOnSuccessListener(info -> {
                    if (info.updateAvailability() == UpdateAvailability.UPDATE_AVAILABLE
                            && info.isUpdateTypeAllowed(AppUpdateType.IMMEDIATE)) {
                        notifyUpdateStatus("available", "새 버전이 있습니다. 업데이트를 시작합니다.", info.availableVersionCode());
                        startImmediateUpdate(info);
                    } else if (info.updateAvailability() == UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS) {
                        startImmediateUpdate(info);
                    } else {
                        notifyUpdateStatus("latest", "최신 버전을 사용하고 있습니다.", info.availableVersionCode());
                    }
                })
                .addOnFailureListener(e -> notifyUpdateStatus("unavailable",
                        "업데이트를 확인할 수 없습니다. Google Play 스토어에서 설치한 앱에서만 자동 업데이트가 동작합니다.", 0));
    }

    private void startImmediateUpdate(AppUpdateInfo info) {
        try {
            appUpdateManager.startUpdateFlowForResult(info, updateLauncher,
                    AppUpdateOptions.newBuilder(AppUpdateType.IMMEDIATE).build());
        } catch (Exception e) {
            notifyUpdateStatus("error", "업데이트 화면을 열지 못했습니다: " + e.getMessage(), 0);
        }
    }

    private void notifyUpdateStatus(String status, String message, int versionCode) {
        if (!manualUpdateCheck && ("latest".equals(status) || "unavailable".equals(status))) return; // 자동 확인은 조용히
        if (webView == null) return;
        try {
            JSONObject o = new JSONObject();
            o.put("status", status);
            o.put("message", message);
            o.put("available_version_code", versionCode);
            final String js = "window.__nativeUpdateStatus && window.__nativeUpdateStatus(" + JSONObject.quote(o.toString()) + ")";
            webView.post(() -> { if (webView != null) webView.evaluateJavascript(js, null); });
        } catch (Exception ignored) {
        }
    }

    @Override
    protected void onPause() {
        if (webView != null) webView.onPause();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        if (bridge != null) bridge.shutdown();
        if (webView != null) {
            webView.removeJavascriptInterface("AndroidBridge");
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
