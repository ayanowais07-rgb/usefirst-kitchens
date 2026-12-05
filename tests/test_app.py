"""Tests for UseFirst for Kitchens: rules, API and page. Run: python -m pytest -q"""
import io
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
for var in ("GOOGLE_GENAI_USE_VERTEXAI", "GEMINI_API_KEY", "GOOGLE_API_KEY"):
    os.environ.pop(var, None)

import app as usefirst  # noqa: E402

client = usefirst.app.test_client()
PAGE = os.path.join(os.path.dirname(usefirst.__file__), "templates", "index.html")


def plan(item, hot=False):
    return usefirst.evaluate_item(item, hot)


def test_looks_off_and_use_by_are_binned():
    assert plan({"name": "daal", "category": "cooked_food", "looks_off": True})["urgency"] == "discard"
    assert plan({"name": "mayo", "category": "dairy_eggs", "date_status": "use_by_passed"})["urgency"] == "discard"


def test_room_temperature_rule_and_hot_kitchen():
    item = {"name": "chaat", "category": "cut_fruit", "storage": "room", "hours_elapsed": 1.5}
    assert plan(item)["urgency"] == "use_now"
    assert plan(item, hot=True)["urgency"] == "discard"
    assert plan({**item, "hours_elapsed": 3})["urgency"] == "discard"


def test_hot_holding_limit():
    item = {"name": "biryani", "category": "cooked_food", "storage": "hot_hold", "hours_elapsed": 3}
    p = plan(item)
    assert p["urgency"] == "use_now" and p["action"] == "Serve now" and p["hours_left"] == 1
    assert plan({**item, "hours_elapsed": 4.5})["urgency"] == "discard"


def test_chiller_limits():
    base = {"name": "karahi", "category": "cooked_food", "storage": "fridge"}
    assert plan({**base, "hours_elapsed": 80})["urgency"] == "discard"
    assert plan({**base, "hours_elapsed": 60})["urgency"] == "use_now"
    soon = plan({**base, "hours_elapsed": 10})
    assert soon["urgency"] == "use_soon" and soon["hours_left"] == 62


def test_freezer_bread_and_label():
    assert plan({"name": "kebab mix", "category": "raw_meat", "storage": "freezer"})["urgency"] == "freeze"
    assert plan({"name": "naan", "category": "bread_baked", "storage": "room"})["urgency"] == "share"
    assert plan({"name": "imli sauce", "category": "packaged_dry", "date_status": "best_before_passed"})["urgency"] == "check"
    # Food made in-house has no label and is not sent to "check".
    assert plan({"name": "raita", "category": "dairy_eggs", "date_status": "no_date"})["urgency"] == "use_soon"


def test_weight_and_meals():
    p = plan({"name": "biryani", "category": "cooked_food", "storage": "fridge", "qty": 6, "unit": "kg"})
    assert p["kg"] == 6 and p["meals"] == 15  # 6 kg at about 400 g a meal
    binned = plan({"name": "x", "category": "cooked_food", "looks_off": True, "qty": 6, "unit": "kg"})
    assert binned["meals"] == 0


def test_never_says_safe():
    r = client.post("/api/plan", json={"items": [{"name": "egg", "category": "dairy_eggs"}]})
    for p in r.get_json()["plan"]:
        assert "safe" not in (p["action"] + p["reason"]).lower()


def test_bad_input_is_clamped():
    p = plan({"name": "<script>alert(1)</script>" * 5, "category": "hack", "storage": "moon",
              "hours_elapsed": "nan", "qty": 99999, "unit": "tonnes"})
    assert p["category"] == "other" and p["unit"] == "kg" and p["qty"] == 1000
    assert p["kg"] == 1000 and len(p["name"]) <= 60


def test_parse_quantities_with_keyword_fallback():
    r = client.post("/api/parse", json={"text": "6 kg chicken biryani, 40 naan and 12 portions daal"})
    data = r.get_json()
    assert data["source"] == "keyword_fallback"
    got = {i["name"].lower(): i for i in data["items"]}
    assert got["chicken biryani"] == {"name": "chicken biryani", "category": "cooked_food", "qty": 6, "unit": "kg"}
    assert got["naan"]["unit"] == "pieces" and got["naan"]["qty"] == 40
    assert got["daal"]["unit"] == "portions" and got["daal"]["qty"] == 12


def test_photo_type_checked():
    r = client.post("/api/parse", data={"text": "", "photo": (io.BytesIO(b"not an image at all"), "a.jpg")},
                    content_type="multipart/form-data")
    assert r.status_code == 400


def test_plan_sorted_with_totals():
    items = [
        {"name": "soon", "category": "cooked_food", "storage": "fridge", "hours_elapsed": 5, "qty": 2, "unit": "portions"},
        {"name": "bad", "category": "cooked_food", "looks_off": True, "qty": 5, "unit": "portions"},
        {"name": "frozen", "category": "raw_meat", "storage": "freezer", "qty": 1, "unit": "kg"},
    ]
    data = client.post("/api/plan", json={"items": items, "hot_kitchen": True}).get_json()
    assert data["plan"][0]["name"] == "bad"
    assert data["meals_helped_estimate"] == 2 + 2  # 2 portions + 1 kg frozen
    assert data["kg_to_act_on"] == 0.8  # frozen and binned stock is not counted
    assert data["kg_to_bin"] == 2.0
    assert data["kg_to_give_free"] == 0.8 and data["meals_to_give_free"] == 2
    assert data["hot_kitchen"] is True


def test_ideas_fallback_skips_binned():
    data = client.post("/api/ideas", json={"items": [
        {"name": "biryani", "category": "cooked_food", "urgency": "use_now", "qty": 4, "unit": "kg"},
        {"name": "old mayo", "category": "dairy_eggs", "urgency": "discard"},
    ]}).get_json()
    assert data["source"] == "fallback"
    used = [u for idea in data["ideas"] for u in idea["uses"]]
    assert "biryani" in used and "old mayo" not in used


def test_security_headers_and_health():
    r = client.get("/healthz")
    assert r.status_code == 200 and r.get_json()["ai"] is False
    assert r.headers["X-Frame-Options"] == "DENY"
    assert "Content-Security-Policy" in r.headers


def test_page_and_install_files_served():
    page = client.get("/")
    assert page.status_code == 200 and b"UseFirst for Kitchens" in page.data
    assert client.get("/manifest.webmanifest").status_code == 200
    assert client.get("/sw.js").status_code == 200
    assert client.get("/icon.svg").status_code == 200
    csp = page.headers["Content-Security-Policy"]
    assert "fonts.gstatic.com" in csp and "worker-src 'self'" in csp


def test_browser_rules_match_server_limits():
    """The page runs the same rules offline; its limits must match app.py."""
    html = open(PAGE, encoding="utf-8").read()
    block = re.search(r"const LIMIT=\{([^}]*)\}", html).group(1)
    js_limits = {k: float(v) for k, v in re.findall(r"(\w+):(\d+)", block)}
    assert js_limits == usefirst.DEMO_FRIDGE_LIMIT_HOURS
    assert float(re.search(r"const HOT_HOLD=(\d+(?:\.\d+)?)", html).group(1)) == usefirst.HOT_HOLD_LIMIT_HOURS
    js_meals = dict(re.findall(r"(\w+):(\.?\d+(?:\.\d+)?)", re.search(r"const MPU=\{([^}]*)\}", html).group(1)))
    assert {k: float(v) for k, v in js_meals.items()} == usefirst.MEALS_PER_UNIT


# ---- agents ----
import time  # noqa: E402

import agents  # noqa: E402

STOCK = [
    {"name": "biryani", "category": "cooked_food", "storage": "hot_hold", "hours_elapsed": 2, "qty": 6, "unit": "kg"},
    {"name": "naan", "category": "bread_baked", "storage": "room", "qty": 40, "unit": "pieces"},
    {"name": "marinated chicken", "category": "raw_meat", "storage": "fridge", "hours_elapsed": 5, "qty": 5, "unit": "kg"},
    {"name": "garlic mayo", "category": "dairy_eggs", "date_status": "use_by_passed", "qty": 1, "unit": "kg"},
]


def run(agent, **extra):
    r = client.post("/api/agent", json={"agent": agent, "items": STOCK, **extra})
    assert r.status_code == 200
    return r.get_json()


def test_close_agent_offline_steps_and_brief():
    d = run("close", kitchen={"name": "Karachi Grill", "partner": "Edhi"})
    assert d["source"] == "rules"
    assert [s["tool"] for s in d["steps"]] == ["plan_shift", "suggest_specials", "draft_donation_request"]
    brief = " ".join(d["brief"])
    assert "biryani" in brief and "garlic mayo" in brief and "Edhi" in brief
    donated = " ".join(d["data"]["donation"]["items"])
    assert "naan" in donated and "marinated chicken" not in donated and "garlic mayo" not in donated
    assert d["data"]["donation"]["whatsapp_url"].startswith("https://wa.me/")


def test_donation_agent_needs_area_and_uses_maps_links():
    assert "area" in " ".join(run("donate")["brief"]).lower()
    d = run("donate", kitchen={"area": "Clifton, Karachi"})
    partners = d["data"]["partners"]["partners"]
    assert partners and all(p["maps_url"].startswith("https://www.google.com/maps/search/?api=1&query=") for p in partners)


def test_prep_agent_reads_log():
    now = time.time() * 1000
    log = [{"n": "Naan", "k": "binned", "q": 10, "u": "pieces", "t": now},
           {"n": "Naan", "k": "binned", "q": 12, "u": "pieces", "t": now},
           {"n": "Daal", "k": "served", "q": 3, "u": "kg", "t": now},
           {"n": "Old", "k": "binned", "q": 9, "u": "kg", "t": now - 9 * 24 * 3600 * 1000},
           {"n": "<b>x</b>", "k": "eaten", "q": 1, "t": now}]
    d = client.post("/api/agent", json={"agent": "prep", "log": log}).get_json()
    prep = d["data"]["prep"]
    assert [c["item"] for c in prep["prep_less"]] == ["Naan"] and prep["prep_less"][0]["cut_percent"] == 30
    assert prep["keep_as_is"] == ["Daal"]
    assert d["data"]["week"]["kg_binned"] == 4.4  # 9-day-old entry is outside the week


def test_agent_input_checks():
    assert client.post("/api/agent", json={"agent": "hack"}).status_code == 400
    assert client.post("/api/agent", json={"agent": "close", "items": []}).status_code == 400


class FakeResponse:
    def __init__(self, calls=None, text=""):
        from google.genai import types
        self.function_calls = calls
        self.text = text
        self.candidates = [type("C", (), {"content": types.Content(role="model", parts=[types.Part.from_text(text="calling")])})()]


class FakeGemini:
    """Plays Gemini: asks for two tools, then writes a brief (with one line the app must drop)."""

    def __init__(self, fail=False):
        self.turn, self.fail, self.models = 0, fail, self

    def generate_content(self, model, contents, config):
        if self.fail:
            raise RuntimeError("network down")
        self.turn += 1
        call = lambda n: type("F", (), {"name": n})()  # noqa: E731
        if self.turn == 1:
            return FakeResponse([call("plan_shift")])
        if self.turn == 2:
            assert contents[-1].role == "tool"
            return FakeResponse([call("draft_donation_request"), call("delete_everything")])
        return FakeResponse(text="- Serve the biryani first.\n- The naan is safe to donate.\n- Donate 40 naan to Edhi.")


def test_gemini_plans_agent_steps():
    from google.genai import types
    deps = {"evaluate": usefirst.evaluate_item, "ideas": usefirst.make_ideas}
    d = agents.run_agent("close", {"items": STOCK}, deps, {"client": FakeGemini(), "types": types, "model": "fake"})
    assert d["source"] == "gemini"
    assert [s["tool"] for s in d["steps"]] == ["plan_shift", "draft_donation_request"]
    assert d["brief"] == ["Serve the biryani first.", "Donate 40 naan to Edhi."]  # "safe" claim dropped


def test_gemini_failure_falls_back_to_rules():
    from google.genai import types
    deps = {"evaluate": usefirst.evaluate_item, "ideas": usefirst.make_ideas}
    d = agents.run_agent("close", {"items": STOCK, "question": "what now?"}, deps,
                         {"client": FakeGemini(fail=True), "types": types, "model": "fake"})
    assert d["source"] == "rules" and len(d["steps"]) == 3 and "unavailable" in d["note"]


def test_page_agents_match_server():
    html = open(PAGE, encoding="utf-8").read()
    block = re.search(r"const AG=\{(.*?)\};", html, re.S).group(1)
    for key, spec in agents.AGENTS.items():
        tools = re.search(key + r':\{name:"([^"]+)",tools:\[([^\]]*)\]', block)
        assert tools.group(1) == spec["name"]
        assert re.findall(r'"(\w+)"', tools.group(2)) == spec["tools"]


# ---- optional Supabase sign-in ----
def test_cloud_config_default_off_and_override(monkeypatch):
    assert client.get("/healthz").get_json()["cloud"]["url"] == usefirst.DEFAULT_SUPABASE_URL
    monkeypatch.setattr(usefirst, "SUPABASE_URL", "")
    assert client.get("/healthz").get_json()["cloud"] is None
    monkeypatch.setattr(usefirst, "SUPABASE_URL", "https://abcd.supabase.co")
    monkeypatch.setattr(usefirst, "SUPABASE_ANON_KEY", "eyJhbGciOiJIUzI1NiJ9.test-anon-key")
    r = client.get("/healthz")
    assert r.get_json()["cloud"]["url"] == "https://abcd.supabase.co"
    assert "connect-src 'self' https://abcd.supabase.co" in r.headers["Content-Security-Policy"]


def test_supabase_schema_keeps_rows_private():
    sql = open(os.path.join(os.path.dirname(PAGE), "..", "supabase", "schema.sql"), encoding="utf-8").read().lower()
    assert "enable row level security" in sql
    assert sql.count("auth.uid()) = user_id") >= 4
