'use client';

import { CheckCircle2, Clock3, Download, LoaderCircle, Play, X } from 'lucide-react';
import type { ReadingUnit } from '@/lib/reader/types';
import type { UnitPreparationState } from '@/lib/reader/playback';

export function ReadingOutline({
  units,
  preparation,
  activeUnitId,
  canPrepare,
  onSelect,
  onPrepare,
  onCancel,
  onPlay,
}: {
  units: ReadingUnit[];
  preparation: UnitPreparationState[];
  activeUnitId?: string;
  canPrepare: boolean;
  onSelect: (unit: ReadingUnit) => void;
  onPrepare: (unit: ReadingUnit) => void;
  onCancel: (id: string) => void;
  onPlay: (unit: ReadingUnit) => void;
}) {
  const states = new Map(preparation.map((item) => [item.id, item]));
  return (
    <div className="reading-outline" aria-label="Book outline">
      {units.map((unit) => {
        const item = states.get(unit.id);
        const status = item?.status || 'idle';
        const pending = status === 'preparing' || status === 'queued';
        const complete = status === 'ready';
        const sessionOnly = item?.persisted === false;
        const completed = item?.completed || 0;
        const total = Math.max(1, unit.end - unit.start);
        const percent = Math.min(100, Math.round((completed / total) * 100));
        const progressLabel = completed > 0 && percent === 0 ? '<1%' : `${percent}%`;
        const label = complete
          ? `Play ${sessionOnly ? 'buffered' : 'saved'} ${unit.title}`
          : pending
            ? `Cancel preparation of ${unit.title}`
            : `Prepare ${unit.title}`;
        return (
          <div
            key={unit.id}
            className={`outline-row ${activeUnitId === unit.id ? 'active' : ''} ${status}`}
            data-unit-id={unit.id}
            data-status={status}
            data-start={unit.start}
            data-end={unit.end}
            data-completed={completed}
            data-total={total}
            data-persisted={item?.persisted}
          >
            <button
              className="outline-select"
              onClick={() => onSelect(unit)}
              aria-current={activeUnitId === unit.id ? 'location' : undefined}
            >
              <span className="outline-title" title={unit.title}>
                {unit.title}
              </span>
              {status !== 'idle' && (
                <span className="outline-state">
                  {complete ? (
                    <>
                      <CheckCircle2 size={12} />
                      {sessionOnly ? 'Ready · this session' : 'Ready'}
                    </>
                  ) : status === 'queued' ? (
                    'Queued'
                  ) : status === 'preparing' ? (
                    `Preparing · ${progressLabel}`
                  ) : status === 'partial' ? (
                    `${progressLabel} ${sessionOnly ? 'buffered · this session' : 'saved'}`
                  ) : (
                    'Try again'
                  )}
                </span>
              )}
            </button>
            {canPrepare && (
              <button
                className="outline-action"
                aria-label={label}
                title={label}
                onClick={() =>
                  complete ? onPlay(unit) : pending ? onCancel(unit.id) : onPrepare(unit)
                }
              >
                {complete ? (
                  <Play size={16} />
                ) : status === 'preparing' ? (
                  <>
                    <LoaderCircle className="spin preparation-spinner" size={17} />
                    <X className="preparation-cancel" size={16} />
                  </>
                ) : status === 'queued' ? (
                  <>
                    <Clock3 className="preparation-spinner" size={16} />
                    <X className="preparation-cancel" size={16} />
                  </>
                ) : (
                  <Download size={16} />
                )}
              </button>
            )}
            {completed > 0 && !complete && (
              <span
                className="outline-progress"
                aria-hidden="true"
                style={{ width: `${percent}%` }}
              />
            )}
            {item?.error && (
              <span className="outline-error" role="alert">
                {item.error}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}
