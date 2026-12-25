package com.yunusats.whatsappaibot;

import android.app.Activity;
import android.app.DownloadManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.webkit.CookieManager;
import android.webkit.URLUtil;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

/**
 * Yonetim panelini uygulama icinde acar. Ilk acilista sunucu adresi sorulur ve telefonda saklanir.
 * Oturum cerezi kalici oldugu icin panel sifresi bir kez girilir.
 */
public class MainActivity extends Activity {
    private static final String PREFS = "bot";
    private static final String KEY_URL = "server_url";
    private static final int INK = Color.rgb(29, 42, 36);
    private static final int ACCENT = Color.rgb(15, 107, 79);
    private static final int PAPER = Color.rgb(244, 241, 234);

    private SharedPreferences prefs;
    private WebView web;
    private String baseUrl;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setStatusBarColor(INK);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        baseUrl = prefs.getString(KEY_URL, null);
        if (baseUrl == null) {
            showSetup(null, "");
        } else {
            showPanel();
        }
    }

    private int dp(int value) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics());
    }

    /** Sunucu adresi ekrani: ilk acilista ve sunucuya ulasilamadiginda gosterilir. */
    private void showSetup(String error, String currentValue) {
        web = null;
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(Gravity.CENTER_VERTICAL);
        root.setBackgroundColor(PAPER);
        root.setPadding(dp(28), dp(28), dp(28), dp(28));

        TextView title = new TextView(this);
        title.setText("WhatsApp AI Bot");
        title.setTextColor(INK);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 26);
        title.setTypeface(title.getTypeface(), android.graphics.Typeface.BOLD);
        root.addView(title);

        TextView info = new TextView(this);
        info.setText("Botun çalıştığı sunucunun adresini yaz. Örnek: bot.siten.com");
        info.setTextColor(Color.rgb(107, 118, 111));
        info.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        info.setPadding(0, dp(8), 0, dp(20));
        root.addView(info);

        final EditText input = new EditText(this);
        input.setHint("sunucu adresi");
        input.setSingleLine(true);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setImeOptions(EditorInfo.IME_ACTION_GO);
        input.setText(currentValue);
        root.addView(input, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        final TextView errorView = new TextView(this);
        errorView.setTextColor(Color.rgb(163, 40, 43));
        errorView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        errorView.setPadding(0, dp(8), 0, dp(8));
        errorView.setText(error == null ? "" : error);
        root.addView(errorView);

        Button connect = new Button(this);
        connect.setText("Bağlan");
        connect.setAllCaps(false);
        connect.setTextColor(Color.WHITE);
        connect.setBackgroundColor(ACCENT);
        root.addView(connect, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(50)));

        View.OnClickListener submit = new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                String url = normalize(input.getText().toString());
                if (url == null) {
                    errorView.setText("Geçerli bir adres yaz (örnek: bot.siten.com).");
                    return;
                }
                baseUrl = url;
                prefs.edit().putString(KEY_URL, url).apply();
                showPanel();
            }
        };
        connect.setOnClickListener(submit);
        input.setOnEditorActionListener((v, actionId, event) -> {
            submit.onClick(v);
            return true;
        });

        setContentView(root);
    }

    /** Adresi https://alan-adi bicimine getirir; gecersizse null doner. Sifresiz (http) baglantiya izin verilmez. */
    private static String normalize(String raw) {
        String value = raw == null ? "" : raw.trim();
        if (value.isEmpty()) return null;
        if (value.startsWith("http://")) value = "https://" + value.substring(7);
        if (!value.startsWith("https://")) value = "https://" + value;
        while (value.endsWith("/")) value = value.substring(0, value.length() - 1);
        Uri uri = Uri.parse(value);
        String host = uri.getHost();
        if (host == null || !host.contains(".") || host.contains(" ")) return null;
        return value;
    }

    private void showPanel() {
        final String host = Uri.parse(baseUrl).getHost();
        web = new WebView(this);
        web.setBackgroundColor(PAPER);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri target = request.getUrl();
                if ("https".equals(target.getScheme()) && host != null && host.equals(target.getHost())) return false;
                // Panel disindaki baglantilar (urun sayfasi vb.) tarayicida acilir.
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, target));
                } catch (Exception ignored) {
                    Toast.makeText(MainActivity.this, "Bağlantı açılamadı", Toast.LENGTH_SHORT).show();
                }
                return true;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (!request.isForMainFrame()) return;
                showSetup("Sunucuya ulaşılamadı. Adresi ve internet bağlantını kontrol edip tekrar dene.",
                        baseUrl.replace("https://", ""));
            }
        });

        // Siparisleri Excel dosyasi olarak indirme: oturum cereziyle birlikte Indirilenler klasorune kaydedilir.
        web.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            try {
                DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
                String cookie = CookieManager.getInstance().getCookie(url);
                if (cookie != null) request.addRequestHeader("Cookie", cookie);
                String name = URLUtil.guessFileName(url, contentDisposition, mimeType);
                request.setTitle(name);
                request.setMimeType(mimeType);
                request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
                ((DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE)).enqueue(request);
                Toast.makeText(this, "İndiriliyor: " + name, Toast.LENGTH_SHORT).show();
            } catch (Exception e) {
                Toast.makeText(this, "İndirilemedi", Toast.LENGTH_SHORT).show();
            }
        });

        setContentView(web);
        web.loadUrl(baseUrl + "/");
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) {
            web.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush(); // oturum cerezi kalici olsun
    }
}
