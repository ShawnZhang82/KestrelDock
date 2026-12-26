#!/usr/bin/env python3
"""
Generic Concurrent Neural TTS Synthesizer for KestrelDock P15 Workflow.
Reads per-slide narration from deck_spec.json (or scripts.json) and synthesizes:
  - audio/slide_01.mp3 .. slide_NN.mp3
  - audio/slide_01.vtt .. slide_NN.vtt (SRT formatted timestamps)
"""
import asyncio
import json
import os
import sys
import edge_tts


async def synth_one(idx, text, voice, rate, audio_dir):
    mp3_path = os.path.join(audio_dir, f"slide_{idx:02d}.mp3")
    vtt_path = os.path.join(audio_dir, f"slide_{idx:02d}.vtt")
    comm = edge_tts.Communicate(text, voice, rate=rate)
    submaker = edge_tts.SubMaker()
    with open(mp3_path, "wb") as f:
        async for chunk in comm.stream():
            if chunk["type"] == "audio":
                f.write(chunk["data"])
            elif chunk["type"] in ("WordBoundary", "SentenceBoundary"):
                submaker.feed(chunk)
    with open(vtt_path, "w", encoding="utf-8") as sf:
        sf.write(submaker.get_srt())
    return idx, os.path.getsize(mp3_path)


async def main():
    spec_path = sys.argv[1]
    audio_dir = sys.argv[2]
    voice = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else "zh-CN-YunxiNeural"
    rate = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] else "+5%"

    os.makedirs(audio_dir, exist_ok=True)
    with open(spec_path, encoding="utf-8") as f:
        data = json.load(f)

    if isinstance(data, dict) and "slides" in data:
        items = [(i + 1, s.get("narration") or s.get("title", "")) for i, s in enumerate(data["slides"])]
    elif isinstance(data, list):
        items = [(item.get("slide", i + 1), item.get("text", "")) for i, item in enumerate(data)]
    else:
        raise ValueError("Unsupported spec format for synth_tts.py")

    # Clean old audio files
    for fn in os.listdir(audio_dir):
        if fn.startswith("slide_") and (fn.endswith(".mp3") or fn.endswith(".vtt")):
            os.remove(os.path.join(audio_dir, fn))

    res = await asyncio.gather(*(synth_one(i, txt, voice, rate, audio_dir) for i, txt in items))
    print(f"SYNTH_TTS_OK: count={len(res)} voice={voice} rate={rate}")


if __name__ == "__main__":
    asyncio.run(main())
