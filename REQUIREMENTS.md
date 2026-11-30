# Requirements

## 1. Prototype Scope

### REQ-001

Good. Now I want to build an app that actually to be used. Let us prototype first.

## 2. Functional Requirements

### REQ-002

- the app can start as a web app or plugin, which ever has smoother user experience and easy to develop. Maybe we could try as plugin or connector for the iBooks and preview reader? or maybe browser plugin. ideally it is universal. But prioritize epub mac native Books reader

### REQ-003

- In the app, I can choose and open any book, start with epub, bonus to have PDF, (pick from my computer), any web site of articles (from url).

### REQ-004

- I can choose a TTS model from a picker, including local hosted ones such as QWEN.

### REQ-005

- Then I can play the audio version of the book using its exact text source. I have the basic player features like youtube player has, play, pause, volume change, speed change.

### REQ-006

- As the audio plays, I should be able to see the text in reader, in sync, with the word by word highlight in sync with the speech. page turns automatically.

### REQ-007

- when I change pages and choose a location on the reader, and start play (using shortcut like double click, or choose from right click menu), the audio should be synced and start play from that exact location.

### REQ-008

- when i use arrow to move forward or backward, the player progress bar and the cursor of the reader of the book also update in realtime.

### REQ-009

- jump previous should also work.

## 3. Performance Requirements

### REQ-010

when I click start reading, the audio should start continuously within 5 seconds. it should have natural speed, and pace, rythm, not stuck at least until the end of the chapter or I dictate so.

## 4. Validation Requirements

### REQ-011

You now try to build that, and qa and test that like I would really use it, think from all common user scenarios. And show me the direct evidence of you using that. use my uploaded book for test, and find other types of books, such as pdf as well.

## 5. Documentation Requirements

### REQ-012

You shuold also keep my requirments in a requirements doc, keep my exact requirements, no more no less, structured as standard req doc format.

## 6. Hosting and Generation Requirements

### REQ-013

Can you host the voice model somewhere so I can directly use on the site? Also, in the app, use the real thing to try, not pre-set samples.  a sample book is fine. but voice has to be loaded from fresh like I would really use.

## 7. Interface Requirements

### REQ-014

The UI contains so many slop explanatory texts. Keep only useful components, text, drop unnecessary redundancies.

## 8. Streaming Performance Requirements

### REQ-015

**Selected text:**

> The next useful change is streaming first-pass speech while later audio buffers,

**User response:**

And yes, you should do that too, to address the delay

## 9. Model Installation and Resource Requirements

### REQ-016

in the app, when we choose a local model, if not installed already, there should be a button to install it directly and make it running without external actions, so user remain in the app and the model should be installed and ready to use directly. if we switch to a different model, install that too. But need to keep the system load minimal, to use minimal needed RAM, cpu, disk usage.

### REQ-017

note that, you need to reduce system pressure with a fixed chosen model. so you cannot reduce pressure by changing models

## 10. Hosting Location Requirements

### REQ-018

where did u host the site? Can you put the model in the same place? Then we do not need a separate host or vercel

## 11. Continuous Playback and Installation Requirements

### REQ-019

I tried the Kokoro. and played. however, the voice is not even continuous. it seems that it frequently have to pause and wait for loading. this is no good. Add to requirements (although i remember we have that already), that when I start play, the voice has to be continuous. Also, why kokoro and qwen has different way of installing? Arent they both models?  if they are the same approach and differ only in size, should use unified method.  system resource limit is a separate issue, and should not cause different UX.

## 12. Inference Runtime and Continuous Playback Requirements

### REQ-020

isnt these just models? can we have a unified, high performance runtime, such as sglang? we do not have to use the original runtime. and we should try to use browser inference.

for performance, a wait when we start speaking is fine. But we have to make play continuous. You need to find better ways, research, build, try, until you meet this must-have requirements. Maybe you can find modern, frontier inference engine with cache, buffer, that allows concurrent inference and playback.

Also use my original epub the full book as one example.

## 13. Outline Preparation and Progressive Playback Requirements

### REQ-021

Prepare for 30 m is too long. Maybe we can consider another approach. Maybe we can do like a the usual YouTube like experience, which is that we can click a video and let it cache while we play other videos. So in our case, maybe we should have an outline for each book that we can and they are separated into the smallest unit available for the outline, maybe chapters or sections, depending on the book. But not too refined such as pages. That would be too refined. And we can choose from the outline with a small button that once we click, the model can process that and buffer it so later once it is done and we start playing that unit, it can play without running inference again. Meanwhile, while it is running inference, getting buffered, we can play other parts which is already buffered.    And this is one approach to run inference before we start playing this unit. But the other usual path is like YouTube that we open a video and directly run it. If the network is poor, it might get stuck for a while. But usually it is running the, it's downloading the video as well. Meanwhile we are playing it. If the network is good enough, it can buffer to the next, can buffer to finish this unit before we playing at the end of the unit.
