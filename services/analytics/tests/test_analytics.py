import time
from fastapi.testclient import TestClient
from app.main import app

client = TestClient(app)


def test_health_and_request_id():
    res = client.get("/health")
    assert res.status_code == 200
    assert res.json()["status"] == "ok"
    assert "x-request-id" in res.headers


def test_lab_validation_mixed_valid_and_malformed():
    payload = {
        "records": [
            {
                "order_id": "ORD-1",
                "patient_id": "PAT-1",
                "test_code": "GLU",
                "value": 92,
                "unit": "mg/dL",
                "ordered_at": "2026-01-10T08:00:00Z",
                "completed_at": "2026-01-10T08:45:00Z",
            },
            {"order_id": "ORD-2", "patient_id": "PAT-2", "test_code": "GLU", "value": "bad", "unit": "mmol/L"},
        ]
    }
    res = client.post("/v1/processing/labs/validate", json=payload)
    assert res.status_code == 200
    body = res.json()
    assert body["valid_count"] == 1
    assert body["rejected_count"] == 1
    assert body["average_turnaround_minutes"] == 45.0


def test_utilization_wait_times_and_population():
    payload = {
        "appointments": [
            {
                "appointment_id": "A1",
                "department": "Cardiology",
                "patient_age_group": "40-59",
                "status": "COMPLETED",
                "checked_in_at": "2026-01-10T09:00:00Z",
                "seen_at": "2026-01-10T09:15:00Z",
            },
            {"appointment_id": "A2", "department": "Cardiology", "patient_age_group": "60+", "status": "CANCELLED"},
        ]
    }
    assert client.post("/v1/analytics/utilization", json=payload).json()["utilization_rate_pct"] == 50.0
    assert client.post("/v1/analytics/wait-times", json=payload).json()["average_wait_minutes"] == 15.0
    assert client.post("/v1/analytics/population", json=payload).json()["by_age_group"] == {"40-59": 1, "60+": 1}


def test_batch_benchmark():
    records = [
        {"order_id": f"ORD-{i}", "patient_id": f"PAT-{i}", "test_code": "HGB", "value": 14.2, "unit": "g/dL"}
        for i in range(1000)
    ]
    start = time.perf_counter()
    res = client.post("/v1/processing/labs/validate", json={"records": records})
    assert res.status_code == 200 and res.json()["valid_count"] == 1000
    assert (time.perf_counter() - start) < 2.0
