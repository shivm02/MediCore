from datetime import datetime
from typing import Any, Literal, Optional
from pydantic import BaseModel, Field


class RawLabRecord(BaseModel):
    order_id: Optional[str] = None
    patient_id: Optional[str] = None
    test_code: Optional[str] = None
    value: Optional[Any] = None
    unit: Optional[str] = None
    ordered_at: Optional[datetime] = None
    completed_at: Optional[datetime] = None


class RawAppointmentRecord(BaseModel):
    appointment_id: Optional[str] = None
    provider_id: Optional[str] = None
    department: Optional[str] = None
    patient_age_group: Optional[str] = None
    scheduled_start: Optional[datetime] = None
    scheduled_end: Optional[datetime] = None
    checked_in_at: Optional[datetime] = None
    seen_at: Optional[datetime] = None
    status: Optional[str] = None


class ValidationIssue(BaseModel):
    index: int
    record_id: Optional[str] = None
    field: str
    reason: str


class ValidatedLabRecord(BaseModel):
    order_id: str
    patient_id: str
    test_code: str
    value: float
    unit: str
    reference_low: float
    reference_high: float
    flag: Literal["LOW", "NORMAL", "HIGH"]
    turnaround_minutes: Optional[float] = None


class LabBatchRequest(BaseModel):
    records: list[RawLabRecord] = Field(default_factory=list)


class LabBatchReport(BaseModel):
    disclaimer: str = "Operational data validation only. Not for clinical diagnosis or treatment."
    total_received: int
    valid_count: int
    rejected_count: int
    flag_distribution: dict[str, int]
    average_turnaround_minutes: Optional[float]
    valid_records: list[ValidatedLabRecord]
    issues: list[ValidationIssue]


class AnalyticsDatasetRequest(BaseModel):
    appointments: list[RawAppointmentRecord] = Field(default_factory=list)
    labs: list[RawLabRecord] = Field(default_factory=list)


class UtilizationMetrics(BaseModel):
    total_appointments: int
    completed_count: int
    cancelled_count: int
    no_show_count: int
    utilization_rate_pct: float
    by_department: dict[str, int]


class WaitTimeMetrics(BaseModel):
    sample_size: int
    average_wait_minutes: Optional[float]
    p95_wait_minutes: Optional[float]
    max_wait_minutes: Optional[float]


class LabTurnaroundMetrics(BaseModel):
    sample_size: int
    average_turnaround_minutes: Optional[float]
    p95_turnaround_minutes: Optional[float]
    by_test_code: dict[str, float]


class PopulationSummary(BaseModel):
    disclaimer: str = "Synthetic operational population summary only. No diagnostic inference."
    total_records: int
    by_age_group: dict[str, int]
    by_department: dict[str, int]
