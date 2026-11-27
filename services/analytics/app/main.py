import uuid
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from app.analytics import compute_lab_turnaround, compute_population_summary, compute_utilization, compute_wait_times
from app.processor import process_lab_batch
from app.schemas import (
    AnalyticsDatasetRequest,
    LabBatchReport,
    LabBatchRequest,
    LabTurnaroundMetrics,
    PopulationSummary,
    UtilizationMetrics,
    WaitTimeMetrics,
)

app = FastAPI(
    title="MediCore Clinical Analytics & Processing Service",
    version="1.0.0",
    description="Synthetic operational data validation and reporting. Does not provide medical diagnoses.",
)


@app.middleware("http")
async def attach_request_id(request: Request, call_next):
    request_id = request.headers.get("x-request-id") or str(uuid.uuid4())
    response = await call_next(request)
    response.headers["x-request-id"] = request_id
    return response


@app.exception_handler(Exception)
async def safe_exception_handler(request: Request, exc: Exception):
    return JSONResponse(status_code=500, content={"error": "internal_server_error", "message": "An unexpected processing error occurred."})


@app.get("/health")
def health():
    return {"status": "ok", "service": "medicore-analytics"}


@app.get("/ready")
def ready():
    return {"status": "ready"}


@app.post("/v1/processing/labs/validate", response_model=LabBatchReport)
def validate_labs(payload: LabBatchRequest):
    return process_lab_batch(payload.records)


@app.post("/v1/analytics/utilization", response_model=UtilizationMetrics)
def appointment_utilization(payload: AnalyticsDatasetRequest):
    return compute_utilization(payload.appointments)


@app.post("/v1/analytics/wait-times", response_model=WaitTimeMetrics)
def appointment_wait_times(payload: AnalyticsDatasetRequest):
    return compute_wait_times(payload.appointments)


@app.post("/v1/analytics/lab-turnaround", response_model=LabTurnaroundMetrics)
def lab_turnaround(payload: AnalyticsDatasetRequest):
    return compute_lab_turnaround(payload.labs)


@app.post("/v1/analytics/population", response_model=PopulationSummary)
def population_report(payload: AnalyticsDatasetRequest):
    return compute_population_summary(payload.appointments)
