package com.yunusats.whatsappaibot;

import android.app.Activity;
import android.app.DownloadManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Bundle;
import android.os.Environment;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.webkit.CookieManager;
import android.webkit.SslErrorHandler;
import android.webkit.URLUtil;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

/**
 * Yonetim panelini uygulama icinde acar. Sunucu adresi derleme sirasinda gomulebilir (BuildConfig.DEFAULT_SERVER);
 * gomulu degilse ilk acilista sorulur ve telefonda saklanir. Oturum cerezi kalici oldugu icin panel sifresi bir kez girilir.
 */
public class MainActivity extends Activity {
    private static final String PREFS = "bot";
    private static final String KEY_URL = "server_url";
    private static final String KEY_DEFAULT = "default_server";
    private static final int INK = Color.rgb(29, 42, 36);
    private static final int ACCENT = Color.rgb(15, 107, 79);
    private static final int PAPER = Color.rgb(244, 241, 234);
    private static final int MUTED = Color.rgb(107, 118, 111);

    private SharedPreferences prefs;
    private WebView web;
    private String baseUrl;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setStatusBarColor(INK);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        baseUrl = prefs.getString(KEY_URL, null);
        // Gomulu adres degistiyse (yeni surum) eski kayitli adresin yerine o kullanilir.
        String builtIn = normalize(BuildConfig.DEFAULT_SERVER);
        if (builtIn != null && !builtIn.equals(prefs.getString(KEY_DEFAULT, null))) {
            baseUrl = builtIn;
            prefs.edit().putString(KEY_DEFAULT, builtIn).putString(KEY_URL, builtIn).apply();
        }
        if (baseUrl == null) {
            showSetup(null, null, "");
        } else {
            showPanel();
        }
    }

    private int dp(int value) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics());
    }

    private TextView text(String value, int color, int sp) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextColor(color);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        return view;
    }

    /** Sunucu adresi ekrani: adres bilinmiyorsa ve sunucuya ulasilamadiginda (hata nedeniyle birlikte) gosterilir. */
    private void showSetup(String error, String detail, String currentValue) {
        if (web != null) {
            web.stopLoading();
            web = null;
        }
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(Gravity.CENTER_VERTICAL);
        root.setBackgroundColor(PAPER);
        root.setPadding(dp(28), dp(28), dp(28), dp(28));

        TextView title = text("WhatsApp AI Bot", INK, 26);
        title.setTypeface(title.getTypeface(), android.graphics.Typeface.BOLD);
        root.addView(title);

        TextView info = text(error == null
                ? "Botun çalıştığı sunucunun adresini yaz. Örnek: bot.siten.com"
                : "Sunucu adresi:", MUTED, 15);
        info.setPadding(0, dp(8), 0, dp(20));
        root.addView(info);

        final EditText input = new EditText(this);
        input.setHint("sunucu adresi");
        input.setSingleLine(true);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setImeOptions(EditorInfo.IME_ACTION_GO);
        input.setText(currentValue);
        root.addView(input, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        final TextView errorView = text(error == null ? "" : error, Color.rgb(163, 40, 43), 14);
        errorView.setPadding(0, dp(8), 0, dp(4));
        root.addView(errorView);

        final TextView detailView = text(detail == null ? "" : "Teknik ayrıntı: " + detail, MUTED, 12);
        detailView.setPadding(0, 0, 0, dp(10));
        root.addView(detailView);

        Button connect = new Button(this);
        connect.setText(error == null ? "Bağlan" : "Tekrar dene");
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
                    detailView.setText("");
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

    private String hostText() {
        return baseUrl == null ? "" : baseUrl.replace("https://", "");
    }

    private void showPanel() {
        final String host = Uri.parse(baseUrl).getHost();
        final WebView view = new WebView(this);
        web = view;
        view.setBackgroundColor(PAPER);
        WebSettings settings = view.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, false);

        view.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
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
            public void onReceivedError(WebView v, WebResourceRequest request, WebResourceError error) {
                if (v != web || !request.isForMainFrame()) return;
                int code = error.getErrorCode();
                String message;
                if (code == ERROR_HOST_LOOKUP) {
                    message = "Adres bulunamadı. Yeni açılan adreslerin telefona ulaşması birkaç dakika sürebilir: "
                            + "uçak modunu açıp kapat ya da biraz sonra tekrar dene. İnternet bağlantını da kontrol et.";
                } else if (code == ERROR_CONNECT || code == ERROR_TIMEOUT) {
                    message = "Sunucuya bağlanılamadı. İnternet bağlantını kontrol edip tekrar dene.";
                } else if (code == ERROR_FAILED_SSL_HANDSHAKE) {
                    message = "Güvenli bağlantı kurulamadı.";
                } else {
                    message = "Sunucuya ulaşılamadı. Adresi ve internet bağlantını kontrol edip tekrar dene.";
                }
                showSetup(message, error.getDescription() + " (" + code + ")", hostText());
            }

            @Override
            public void onReceivedSslError(WebView v, SslErrorHandler handler, SslError error) {
                handler.cancel(); // guvenilmeyen sertifikayla asla devam edilmez
                if (v != web) return;
                showSetup("Güvenli bağlantı kurulamadı: sunucunun sertifikası doğrulanamadı. Telefonun tarih ve saatini kontrol et.",
                        "SSL " + error.getPrimaryError(), hostText());
            }

            @Override
            public void onReceivedHttpError(WebView v, WebResourceRequest request, WebResourceResponse response) {
                if (v != web || !request.isForMainFrame() || response.getStatusCode() < 500) return;
                showSetup("Sunucu şu an cevap vermiyor. Biraz sonra tekrar dene.", "HTTP " + response.getStatusCode(), hostText());
            }
        });

        // Siparisleri Excel dosyasi olarak indirme: oturum cereziyle birlikte Indirilenler klasorune kaydedilir.
        view.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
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

        setContentView(view);
        view.loadUrl(baseUrl + "/");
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
