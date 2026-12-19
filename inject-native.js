// inject-native.js  -  adds the app-blocker to the generated Android project.
// Run by GitHub Actions AFTER `npx cap add android` and BEFORE gradle.
const fs = require('fs');
const path = require('path');

const PKG = 'com.timedreader.app';
const ROOT = path.join('android', 'app', 'src', 'main');
const JAVA = path.join(ROOT, 'java', ...PKG.split('.'));
const RES = path.join(ROOT, 'res');

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  console.log('wrote', file);
}

/* ------------------------------------------------------------------ */
/* Java sources                                                        */
/* ------------------------------------------------------------------ */

const MAIN_ACTIVITY = `package ${PKG};

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        Schedule.installCrashLog(getApplicationContext());
        registerPlugin(BlockerPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
`;

const SCHEDULE = `package ${PKG};

import java.util.Calendar;

/** Locked windows: 06:00-08:00 and 18:00-24:00 (device local time). */
public class Schedule {
    public static void installCrashLog(final android.content.Context ctx) {
        final Thread.UncaughtExceptionHandler old = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler(new Thread.UncaughtExceptionHandler() {
            public void uncaughtException(Thread t, Throwable e) {
                try { note(ctx, "CRASH", e); } catch (Throwable x) { }
                if (old != null) old.uncaughtException(t, e);
            }
        });
    }

    public static void note(android.content.Context ctx, String tag, Throwable e) {
        java.io.StringWriter w = new java.io.StringWriter();
        e.printStackTrace(new java.io.PrintWriter(w));
        String txt = w.toString();
        if (txt.length() > 600) txt = txt.substring(0, 600);
        ctx.getSharedPreferences("blocker", android.content.Context.MODE_PRIVATE)
            .edit().putString("err", tag + ": " + txt).commit();
    }

    public static boolean isLockedNow() {
        Calendar c = Calendar.getInstance();
        int m = c.get(Calendar.HOUR_OF_DAY) * 60 + c.get(Calendar.MINUTE);
        return (m >= 360 && m < 480) || m >= 1080;
    }

    /** Human text for when the current lock ends. */
    public static String untilText() {
        Calendar c = Calendar.getInstance();
        int m = c.get(Calendar.HOUR_OF_DAY) * 60 + c.get(Calendar.MINUTE);
        if (m >= 1080) return "midnight";
        if (m >= 360 && m < 480) return "8:00 AM";
        return "6:00 PM";
    }
}
`;

const SERVICE = `package ${PKG};

import android.accessibilityservice.AccessibilityService;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

public class BlockerService extends AccessibilityService {

    /** Screens where an app can be uninstalled / this service switched off. */
    private static final Set<String> GUARDED = new HashSet<>(Arrays.asList(
        "com.android.settings",
        "com.android.packageinstaller",
        "com.google.android.packageinstaller",
        "com.google.android.permissioncontroller",
        "com.android.permissioncontroller",
        "com.samsung.android.packageinstaller",
        "com.miui.securitycenter",
        "com.miui.packageinstaller",
        "com.coloros.safecenter",
        "com.oplus.safecenter",
        "com.vivo.settings",
        "com.android.vending"
    ));

    private long lastBlock = 0;
    private long lastGuardScan = 0;

    @Override
    public void onCreate() {
        super.onCreate();
        Schedule.installCrashLog(getApplicationContext());
    }

    private void goForeground() {
        try {
            if (android.os.Build.VERSION.SDK_INT >= 34) return;
            String id = "blocker_keep";
            android.app.Notification.Builder b;
            if (android.os.Build.VERSION.SDK_INT >= 26) {
                android.app.NotificationManager nm =
                    (android.app.NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                android.app.NotificationChannel ch = new android.app.NotificationChannel(
                    id, " ", android.app.NotificationManager.IMPORTANCE_MIN);
                ch.setShowBadge(false);
                ch.setSound(null, null);
                nm.createNotificationChannel(ch);
                b = new android.app.Notification.Builder(this, id);
            } else {
                b = new android.app.Notification.Builder(this);
                b.setPriority(android.app.Notification.PRIORITY_MIN);
            }
            b.setSmallIcon(android.R.drawable.ic_menu_info_details)
             .setContentTitle(" ").setOngoing(true);
            startForeground(7, b.build());
        } catch (Throwable t) { Schedule.note(this, "FG", t); }
    }

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        goForeground();
        getSharedPreferences("blocker", Context.MODE_PRIVATE).edit()
            .putBoolean("connected", true).apply();
    }

    @Override
    public boolean onUnbind(Intent intent) {
        getSharedPreferences("blocker", Context.MODE_PRIVATE).edit()
            .putBoolean("connected", false).apply();
        return super.onUnbind(intent);
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        try { handle(event); } catch (Throwable t) { Schedule.note(this, "EVENT", t); }
    }

    private long adminAt = 0;
    private boolean adminCached = false;

    private boolean adminOn() {
        long now = System.currentTimeMillis();
        if (now - adminAt > 5000) {
            android.app.admin.DevicePolicyManager dpm =
                (android.app.admin.DevicePolicyManager) getSystemService(Context.DEVICE_POLICY_SERVICE);
            adminCached = dpm != null && dpm.isAdminActive(
                new android.content.ComponentName(this, AdminReceiver.class));
            adminAt = now;
        }
        return adminCached;
    }

    private void handle(AccessibilityEvent event) {
        if (event == null || event.getPackageName() == null) return;
        String pkg = event.getPackageName().toString();
        // Content changes are very frequent: only care about guarded system screens.
        if (event.getEventType() != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED
                && !GUARDED.contains(pkg)) return;
        SharedPreferences sp = getSharedPreferences("blocker", Context.MODE_PRIVATE);

        if (event.getEventType() == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED
                && !pkg.equals(getPackageName())) {
            String h = sp.getString("hist", "");
            String[] parts = h.isEmpty() ? new String[0] : h.split(",");
            StringBuilder nh = new StringBuilder();
            int from = Math.max(0, parts.length - 5);
            for (int k = from; k < parts.length; k++) nh.append(parts[k]).append(",");
            nh.append(pkg);
            sp.edit().putString("hist", nh.toString()).putString("lastPkg", pkg)
              .putInt("events", sp.getInt("events", 0) + 1).apply();
        }

        if (pkg.equals(getPackageName())) return;
        boolean locked = Schedule.isLockedNow();

        Set<String> blocked = sp.getStringSet("pkgs", new HashSet<String>());

        if (locked && blocked.contains(pkg)) {
            blockNow();
            return;
        }

        // Guard only after uninstall protection has been switched on,
        // so the activation screen itself can still be reached.
        if (GUARDED.contains(pkg) && adminOn()) {
            long now = System.currentTimeMillis();
            if (now - lastGuardScan < 300) return;
            lastGuardScan = now;
            guardScan();
            // settings pages fill in after the window opens: look again shortly
            android.os.Handler hd = new android.os.Handler(android.os.Looper.getMainLooper());
            hd.postDelayed(new Runnable() { public void run() { guardScan(); } }, 500);
            hd.postDelayed(new Runnable() { public void run() { guardScan(); } }, 1500);
        }
    }

    private void guardScan() {
        try {
            AccessibilityNodeInfo root = getRootInActiveWindow();
            if (root == null) return;
            CharSequence p = root.getPackageName();
            boolean hit = p != null && GUARDED.contains(p.toString()) && mentionsUs(root, 0);
            root.recycle();
            if (hit) blockNow();
        } catch (Throwable t) { Schedule.note(this, "GUARD", t); }
    }

    // Always protected: uninstalling / removing the admin / wiping the app.
    private static final String[] HARD = {
        "uninstall", "force stop", "deactivate", "clear data", "clear storage",
        "disable", "device admin", "admin app"
    };
    // Switching the blocker off: allowed for 15 seconds each time the page is opened.
    private static final String[] SOFT = { "turn off", "stop ", "use timed reader" };

    private boolean sawName, sawHard, sawSoft;

    private boolean mentionsUs(AccessibilityNodeInfo n, int depth) {
        sawName = false;
        sawHard = false;
        sawSoft = false;
        scan(n, 0);
        if (!sawName) return false;
        if (sawHard) return true;
        if (sawSoft) {
            // 15-second window each time the on/off page is opened
            long now = System.currentTimeMillis();
            if (now - lastSoftSeen > 30000) softSince = now;
            lastSoftSeen = now;
            return now - softSince > 15000;
        }
        return false;
    }

    private long softSince = 0, lastSoftSeen = 0;

    private void check(CharSequence t) {
        if (t == null) return;
        String x = t.toString().toLowerCase();
        if (x.contains("timed reader")) sawName = true;
        for (String d : HARD) if (x.contains(d)) { sawHard = true; break; }
        for (String d : SOFT) if (x.contains(d)) { sawSoft = true; break; }
    }

    private void scan(AccessibilityNodeInfo n, int depth) {
        if (n == null || depth > 30 || (sawName && sawHard)) return;
        check(n.getText());
        check(n.getContentDescription());
        for (int i = 0; i < n.getChildCount(); i++) {
            AccessibilityNodeInfo c = n.getChild(i);
            if (c != null) {
                scan(c, depth + 1);
                c.recycle();
                if (sawName && sawHard) return;
            }
        }
    }

    private void blockNow() {
        long now = System.currentTimeMillis();
        if (now - lastBlock < 600) return;
        lastBlock = now;
        SharedPreferences sp2 = getSharedPreferences("blocker", Context.MODE_PRIVATE);
        sp2.edit().putInt("blocks", sp2.getInt("blocks", 0) + 1).apply();
        boolean ok = performGlobalAction(GLOBAL_ACTION_HOME);
        sp2.edit().putBoolean("homeOk", ok).apply();
        android.widget.Toast.makeText(this, "Blocked until " + Schedule.untilText(), android.widget.Toast.LENGTH_SHORT).show();
        new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(new Runnable() {
            public void run() { performGlobalAction(GLOBAL_ACTION_HOME); }
        }, 350);
        // BlockActivity is no longer launched: starting it crashed the whole app
        // process on some devices, which also killed this service.
    }

    @Override
    public void onInterrupt() { }
}
`;

const BLOCK_ACTIVITY = `package ${PKG};

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.os.Bundle;
import android.view.Gravity;
import android.widget.LinearLayout;
import android.widget.TextView;

public class BlockActivity extends Activity {
    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(LinearLayout.VERTICAL);
        l.setGravity(Gravity.CENTER);
        l.setBackgroundColor(Color.parseColor("#0f1226"));
        l.setPadding(60, 60, 60, 60);

        TextView t = new TextView(this);
        t.setText("Blocked");
        t.setTextColor(Color.WHITE);
        t.setTextSize(34);
        t.setGravity(Gravity.CENTER);

        TextView s = new TextView(this);
        s.setText("Focus time. This app is locked until " + Schedule.untilText() + ".");
        s.setTextColor(Color.parseColor("#aab0d6"));
        s.setTextSize(17);
        s.setGravity(Gravity.CENTER);
        s.setPadding(0, 30, 0, 0);

        l.addView(t);
        l.addView(s);
        setContentView(l);
    }

    private void goHome() {
        Intent h = new Intent(Intent.ACTION_MAIN);
        h.addCategory(Intent.CATEGORY_HOME);
        h.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        startActivity(h);
        finish();
    }

    @Override
    public void onBackPressed() { goHome(); }

    @Override
    protected void onStop() {
        super.onStop();
        finish();
    }
}
`;

const ADMIN_RECEIVER = `package ${PKG};

import android.app.admin.DeviceAdminReceiver;

public class AdminReceiver extends DeviceAdminReceiver { }
`;

const PLUGIN = `package ${PKG};

import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.provider.Settings;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

@CapacitorPlugin(name = "Blocker")
public class BlockerPlugin extends Plugin {

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences("blocker", Context.MODE_PRIVATE);
    }

    private Set<String> saved() {
        return new HashSet<>(prefs().getStringSet("pkgs", new HashSet<String>()));
    }

    @PluginMethod
    public void getApps(PluginCall call) {
        PackageManager pm = getContext().getPackageManager();
        Intent main = new Intent(Intent.ACTION_MAIN, null);
        main.addCategory(Intent.CATEGORY_LAUNCHER);
        List<ResolveInfo> list = pm.queryIntentActivities(main, 0);
        final List<String[]> rows = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        for (ResolveInfo ri : list) {
            String p = ri.activityInfo.packageName;
            if (p.equals(getContext().getPackageName()) || !seen.add(p)) continue;
            rows.add(new String[] { ri.loadLabel(pm).toString(), p });
        }
        Collections.sort(rows, new Comparator<String[]>() {
            public int compare(String[] a, String[] b) { return a[0].compareToIgnoreCase(b[0]); }
        });
        JSArray arr = new JSArray();
        for (String[] r : rows) {
            JSObject o = new JSObject();
            o.put("name", r[0]);
            o.put("pkg", r[1]);
            arr.put(o);
        }
        JSObject res = new JSObject();
        res.put("apps", arr);
        call.resolve(res);
    }

    @PluginMethod
    public void getBlocked(PluginCall call) {
        JSArray arr = new JSArray();
        for (String s : saved()) arr.put(s);
        JSObject res = new JSObject();
        res.put("pkgs", arr);
        res.put("locked", Schedule.isLockedNow());
        call.resolve(res);
    }

    /** While a lock window is active the list can only grow, never shrink. */
    @PluginMethod
    public void setBlocked(PluginCall call) {
        JSArray arr = call.getArray("pkgs");
        Set<String> next = new HashSet<>();
        try {
            for (int i = 0; arr != null && i < arr.length(); i++) next.add(arr.getString(i));
        } catch (Exception e) { call.reject("bad list"); return; }
        boolean locked = Schedule.isLockedNow();
        next.addAll(saved()); // once added, an app can never be removed
        prefs().edit().putStringSet("pkgs", next).apply();
        JSArray out = new JSArray();
        for (String s : next) out.put(s);
        JSObject res = new JSObject();
        res.put("pkgs", out);
        res.put("locked", locked);
        call.resolve(res);
    }

    private boolean accessibilityOn() {
        String v = Settings.Secure.getString(getContext().getContentResolver(),
                Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
        if (v == null) return false;
        ComponentName me = new ComponentName(getContext(), BlockerService.class);
        for (String s : v.split(":")) {
            ComponentName c = ComponentName.unflattenFromString(s);
            if (c != null && c.equals(me)) return true;
        }
        return false;
    }

    private boolean adminOn() {
        DevicePolicyManager dpm = (DevicePolicyManager) getContext().getSystemService(Context.DEVICE_POLICY_SERVICE);
        return dpm != null && dpm.isAdminActive(new ComponentName(getContext(), AdminReceiver.class));
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject res = new JSObject();
        res.put("accessibility", accessibilityOn());
        res.put("admin", adminOn());
        res.put("locked", Schedule.isLockedNow());
        res.put("until", Schedule.untilText());
        SharedPreferences sp = prefs();
        res.put("connected", sp.getBoolean("connected", false));
        res.put("events", sp.getInt("events", 0));
        res.put("lastPkg", sp.getString("lastPkg", "none yet"));
        res.put("count", saved().size());
        res.put("err", sp.getString("err", "none"));
        res.put("hist", sp.getString("hist", ""));
        res.put("blocks", sp.getInt("blocks", 0));
        res.put("homeOk", sp.getBoolean("homeOk", false));
        java.util.Set<String> sv = saved();
        res.put("saved", android.text.TextUtils.join(",", sv));
        call.resolve(res);
    }

    @PluginMethod
    public void openAccessibility(PluginCall call) {
        Intent i = new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS);
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(i);
        call.resolve();
    }

    @PluginMethod
    public void openAppInfo(PluginCall call) {
        Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.parse("package:" + getContext().getPackageName()));
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(i);
        call.resolve();
    }

    /** Hide / show the status bar (clock, battery) while reading. */
    @PluginMethod
    public void immersive(final PluginCall call) {
        final boolean on = Boolean.TRUE.equals(call.getBoolean("on", false));
        getActivity().runOnUiThread(new Runnable() {
            public void run() {
                try {
                    android.view.Window w = getActivity().getWindow();
                    if (android.os.Build.VERSION.SDK_INT >= 30) {
                        android.view.WindowInsetsController c = w.getInsetsController();
                        if (c != null) {
                            if (on) {
                                c.hide(android.view.WindowInsets.Type.statusBars());
                                c.setSystemBarsBehavior(
                                    android.view.WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                            } else {
                                c.show(android.view.WindowInsets.Type.statusBars());
                            }
                        }
                    } else {
                        int f = on
                            ? (android.view.View.SYSTEM_UI_FLAG_FULLSCREEN
                               | android.view.View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY)
                            : android.view.View.SYSTEM_UI_FLAG_VISIBLE;
                        w.getDecorView().setSystemUiVisibility(f);
                    }
                } catch (Throwable t) { }
                call.resolve();
            }
        });
    }

    @PluginMethod
    public void requestAdmin(PluginCall call) {
        try {
        Intent i = new Intent(DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN);
        i.putExtra(DevicePolicyManager.EXTRA_DEVICE_ADMIN,
                new ComponentName(getContext(), AdminReceiver.class));
        i.putExtra(DevicePolicyManager.EXTRA_ADD_EXPLANATION,
                "Stops Timed Reader being uninstalled while the app is not locked down.");
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(i);
        call.resolve();
        } catch (Throwable t) { call.reject("admin: " + t); }
    }
}
`;

/* ------------------------------------------------------------------ */
/* Resources                                                           */
/* ------------------------------------------------------------------ */

const ACCESS_XML = `<?xml version="1.0" encoding="utf-8"?>
<accessibility-service xmlns:android="http://schemas.android.com/apk/res/android"
    android:accessibilityEventTypes="typeWindowStateChanged"
    android:accessibilityFeedbackType="feedbackGeneric"
    android:canRetrieveWindowContent="true"
    android:notificationTimeout="300"
    android:description="@string/blocker_service_desc" />
`;

const ADMIN_XML = `<?xml version="1.0" encoding="utf-8"?>
<device-admin xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-policies>
        <watch-login />
    </uses-policies>
</device-admin>
`;

const STRINGS = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <string name="blocker_service_desc">Blocks the apps you chose during your locked hours (6-8 AM and 6 PM-midnight).</string>
</resources>
`;

/* ------------------------------------------------------------------ */
/* Fixed signing key so new builds install OVER the old one            */
/* ------------------------------------------------------------------ */
if (fs.existsSync('debug.keystore')) {
  fs.copyFileSync('debug.keystore', path.join('android', 'debug.keystore'));
  const gp = path.join('android', 'app', 'build.gradle');
  let g = fs.readFileSync(gp, 'utf8');
  if (!g.includes('debug.keystore')) {
    g = g.replace(/android\s*\{/, 'android {\n    signingConfigs {\n        debug {\n            storeFile rootProject.file("debug.keystore")\n            storePassword "android"\n            keyAlias "androiddebugkey"\n            keyPassword "android"\n        }\n    }');
    fs.writeFileSync(gp, g);
    console.log('patched build.gradle for fixed signing key');
  }
} else {
  console.log('NOTE: no debug.keystore in repo root - using random signing key');
}

/* ------------------------------------------------------------------ */
/* Manifest                                                            */
/* ------------------------------------------------------------------ */

const MANIFEST_APP = `
        <activity android:name=".BlockActivity"
            android:exported="false"
            android:excludeFromRecents="true"
            android:launchMode="singleTask"
            android:theme="@android:style/Theme.DeviceDefault.NoActionBar" />

        <service android:name=".BlockerService"
            android:exported="true"
            android:label="Timed Reader Blocker"
            android:permission="android.permission.BIND_ACCESSIBILITY_SERVICE">
            <intent-filter>
                <action android:name="android.accessibilityservice.AccessibilityService" />
            </intent-filter>
            <meta-data android:name="android.accessibilityservice"
                android:resource="@xml/accessibility_config" />
        </service>

        <receiver android:name=".AdminReceiver"
            android:exported="true"
            android:permission="android.permission.BIND_DEVICE_ADMIN">
            <meta-data android:name="android.app.device_admin"
                android:resource="@xml/device_admin" />
            <intent-filter>
                <action android:name="android.app.action.DEVICE_ADMIN_ENABLED" />
            </intent-filter>
        </receiver>
`;
const MANIFEST_PERMS = `
    <uses-permission android:name="android.permission.QUERY_ALL_PACKAGES" />
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
`;

const manifestPath = path.join(ROOT, 'AndroidManifest.xml');
let mf = fs.readFileSync(manifestPath, 'utf8');
if (!mf.includes('BlockerService')) {
  if (!mf.includes('</application>') || !mf.includes('</manifest>')) {
    throw new Error('Unexpected AndroidManifest.xml layout');
  }
  mf = mf.replace('</application>', MANIFEST_APP + '    </application>');
  mf = mf.replace('</manifest>', MANIFEST_PERMS + '</manifest>');
  fs.writeFileSync(manifestPath, mf);
  console.log('patched manifest');
}

write(path.join(JAVA, 'MainActivity.java'), MAIN_ACTIVITY);
write(path.join(JAVA, 'Schedule.java'), SCHEDULE);
write(path.join(JAVA, 'BlockerService.java'), SERVICE);
write(path.join(JAVA, 'BlockActivity.java'), BLOCK_ACTIVITY);
write(path.join(JAVA, 'AdminReceiver.java'), ADMIN_RECEIVER);
write(path.join(JAVA, 'BlockerPlugin.java'), PLUGIN);
write(path.join(RES, 'xml', 'accessibility_config.xml'), ACCESS_XML);
write(path.join(RES, 'xml', 'device_admin.xml'), ADMIN_XML);
write(path.join(RES, 'values', 'blocker_strings.xml'), STRINGS);
console.log('Blocker injected.');
