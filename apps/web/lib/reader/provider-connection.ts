import { checkProvider, warmupProvider, type ProviderSettings } from './provider';

export interface ProviderConnectionState {
  connected: boolean;
  text: string;
}

/** Keeps Connect feedback attached to the model/voice selected by the user.
 * Cancellation is also checked after each await: an old server response may
 * still arrive even when the browser or server cannot stop the old request.
 */
export class ProviderConnection {
  private current?: AbortController;

  cancel(): void {
    const previous = this.current;
    this.current = undefined;
    previous?.abort();
  }

  async connect(
    settings: ProviderSettings,
    update: (state: ProviderConnectionState) => void,
  ): Promise<void> {
    this.cancel();
    const controller = new AbortController();
    this.current = controller;
    const isCurrent = () => this.current === controller && !controller.signal.aborted;
    const selected = { ...settings };
    update({ connected: false, text: 'Connecting…' });
    try {
      const result = await checkProvider(selected.endpoint, controller.signal);
      if (!isCurrent()) return;
      if (!result.ok) throw new Error('The voice server is not ready.');
      update({ connected: false, text: 'Loading voice…' });
      await warmupProvider(selected, controller.signal);
      if (!isCurrent()) return;
      update({ connected: true, text: 'Ready' });
    } catch (cause) {
      if (!isCurrent()) return;
      update({
        connected: false,
        text: cause instanceof Error ? cause.message : 'Could not connect to the voice server.',
      });
    } finally {
      if (this.current === controller) this.current = undefined;
    }
  }
}
