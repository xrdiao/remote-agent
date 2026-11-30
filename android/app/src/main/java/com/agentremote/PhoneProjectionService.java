package com.agentremote;

import android.app.Activity;
import android.accessibilityservice.AccessibilityService;
import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.HardwareBuffer;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Binder;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.DisplayMetrics;
import android.util.Base64;
import android.util.Log;
import android.view.Display;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.URI;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

public final class PhoneProjectionService extends Service {
    private static final String START = "com.agentremote.PHONE_START", STOP = "com.agentremote.PHONE_STOP";
    private static final String START_ARMED = "com.agentremote.PHONE_START_ARMED";
    private static final String CHANNEL = "phone-control";
    private static final String TAG = "RA.PhoneControl";
    private static final int NOTIFICATION = 7302, MAX_FRAME = 512 * 1024;
    static final long ARM_HALF_HOUR_MS = 1_800_000L, ARM_TWO_HOURS_MS = 7_200_000L;
    private static final MediaType JSON = MediaType.get("application/json");
    private static PhoneProjectionService sharing;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final OkHttpClient http = new OkHttpClient.Builder().connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(12, TimeUnit.SECONDS).pingInterval(12, TimeUnit.SECONDS)
            .followRedirects(false).followSslRedirects(false).build();
    private final IBinder binder = new LocalBinder();
    private JSONObject config;
    private JSONObject conversation;
    private URI relay;
    private Call ticketRequest;
    private final PhoneLink link = new PhoneLink();
    private String requested, controllerName, status = "将手机设为可被控后，从电脑浏览器发起连接。";
    private Runnable onChange;
    private boolean sharingAccepted, treeQueued, receiverRegistered, agent;
    private boolean online, openOwnConversation, conversationFailed;
    private boolean resumable;
    private boolean armed, armRegistered;
    private long armDuration, armDeadline;
    private String armedState = "disarmed";
    private final Runnable expire = () -> finish("远控授权已过期。");
    private int reconnectDelay = 500;
    private final Runnable reconnect = () -> requestLink(true);
    private volatile boolean live;
    private volatile boolean framesReady;
    private int treeRevision, screenRevision;
    private volatile Geometry geometry;
    private MediaProjection projection;
    private VirtualDisplay virtualDisplay;
    private DisplayManager displays;
    private HandlerThread captureThread;
    private Handler capture;
    private ImageReader imageReader;
    private long lastFrameAt;

    final class LocalBinder extends Binder { PhoneProjectionService service() { return PhoneProjectionService.this; } }
    private record Geometry(int revision, int width, int height, int imageWidth, int imageHeight, int rotation) {}

    @Override public IBinder onBind(Intent intent) { return binder; }
    String status() { return status; }
    String request() { return online && !armed ? requested : null; }
    boolean connected() { return config != null; }
    boolean resuming() { return resumable; }
    boolean accepted() { return sharingAccepted; }
    boolean armed() { return armed; }
    long remainingSeconds() { return Math.max(0L, (armDeadline - SystemClock.elapsedRealtime() + 999L) / 1000L); }
    String armedStatus() { return armedLabel() + " · " + (controllerName == null ? "暂无控制端" : controllerName); }
    void onChange(Runnable listener) { onChange = listener; }
    void change(String value) { status = value; if (onChange != null) onChange.run(); }

    JSONObject takeConversation() {
        JSONObject target = conversation;
        conversation = null;
        return target;
    }

    void requestOwnConversation(String payload) {
        if (armed) return;
        if (connected()) {
            if (online && requested == null) send(packet("type", "self"));
        } else waitForController(payload, true);
    }

    void waitForController(String payload, boolean ownConversation) {
        connect(payload, ownConversation, null);
    }

    void resumeFromChat(String payload) {
        String session = payload == null ? "" : readSession(payload);
        if (!session.isEmpty()) connect(payload, false, session);
    }

    private String readSession(String payload) {
        try { return new JSONObject(payload).optString("session"); }
        catch (JSONException error) { return ""; }
    }

    private void connect(String payload, boolean ownConversation, String session) {
        if (connected()) return;
        if (PhoneAccessibilityService.current() == null) { change("请先在系统设置中启用 Remote Agent 无障碍操作。"); return; }
        openOwnConversation = ownConversation;
        try {
            config = new JSONObject(payload);
            relay = URI.create(config.getString("relay"));
            if (!"https".equalsIgnoreCase(relay.getScheme()) || relay.getHost() == null || relay.getUserInfo() != null ||
                    relay.getQuery() != null || relay.getFragment() != null ||
                    !(relay.getPath().isEmpty() || "/".equals(relay.getPath()))) throw new IOException("需要 HTTPS 中继地址");
            requested = session;
            resumable = session != null;
            change("正在连接中继…");
            requestLink(resumable);
        } catch (Exception error) { finish("无法使用当前配对连接手机远控。"); }
    }

    private void requestLink(boolean resume) {
        if (config == null || ticketRequest != null || link.control != null) return;
        try {
            String path = "/api/phone";
            byte[] body = (resume ? packet("role", "resume", "session", requested) : packet("role", "host"))
                    .getBytes(StandardCharsets.UTF_8);
            Request request = new Request.Builder().url(relay.resolve(path).toString())
                    .header("Authorization", "Bearer " + config.getString("token"))
                    .header("x-ra-proof", EntryAuth.proof(config, "POST", path, body))
                    .post(RequestBody.create(body, JSON)).build();
            ticketRequest = http.newCall(request);
            Call waiting = ticketRequest;
            waiting.enqueue(new Callback() {
                @Override public void onFailure(Call call, IOException error) {
                    main.post(() -> linkFailed(waiting, resume, 0));
                }
                @Override public void onResponse(Call call, Response response) {
                    try (response) {
                        if (!response.isSuccessful()) {
                            main.post(() -> linkFailed(waiting, resume, response.code()));
                            return;
                        }
                        JSONObject result = new JSONObject(response.body().string());
                        String ticket = result.getString("ticket");
                        main.post(() -> {
                            if (ticketRequest != waiting) return;
                            ticketRequest = null;
                            link.control = openSocket(ticket, false);
                        });
                    } catch (Exception error) {
                        main.post(() -> linkFailed(waiting, resume, response.code()));
                    }
                }
            });
        } catch (Exception error) { finish("无法使用当前配对连接手机远控。"); }
    }

    private void linkFailed(Call waiting, boolean resume, int code) {
        if (ticketRequest != waiting) return;
        ticketRequest = null;
        if (resume && (code == 0 || code == 429 || code >= 500)) {
            Log.i(TAG, "Resume ticket request failed (" + code + ")");
            retryLink();
        } else finish(code == 410 ? "手机远控已结束，请重新发起。" : "无法连接中继。请检查配对和网络。");
    }

    private void retryLink() {
        main.removeCallbacks(reconnect);
        change("手机正在重连中继…");
        main.postDelayed(reconnect, reconnectDelay);
        reconnectDelay = Math.min(8000, reconnectDelay * 2);
    }

    private WebSocket openSocket(String ticket, boolean video) {
        String destination = "wss://" + relay.getRawAuthority() + "/phone";
        Request request = new Request.Builder().url(destination).build();
        int generation = link.generation;
        return http.newWebSocket(request, new WebSocketListener() {
            private final AtomicBoolean closing = new AtomicBoolean();

            @Override public void onOpen(WebSocket socket, Response response) {
                main.post(() -> {
                    if (closing.get() || !link.current(socket, video, generation)) return;
                    socket.send(video ? packet("type", "hello", "ticket", ticket)
                            : packet("type", "hello", "ticket", ticket, "agentVersion", 3, "capture", sharingAccepted, "armed", armed));
                });
            }
            @Override public void onMessage(WebSocket socket, String text) {
                if (!video) main.post(() -> {
                    if (!link.current(socket, false, generation)) return;
                    try { receive(new JSONObject(text)); }
                    catch (JSONException error) { finish("中继返回了无效的远控消息。"); }
                });
            }
            @Override public void onClosing(WebSocket socket, int code, String reason) {
                socket.close(code, null);
                connectionEnded(socket, code, "closed");
            }
            @Override public void onClosed(WebSocket socket, int code, String reason) { connectionEnded(socket, code, "closed"); }
            @Override public void onFailure(WebSocket socket, Throwable error, Response response) {
                connectionEnded(socket, response == null ? 0 : response.code(), error.getClass().getSimpleName());
            }
            private void connectionEnded(WebSocket socket, int code, String reason) {
                if (closing.compareAndSet(false, true)) disconnected(socket, video, generation, code, reason);
            }
        });
    }

    private void disconnected(WebSocket socket, boolean video, int generation, int code, String reason) {
        main.post(() -> {
            if (!link.current(socket, video, generation)) return;
            Log.i(TAG, (video ? "Screen" : "Control") + " connection ended (" + code + ", " + reason + ")");
            if (code == 4004) {
                finish("远控已结束。");
                return;
            }
            if (!resumable || code == 4003 || code == 401 || code == 403) {
                finish("连接已断开，手机远控已停止。");
                return;
            }
            live = false;
            online = false;
            if (armed) { armedState = "paused"; controllerName = null; }
            framesReady = false;
            cancelTree();
            link.close();
            retryLink();
        });
    }

    private void receive(JSONObject message) throws JSONException {
        switch (message.getString("type")) {
            case "online" -> {
                online = true;
                if (armed) {
                    if (message.optInt("armedVersion") != 3 || !armedReady()) {
                        finish("无法建立受保护的远控授权。");
                        return;
                    }
                    armRegistered = true;
                    send(packet("type", "arm", "durationMs", armDuration, "version", 3));
                    startArmedCapture(false);
                    return;
                }
                if (openOwnConversation) {
                    openOwnConversation = false;
                    send(packet("type", "self"));
                }
                change("等待已配对设备请求控制。");
            }
            case "request" -> {
                if (armed) return;
                online = true;
                requested = message.getString("id");
                controllerName = message.getString("name");
                if (message.optBoolean("resume")) {
                    reconnectDelay = 500;
                    // The system may already have granted this capture just before the connection was lost.
                    if (sharingAccepted) send(packet("type", "accept", "id", requested));
                    else change("需要重新授权屏幕共享，确认后继续原会话。");
                } else change(controllerName + " 请求控制手机。");
            }
            case "started" -> {
                if (armed) return;
                if (!sharingAccepted || projection == null) { finish("屏幕共享尚未授权。"); return; }
                online = resumable = true;
                link.media = openSocket(message.getString("ticket"), true);
                agent = message.optBoolean("agent");
                live = true;
                refreshGeometry();
                PhoneAccessibilityService access = PhoneAccessibilityService.current();
                if (access != null) access.invalidate();
                sendGeometry();
                publishTree();
            }
            case "framesReady" -> {
                if (armed || !live || capture == null) return;
                reconnectDelay = 500;
                framesReady = true;
                ImageReader reader = imageReader;
                Geometry current = geometry;
                capture.post(() -> frame(reader, current));
                change("手机远控已连接。");
            }
            case "armedStatus" -> {
                if (!armed || !armRegistered) return;
                String state = message.optString("state");
                if (!"armed".equals(state) && !"paused".equals(state) && !"active".equals(state)) return;
                armedState = sharingAccepted ? state : "paused";
                String session = message.optString("session");
                if (!session.isEmpty()) { requested = session; resumable = true; }
                JSONObject controller = message.optJSONObject("controller");
                controllerName = "active".equals(armedState) && controller != null ? controller.optString("label") : null;
                if (sharingAccepted) change(armedLabel());
            }
            case "armedResume" -> {
                if (!armed || !armRegistered) return;
                online = true;
                reconnectDelay = 500;
                if (sharingAccepted) startArmedCapture(false);
            }
            case "action" -> handleAction(message);
            case "conversation" -> {
                if (armed) return;
                conversation = message.getJSONObject("target");
                change("手机控制会话已就绪。");
            }
            case "conversationError" -> {
                conversationFailed = true;
                change("无法创建手机控制会话：" + message.optString("message"));
            }
            case "ended" -> {
                if (armed || sharingAccepted || resumable) finish(conversationFailed ? status : "远控已结束。");
                else {
                    requested = null;
                    controllerName = null;
                    change("等待已配对设备请求控制。");
                }
            }
        }
    }

    void reject(String id) {
        if (id == null || !id.equals(requested) || sharingAccepted) return;
        send(packet("type", "reject", "id", id));
    }

    void confirm(String id, Intent permission) {
        if (permission == null || id == null || !id.equals(requested) || sharingAccepted) return;
        Intent intent = new Intent(this, PhoneProjectionService.class).setAction(START)
                .putExtra("request", id).putExtra("projection", permission);
        startProjectionService(intent);
    }

    boolean canArm() {
        return !locked() && PhoneAccessibilityService.current() != null;
    }

    void confirmArmed(String payload, long duration, Intent permission) {
        if (!canArm() || permission == null) return;
        if (duration == 0 ? !armed || !armRegistered || sharingAccepted || armExpired()
                : connected() || armed || !validArmDuration(duration)) return;
        startProjectionService(new Intent(this, PhoneProjectionService.class).setAction(START_ARMED)
                .putExtra("duration", duration).putExtra(PhoneControlActivity.CONFIG, payload).putExtra("projection", permission));
    }

    private void startProjectionService(Intent intent) {
        if (Build.VERSION.SDK_INT >= 26) startForegroundService(intent);
        else startService(intent);
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || STOP.equals(intent.getAction())) { finish("远控已停止。"); return START_NOT_STICKY; }
        String id = intent.getStringExtra("request");
        boolean armedStart = START_ARMED.equals(intent.getAction());
        long duration = intent.getLongExtra("duration", Long.MIN_VALUE);
        boolean resumeArm = armedStart && duration == 0;
        Intent permission = Build.VERSION.SDK_INT >= 33 ? intent.getParcelableExtra("projection", Intent.class)
                : intent.getParcelableExtra("projection");
        boolean valid = armedStart ? canArm() && (resumeArm ? armed && armRegistered && !armExpired()
                : !armed && !connected() && validArmDuration(duration))
                : START.equals(intent.getAction()) && !armed && id != null && id.equals(requested);
        if (!valid || sharingAccepted ||
                permission == null || locked() || PhoneAccessibilityService.current() == null) {
            if (!sharingAccepted) finish("屏幕共享权限已失效，请重新发起。");
            return START_NOT_STICKY;
        }
        try {
            if (armedStart && !resumeArm) {
                armed = true;
                armDuration = duration;
                armedState = "paused";
                armDeadline = SystemClock.elapsedRealtime() + duration;
                main.postDelayed(expire, duration);
            }
            if (Build.VERSION.SDK_INT >= 29) startForeground(NOTIFICATION, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
            else startForeground(NOTIFICATION, notification());
            MediaProjectionManager manager = getSystemService(MediaProjectionManager.class);
            projection = manager.getMediaProjection(Activity.RESULT_OK, permission);
            if (projection == null) throw new IllegalStateException("projection missing");
            MediaProjection current = projection;
            projection.registerCallback(new MediaProjection.Callback() {
                @Override public void onStop() { if (projection == current) pauseProjection("system", "系统已停止共享屏幕。请重新授权。"); }
            }, main);
            captureThread = new HandlerThread("Remote Agent phone frames");
            captureThread.start();
            capture = new Handler(captureThread.getLooper());
            displays = getSystemService(DisplayManager.class);
            displays.registerDisplayListener(displayChanges, main);
            IntentFilter screenOff = new IntentFilter(Intent.ACTION_SCREEN_OFF);
            if (Build.VERSION.SDK_INT >= 33) registerReceiver(screenLock, screenOff, Context.RECEIVER_NOT_EXPORTED);
            else registerReceiver(screenLock, screenOff);
            receiverRegistered = true;
            resize();
            sharingAccepted = true;
            sharing = this;
            if (resumeArm) main.removeCallbacks(screenCheck);
            main.post(screenCheck);
            if (!armedStart) {
                send(packet("type", "accept", "id", id));
                change("屏幕共享已授权，正在连接电脑。");
            } else if (resumeArm) startArmedCapture(true);
            else connect(intent.getStringExtra(PhoneControlActivity.CONFIG), false, null);
        } catch (RuntimeException error) { finish("无法启动 Android 屏幕共享。"); }
        return START_NOT_STICKY;
    }

    private void startArmedCapture(boolean resume) {
        if (!armedReady()) { finish("远控授权条件已失效。"); return; }
        if (resume) send(packet("type", "projectionReady"));
        live = agent = true;
        sendGeometry();
        publishTree(true);
    }

    private static boolean validArmDuration(long duration) {
        return duration == ARM_HALF_HOUR_MS || duration == ARM_TWO_HOURS_MS;
    }

    private boolean armExpired() { return SystemClock.elapsedRealtime() >= armDeadline; }

    private boolean armedReady() {
        return armed && sharingAccepted && projection != null && !armExpired() &&
                !locked() && PhoneAccessibilityService.current() != null;
    }

    private String armedLabel() {
        return switch (armedState) {
            case "active" -> "控制中";
            case "armed" -> "远控已就绪";
            default -> "远控已暂停";
        };
    }

    private Notification notification() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26) manager.createNotificationChannel(new NotificationChannel(CHANNEL, "手机远控", NotificationManager.IMPORTANCE_LOW));
        PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, PhoneProjectionService.class).setAction(STOP),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
        return builder.setSmallIcon(R.drawable.ic_notify).setContentTitle("Remote Agent 正在共享屏幕")
                .setContentText(armed ? "限时手机控制" : controllerName + " 正在连接此手机").setOngoing(true)
                .addAction(new Notification.Action.Builder(null, "停止远控", stop).build()).build();
    }

    private final DisplayManager.DisplayListener displayChanges = new DisplayManager.DisplayListener() {
        @Override public void onDisplayAdded(int id) {}
        @Override public void onDisplayRemoved(int id) {}
        @Override public void onDisplayChanged(int id) {
            if (id != Display.DEFAULT_DISPLAY || projection == null) return;
            try { resize(); } catch (RuntimeException error) { pauseProjection("display", "无法更新屏幕尺寸。请重新授权。"); }
        }
    };
    private final BroadcastReceiver screenLock = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) { pauseProjection("locked", "手机已锁屏。解锁后可重新授权。"); }
    };

    private final Runnable screenCheck = new Runnable() {
        @Override public void run() {
            if (armed && armExpired()) { finish("远控授权已过期。"); return; }
            if (sharingAccepted && locked()) pauseProjection("locked", "手机已锁屏。解锁后可重新授权。");
            else if (sharingAccepted || armed) main.postDelayed(this, 500);
        }
    };

    private void refreshGeometry() {
        Geometry current = geometry;
        ImageReader reader = imageReader;
        if (current == null || reader == null) return;
        Geometry next = new Geometry(++screenRevision, current.width, current.height, current.imageWidth, current.imageHeight, current.rotation);
        geometry = next;
        reader.setOnImageAvailableListener(source -> { if (armed) discardFrame(source); else frame(source, next); }, capture);
    }

    private void resize() {
        Display display = displays.getDisplay(Display.DEFAULT_DISPLAY);
        DisplayMetrics metrics = new DisplayMetrics();
        display.getRealMetrics(metrics);
        int w = metrics.widthPixels, h = metrics.heightPixels, rotation = display.getRotation();
        Geometry old = geometry;
        if (old != null && old.width == w && old.height == h && old.rotation == rotation) return;
        float scale = Math.min(1f, 960f / Math.max(w, h));
        Geometry next = new Geometry(++screenRevision, w, h, Math.round(w * scale), Math.round(h * scale), rotation);
        ImageReader previous = imageReader;
        imageReader = ImageReader.newInstance(next.imageWidth, next.imageHeight, PixelFormat.RGBA_8888, 2);
        imageReader.setOnImageAvailableListener(source -> { if (armed) discardFrame(source); else frame(source, next); }, capture);
        geometry = next;
        if (virtualDisplay == null) {
            virtualDisplay = projection.createVirtualDisplay("Remote Agent", next.imageWidth, next.imageHeight, metrics.densityDpi,
                    DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, imageReader.getSurface(), null, capture);
        } else {
            virtualDisplay.resize(next.imageWidth, next.imageHeight, metrics.densityDpi);
            virtualDisplay.setSurface(imageReader.getSurface());
        }
        if (previous != null) capture.post(previous::close);
        if (live) sendGeometry();
    }

    private void sendGeometry() {
        Geometry current = geometry;
        if (current != null) send(packet("type", "screen", "revision", current.revision, "width", current.width, "height", current.height));
    }

    private void frame(ImageReader reader, Geometry captured) {
        if (!framesReady) return;
        try (Image image = reader.acquireLatestImage()) {
            WebSocket socket = link.media;
            long now = SystemClock.elapsedRealtime();
            if (image == null || !live || captured != geometry || socket == null || socket.queueSize() > 0 || now - lastFrameAt < 100) return;
            lastFrameAt = now;
            Image.Plane plane = image.getPlanes()[0];
            int width = image.getWidth(), height = image.getHeight();
            int paddedWidth = plane.getRowStride() / plane.getPixelStride();
            Bitmap padded = Bitmap.createBitmap(paddedWidth, height, Bitmap.Config.ARGB_8888);
            Bitmap cropped = padded;
            try {
                padded.copyPixelsFromBuffer(plane.getBuffer());
                if (paddedWidth != width) cropped = Bitmap.createBitmap(padded, 0, 0, width, height);
                ByteArrayOutputStream encoded = new ByteArrayOutputStream();
                cropped.compress(Bitmap.CompressFormat.JPEG, 62, encoded);
                if (!live || captured != geometry || socket != link.media || encoded.size() > MAX_FRAME - 4 || locked()) return;
                byte[] bytes = ByteBuffer.allocate(encoded.size() + 4).putInt(captured.revision).put(encoded.toByteArray()).array();
                socket.send(ByteString.of(bytes));
            } finally {
                if (cropped != padded) cropped.recycle();
                padded.recycle();
            }
        } catch (IllegalStateException ignored) {
            // ImageReader can be closed while releasing a display or switching its size.
        }
    }

    private void discardFrame(ImageReader reader) {
        // Full-display pixels cannot be tied to an attested foreground window.
        try (Image ignored = reader.acquireLatestImage()) {
        } catch (IllegalStateException ignored) {
            // ImageReader can be closed while releasing a display or switching its size.
        }
    }

    static void accessibilityChanged() {
        PhoneProjectionService service = sharing;
        if (service == null) return;
        if (PhoneAccessibilityService.current() == null) service.pauseProjection("accessibility", "无障碍服务已关闭。启用后可重新授权。");
        else service.scheduleTree();
    }

    static void accessibilityInterrupted() {
        PhoneProjectionService service = sharing;
        if (service != null && service.armed)
            service.pauseProjection("accessibility", "无障碍操作已中断。请重新授权。");
    }

    private final Runnable publishQueuedTree = () -> { treeQueued = false; publishTree(); };

    private void scheduleTree() {
        if (!live || treeQueued) return;
        treeQueued = true;
        main.postDelayed(publishQueuedTree, 120);
    }

    private void cancelTree() {
        main.removeCallbacks(publishQueuedTree);
        treeQueued = false;
    }

    private void publishTree() { publishTree(false); }

    private int publishTree(boolean force) {
        PhoneAccessibilityService access = PhoneAccessibilityService.current();
        if (!live || access == null) return 0;
        if (locked()) { pauseProjection("locked", "手机已锁屏。解锁后可重新授权。"); return 0; }
        try {
            JSONObject tree = access.snapshot(treeRevision + 1, agent, force, armed);
            if (tree != null) { treeRevision++; send(tree.toString()); return treeRevision; }
        }
        catch (JSONException error) { pauseProjection("accessibility", "无法读取 Android 控件。请重新授权。"); }
        return 0;
    }

    private boolean locked() {
        return !getSystemService(PowerManager.class).isInteractive() || getSystemService(KeyguardManager.class).isKeyguardLocked();
    }
    private void handleAction(JSONObject message) throws JSONException {
        if (!live) return;
        if (armed && armExpired()) { finish("远控授权已过期。"); return; }
        long id = message.getLong("id");
        if (id <= 0 || link.isPending(id)) return;
        String previous = link.reply(id);
        if (previous != null) { send(previous); return; }
        PhoneLink.Action action = link.begin(id);
        if (action == null) {
            send(packet("type", "ack", "id", id, "ok", false, "reason", "outcomeUnknown"));
            return;
        }
        if (locked()) {
            ack(action, false, armed ? "phone_paused_or_locked" : "locked");
            pauseProjection("locked", "手机已锁屏。解锁后可重新授权。");
            return;
        }
        PhoneAccessibilityService access = PhoneAccessibilityService.current();
        if (access == null) { pauseProjection("accessibility", "无障碍服务已关闭。启用后可重新授权。"); return; }
        String kind = message.getString("kind");
        if (access.gestureInProgress() && !"apps".equals(kind)) {
            ack(action, false, "busy");
            return;
        }
        switch (kind) {
            case "inspect" -> {
                int revision = publishTree(armed);
                if (!armed) ack(action, true, "");
                else if (revision > 0) sendAck(action, packet("type", "ack", "id", id, "ok", true, "treeRevision", revision));
            }
            case "snapshot" -> { if (armed) captureWindow(access, action); else ack(action, false, "unsupported"); }
            case "apps" -> {
                if (agent) sendAck(action, packet("type", "ack", "id", id, "ok", true, "apps", access.apps()));
                else ack(action, false, "unsupported");
            }
            case "launch" -> {
                String app = message.getString("app");
                if (armed && access.protectedControlSurface(app)) ack(action, false, "phone_sensitive_app_blocked");
                else ack(action, agent && access.launch(app), "unsupported");
            }
            case "system" -> ack(action, access.systemAction(message.getString("action")), "unsupported");
            case "node" -> ack(action, access.nodeAction(message.getInt("revision"), message.getInt("node"),
                    message.getString("action"), message.optString("text"), armed), "stale");
            case "gesture" -> {
                if (armed) { ack(action, false, "phone_secure_window_unverified"); return; }
                Geometry bounds = geometry;
                if (bounds == null || bounds.revision != message.getInt("revision") ||
                        displays.getDisplay(Display.DEFAULT_DISPLAY).getRotation() != bounds.rotation) { ack(action, false, "stale"); return; }
                if (agent && message.has("window") && !access.isActiveWindow(message.getInt("window"), message.getString("app"))) {
                    ack(action, false, "stale"); return;
                }
                boolean dispatched = access.gesture(coordinate(message, "x", bounds.width), coordinate(message, "y", bounds.height),
                        coordinate(message, "endX", bounds.width), coordinate(message, "endY", bounds.height),
                        message.getInt("duration"), ok -> ack(action, ok, ok ? "" : "outcomeUnknown"));
                if (!dispatched) ack(action, false, "unsupported");
            }
            default -> ack(action, false, "unsupported");
        }
    }

    private void captureWindow(PhoneAccessibilityService access, PhoneLink.Action action) {
        if (Build.VERSION.SDK_INT < 34) { ack(action, false, "phone_secure_window_unverified"); return; }
        PhoneAccessibilityService.Foreground before = access.foreground();
        if (before.reason() != null) { ack(action, false, before.reason()); return; }
        access.takeScreenshotOfWindow(before.window(), getMainExecutor(), new AccessibilityService.TakeScreenshotCallback() {
            @Override public void onSuccess(AccessibilityService.ScreenshotResult result) {
                try (HardwareBuffer buffer = result.getHardwareBuffer()) {
                    if (!armedReady() || !live || action.generation() != link.generation || !link.isPending(action.id())) return;
                    PhoneAccessibilityService.Foreground after = access.foreground();
                    if (!before.equals(after)) {
                        ack(action, false, after.reason() == null ? "stale" : after.reason());
                        return;
                    }
                    Bitmap hardware = Bitmap.wrapHardwareBuffer(buffer, result.getColorSpace());
                    if (hardware == null) { ack(action, false, "phone_secure_window_unverified"); return; }
                    Bitmap pixels = null, scaled = null;
                    try {
                        pixels = hardware.copy(Bitmap.Config.ARGB_8888, false);
                        if (pixels == null) { ack(action, false, "phone_secure_window_unverified"); return; }
                        float scale = Math.min(1f, 640f / Math.max(pixels.getWidth(), pixels.getHeight()));
                        scaled = Bitmap.createScaledBitmap(pixels, Math.max(1, Math.round(pixels.getWidth() * scale)),
                                Math.max(1, Math.round(pixels.getHeight() * scale)), true);
                        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                        if (!scaled.compress(Bitmap.CompressFormat.JPEG, 60, bytes) || bytes.size() > 90000) {
                            ack(action, false, "phone_secure_window_unverified");
                            return;
                        }
                        if (armedReady() && link.finish(action, packet("type", "ack", "id", action.id(), "ok", false, "reason", "stale")))
                            send(packet("type", "ack", "id", action.id(), "ok", true,
                                    "width", scaled.getWidth(), "height", scaled.getHeight(), "jpeg", Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)));
                    } finally {
                        if (scaled != null && scaled != pixels) scaled.recycle();
                        if (pixels != null) pixels.recycle();
                        hardware.recycle();
                    }
                } catch (RuntimeException error) { ack(action, false, "phone_secure_window_unverified"); }
            }

            @Override public void onFailure(int error) {
                ack(action, false, error == AccessibilityService.ERROR_TAKE_SCREENSHOT_SECURE_WINDOW
                        ? "phone_sensitive_screen_blocked" : "phone_secure_window_unverified");
            }
        });
    }

    private static float coordinate(JSONObject message, String name, int pixels) throws JSONException {
        return (float) (message.getDouble(name) * (pixels - 1));
    }
    private void ack(PhoneLink.Action action, boolean ok, String reason) {
        sendAck(action, packet("type", "ack", "id", action.id(), "ok", ok, "reason", reason));
    }
    private void sendAck(PhoneLink.Action action, String result) {
        if (!live || !link.finish(action, result)) return;
        send(result);
        scheduleTree();
    }
    private void send(String message) { if (link.control != null) link.control.send(message); }
    private static String packet(Object... fields) {
        JSONObject result = new JSONObject();
        try { for (int i = 0; i < fields.length; i += 2) result.put((String) fields[i], fields[i + 1]); }
        catch (JSONException error) { throw new IllegalArgumentException(error); }
        return result.toString();
    }

    private void releaseProjection() {
        live = false;
        link.abandonAction();
        cancelTree();
        agent = false;
        framesReady = false;
        sharingAccepted = false;
        main.removeCallbacks(screenCheck);
        if (sharing == this) sharing = null;
        PhoneAccessibilityService access = PhoneAccessibilityService.current();
        if (access != null) access.invalidate();
        if (receiverRegistered) { unregisterReceiver(screenLock); receiverRegistered = false; }
        if (displays != null) { displays.unregisterDisplayListener(displayChanges); displays = null; }
        if (virtualDisplay != null) { virtualDisplay.release(); virtualDisplay = null; }
        if (imageReader != null) { capture.post(imageReader::close); imageReader = null; }
        if (captureThread != null) { captureThread.quitSafely(); captureThread = null; }
        if (projection != null) { MediaProjection previous = projection; projection = null; previous.stop(); }
        geometry = null;
        if (!armed) stopForeground(STOP_FOREGROUND_REMOVE);
    }

    private void pauseProjection(String reason, String message) {
        if (!sharingAccepted) return;
        if (armed && ("system".equals(reason) || "accessibility".equals(reason))) { finish(message); return; }
        if (!resumable && !armRegistered) { finish(message); return; }
        Log.i(TAG, "Projection paused (" + reason + ")");
        send(packet("type", "projectionPaused", "reason", reason));
        releaseProjection();
        WebSocket video = link.media;
        link.media = null;
        if (video != null) video.close(1000, null);
        if (armed) {
            controllerName = null;
            armedState = "paused";
            main.post(screenCheck);
        }
        change(message);
    }

    void finish(String message) {
        if (config != null) Log.i(TAG, "Phone control ended: " + message);
        main.removeCallbacks(reconnect);
        main.removeCallbacks(expire);
        if (ticketRequest != null) { ticketRequest.cancel(); ticketRequest = null; }
        live = false;
        link.abandonAction();
        if (!armed || armRegistered) send(packet("type", "stop"));
        link.close();
        armed = armRegistered = false;
        armDuration = armDeadline = 0;
        armedState = "disarmed";
        releaseProjection();
        requested = null;
        controllerName = null;
        online = false;
        openOwnConversation = false;
        conversationFailed = false;
        conversation = null;
        config = null;
        resumable = false;
        reconnectDelay = 500;
        stopSelf();
        change(message);
    }

    @Override public void onDestroy() {
        onChange = null;
        finish("远控已停止。");
        super.onDestroy();
    }
}
