"""Text -> Discord voice message, for src/voice.ts (the send_voice tool). Phonon 31m (ptts) on CPU.

speak.py --out FILE.ogg --asr-dir DIR [--voice NAME] < text
speak.py --list --asr-dir DIR [--lang en]    one voice per line: name, gender, age, locale, first sentence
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


def voice_lines(rows, lang=None):
    """One line per catalog voice: name, gender, age, locale, first sentence of the description."""
    out = []
    for r in rows:
        if lang and r.get('language') != lang:
            continue
        first = (r.get('description') or '').strip().split('. ')[0].rstrip('.')
        out.append(' | '.join([r['name'], r.get('gender') or '-', r.get('age') or '-', r.get('locale') or '-', first]))
    return out


def catalog_rows(ptts):
    import glob, re
    # catalog_voices() downloads the catalog (voices.jsonl) into the HF cache if it is missing, and nothing else
    ptts.catalog_voices()
    rev = re.search(r'@([0-9a-f]+)$', ptts.DEFAULT_VOICE_CATALOG)
    snaps = os.path.join(os.environ['HF_HOME'], 'hub', 'models--gradium--phonon-voices', 'snapshots')
    paths = glob.glob(os.path.join(snaps, (rev.group(1) if rev else '*'), 'voices.jsonl')) or glob.glob(os.path.join(snaps, '*', 'voices.jsonl'))
    if not paths:
        sys.exit('speak.py: voices.jsonl not found in the cache')
    with open(paths[0]) as f:
        return [json.loads(line) for line in f if line.strip()]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out')
    ap.add_argument('--asr-dir', required=True)
    ap.add_argument('--list', action='store_true', help='print the catalog voices, one per line, and exit')
    ap.add_argument('--lang', help='with --list: only this language, for example en')
    ap.add_argument('--voice', default='Toby')
    # Phonon's duration_delta conditioner; negative is faster. -0.25 is about 15 % faster than 0 and stays
    # word-perfect through Parakeet; past -0.5 the length stops shrinking.
    ap.add_argument('--pace', type=float, default=-0.25)
    a = ap.parse_args()
    if not a.list and not a.out:
        ap.error('--out is required unless --list is given')
    text = ''
    if not a.list:
        text = sys.stdin.read().strip()
        if not text:
            sys.exit('speak.py: no text on stdin')

    sys.path.insert(0, os.path.join(a.asr_dir, 'py'))
    os.environ.setdefault('HF_HOME', os.path.join(a.asr_dir, 'hf'))
    threads = max(1, min(4, len(os.sched_getaffinity(0)) if hasattr(os, 'sched_getaffinity') else os.cpu_count() or 1))
    os.environ.setdefault('RAYON_NUM_THREADS', str(threads))
    os.environ.setdefault('OMP_NUM_THREADS', str(threads))
    import ptts

    if a.list:
        print('\n'.join(voice_lines(catalog_rows(ptts), a.lang)))
        return

    t0 = time.perf_counter()
    tts = ptts.TTS(lang='en', conditions={'duration_delta': a.pace})
    pcm = tts.synth(text, voice=a.voice)
    dur = len(pcm) / tts.sample_rate
    to_opus(pcm, tts.sample_rate, a.out)
    print(json.dumps({'path': a.out, 'duration_secs': round(dur, 2), 'waveform': waveform(pcm, dur),
                      'synth_s': round(time.perf_counter() - t0, 1)}))


if __name__ == '__main__':
    main()
