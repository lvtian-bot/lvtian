import android.media.MediaDataSource;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaPlayer;
import android.os.Looper;
import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;

public final class NativeSoundProbe {
    public static void main(String[] args) throws Exception {
        File input = new File(args[0]);
        if (!input.isFile() || input.length() == 0) throw new IllegalArgumentException("missing or empty input");
        int audioTrack = -1;
        MediaExtractor extractor = new MediaExtractor();
        try {
            extractor.setDataSource(input.getAbsolutePath());
            for (int track = 0; track < extractor.getTrackCount(); track++) {
                MediaFormat format = extractor.getTrackFormat(track);
                if (format.getString(MediaFormat.KEY_MIME).startsWith("audio/")) {
                    System.out.println("audio track=" + format + " bytes=" + input.length());
                    extractor.selectTrack(track);
                    if (extractor.readSampleData(ByteBuffer.allocate(65536), 0) <= 0) throw new IllegalStateException("empty track");
                    audioTrack = track;
                    break;
                }
            }
        } finally {
            extractor.release();
        }
        if (audioTrack < 0) throw new IllegalStateException("missing audio track");
        Looper.prepare();
        MediaPlayer player = new MediaPlayer();
        try {
            player.setDataSource(new MediaDataSource() {
                private final RandomAccessFile audio = new RandomAccessFile(input, "r");
                @Override public synchronized int readAt(long position, byte[] buffer, int offset, int size) throws IOException {
                    audio.seek(position);
                    return audio.read(buffer, offset, size);
                }
                @Override public long getSize() throws IOException { return audio.length(); }
                @Override public void close() throws IOException { audio.close(); }
            });
            player.prepare();
            int duration = player.getDuration();
            player.start();
            int initialPosition = player.getCurrentPosition();
            long deadline = System.currentTimeMillis() + 12000;
            int position;
            do {
                Thread.sleep(250);
                position = player.getCurrentPosition();
            } while (position < Math.min(duration / 2, 750) && System.currentTimeMillis() < deadline);
            System.out.println("durationMs=" + duration + " initialMs=" + initialPosition + " observedMs=" + position + " playing=" + player.isPlaying());
            if (duration <= 0 || position <= initialPosition) throw new IllegalStateException("playback did not advance");
        } finally {
            player.release();
        }
    }
}
