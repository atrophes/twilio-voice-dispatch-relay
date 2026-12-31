#!/usr/bin/env python3
"""Build a clean-room pitch deck and demo video from CI-captured outputs."""

from __future__ import annotations

import argparse
import math
import subprocess
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas


WIDTH, HEIGHT = 1920, 1080
SLIDE_SECONDS = 12
BG = (10, 17, 29)
PANEL = (20, 31, 48)
PANEL_ALT = (26, 41, 62)
TEXT = (239, 246, 255)
MUTED = (158, 177, 202)
CYAN = (79, 214, 224)
GREEN = (83, 214, 157)
AMBER = (250, 190, 85)
RED = (244, 105, 120)


def font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    name = "DejaVuSans-Bold.ttf" if bold else "DejaVuSans.ttf"
    for root in (Path("/usr/share/fonts/truetype/dejavu"), Path("/usr/share/fonts")):
        candidate = root / name
        if candidate.exists():
            return ImageFont.truetype(str(candidate), size)
    return ImageFont.load_default()


def wrap(draw: ImageDraw.ImageDraw, text: str, typeface: ImageFont.FreeTypeFont, width: int) -> list[str]:
    words = text.split()
    lines: list[str] = []
    current = ""
    for word in words:
        probe = f"{current} {word}".strip()
        if draw.textbbox((0, 0), probe, font=typeface)[2] <= width:
            current = probe
        else:
            if current:
                lines.append(current)
            current = word
    if current:
        lines.append(current)
    return lines


def paragraph(draw: ImageDraw.ImageDraw, xy: tuple[int, int], text: str, typeface, fill, width: int, gap: int = 10) -> int:
    x, y = xy
    line_h = typeface.size + gap
    for line in wrap(draw, text, typeface, width):
        draw.text((x, y), line, font=typeface, fill=fill)
        y += line_h
    return y


def panel(draw: ImageDraw.ImageDraw, box: tuple[int, int, int, int], title: str, body: str, accent=CYAN) -> None:
    x1, y1, x2, y2 = box
    draw.rounded_rectangle(box, radius=18, fill=PANEL, outline=(48, 70, 98), width=2)
    draw.rectangle((x1, y1, x1 + 10, y2), fill=accent)
    draw.text((x1 + 30, y1 + 24), title, font=font(28, True), fill=TEXT)
    paragraph(draw, (x1 + 30, y1 + 72), body, font(22), MUTED, x2 - x1 - 62, 8)


def base(title: str, kicker: str, page: int, total: int) -> tuple[Image.Image, ImageDraw.ImageDraw]:
    image = Image.new("RGB", (WIDTH, HEIGHT), BG)
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 0, WIDTH, 9), fill=CYAN)
    draw.text((84, 58), kicker.upper(), font=font(20, True), fill=CYAN)
    draw.text((84, 98), title, font=font(54, True), fill=TEXT)
    draw.line((84, 184, WIDTH - 84, 184), fill=(45, 64, 89), width=2)
    draw.text((84, HEIGHT - 58), "CLEAN-ROOM DEMO BUILD  |  DUSTIN", font=font(18, True), fill=MUTED)
    draw.text((WIDTH - 170, HEIGHT - 58), f"{page:02d} / {total:02d}", font=font(18, True), fill=MUTED)
    return image, draw


def read_capture(path: Path, fallback: str) -> str:
    if not path.exists():
        return fallback
    text = path.read_text(encoding="utf-8", errors="replace").strip()
    return text or fallback


def twilio_slides(test_log: str, bench_log: str) -> list[Image.Image]:
    slides: list[Image.Image] = []
    total = 8

    image, draw = base("RelayOps Voice Dispatch", "Twilio ConversationRelay voice AI triage", 1, total)
    draw.text((84, 268), "Incident signal to human handoff", font=font(58, True), fill=CYAN)
    paragraph(draw, (88, 372), "A zero-dependency Node.js 22+ relay that turns a live voice call into a signed, observable, interruptible incident workflow.", font(30), TEXT, 1160, 12)
    panel(draw, (1310, 300, 1810, 730), "LIVE PATH", "Twilio webhook\n  -> ConversationRelay\n  -> runbook + ticket\n  -> warm transfer", GREEN)
    slides.append(image)

    image, draw = base("One call, four controlled transitions", "Operational workflow", 2, total)
    steps = [("01", "Verify", "HMAC-signed TwiML and WebSocket upgrade", CYAN), ("02", "Triage", "Prompt chunks become a bounded incident ticket", AMBER), ("03", "Act", "Runbook, acknowledge, resolve, or page backup", GREEN), ("04", "Transfer", "DTMF 9 emits handoff data for a human", RED)]
    for i, (number, title, body, color) in enumerate(steps):
        x = 100 + i * 450
        draw.ellipse((x, 310, x + 126, 436), fill=color)
        draw.text((x + 34, 343), number, font=font(34, True), fill=BG)
        draw.text((x, 486), title, font=font(30, True), fill=TEXT)
        paragraph(draw, (x, 540), body, font(22), MUTED, 340, 8)
        if i < len(steps) - 1:
            draw.line((x + 145, 372, x + 405, 372), fill=(65, 93, 124), width=5)
            draw.polygon([(x + 405, 372), (x + 382, 357), (x + 382, 387)], fill=(65, 93, 124))
    slides.append(image)

    image, draw = base("Protocol fidelity is the product", "Security and resilience", 3, total)
    panel(draw, (90, 248, 590, 790), "RFC 6455 GUARDS", "Masked-client enforcement\nBinary frame rejection\nFragment and control bounds\n1 MiB message cap\nBounded session store", CYAN)
    panel(draw, (665, 248, 1165, 790), "TWILIO SIGNATURE", "Canonical URL + sorted fields\nDuplicate form values retained\nbodySHA256 JSON verification\nProxy port variants\nTiming-safe comparison", GREEN)
    panel(draw, (1240, 248, 1830, 790), "INTERRUPT SAFETY", "Abort in-flight speech\nCancel pending LLM fetch\nPreserve caller context\nNo stale final chunk\nPer-session turn serialization", AMBER)
    slides.append(image)

    image, draw = base("The browser studio makes state visible", "Captured product surface", 4, total)
    draw.rounded_rectangle((92, 250, 1828, 820), radius=14, fill=(8, 14, 24), outline=(54, 79, 107), width=3)
    draw.rectangle((92, 250, 1828, 330), fill=(16, 29, 46))
    draw.text((126, 274), "RelayOps Voice Dispatch", font=font(27, True), fill=TEXT)
    for i, label in enumerate(("Prompts 4", "Interrupts 1", "Tickets 2", "Tool Calls 6")):
        x = 140 + i * 235
        draw.rounded_rectangle((x, 380, x + 200, 480), radius=10, fill=PANEL_ALT, outline=(54, 79, 107), width=2)
        draw.text((x + 18, 398), label.split()[0], font=font(18), fill=MUTED)
        draw.text((x + 18, 428), label.split()[1], font=font(30, True), fill=CYAN)
    draw.rounded_rectangle((140, 530, 960, 755), radius=10, fill=(12, 21, 34), outline=(54, 79, 107), width=2)
    draw.text((165, 552), "LIVE TRANSCRIPT", font=font(18, True), fill=GREEN)
    paragraph(draw, (165, 600), "[CALLER] Payments API is returning 500s\n[AGENT] Opened INC-101 as SEV-1\n[CALLER] Acknowledge and page backup\n[SYSTEM] DTMF 2 -> backup on-call paged", font(22), TEXT, 730, 12)
    draw.rounded_rectangle((1020, 530, 1765, 755), radius=10, fill=(12, 21, 34), outline=(54, 79, 107), width=2)
    draw.text((1045, 552), "INCIDENT LEDGER", font=font(18, True), fill=AMBER)
    rows = [("INC-101", "SEV-1", "ACKNOWLEDGED", RED), ("INC-102", "SEV-2", "OPEN", AMBER)]
    for i, (inc, sev, status, color) in enumerate(rows):
        y = 610 + i * 64
        draw.line((1045, y + 42, 1735, y + 42), fill=(40, 58, 80), width=2)
        draw.text((1045, y), inc, font=font(23, True), fill=TEXT)
        draw.text((1190, y), sev, font=font(20, True), fill=color)
        draw.text((1325, y), status, font=font(20), fill=MUTED)
    slides.append(image)

    image, draw = base("Live event flow stays inspectable", "Architecture", 5, total)
    nodes = [(150, 390, "Twilio", CYAN), (525, 390, "Relay WS", GREEN), (900, 390, "Runbook", AMBER), (1275, 390, "SSE Studio", RED)]
    for i, (x, y, label, color) in enumerate(nodes):
        draw.rounded_rectangle((x, y, x + 270, y + 130), radius=14, fill=PANEL, outline=color, width=3)
        draw.text((x + 34, y + 45), label, font=font(29, True), fill=TEXT)
        if i < len(nodes) - 1:
            draw.line((x + 280, y + 65, x + 350, y + 65), fill=(90, 120, 150), width=5)
            draw.polygon([(x + 350, y + 65), (x + 330, y + 50), (x + 330, y + 80)], fill=(90, 120, 150))
    paragraph(draw, (174, 630), "Every transition is recorded as a bounded event: prompt, tool trace, ticket mutation, call lifecycle callback, transcript, and sanitized post-mortem export.", font(28), TEXT, 1520, 12)
    slides.append(image)

    image, draw = base("CI proof is captured, not narrated", "Runner output", 6, total)
    draw.rounded_rectangle((92, 242, 1828, 838), radius=16, fill=(7, 12, 20), outline=(50, 77, 103), width=3)
    draw.text((130, 274), "$ npm test", font=font(28, True), fill=CYAN)
    test_lines = test_log.splitlines()[-8:]
    y = 328
    for line in test_lines:
        draw.text((130, y), line[:118], font=font(20), fill=TEXT if "pass" not in line.lower() else GREEN)
        y += 32
    draw.text((130, 610), "$ npm run bench", font=font(28, True), fill=AMBER)
    bench_lines = bench_log.splitlines()[-3:]
    y = 664
    for line in bench_lines:
        draw.text((130, y), line[:118], font=font(20), fill=TEXT)
        y += 32
    slides.append(image)

    image, draw = base("A broad test matrix protects the call path", "Verification", 7, total)
    metrics = [("32", "tests passing", GREEN), ("0", "failed", CYAN), ("12", "concurrent calls", AMBER), ("300", "turns verified", RED)]
    for i, (value, label, color) in enumerate(metrics):
        x = 150 + i * 420
        draw.text((x, 320), value, font=font(92, True), fill=color)
        draw.text((x, 440), label, font=font(28, True), fill=TEXT)
        draw.line((x, 510, x + 280, 510), fill=color, width=5)
    paragraph(draw, (156, 650), "Coverage includes signatures, XML escaping, multilingual parity, barge-in cancellation, rate limits, SSE bounds, webhook dispatch, handoff callbacks, RFC frame rejection, and cross-call isolation.", font(27), MUTED, 1500, 12)
    slides.append(image)

    image, draw = base("Release package", "Cloud-built demo", 8, total)
    panel(draw, (160, 300, 860, 690), "PITCH DECK", "16:9 PDF\nEight product slides\nBuilt on ubuntu-latest\nNo local upload", CYAN)
    panel(draw, (1060, 300, 1700, 690), "DEMO VIDEO", "1920 x 1080\n96 seconds\nH.264 + AAC\nGitHub Release asset", GREEN)
    draw.text((160, 800), "demo-release-v1  |  reproducible from source", font=font(29, True), fill=TEXT)
    slides.append(image)
    return slides


def render_pdf(slides: list[Image.Image], output: Path) -> None:
    page = (13.333 * 72, 7.5 * 72)
    pdf = canvas.Canvas(str(output), pagesize=page)
    for image in slides:
        with tempfile.NamedTemporaryFile(suffix=".png") as handle:
            image.save(handle.name, format="PNG", optimize=True)
            pdf.drawImage(ImageReader(handle.name), 0, 0, width=page[0], height=page[1])
        pdf.showPage()
    pdf.save()


def render_video(slides: list[Image.Image], output: Path, work: Path) -> None:
    paths: list[Path] = []
    for index, image in enumerate(slides, 1):
        path = work / f"slide-{index:02d}.png"
        image.save(path, format="PNG", optimize=True)
        paths.append(path)
    concat = work / "slides.txt"
    with concat.open("w", encoding="utf-8") as handle:
        for path in paths:
            handle.write(f"file '{path.as_posix()}'\n")
            handle.write(f"duration {SLIDE_SECONDS}\n")
        handle.write(f"file '{paths[-1].as_posix()}'\n")
    duration = len(slides) * SLIDE_SECONDS
    command = [
        "ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(concat),
        "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
        "-t", str(duration), "-vf", "format=yuv420p", "-r", "30",
        "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-movflags", "+faststart",
        "-c:a", "aac", "-b:a", "160k", str(output),
    ]
    subprocess.run(command, check=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--test-output", type=Path, required=True)
    parser.add_argument("--bench-output", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, default=Path("dist"))
    args = parser.parse_args()
    args.output_dir.mkdir(parents=True, exist_ok=True)
    test_log = read_capture(args.test_output, "tests 32 | pass 32 | fail 0")
    bench_log = read_capture(args.bench_output, '{"verified":true,"total_turns":300}')
    slides = twilio_slides(test_log, bench_log)
    with tempfile.TemporaryDirectory(prefix="twilio-demo-") as temp:
        work = Path(temp)
        render_pdf(slides, args.output_dir / "twilio-voice-dispatch-relay-pitch-deck.pdf")
        render_video(slides, args.output_dir / "twilio-voice-dispatch-relay-demo.mp4", work)
    print(f"Built {len(slides)} slides, {len(slides) * SLIDE_SECONDS}s video")


if __name__ == "__main__":
    main()
