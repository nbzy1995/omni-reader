import { CheckCircle2, Download, LoaderCircle } from 'lucide-react';
import type { ModelAction, ModelState } from '@/lib/reader/model-manager';

export function ModelControls({
  state,
  onAction,
  location,
  testId = 'model-manager',
}: {
  state: ModelState;
  onAction: (action: ModelAction) => void;
  location: string;
  testId?: string;
}) {
  const working = ['checking', 'installing', 'loading'].includes(state.status);
  const size = state.totalBytes ? Math.ceil(state.totalBytes / 1_000_000) : 0;
  const allowed = (action: Exclude<ModelAction, 'retry'>) => state.capabilities?.[action] !== false;
  const canRemove = state.capabilities?.remove === true || (!!state.installed && allowed('remove'));
  const retryTarget = state.retryAction || (state.installed ? 'load' : 'install');
  const stages: Record<string, string> = {
    dependencies: 'Installing dependencies',
    downloading: 'Downloading',
    verifying: 'Verifying',
    initializing: 'Loading model',
    warming: 'Checking speech',
    alignment: 'Checking word timing',
    cancelling: 'Stopping',
  };
  const phaseLabel =
    state.phase === 'alignment' && state.component === 'verifier'
      ? 'Checking speech'
      : state.phase === 'alignment' && state.alignmentRetry
        ? `Alignment retry ${state.alignmentRetry.attempt}/${state.alignmentRetry.maxAttempts}`
        : state.phase
          ? stages[state.phase]
          : undefined;
  const component =
    state.component === 'aligner'
      ? 'alignment'
      : state.component === 'tts'
        ? 'speech'
        : state.component === 'verifier'
          ? 'speech verification'
          : undefined;
  const count =
    state.counts?.unit === 'files'
      ? `${state.counts.completed}/${state.counts.total} files`
      : undefined;
  const phaseProgress = phaseLabel
    ? `${phaseLabel}${component && !['warming', 'alignment'].includes(state.phase || '') ? ` · ${component}` : ''}${count ? ` · ${count}` : '…'}`
    : undefined;
  const workingLabel =
    state.status === 'checking'
      ? 'Checking…'
      : state.action === 'remove'
        ? 'Removing…'
        : state.action === 'unload'
          ? 'Unloading…'
          : state.action === 'cancel'
            ? 'Stopping…'
            : phaseProgress ||
              (state.status === 'loading'
                ? 'Loading…'
                : state.indeterminate
                  ? 'Installing…'
                  : `Installing · ${Math.round(state.progress)}%`);
  return (
    <div
      className="model-install"
      data-testid={testId}
      data-model={state.model}
      data-model-status={state.status}
      data-model-persistent={state.persistent}
    >
      <div className="model-location">
        {location}
        {state.precision ? ` · ${state.precision}` : ''}
      </div>
      {working ? (
        <>
          <div className="model-progress-label" role="status">
            <LoaderCircle className="spin" size={14} />
            {workingLabel}
          </div>
          {state.status !== 'checking' && (
            <>
              <progress
                aria-label={
                  phaseLabel ||
                  (state.action === 'remove'
                    ? 'Removing model'
                    : state.action === 'unload'
                      ? 'Unloading model'
                      : state.action === 'cancel'
                        ? 'Stopping model job'
                        : state.status === 'loading'
                          ? 'Loading model'
                          : 'Installing model')
                }
                aria-valuetext={count}
                max={100}
                value={
                  state.status === 'installing' && !state.indeterminate ? state.progress : undefined
                }
              />
              <button
                className="connect-button"
                disabled={!allowed('cancel')}
                onClick={() => onAction('cancel')}
              >
                Cancel
              </button>
            </>
          )}
        </>
      ) : state.status === 'ready' ? (
        <>
          <span className="model-ready" role="status">
            <CheckCircle2 size={15} />
            {state.persistent === false ? 'Ready · this session' : 'Ready'}
            {state.warmupTiming === 'verified-passage' ? ' · warmup has no word timing' : ''}
          </span>
          <div className="model-actions">
            <button disabled={!allowed('unload')} onClick={() => onAction('unload')}>
              Unload
            </button>
            <button disabled={!allowed('remove')} onClick={() => onAction('remove')}>
              Remove
            </button>
          </div>
        </>
      ) : state.status === 'installed' ? (
        <>
          <span className="model-progress-label" role="status">
            Installed
          </span>
          <div className="model-actions">
            <button
              className="connect-button"
              disabled={!allowed('load')}
              onClick={() => onAction('load')}
            >
              Load
            </button>
            <button disabled={!allowed('remove')} onClick={() => onAction('remove')}>
              Remove
            </button>
          </div>
        </>
      ) : state.status === 'unavailable' ? (
        <>
          <span className="model-progress-label" role="status">
            Runtime unavailable
          </span>
          <div className="model-actions">
            <button className="connect-button" onClick={() => onAction('retry')}>
              Retry
            </button>
            {canRemove && <button onClick={() => onAction('remove')}>Remove</button>}
          </div>
        </>
      ) : (
        <div className="model-actions">
          <button
            className="connect-button"
            disabled={!allowed(retryTarget)}
            onClick={() => onAction(state.retryAction ? 'retry' : retryTarget)}
          >
            <Download size={15} />
            {state.status === 'error' ? 'Retry' : `Install${size > 0 ? ` · ${size} MB` : ''}`}
          </button>
          {canRemove && retryTarget !== 'remove' && (
            <button onClick={() => onAction('remove')}>Remove</button>
          )}
        </div>
      )}
      {state.error && (
        <p className="connection-result" role="alert">
          {state.error}
        </p>
      )}
      {state.failure?.code === 'PROCESS_OBSERVATION_UNAVAILABLE' && (
        <p className="connection-result">
          Run the local companion in a normal supported Terminal session. Enter its address in
          Runtime settings, then check the connection. Process observation is required for safe
          cleanup.
        </p>
      )}
      {state.failure &&
        (state.failure.code || state.failure.phase || state.failure.diagnostics) && (
          <details className="model-failure-details">
            <summary>Failure details</summary>
            <pre
              style={{
                whiteSpace: 'pre-wrap',
                overflowWrap: 'anywhere',
                maxHeight: '12rem',
                overflow: 'auto',
              }}
            >
              {[
                [state.failure.phase, state.failure.component, state.failure.code]
                  .filter(Boolean)
                  .join(' · '),
                state.failure.python ? `Python ${state.failure.python}` : undefined,
                state.failure.diagnostics,
              ]
                .filter(Boolean)
                .join('\n')}
            </pre>
          </details>
        )}
    </div>
  );
}
