# Limits, shortcuts, and upgrade paths

Each bullet names one deliberate shortcut or limit. Each bullet also names the upgrade path, when the old comment named one.

## dsp.js

- `snapToScale` has no hysteresis. A pitch on the border between two notes can flip between them. Add hysteresis if the flip is audible.
- `stepAlongScale` searches 24 notes (2 octaves) at most. The limit stops the loop when the permitted pitch classes are empty or the step count is too large.
- `detectPitch` runs on the main thread. It needs approximately 1 s for each 3 minutes of audio. Move it to a Worker if the page freezes for too long.
- `Psola.render` accepts blocks of 1024 samples at most. The ring buffer has 16384 samples.
- `Psola` has 4 harmony voices at most, because `render` must not allocate memory. Increase `MAX_HARMONY_VOICES` if the page needs more voices.
- A harmony voice fades in and out with the window of one grain (one period, 1 ms to 14 ms). Add a gain ramp across grains if this is too hard.
- The "psola" processor starts a playback at the exact context frame of the `play` message. If the message arrives after that frame, the processor skips the late frames, so the voice stays on the context clock. The start lead of 100 ms in `audio.js` makes a late message improbable.
- The "psola" processor reports the end of a playback in the render block that reaches the end frame, so the end message comes up to 128 frames late.

- The "psola" processor accepts `take: null` and then renders silence for the voice. A playback with a backing track and no take uses this.

## fx.js

- `Gate` has no lookahead. The gain goes up in 1 ms after the level goes above the threshold, so the first 1 ms of a sudden start is weak. Add a delay line of some milliseconds on the audio path if this is audible.

## wav.js

- `encodeWav` has no dither. Add triangular dither before the rounding if the noise of a quiet fade is audible.
- `encodeWav` clips a value out of the range -1 to 1. It accepts 1 or 2 channels of equal length.
- One tap node makes one recording. After the stop, its processor returns `false`, so that the audio thread stops calling it when the page disconnects its source. `tests/wav.test.mjs` counts 0 calls in the 1 s after the stop (1128 calls with the old processor, which always returned `true`).
- The "tap" processor assumes that the block size is always 128 frames. Read the block size from the context if the page sets `renderSizeHint`.
- The "tap" processor allocates new buffers for each batch on the audio thread. Recycle the buffers if the audio has dropouts.

## store.js

- One take is one IndexedDB record. Chrome limits the size of one record (approximately 127 MB, not measured). Split the audio into chunk records if a take is longer than approximately 10 minutes of mono audio at 48 kHz.
- The browser can refuse the request not to delete the data (persistent storage).
- `saveProject` replaces the whole record. A caller must send the full record, with the backing track bytes, on each save.
- The list index contains only records with a string name. A record with no name gets the name "".
- `saveTake` checks in the same transaction that the project of the take exists. If the project does not exist, `saveTake` saves nothing and gives `null`.
- A first open of IndexedDB that fails stays failed until the page loads again, because `openDatabase` keeps the rejected promise. Clear `databasePromise` in a catch if a retry is necessary.

## denoise.js

- A load of the WASM and model files that fails stays failed until the page loads again. Clear `compiledAssets` in a catch if a retry is necessary.
- Each call starts a new Worker and makes a new model state (less than 1 s), because libDF has no function that resets or releases a state. If many short takes make this too slow, add `df_free` to `libDF/src/wasm.rs`, build again, and keep the Worker.
- Only one Worker runs at a time. A call waits for the call before it.
- A call that gets no message from its Worker for 30 s (`WORKER_SILENCE_LIMIT_MILLISECONDS`) rejects and terminates the Worker. The pipeline then continues with no noise removal. The Worker sends progress after each 0.5 s of audio. The longest measured time with no message is 0.52 s (20 s of audio at 44100 Hz, `tests/denoise.test.mjs`). The resampling before the first message and after the last message grows with the length of the take.
- The input is a mono `Float32Array` at 48000 Hz or 44100 Hz.
- The default maximum noise reduction is 12 dB. The model is a speech model: with no limit (100 dB) it removes parts of long sung notes. The limit also limits the loss of voice to 12 dB. `tests/denoise.test.mjs` prints the numbers.

## denoise-worker.js

- The model delay of 3 frames (1 frame of STFT overlap and 2 frames of model lookahead) is for `DeepFilterNet3_onnx.tar.gz` only. A different model needs a new value. `tests/denoise.test.mjs` measures the lag and fails if the value is wrong.
- DeepFilterNet3 operates at 48000 Hz only.

## pitch-nn.js

- `detectPitchNeural` accepts one call at a time. A second call during the first call gets the result of the first call, and the first call rejects at the time limit. `take.js` sends one call at a time.
- A call that gets no message from the Worker for 30 s (`WORKER_SILENCE_LIMIT_MILLISECONDS`) rejects, and the pipeline then uses YIN. After each failure, the page terminates the Worker, and the next call starts a new Worker (the runtime and the model load again, approximately 0.3 s). The Worker sends progress after each 30 s of audio. The longest measured time with no message is 0.83 s for 1 minute of audio (`tests/pitch-nn.test.mjs`). The refinement after the last progress message grows with the length of the take. For a take of 10 minutes, 10 times the measured value is 8.3 s, and the limit is more than 3 times larger.

## transport.js

- The project actions (open, new, rename, delete) and the delete of a take are permitted in the modes "idle" and "playing" only. The choice of a take is also permitted in "analysis", so that a second click replaces the first.
- The zoom buttons and the scroll of the chart are not events of the machine. They change the view only. `controlsOf(state).changeView` permits them when a take exists and no live chart shows. The click on the chart uses `controlsOf(state).seek`.
- A take that comes from a recording or a file is saved before its analysis starts, in the mode "analysis". The save does not depend on the operation id: a take that a newer take replaces during the analysis is still saved, but it does not become the current take. The take goes to the project that was open when the machine accepted the event (the stop of the recording, or the open of the file). If that project does not exist at the time of the save, the page does not save the take.
- If a project delete succeeds and the load of the next project then fails, the machine and the page have no project and no take until the next load. Rename and Delete project are disabled, the take list is empty, and the selector does not show the deleted project. The page does not save anything in this state.
- The machine has no event queue. An effect must not call `dispatch` before its first `await`. Each effect in `app.js` obeys this rule.
- The pause of a recording has no "pausing" mode. `audio.js` serialises the end and the start of the segments in its own promise chain, so a fast Pause, Resume, and Stop gives correct audio.
- Cancel is permitted in "microphoneRequest", "recording", and "recordingPaused". A cancel in "microphoneRequest" gives "idle", and "idle" has no handler for `microphoneGranted`. A stream that the browser gives later is refused, and the page stops its tracks (`tests/transport.test.mjs` tests this).
- With Loop on, the event `playbackEnded` in "playing" ends the pass with `finishPlayback` and starts the next pass with `startPlayback`. Each pass has the start lead of 100 ms (see `audio.js`). Each pass also offers its own download, which holds that pass only. Playback with Loop stops only when the user selects Pause.
- The DeepFilterNet controls are disabled during an analysis and during the load of a backing track. A change during a recording does not start an analysis: the analysis at the end of the recording reads the controls.

## chart-view.js

- The minimum visible length is 1 s. A take shorter than 1 s always shows whole.
- A zoom step is a factor of 2. The pinch factor is `exp(wheel delta in pixels / 100)`. Change `PINCH_ZOOM_PER_PIXEL` if a trackpad zooms too fast or too slow.
- The grid has approximately 8 lines. The spacing is 1, 2, or 5 times a power of 10, in seconds.

## chart.js

- The vertical range of the chart comes from the whole take, not from the visible part.
- The live chart of a recording starts with the range of the current take (or the default range). The range grows when a sung note is outside it, with the same margin, and it never shrinks during the recording, so that the chart does not jump.

## live.js

- The live chart gets its pitch from an `AnalyserNode` (4096 samples) and `detectPitch` on each animation frame. The newest voiced frame of the result is 20 ms to 60 ms old, and the page draws it at the recorded time of the animation frame. The chart time can differ from the final take time by some tenths of a second. The take that the analysis makes after the stop is the reference.
- The page runs `detectPitch` on the main thread up to 60 times each second on 4096 samples. Reduce the rate, or move it to a Worker, if the page is slow on a weak device.
- A frame with no voiced pitch leaves a hole in the trace. The trace uses a frame of 0.02 s, so an animation frame at 60 Hz sometimes writes the same slot twice (the last value stays).
- The note text of the readout updates 10 times each second. It shows the pitch of that moment, with no smoothing, so a short unvoiced frame shows "No note".
- A pitch below approximately 70 Hz or above 1000 Hz has no value, because `detectPitch` limits the range of the voice.

## take.js

- An analysis that becomes old continues until its current step ends, because DeepFilterNet and the pitch Worker cannot stop in the middle. The machine ignores its result. The next analysis waits for it, so that only one Worker runs at a time. A step whose Worker sends no message for 30 s ends with an error, so that a dead Worker does not stop the analyses after it.
- The gate threshold is the lower of two values: the 5th percentile of the RMS of 50 ms frames plus 10 dB, and the 90th percentile minus 20 dB. Frames of digital silence (below -120 dB) do not count. When the noise is less than 30 dB below the loud voice, the second value applies, and the gate does not close in the pauses. When the pauses are less than 5 % of the take, the 5th percentile is in the voice, and the second value also applies.
- If DeepFilterNet fails, the pipeline continues without it and tells the user in the status line.
- If the neural pitch detector fails, the YIN detector runs on the main thread (approximately 1 s for each 3 minutes of audio).
- The pipeline reads the left channel of a file only. Mix the channels if stereo files are important.

## audio.js

- Chrome delays the signal in each DynamicsCompressorNode by 6 ms (288 frames at 48 kHz, measured in Chrome 159). The studio compressor is only in the path with studio sound on. A DelayNode of 6 ms is in the path with studio sound off and in the backing path, so that the voice and the backing track stay aligned. Measure the delay again if a different browser has a different value.
- A playback starts 100 ms after the click (START_LEAD_SECONDS), so that the start message arrives at the worklet before the start frame. A move of the playhead during a playback gives 100 ms of silence.
- The alignment of a recording uses the estimate `baseLatency + outputLatency + the latency setting of the microphone track` plus the delay of the backing path (12 ms). Chrome does not report the buffer of the MediaStreamAudioSourceNode. The "Timing correction" control adds to the estimate. A measurement of the round trip with a loopback click is the upgrade path.
- "Timing correction" applies when a segment of the recording ends (a pause or the stop). A later change does not move the take. Keep the recording and its alignment if old takes must move.
- The download starts at the first playback start and stops when the playback stops. It contains the silence of each move of the playhead, and it cuts the reverb tail at the end of the take.
- The plate impulse response is noise with a decay, and each page load makes a new one. The rooms are recorded impulse responses.
- A room loads when the user selects it. A load that fails stays failed until the page loads again.
- The limiter is a DynamicsCompressorNode with a threshold of -3 dB and a ratio of 20. It is not a brick-wall limiter, so a very loud mix can go above full scale, and the WAV encoder clips it.
- Each playback and each segment of a recording makes a new "tap" node, because a tap node ends after its recording.
- A recording is a list of segments. A pause ends a segment, and a resume starts a new one. The microphone stream stays open during a pause, so that Resume is immediate and the browser does not ask again.
- The joint between two segments has no crossfade, so a click is possible. Add a fade of some milliseconds at each joint if the click is audible.
- After a resume with a backing track, the backing track starts again at the total length of the segments before it, with the start lead of 100 ms. The microphone samples of this lead are cut, so each resume removes approximately 0.1 s of the recording. Sing after the backing track starts.
- The recorded time (the clock of the readout) comes from `audioContext.currentTime` and has no paused time. It does not include the cut of the alignment, so the final take is shorter by that cut.
- A failure in the end of a segment rejects the next operation of the same recording (the stop rejects, and the page reports it). A pause or a cancel that fails gives an unhandled rejection in the console.

## app.js

- The project record stores the control values and the backing track (the bytes of the file and its name). Each save writes the whole record, so a large backing track is written again for each change of a control. Keep the backing track in its own record if this is slow.
- A change of a control reaches the store 500 ms later. A change in the last 500 ms before the page closes can be lost. Flush the save on `pagehide` if this matters.
- The gate threshold is not saved, because each take sets it from the room noise. The hand control checkbox and the file inputs are not saved.
- The page saves the raw mono samples of a take at the sample rate of the AudioContext. A load from the store resamples with an `OfflineAudioContext` if the rates differ.
- A new take gets the name "Take N", where N is the highest number of a "Take N" name in the project plus 1.
- A backing track that does not decode when a project opens is ignored. The project keeps its bytes until the user opens a different backing track.
- After a project switch, the keyboard focus moves to the page, because the controls are disabled while the project loads. Press Tab to go back to the project controls.
- While a take plays, the visible range follows the playhead on each frame. A manual scroll during a playback moves back at the next frame.
- The keyboard scrolls the chart with the left and right arrow keys. The keyboard cannot move the playhead (the mouse click does this).
- While hand control is on, the hand tracker runs on each animation frame, also when nothing plays. Set hand control off to stop this work.
- The voice bus gain is the voice level divided by (1 + harmony level × number of harmony voices). On a real recording with peak 0.9, the pitch shifter output with 1 to 4 voices at harmony level 50 % then peaks at 0.71 to 0.87 (one measurement on a private recording, not a project test). The limiter catches the rest.
- `loadTakeFromSamples` expects samples at the sample rate of the AudioContext. A file goes through `decodeAudioData`, which resamples it.
- A take shorter than 0.1 s (`MINIMUM_TAKE_SECONDS`) is not analysed and not saved, and the status line says so. The YIN detector needs approximately 40 ms of audio for its first frame of 10 ms, so a take of 0.1 s has some frames. A recording with a backing track that stops in the start lead of 100 ms has no samples.
- If `engine.finishRecording` rejects, the page reports the failure and goes back to idle. On this path, `audio.js` does not stop the microphone track and the backing track. The rejection is improbable, because `stopTap` only fails when `postMessage` or `disconnect` fails.
- The microphone request has a Cancel button but no time limit. A cancel gives the mode "idle" at once, and the permission prompt of the browser can stay open. A stream that the browser gives after the cancel is stopped at once, and the page does not record. While Chrome waits for the answer of the user, Record, Play, the file buttons, the project controls, and the take list are disabled, except Cancel.
- Cancel asks for a confirmation when the recorded time is 5 s or more (`CONFIRM_DISCARD_SECONDS`). The recording continues while the dialog is open.
- While a recording shows, the page does not show the readout in an ARIA live region, because the text changes 10 times each second. A screen reader user hears the status line only.
- The playback bar is at the bottom of `<main>` and it is sticky. It has the width of the page column, not of the window. Loop is not a saved control.
- Hand control loads MediaPipe (`@mediapipe/tasks-vision` 0.10.14 from cdn.jsdelivr.net) and its hand model (from storage.googleapis.com) at run time, so it needs an internet connection. It uses the GPU delegate and has no CPU fallback: if the GPU delegate fails, hand control does not start.

## tests/projects.test.mjs

- The test makes its own WAV files. It needs the same Chrome flags as `tests/app.test.mjs` for the fake microphone.
- The test replaces `window.confirm` and `IDBObjectStore.prototype.put` in the page. For one step, it also replaces `IDBIndex.prototype.openKeyCursor`, so that the list of projects fails after a project delete. It does not test other reads that fail.
- The test does not measure the focus ring. It measures the width of the page at 390 px only.

## tests/app.test.mjs

- The test waits until the first project loads (Record is enabled), because the page does not accept a take before.

- Chrome needs `--disable-features=AudioServiceSandbox` on macOS, because the sandbox of the audio service blocks the read of the fake microphone file. Without the flag, the fake microphone gives silence.
- The test cannot measure the real round-trip latency, because the fake microphone is not connected to the output.
- The test holds the request for MediaPipe with the CDP Fetch domain, and then answers with a module that throws. It does not load MediaPipe or the model, so it does not test a hand tracker that works.

## tests/app-effects.test.mjs

- The test runs `app.js` in Node with a fake page, a fake audio engine, a fake store, and a fake MediaPipe module. It tests the effect handlers and the machine together, but not the DOM, the audio, or IndexedDB.
- The fake store does not check the project of a take in a transaction. `tests/store.test.mjs` tests this check in Chrome.

## tests/worker-limit.test.mjs

- The test replaces `setTimeout` and `clearTimeout` with a fake clock, so it does not wait 30 s. Its fake Workers copy the behaviour of Chrome: a Worker that fails to load fires `error` one time, and then it does not answer.

## tests/wav.test.mjs

- The test counts the calls of the "tap" `process` method with a worklet module that wraps `registerProcessor` before `wav.js` loads. It does not measure the CPU load of the audio thread.
