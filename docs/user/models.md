# Models and storage

## Choose where speech runs

| Mode             | Available integration                              | Where the passage goes                                                  |
| ---------------- | -------------------------------------------------- | ----------------------------------------------------------------------- |
| Browser          | Kokoro Q8, Kokoro Q8/F16, Kitten Pico English      | Inference runs in a worker in the reader tab                            |
| Native companion | Native Kokoro, Qwen3-TTS 0.6B and 1.7B             | The configured local Python service                                     |
| Hosted           | Server-configured Kokoro or ElevenLabs integration | The web backend and its configured speech service                       |
| System voice     | Browser/operating-system speech voices             | Handled by the browser's speech service; behavior depends on that voice |

The browser implementation uses ONNX Runtime Web with a WASM worker. Qwen is integrated through the Python companion; there is no browser Qwen runtime in this version. Hosted choices appear only when the web backend is configured, and availability in the picker does not prove a successful live provider request.

The selected model remains explicit. Cadence does not switch model family or precision to reduce system load. Kokoro Q8 and Q8/F16 are separate selections, as are the two native Qwen sizes. Native Kokoro uses a different runtime artifact from the browser versions.

## Model controls

- **Install** downloads and verifies the selected model's required assets, then initializes it.
- **Load** initializes an installed model without reinstalling it.
- **Unload** releases the loaded runtime while retaining installed files.
- **Remove** removes that model's installation. Native shared dependencies can remain for other models.
- **Cancel** stops an active installation or loading operation when supported.

**Ready** describes the model's runtime state. It does not mean the chapter's audio has already been generated. **Installed** means files are available but the runtime is unloaded.

Browser models install within the app. The native companion must first be started separately; see its [setup guide](../../apps/companion/README.md). Once it is running, the reader uses the same lifecycle controls for native Kokoro and Qwen. A native installer launched entirely from the website is not implemented.

The browser worker unloads after inactivity. The native companion holds one selected TTS pipeline and uses explicit unloading. Use Unload when finished if you want to release its memory. Neither approach changes the selected model to save resources.

## Saved data

Books, reading positions, and bookmarks are stored for this browser and site. Browser model assets and prepared audio use browser storage as well. They are not synchronized to an account or another device.

If durable audio storage is unavailable, Cadence can retain a bounded amount of audio for the current session. The outline distinguishes buffered audio from saved audio. Session-only audio does not survive closing the tab, and storage limits can prevent completing a large unit.

Use **Clear saved audio** to remove prepared audio for the current book, **Remove** to remove a model, or the library's remove control to delete a book and its prepared audio. Browser site-data controls clear all of this site's stored data. Keep original book files separately.

The native companion stores model files outside browser storage and manages them through its own lifecycle. Its app-owned storage locations and shared-dependency behavior are described in the [companion guide](../../apps/companion/README.md).

## Network use

Local file parsing happens in the browser. Browser speech inference does not send the book passage to a speech server. Model installation downloads assets from the site hosting the reader. A developer preparing those site assets downloads pinned upstream model files.

Native and hosted narration send the selected passage to the configured service, rather than uploading the original book file. Hosted narration can involve a third-party provider. Article import sends the requested URL to the web server, which fetches the article and performs public-address checks through a DNS service.

The development evidence tools export document titles and observations, and can record generated speech. Review these files before sharing them. They are available only in the development build with `?qa` enabled.
