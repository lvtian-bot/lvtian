import android.app.UiAutomation;
import android.graphics.Rect;
import android.media.AudioManager;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.Looper;
import android.os.Parcel;
import android.view.accessibility.AccessibilityNodeInfo;
import java.lang.reflect.Field;
import org.json.JSONArray;
import org.json.JSONObject;

/** Snapshots the foreground window without waiting for an animated UI to become idle. */
public final class NativeUiProbe {
    public static void main(String[] args) throws Exception {
        if (args.length == 1 && args[0].equals("vibrate")) {
            setVibrate();
            return;
        }
        // The Android accessibility client also uses the process main looper.
        Looper.prepareMainLooper();
        HandlerThread callbacks = new HandlerThread("lvtian-ui-callbacks");
        callbacks.start();
        Class<?> connectionType = Class.forName("android.app.IUiAutomationConnection");
        Object connection = Class.forName("android.app.UiAutomationConnection").getConstructor().newInstance();
        UiAutomation automation = UiAutomation.class.getConstructor(Looper.class, connectionType)
                .newInstance(callbacks.getLooper(), connection);
        try {
            UiAutomation.class.getMethod("connect", int.class)
                    .invoke(automation, UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
            JSONArray nodes = new JSONArray();
            AccessibilityNodeInfo root = automation.getRootInActiveWindow();
            if (root != null) collect(nodes, root);
            System.out.println(nodes);
        } finally {
            UiAutomation.class.getMethod("disconnect").invoke(automation);
            callbacks.quitSafely();
        }
    }

    /** Sets the emulator's ringer mode on images predating the audio shell command. */
    private static void setVibrate() throws Exception {
        IBinder audio = (IBinder) Class.forName("android.os.ServiceManager")
                .getMethod("getService", String.class).invoke(null, "audio");
        Field method = Class.forName("android.media.IAudioService$Stub")
                .getDeclaredField("TRANSACTION_setRingerModeExternal");
        method.setAccessible(true);
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken("android.media.IAudioService");
            data.writeInt(AudioManager.RINGER_MODE_VIBRATE);
            data.writeString("com.android.shell");
            audio.transact(method.getInt(null), data, reply, 0);
            reply.readException();
        } finally {
            reply.recycle();
            data.recycle();
        }
    }

    private static void collect(JSONArray nodes, AccessibilityNodeInfo node) throws Exception {
        Rect bounds = new Rect();
        node.getBoundsInScreen(bounds);
        JSONObject entry = new JSONObject();
        entry.put("text", node.getText() == null ? "" : node.getText().toString());
        entry.put("content-desc", node.getContentDescription() == null ? "" : node.getContentDescription().toString());
        entry.put("bounds", bounds.toShortString());
        entry.put("class", node.getClassName() == null ? "" : node.getClassName().toString());
        entry.put("clickable", node.isClickable());
        entry.put("enabled", node.isEnabled());
        if (node.isVisibleToUser() && !bounds.isEmpty()) nodes.put(entry);
        for (int index = 0; index < node.getChildCount(); index++) {
            AccessibilityNodeInfo child = node.getChild(index);
            if (child != null) collect(nodes, child);
        }
    }
}
