# Pitchbooth

Pitchbooth is a vocal booth in the browser. Record a take, see your pitch on a chart, and play the take back with pitch correction, harmony voices, studio sound, noise removal, and a backing track. Projects and takes stay in the browser (IndexedDB).

## Run

```sh
python3 -m http.server 8000
```

Open http://localhost:8000. The page needs http, not `file://`. It has no build step and no dependencies to install.

## Test

```sh
node test.mjs
for t in tests/*.test.mjs; do node "$t" || echo "FAIL $t"; done
```

The browser tests start Google Chrome from `/Applications`.

## Known limits

- Hand control loads MediaPipe from cdn.jsdelivr.net, so it needs an internet connection and a GPU.
- A take is one IndexedDB record. Takes longer than approximately 10 minutes can be too large.
- Each change of a control saves the whole project, with the backing track. A change in the last 500 ms before the page closes can be lost.
- Noise removal (DeepFilterNet) can make sung notes 5 to 11 dB quieter. The default limit is 12 dB.
- The pitch detector and noise removal run in Workers. A Worker that sends no message for 30 s stops, and the take continues without that step.
- The recording latency is an estimate. Use "Timing correction" if takes are early or late against the backing track.
- The joint between two segments of a paused recording has no crossfade. Each resume with a backing track removes approximately 0.1 s.
- On macOS, the tests need `--disable-features=AudioServiceSandbox` for the fake microphone. The tests that use the fake microphone set this flag.

The old file `LIMITS.md` (in the first commit) has the full list of limits and upgrade paths.
