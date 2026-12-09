"""Render the three desktop concepts with Chrome and verify they fit the viewport."""
from pathlib import Path

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
VARIANTS = {
    "a": "direction-a-arrangement.png",
    "b": "direction-b-studio-console.png",
    "c": "direction-c-workflow.png",
}
VIEWPORT = {"width": 1600, "height": 1000}

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(channel="chrome")
    page = browser.new_page(viewport=VIEWPORT, device_scale_factor=1)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    for direction, filename in VARIANTS.items():
        page.goto(f"{(HERE / 'index.html').as_uri()}?direction={direction}")
        page.locator(".shortcuts").wait_for()
        page.evaluate("document.fonts.ready")
        assert not errors, errors
        for selector in [".handoff", ".compare", ".job", ".extraction", ".mixer", ".shortcuts"]:
            box = page.locator(selector).bounding_box()
            assert box["x"] >= 0 and box["x"] + box["width"] <= VIEWPORT["width"], (direction, selector, box)
            assert box["y"] >= 0 and box["y"] + box["height"] <= VIEWPORT["height"], (direction, selector, box)
        assert page.locator("canvas").count() == (14 if direction == "c" else 11)
        assert page.evaluate("""() => [...document.querySelectorAll(".channel")].every(row => {
            const bounds = row.getBoundingClientRect();
            return [...row.children].every(cell => {
                const box = cell.getBoundingClientRect();
                return box.y >= bounds.y && box.bottom <= bounds.bottom;
            });
        })"""), (direction, "a channel cell overflowed its row")
        page.screenshot(path=HERE.parent / filename)
    browser.close()
