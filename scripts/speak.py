"""Text -> Discord voice message, for src/voice.ts (the send_voice tool). Phonon 31m (ptts) on CPU.

speak.py --out FILE.ogg --asr-dir DIR [--voice NAME] < text
Encodes OGG/Opus 48 kHz mono through PyAV. Prints one JSON line: path, duration_secs, waveform (base64 of <= 256
loudness bytes, what Discord draws), synth_s.

ptts and PyAV come from DIR/py, the model and voices are cached in DIR/hf (a voice not cached yet downloads on first
use). Install with scripts/install-voice.sh.
"""
import argparse, base64, json, os, sys, time

WAVEFORM_POINTS = 256


def to_opus(pcm, sr, out):
    import av
    import numpy as np
    c = av.open(out, 'w', format='ogg')
    st = c.add_stream('libopus', rate=48000, layout='mono')
    st.bit_rate = 48000
    rs = av.AudioResampler(format='s16', layout='mono', rate=48000, frame_size=960)
    fr = av.AudioFrame.from_ndarray(np.ascontiguousarray(pcm, dtype=np.float32).reshape(1, -1), format='flt', layout='mono')
    fr.sample_rate = sr
    pts = 0
    for f in list(rs.resample(fr)) + list(rs.resample(None)):
        f.pts = pts
        pts += f.samples
        for p in st.encode(f):
            c.mux(p)
    for p in st.encode(None):
        c.mux(p)
    c.close()


def waveform(pcm, dur):
    import numpy as np
    # Discord's own clients send about 10 points per second, at most 256
    k = max(1, min(WAVEFORM_POINTS, int(dur * 10)))
    amp = np.array([np.sqrt(np.mean(np.square(s, dtype=np.float64))) if len(s) else 0.0
                    for s in np.array_split(np.asarray(pcm, dtype=np.float32), k)])
    amp = np.round(amp / (amp.max() or 1.0) * 255).astype(np.uint8)
    return base64.b64encode(amp.tobytes()).decode()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', required=True)
    ap.add_argument('--asr-dir', required=True)
    ap.add_argument('--voice', default='Toby')
    # Phonon's duration_delta conditioner; negative is faster. -0.25 is about 15 % faster than 0 and stays
    # word-perfect through Parakeet; past -0.5 the length stops shrinking.
    ap.add_argument('--pace', type=float, default=-0.25)
    a = ap.parse_args()
    text = sys.stdin.read().strip()
    if not text:
        sys.exit('speak.py: no text on stdin')

    sys.path.insert(0, os.path.join(a.asr_dir, 'py'))
    os.environ.setdefault('HF_HOME', os.path.join(a.asr_dir, 'hf'))
    threads = max(1, min(4, len(os.sched_getaffinity(0)) if hasattr(os, 'sched_getaffinity') else os.cpu_count() or 1))
    os.environ.setdefault('RAYON_NUM_THREADS', str(threads))
    os.environ.setdefault('OMP_NUM_THREADS', str(threads))
    import ptts

    t0 = time.perf_counter()
    tts = ptts.TTS(lang='en', conditions={'duration_delta': a.pace})
    pcm = tts.synth(text, voice=a.voice)
    dur = len(pcm) / tts.sample_rate
    to_opus(pcm, tts.sample_rate, a.out)
    print(json.dumps({'path': a.out, 'duration_secs': round(dur, 2), 'waveform': waveform(pcm, dur),
                      'synth_s': round(time.perf_counter() - t0, 1)}))


if __name__ == '__main__':
    main()
