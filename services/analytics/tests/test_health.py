from fastapi.testclient import TestClient
from app.main import app

def test_health():
    assert TestClient(app).get("/health").json() == {"status": "ok"}

def test_report_requires_key():
    assert TestClient(app).get("/v1/reports/utilization").status_code == 401
