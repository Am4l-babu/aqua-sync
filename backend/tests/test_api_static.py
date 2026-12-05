"""The dashboard's own files are served so a browser never mixes versions.

On 24 September 2026 the dashboard was reported "not working". Two causes
were reproduced. One: a browser that had cached the older index.html paired
it with a newer twin.js, the script reached for an element the old page did
not have, and the page sat on "Loading terrain..." for ever. The server now
sends ``Cache-Control: no-cache`` so the browser asks before reusing a copy.
Two: the page was opened from disk, where no module can load; it now says so.
These tests pin both, without starting a browser.
"""

from __future__ import annotations

from pathlib import Path

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from aquasync.api.main import app  # noqa: E402

DASHBOARD = Path(__file__).resolve().parents[2] / "dashboard"


@pytest.fixture(scope="module")
def client():
    # No `with`: the lifespan would start the replay loop, which this does
    # not need and which wants data/raw.
    return TestClient(app)


class TestNoStaleDashboard:
    @pytest.mark.parametrize("path", ["/", "/index.html", "/js/twin.js", "/js/sim.js",
                                      "/css/dashboard.css"])
    def test_dashboard_files_are_revalidated(self, client, path):
        r = client.get(path)
        assert r.status_code == 200, path
        assert r.headers.get("cache-control") == "no-cache", path

    def test_revalidation_is_cheap(self, client):
        """no-cache keeps the copy and asks; an unchanged file costs a 304."""
        first = client.get("/js/twin.js")
        again = client.get("/js/twin.js", headers={"If-None-Match": first.headers["etag"]})
        assert again.status_code == 304

    def test_api_routes_are_not_affected(self, client):
        r = client.get("/api/health")
        assert r.status_code == 200
        assert r.headers.get("cache-control") != "no-cache"


class TestOpenedFromDisk:
    def test_the_page_explains_itself_on_file_protocol(self):
        """A classic inline script is the only kind that runs from file://,
        so the explanation must not depend on the page's modules."""
        html = (DASHBOARD / "index.html").read_text(encoding="utf-8")
        assert 'id="file-warning"' in html
        assert "location.protocol === 'file:'" in html
        warning = html.index('id="file-warning"')
        first_module = html.index('type="module"')
        assert warning < first_module

    def test_the_launcher_it_names_exists_with_windows_line_endings(self):
        launcher = DASHBOARD.parent / "start-dashboard.cmd"
        raw = launcher.read_bytes()
        assert b"uvicorn aquasync.api.main:app --port 8000 --app-dir backend" in raw
        assert b"\r\n" in raw and b"\n" not in raw.replace(b"\r\n", b"")
