/** Exact duration operations from the shipped ONNX graphs, not an estimate.
 *
 * onnx-community/Kokoro-82M-v1.0-ONNX-timestamped exports `durations`
 * BEFORE these decoder operations:
 *   /encoder/Div -> durations -> /encoder/Round -> /encoder/Clip -> Cast
 * The Clip minimum initializer `/encoder/bert/Constant_20_output_0` is
 * float32 1.0; no maximum is supplied. Confirmed in both shipped Q8 variants.
 * ONNX Round uses nearest-even ties: https://onnx.ai/onnx/operators/onnx__Round.html
 * Preserve BOS/EOS frames here. Source timing applies the official Python
 * pipeline's BOS correction separately; it never scales frames to WAV length.
 */
export function decoderDurationFrames(predictions: ArrayLike<number | bigint>): number[] {
  if (
    !predictions ||
    !Number.isSafeInteger(predictions.length) ||
    predictions.length < 3 ||
    predictions.length > 512
  )
    throw new Error('The model returned an invalid phoneme duration count.');
  const frames: number[] = [];
  for (let i = 0; i < predictions.length; i++) {
    const value = Number(predictions[i]);
    // Sigmoid-summed duration predictions divided by positive speed cannot be
    // negative. Zero is legitimate underflow and is clipped to one frame.
    if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER)
      throw new Error('The model returned an invalid phoneme duration prediction.');
    const lower = Math.floor(value);
    const fraction = value - lower;
    const rounded =
      fraction < 0.5 ? lower : fraction > 0.5 ? lower + 1 : lower % 2 === 0 ? lower : lower + 1;
    frames.push(Math.max(1, rounded));
  }
  return frames;
}
