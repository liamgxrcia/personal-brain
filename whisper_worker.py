#!/usr/bin/env python3
"""Local speech-to-text for the meeting recorder. Audio never leaves this machine.

  whisper_worker.py meeting.wav [--device auto|cuda|cpu]
      prints one JSON object: {"ok", "device", "compute_type", "language", "duration", "segments"}

  whisper_worker.py --serve
      keeps the model loaded and answers one JSON request per stdin line:
      {"id": 1, "path": "chunk.wav", "offset": 12.5, "fast": true}
"""
import argparse
import glob
import json
import os
import subprocess
import sys

DEFAULT_MODEL = os.environ.get("BRAIN_WHISPER_MODEL", "base.en")


def use_bundled_cuda():
    """The loader reads LD_LIBRARY_PATH only at process start, so set it and start again."""
    libs = sorted(glob.glob(os.path.join(sys.prefix, "lib", "python*", "site-packages", "nvidia", "*", "lib")))
    current = [p for p in os.environ.get("LD_LIBRARY_PATH", "").split(":") if p]
    if not libs or all(lib in current for lib in libs) or os.environ.get("BRAIN_WHISPER_REEXEC"):
        return
    env = {**os.environ, "LD_LIBRARY_PATH": ":".join(libs + current), "BRAIN_WHISPER_REEXEC": "1"}
    os.execve(sys.executable, [sys.executable, os.path.abspath(__file__), *sys.argv[1:]], env)


def read_audio(path):
    """Decode with ffmpeg. faster-whisper's own decoder breaks on current PyAV releases."""
    import numpy as np

    out = subprocess.run(
        ["ffmpeg", "-v", "error", "-nostdin", "-i", os.path.abspath(path), "-vn", "-f", "s16le", "-ac", "1", "-ar", "16000", "-"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    if out.returncode or not out.stdout:
        reason = out.stderr.decode(errors="replace").strip().splitlines()
        raise ValueError("Could not read audio: " + (reason[-1] if reason else "no sound in the file"))
    return np.frombuffer(out.stdout, np.int16).astype(np.float32) / 32768.0


def split_on_pauses(segment, offset):
    """Whisper can stretch one segment across a long silence. Word times show where people really stopped."""
    out = []
    for word in segment.words or []:
        last = out[-1] if out else None
        if last and word.start - last["end"] < 0.8 and not last["text"].rstrip().endswith((".", "?", "!")):
            last["text"] += word.word
            last["end"] = word.end
            last["scores"].append(word.probability)
        else:
            out.append({"start": word.start, "end": word.end, "text": word.word, "scores": [word.probability]})
    # Invented words score close to zero.
    out = [p for p in out if sum(p["scores"]) / len(p["scores"]) > 0.35]
    return [{"start": round(p["start"] + offset, 2), "end": round(p["end"] + offset, 2), "text": p["text"].strip()}
            for p in out if p["text"].strip()]


def drop_echoes(segments):
    """Whisper repeats a stray word such as "it." when speech stops. A real new sentence starts with a capital."""
    out = []
    for s in segments:
        if out and out[-1]["text"].endswith((".", "?", "!")) and len(s["text"].split()) < 3 and s["text"][0].islower():
            continue
        out.append(s)
    return out


def log(message):
    print(message, file=sys.stderr, flush=True)


class Transcriber:
    def __init__(self, model=DEFAULT_MODEL, device="auto"):
        self.name = model
        self.model = None
        self.options = [("cuda", "float16"), ("cpu", "int8")]
        if device != "auto":
            self.options = [o for o in self.options if o[0] == device]

    def load(self):
        from faster_whisper import WhisperModel

        while self.options:
            self.device, self.compute_type = self.options[0]
            try:
                kwargs = {"device": self.device, "compute_type": self.compute_type}
                try:
                    # Use the cached model without asking Hugging Face about it.
                    self.model = WhisperModel(self.name, local_files_only=True, **kwargs)
                except Exception as err:
                    if "snapshot" not in str(err).lower() and "local" not in str(err).lower():
                        raise
                    log(f"Model {self.name} is not cached, downloading it once")
                    self.model = WhisperModel(self.name, **kwargs)
                return
            except Exception as err:
                if not self.give_up_on_device(err):
                    raise

    def give_up_on_device(self, err):
        """Drop the current device. Returns False when there is nothing left to try."""
        self.model = None
        self.options.pop(0)
        if self.options:
            log(f"{self.device} {self.compute_type} failed, using {self.options[0][0]}: {err}")
        return bool(self.options)

    def run(self, path, offset=0.0, fast=False):
        audio = read_audio(path)
        while True:
            if self.model is None:
                self.load()
            try:
                return self.transcribe(audio, offset, fast)
            except RuntimeError as err:
                # Missing CUDA libraries or a full GPU only show up on the first real encode.
                if self.device == "cpu" or not self.give_up_on_device(err):
                    raise

    def transcribe(self, audio, offset, fast):
        segments, info = self.model.transcribe(
            audio,
            language="en" if self.name.endswith(".en") else None,
            beam_size=1 if fast else 5,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 500},
            condition_on_previous_text=False,  # No hotwords either: hints make Whisper invent words at the end of a turn.
            word_timestamps=True,
        )
        out = []
        for s in segments:
            # Whisper invents stock phrases over near-silence. These two scores catch most of them.
            if not s.text.strip() or (s.no_speech_prob > 0.6 and s.avg_logprob < -0.8):
                continue
            out.extend(split_on_pauses(s, offset))
        return {
            "ok": True, "device": self.device, "compute_type": self.compute_type,
            "language": info.language, "duration": round(info.duration, 2), "segments": drop_echoes(out),
        }


def serve(worker):
    for line in sys.stdin:
        request = {}
        try:
            request = json.loads(line)
            reply = worker.run(request["path"], float(request.get("offset") or 0), bool(request.get("fast")))
        except Exception as err:
            reply = {"ok": False, "error": f"{type(err).__name__}: {err}"}
        print(json.dumps({"id": request.get("id"), **reply}), flush=True)


def main():
    parser = argparse.ArgumentParser(description="Transcribe audio locally with faster-whisper.")
    parser.add_argument("audio", nargs="?")
    parser.add_argument("--serve", action="store_true")
    parser.add_argument("--model", default=DEFAULT_MODEL)
    parser.add_argument("--device", choices=["auto", "cuda", "cpu"], default=os.environ.get("BRAIN_WHISPER_DEVICE", "auto"))
    args = parser.parse_args()
    worker = Transcriber(args.model, args.device)
    if args.serve:
        return serve(worker)
    if not args.audio:
        parser.error("give an audio file or --serve")
    try:
        print(json.dumps(worker.run(args.audio), indent=2))
    except Exception as err:
        print(json.dumps({"ok": False, "error": f"{type(err).__name__}: {err}"}))
        sys.exit(1)


if __name__ == "__main__":
    use_bundled_cuda()
    main()
