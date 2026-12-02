'use client';
import { useEffect, useRef } from 'react';
import { boundedSize } from '@/lib/reader/preferences';

interface Props {
  label: string;
  controls: string;
  value: number;
  min: number;
  max: number;
  orientation: 'horizontal' | 'vertical';
  reverse?: boolean;
  className?: string;
  onChange: (value: number) => void;
}
export function PaneResizeHandle({
  label,
  controls,
  value,
  min,
  max,
  orientation,
  reverse,
  className = '',
  onChange,
}: Props) {
  const cleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => cleanup.current?.(), []);
  const vertical = orientation === 'vertical';
  const apply = (next: number) => onChange(boundedSize(next, value, min, max));
  return (
    <div
      role="separator"
      tabIndex={0}
      className={`pane-resizer ${vertical ? 'pane-resizer-width' : 'pane-resizer-height'} ${className}`}
      aria-label={label}
      aria-controls={controls}
      aria-orientation={orientation}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-valuetext={`${value} pixels`}
      onKeyDown={(event) => {
        let next = value;
        const sign = reverse ? -1 : 1;
        if (event.key === 'Home') next = min;
        else if (event.key === 'End') next = max;
        else if (event.key === (vertical ? 'ArrowLeft' : 'ArrowUp')) next -= 16 * sign;
        else if (event.key === (vertical ? 'ArrowRight' : 'ArrowDown')) next += 16 * sign;
        else return;
        event.preventDefault();
        event.stopPropagation();
        apply(next);
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.focus();
        cleanup.current?.();
        const target = event.currentTarget;
        const start = vertical ? event.clientX : event.clientY;
        const pointerId = event.pointerId;
        const move = (e: PointerEvent) => {
          if (e.pointerId !== pointerId) return;
          const distance = (vertical ? e.clientX : e.clientY) - start;
          apply(value + distance * (reverse ? -1 : 1));
        };
        const end = (e?: PointerEvent) => {
          if (e && e.pointerId !== pointerId) return;
          target.removeEventListener('pointermove', move);
          target.removeEventListener('pointerup', end);
          target.removeEventListener('pointercancel', end);
          target.removeEventListener('lostpointercapture', end);
          cleanup.current = null;
        };
        target.setPointerCapture(pointerId);
        target.addEventListener('pointermove', move);
        target.addEventListener('pointerup', end);
        target.addEventListener('pointercancel', end);
        target.addEventListener('lostpointercapture', end);
        cleanup.current = end;
      }}
    />
  );
}
