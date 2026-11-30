/** Development QA only: capture the actual output bus, never re-synthesized audio. */
let source: { context: AudioContext; output: AudioNode } | undefined;
export function registerPlaybackEvidenceSource(context: AudioContext, output: AudioNode) {
  const current = { context, output };
  source = current;
  return () => {
    if (source === current) source = undefined;
  };
}
export function recordPlaybackOutput() {
  if (!source || source.context.state === 'closed')
    throw new Error('Start playback first, then pause to record from the beginning.');
  if (typeof MediaRecorder === 'undefined')
    throw new Error('This browser cannot record its audio output.');
  const { context, output } = source;
  const destination = context.createMediaStreamDestination();
  const mime = ['audio/webm;codecs=opus', 'audio/mp4'].find((value) =>
    MediaRecorder.isTypeSupported(value),
  );
  const recorder = new MediaRecorder(destination.stream, mime ? { mimeType: mime } : undefined);
  const chunks: Blob[] = [];
  let size = 0;
  let done = false;
  let timer: ReturnType<typeof setTimeout>;
  const stop = () => {
    if (!done && recorder.state !== 'inactive') recorder.stop();
  };
  const result = new Promise<Blob>((resolve, reject) => {
    const cleanup = () => {
      done = true;
      clearTimeout(timer);
      try {
        output.disconnect(destination);
      } catch {}
      destination.stream.getTracks().forEach((track) => track.stop());
    };
    recorder.ondataavailable = (event) => {
      if (event.data.size) {
        chunks.push(event.data);
        size += event.data.size;
      }
      if (size > 64 * 1024 * 1024) stop();
    };
    recorder.onerror = () => {
      cleanup();
      reject(new Error('Audio output recording failed.'));
    };
    recorder.onstop = () => {
      cleanup();
      resolve(new Blob(chunks, { type: recorder.mimeType }));
    };
  });
  output.connect(destination);
  recorder.start(1000);
  timer = setTimeout(stop, 20 * 60 * 1000);
  return { stop, result };
}
