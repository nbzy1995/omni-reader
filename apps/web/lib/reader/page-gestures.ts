export interface PageGestureState {
  amount: number;
  lastAt: number;
  locked: boolean;
}
export interface PageWheelInput {
  deltaX: number;
  deltaY: number;
  deltaMode: number;
  at: number;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  selecting?: boolean;
  interactive?: boolean;
}
export const newPageGesture = (): PageGestureState => ({
  amount: 0,
  lastAt: -Infinity,
  locked: false,
});

/** One turn per horizontal wheel gesture, including its inertial tail. Vertical scroll is untouched. */
export function pageWheelGesture(previous: PageGestureState, input: PageWheelInput) {
  const idle = input.at - previous.lastAt > 220;
  let next = idle ? newPageGesture() : { ...previous };
  if (
    input.ctrlKey ||
    input.shiftKey ||
    input.selecting ||
    input.interactive ||
    Math.abs(input.deltaX) <= Math.abs(input.deltaY) * 1.35 ||
    !Number.isFinite(input.deltaX)
  ) {
    return { state: newPageGesture(), consume: false, turn: 0 as -1 | 0 | 1 };
  }
  next.lastAt = input.at;
  if (next.locked) return { state: next, consume: true, turn: 0 as -1 | 0 | 1 };
  const scale = input.deltaMode === 1 ? 16 : input.deltaMode === 2 ? 500 : 1;
  if (next.amount && Math.sign(next.amount) !== Math.sign(input.deltaX)) next.amount = 0;
  next.amount += input.deltaX * scale;
  const turn = Math.abs(next.amount) >= 70 ? (Math.sign(next.amount) as -1 | 1) : 0;
  if (turn) next.locked = true;
  return { state: next, consume: true, turn };
}
