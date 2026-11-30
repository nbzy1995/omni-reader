import { defineConfig } from 'vite';
import vinext from 'vinext';
import { localSpeechBridge } from './dev/companion-plugin';

export default defineConfig({
  plugins: [localSpeechBridge(), vinext()],
  worker: { format: 'es' },
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
});
