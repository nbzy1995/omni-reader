# Reading and playback

## Open a document

Use **Choose a file or URL** to import an EPUB, PDF, text, Markdown, or HTML file, or to enter a public article URL. You can also paste text. The file limit is 60 MB.

Cadence displays the extracted content in its own reflowed reader. It does not control Apple Books or Preview, and PDF pages are not reproduced as their original visual layout. EPUBs must be unencrypted. PDFs need extractable text; scanned pages require OCR outside this version of Cadence. Review import warnings when a document has missing text.

Article import requests the public page from the server and extracts its readable content. Sites requiring a login, blocking automated requests, or relying on unsupported page rendering may fail. Import saved text instead when appropriate.

The optional sample EPUB and included PDF contain the full _Alice's Adventures in Wonderland_. A short text excerpt is also included. All sample speech is generated when requested; the repository supplies no recorded narration. Sample sources are listed in [third-party notices](../../THIRD_PARTY_NOTICES.md).

## Start at the right location

Choose a model and voice, then install or load it as described in [Models](models.md). Press Play to start at the reading cursor.

Click a word to select a location. Double-click it to start speaking there, or right-click and choose **Play from this word**. The text follows the current spoken location when following is enabled. You can browse pages and return to the cursor.

Playback speed and volume are independent controls. Time-based navigation uses the audio's timing where available; a jump beyond available timed audio is approximate. The book progress slider follows source position, so its percentage is not a precise duration estimate.

## Prepare a chapter or section

Open **Contents**. Its listening units come from the book's navigation, PDF bookmarks, or headings. A document without suitable structure remains one unit; display pages do not become preparation jobs.

Select the preparation button beside a unit to queue its audio. The same control cancels an unfinished job and becomes a play control once the unit is complete. **Prepare book** queues the remaining units.

You can listen to a completed unit while another prepares. Direct playback also requests later passages as it plays. If generation falls behind consumption, playback displays **Buffering** until more audio is available. Preparation time depends on the selected model and device. A completed unit is the more predictable route when a device cannot sustain fresh generation.

Prepared audio belongs to the chosen source and voice configuration. Changing the model or voice can require new preparation. **Clear saved audio** removes this book's prepared audio; removing a book also removes its prepared audio.

## Keyboard shortcuts

| Shortcut                | Action                                  |
| ----------------------- | --------------------------------------- |
| Space or K              | Play or pause                           |
| Left / Right            | Back or forward 5 seconds               |
| J / L                   | Back or forward 10 seconds              |
| `[` / `]`               | Previous or next sentence               |
| Page Up / Page Down     | Previous or next display page           |
| Alt + Left              | Return to the previous reading location |
| B                       | Toggle a bookmark                       |
| `/`                     | Search                                  |
| Enter on a focused word | Play from that word                     |

Shortcuts do not intercept typing in text fields. Time jumps outside available timed audio are approximate.

## When playback stops

**Buffering** means the audio producer has not supplied the next passage. Waiting or preparing the unit lets audio accumulate; changing models is a separate choice. An error instead indicates that generation, timing, storage, or the connection failed. Read the error before retrying.

For native voices, keep the companion running. For browser voices, keep the reader tab open and avoid clearing its site data while it is working. Clearing browser site data removes locally stored books, model files, and prepared audio.
