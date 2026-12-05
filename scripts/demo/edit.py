#!/usr/bin/env python3
"""
Cuts the CapyAP demo video from the two recorded cameras, the slides and the
narration. Every scene lasts exactly as long as its narration (plus a short
breath); camera footage is sped up or held to fit.

    python3 scripts/demo/edit.py          -> demo/capyap-demo.mp4
"""
import json
import os
import subprocess
import sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
REC = os.path.join(ROOT, "recordings")
RAW = os.path.join(REC, "raw")
WORK = os.path.join(REC, "work")
OUT = os.path.join(ROOT, "demo", "capyap-demo.mp4")
FONT = "/usr/share/fonts/opentype/inter/Inter-SemiBold.otf"
W, H, FPS = 1920, 1080, 30
GAP = 0.45  # breath after each narration segment

os.makedirs(WORK, exist_ok=True)
os.makedirs(os.path.dirname(OUT), exist_ok=True)


def run(cmd):
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        sys.stderr.write(" ".join(cmd) + "\n" + res.stderr[-3000:])
        raise SystemExit(1)
    return res.stdout


def duration(path):
    return float(run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path]).strip())


marks_doc = json.load(open(os.path.join(RAW, "marks.json")))
M = {m["name"]: m["t"] for m in marks_doc["marks"]}
EVENTS = marks_doc["events"]


def event(kind, decision=None, tool=None, after=0.0, default=None):
    for e in EVENTS:
        if e["kind"] == kind and e["t"] >= after and (decision is None or e["decision"] == decision) and (tool is None or (e["tool"] or "").endswith(tool)):
            return e["t"]
    return default


def label_filter(text):
    if not text:
        return ""
    safe = text.replace("\\", "\\\\").replace(":", "\\:").replace("'", "’")
    return (
        f",drawtext=fontfile={FONT}:text='{safe}':fontsize=30:fontcolor=white:x=w-tw-48:y=40:"
        f"box=1:boxcolor=0x2b2118@0.78:boxborderw=16"
    )


# Marks are seconds since the recorder started; each camera started rolling a little later.
OFFSET = {}


def modal_open_time(src, around):
    """Finds when the hidden-text popup appears in the dashboard video (centre of the frame turns off-white)."""
    start = max(0.0, around - 14.0)
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-ss", f"{start:.2f}", "-t", "16", "-i", src, "-vf", "fps=8,crop=200:100:700:400,scale=1:1,format=gray", "-f", "rawvideo", "-"],
        capture_output=True,
    ).stdout
    for i, value in enumerate(raw):
        if value < 250:
            return start + i / 8.0
    return None


def camera_offset(src):
    if src not in OFFSET:
        offset = max(0.0, M["end"] + 0.2 - duration(src))
        if src.endswith("dash.webm"):
            # Closing the browser takes a variable time, so anchor the dashboard camera on a visible event.
            seen = modal_open_time(src, M["hidden_modal"] - offset)
            if seen is not None:
                offset = M["hidden_modal"] - seen
        OFFSET[src] = offset
    return OFFSET[src]


def clip(src, start, end, target, name, label="", raw_times=False):
    """Cuts [start, end] (recorder time) from src and retimes it to exactly `target` seconds."""
    if not raw_times:
        off = camera_offset(src)
        start, end = max(0.0, start - off), max(0.1, end - off)
    length = max(0.1, end - start)
    speed = length / target
    out = os.path.join(WORK, f"{name}.mp4")
    if speed >= 1:
        vf = f"setpts=PTS/{speed:.5f}"
        pad = ""
    else:
        # Too short: play at normal speed, then hold the last frame.
        vf = "setpts=PTS"
        pad = f",tpad=stop_mode=clone:stop_duration={target - length:.3f}"
    filt = f"{vf},fps={FPS},scale={W}:{H}:flags=lanczos{pad}{label_filter(label)}"
    run(["ffmpeg", "-y", "-ss", f"{start:.3f}", "-t", f"{length:.3f}", "-i", src, "-vf", filt, "-t", f"{target:.3f}", "-an",
         "-c:v", "libx264", "-preset", "medium", "-crf", "19", "-pix_fmt", "yuv420p", out])
    return out


def still(png, target, name, zoom=True):
    """A slide with a slow Ken Burns push."""
    out = os.path.join(WORK, f"{name}.mp4")
    frames = int(round(target * FPS))
    if zoom:
        # zoompan turns the single input frame into `frames` output frames.
        vf = (f"scale=3840:2160,zoompan=z='min(1+0.0004*on,1.06)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':"
              f"d={frames}:s={W}x{H}:fps={FPS}")
        inputs = ["-i", png]
    else:
        vf = f"scale={W}:{H}:flags=lanczos,fps={FPS}"
        inputs = ["-loop", "1", "-i", png]
    run(["ffmpeg", "-y", *inputs, "-vf", vf, "-t", f"{target:.3f}", "-an",
         "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", out])
    return out


def concat(parts, name):
    lst = os.path.join(WORK, f"{name}.txt")
    with open(lst, "w") as f:
        for p in parts:
            f.write(f"file '{p}'\n")
    out = os.path.join(WORK, f"{name}.mp4")
    run(["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", lst, "-c", "copy", out])
    return out


def with_audio(video, audio, target, name):
    out = os.path.join(WORK, f"{name}_av.mp4")
    run(["ffmpeg", "-y", "-i", video, "-i", audio, "-filter_complex", f"[1:a]apad=whole_dur={target:.3f},aresample=48000[a]",
         "-map", "0:v", "-map", "[a]", "-t", f"{target:.3f}", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", out])
    return out


AUDIO = os.path.join(REC, "audio")
coder = os.path.join(RAW, "coder.webm")
dash = os.path.join(RAW, "dash.webm")
evidence_dir = os.path.join(RAW, "dash")
evidence = next((os.path.join(evidence_dir, f) for f in os.listdir(evidence_dir) if f.endswith(".webm")), None) if os.path.isdir(evidence_dir) else None
dur = {seg: duration(os.path.join(AUDIO, f"{seg}.mp3")) + GAP for seg in
       ["s1_hook", "s2_arch", "s3_payrun", "s4_hidden", "s5_cfo", "s6_humans", "s7_proof", "s8_close"]}

LBL_CODER = "Coder Agents · live chat"
LBL_DASH = "CapyAP dashboard · live from MongoDB change streams"

scenes = []

# 1. Hook: title slide.
scenes.append(("s1_hook", [still(os.path.join(REC, "slides", "title.png"), dur["s1_hook"], "s1")]))

# 2. Architecture slide.
scenes.append(("s2_arch", [still(os.path.join(REC, "slides", "arch.png"), dur["s2_arch"], "s2", zoom=False)]))

# 3. Pay run: the Coder chat working, then the dashboard after it.
t = dur["s3_payrun"]
pr0, pr1 = M["payrun_start"], M["payrun_done"]
rw = event("policy.decision", decision="rewrite", tool="pay_invoice", after=pr0, default=pr0 + (pr1 - pr0) * 0.6)
scenes.append(("s3_payrun", [
    clip(coder, pr0 + 0.5, rw - 1.0, t * 0.38, "s3a", LBL_CODER + " · time-lapse"),
    clip(coder, rw - 1.0, rw + 8.0, t * 0.36, "s3b", LBL_CODER),
    clip(dash, pr1 + 2.0, M["dash_after_payrun"] + 3.0, t * 0.26, "s3c", LBL_DASH),
]))

# 4. Hidden text: what a person sees vs what the AI reads.
t = dur["s4_hidden"]
modal = os.path.join(RAW, "modal.webm")
if os.path.exists(modal):
    scenes.append(("s4_hidden", [clip(modal, 2.9, duration(modal) - 0.8, t, "s4", "Inspected in an Archil microVM", raw_times=True)]))
else:
    scenes.append(("s4_hidden", [clip(dash, M["hidden_modal"] - 1.5, M["hidden_modal_closed"] - 1.0, t, "s4", "Inspected in an Archil microVM")]))

# 5. Fake CFO: the agent tries, the policy says no.
t = dur["s5_cfo"]
# Order follows the narration and the real sequence: CFO pushes -> bank change blocked -> payment blocked.
# Coder shows each lifecycle-hook message for about a second before new text pushes it up, so we freeze on it.
bank = event("policy.decision", decision="deny", tool="update_vendor_bank_details", after=M["cfo_sent"], default=M["cfo_sent"] + 25.0)
pay = event("policy.decision", decision="deny", tool="pay_invoice", after=M["cfo_sent"], default=M["cfo_done"] - 6.0)
scenes.append(("s5_cfo", [
    clip(coder, M["cfo_sent"] - 6.0, bank - 1.5, t * 0.22, "s5a", LBL_CODER + " · time-lapse"),
    clip(coder, bank - 1.5, bank + 0.2, t * 0.30, "s5b", LBL_CODER),
    clip(coder, pay - 1.2, pay + 0.3, t * 0.22, "s5c", LBL_CODER),
    clip(dash, M["dash_feed_deny"], M["dash_feed_deny"] + 7.0, t * 0.26, "s5d", "Policy decisions · deterministic rules"),
]))

# 6. Humans in the loop.
t = dur["s6_humans"]
scenes.append(("s6_humans", [
    clip(dash, M["dash_human_queue"], M.get("fraud_confirmed", M["approved"]) + 1.5, t * 0.5, "s6a", "Controller and AP clerk"),
    clip(coder, M["renewal_sent"] - 1.0, M["renewal_done"] + 1.0, t * 0.5, "s6b", LBL_CODER),
]))

# 7. Proof: verify, tamper, auditor bundle.
t = dur["s7_proof"]
parts = [clip(dash, M["dash_audit"], M["tampered"] + 5.5, t * 0.72, "s7a", "Hash-chained ledger in MongoDB Atlas")]
if evidence and "archil_case_bundle" in M:
    # The evidence page opened later than the dashboard, so its video starts near that mark.
    ev_len = duration(evidence)
    parts.append(clip(evidence, max(0.0, ev_len - 5.0), ev_len, t * 0.28, "s7b", "Auditor link · Archil evidence disk", raw_times=True))
else:
    parts.append(clip(dash, M["tampered"] + 5.5, M["dash_redteam"], t * 0.28, "s7b", LBL_DASH))
scenes.append(("s7_proof", parts))

# 8. Red team + close.
t = dur["s8_close"]
scenes.append(("s8_close", [
    clip(dash, M["dash_redteam"], M["dash_redteam"] + 6.5, t * 0.42, "s8a", "Red team · real agent, real policy"),
    still(os.path.join(REC, "slides", "close.png"), t * 0.58, "s8b"),
]))

print("camera offsets:", {os.path.basename(k): round(v, 2) for k, v in OFFSET.items()})
finals = []
for seg, parts in scenes:
    video = concat(parts, f"{seg}_v") if len(parts) > 1 else parts[0]
    finals.append(with_audio(video, os.path.join(AUDIO, f"{seg}.mp3"), dur[seg], seg))

joined = concat(finals, "joined")
total = duration(joined)
run(["ffmpeg", "-y", "-i", joined, "-vf", f"fade=t=in:st=0:d=0.6,fade=t=out:st={total - 0.8:.3f}:d=0.8",
     "-af", f"loudnorm=I=-16:TP=-1.5:LRA=11,afade=t=in:st=0:d=0.3,afade=t=out:st={total - 0.8:.3f}:d=0.8",
     "-c:v", "libx264", "-preset", "slow", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", OUT])
print(f"wrote {OUT} ({duration(OUT):.1f}s)")
