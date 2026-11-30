package com.agentremote;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ComponentName;
import android.content.Intent;
import android.content.ServiceConnection;
import android.media.projection.MediaProjectionConfig;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.Switch;
import android.widget.TextView;
import org.json.JSONObject;
import java.util.Locale;

public final class PhoneControlActivity extends Activity {
    private static final int SHARE_SCREEN = 57;
    private static final int ARM_SCREEN = 58;
    static final String CONFIG = "phone_config";
    private PhoneProjectionService service;
    private String choosingFor;
    private Long choosingDuration;
    private TextView status;
    private Button setup, ready, own, accept, reject, stop, resumeArmed;
    private Switch armed;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable clock = new Runnable() {
        @Override public void run() { renderStatus(); main.postDelayed(this, 1000); }
    };

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        if (saved != null) {
            choosingFor = saved.getString("choosingFor");
            if (saved.containsKey("choosingDuration")) choosingDuration = saved.getLong("choosingDuration");
        }
        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        int inset = Math.round(24 * getResources().getDisplayMetrics().density);
        column.setPadding(inset, inset, inset, inset);
        TextView heading = new TextView(this);
        heading.setText("手机控制");
        heading.setTextSize(26);
        column.addView(heading);
        status = new TextView(this);
        status.setPadding(0, inset / 2, 0, inset / 2);
        status.setTextSize(16);
        column.addView(status);
        setup = button(column, "前往无障碍设置", () -> startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)));
        armed = new Switch(this);
        armed.setText("允许远程控制");
        armed.setFilterTouchesWhenObscured(true);
        armed.setOnClickListener(view -> {
            if (service == null) return;
            if (service.armed()) service.finish("远控授权已关闭。");
            else chooseDuration();
            render();
        });
        column.addView(armed);
        resumeArmed = button(column, "重新授权屏幕共享", () -> requestArmedShare(0));
        ready = button(column, "设为可被控", () -> {
            if (service != null) service.waitForController(getIntent().getStringExtra(CONFIG), false);
        });
        own = button(column, "在本机进入会话", () -> {
            if (service != null) service.requestOwnConversation(getIntent().getStringExtra(CONFIG));
        });
        accept = button(column, "允许看屏和操作", this::share);
        reject = button(column, "拒绝", () -> { if (service != null) service.reject(service.request()); });
        stop = button(column, "停止远控", () -> { if (service != null) service.finish("远控已停止。"); });
        setContentView(column);
        bindService(new Intent(this, PhoneProjectionService.class), binding, BIND_AUTO_CREATE);
        render();
    }

    private final ServiceConnection binding = new ServiceConnection() {
        @Override public void onServiceConnected(ComponentName name, IBinder binder) {
            service = ((PhoneProjectionService.LocalBinder) binder).service();
            service.onChange(PhoneControlActivity.this::render);
            update();
        }
        @Override public void onServiceDisconnected(ComponentName name) { service = null; render(); }
    };

    private Button button(LinearLayout container, String label, Runnable action) {
        Button button = new Button(this);
        button.setText(label);
        button.setOnClickListener(view -> action.run());
        container.addView(button);
        return button;
    }

    @Override protected void onResume() { super.onResume(); update(); }
    @Override protected void onStart() { super.onStart(); main.post(clock); }
    @Override protected void onStop() { main.removeCallbacks(clock); super.onStop(); }

    private void update() {
        if (service != null) service.resumeFromChat(getIntent().getStringExtra(CONFIG));
        render();
    }

    private void render() {
        if (status == null) return;
        JSONObject target = service == null ? null : service.takeConversation();
        if (target != null) {
            startActivity(new Intent(this, MainActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP)
                    .putExtra("phoneConversation", true)
                    .putExtra("computer", target.optString("computer"))
                    .putExtra("win", target.optString("win"))
                    .putExtra("windowId", target.optString("windowId"))
                    .putExtra("threadId", target.optString("threadId")));
            finish();
            return;
        }
        boolean accessible = PhoneAccessibilityService.current() != null;
        boolean online = service != null && service.connected();
        boolean isArmed = service != null && service.armed();
        boolean pending = service != null && service.request() != null && !service.accepted();
        renderStatus();
        setup.setVisibility(accessible || service != null && service.accepted() ? View.GONE : View.VISIBLE);
        armed.setChecked(isArmed);
        armed.setEnabled(service != null && (isArmed || !online && accessible && choosingDuration == null));
        resumeArmed.setVisibility(isArmed && accessible && !service.accepted() ? View.VISIBLE : View.GONE);
        resumeArmed.setEnabled(choosingDuration == null);
        ready.setVisibility(accessible && !online && !isArmed ? View.VISIBLE : View.GONE);
        ready.setEnabled(service != null);
        own.setVisibility(accessible && !pending && !isArmed && (service == null || !service.accepted()) ? View.VISIBLE : View.GONE);
        own.setEnabled(service != null);
        accept.setVisibility(pending ? View.VISIBLE : View.GONE);
        accept.setText(service != null && service.resuming() ? "重新授权屏幕共享" : "允许看屏和操作");
        accept.setEnabled(choosingFor == null);
        reject.setVisibility(pending ? View.VISIBLE : View.GONE);
        stop.setVisibility(online || isArmed ? View.VISIBLE : View.GONE);
        stop.setText(isArmed ? "立即停止" : "停止远控");
    }

    private void renderStatus() {
        if (service != null && service.armed()) {
            long seconds = service.remainingSeconds();
            status.setText(String.format(Locale.ROOT, "%s\n剩余 %02d:%02d:%02d", service.armedStatus(), seconds / 3600, seconds % 3600 / 60, seconds % 60));
        } else if (PhoneAccessibilityService.current() == null && (service == null || !service.connected()))
            status.setText("启用 Remote Agent 无障碍操作后，电脑才可以点击、滚动和输入文字。");
        else status.setText(service == null ? "正在准备手机远控…" : service.status());
    }

    private void chooseDuration() {
        if (!service.canArm()) return;
        long[] durations = {PhoneProjectionService.ARM_HALF_HOUR_MS, PhoneProjectionService.ARM_TWO_HOURS_MS};
        int[] selected = {1};
        new AlertDialog.Builder(this).setTitle("远程控制有效期")
                .setSingleChoiceItems(new String[]{"30 分钟", "2 小时"}, selected[0],
                        (dialog, choice) -> selected[0] = choice)
                .setNegativeButton("取消", null)
                .setPositiveButton("继续", (dialog, button) -> requestArmedShare(durations[selected[0]]))
                .show();
    }

    private void requestArmedShare(long duration) {
        if (service == null || choosingDuration != null || !service.canArm() ||
                (duration == 0 ? !service.armed() || service.accepted() : service.connected())) return;
        choosingDuration = duration;
        requestCapture(ARM_SCREEN);
    }

    private void share() {
        if (service == null || choosingFor != null || choosingDuration != null || PhoneAccessibilityService.current() == null) return;
        choosingFor = service.request();
        if (choosingFor == null) return;
        requestCapture(SHARE_SCREEN);
    }

    private void requestCapture(int requestCode) {
        MediaProjectionManager manager = getSystemService(MediaProjectionManager.class);
        Intent capture = Build.VERSION.SDK_INT >= 34
                ? manager.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
                : manager.createScreenCaptureIntent();
        startActivityForResult(capture, requestCode);
        render();
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == ARM_SCREEN) {
            Long duration = choosingDuration;
            choosingDuration = null;
            if (service != null && duration != null && result == RESULT_OK && data != null)
                service.confirmArmed(getIntent().getStringExtra(CONFIG), duration, data);
            render();
            return;
        }
        if (request != SHARE_SCREEN) return;
        String id = choosingFor;
        choosingFor = null;
        if (service != null) {
            if (result == RESULT_OK && data != null) service.confirm(id, data);
            else service.reject(id);
        }
        render();
    }

    @Override protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putString("choosingFor", choosingFor);
        if (choosingDuration != null) state.putLong("choosingDuration", choosingDuration);
    }

    @Override protected void onDestroy() {
        if (service != null) service.onChange(null);
        unbindService(binding);
        super.onDestroy();
    }
}
