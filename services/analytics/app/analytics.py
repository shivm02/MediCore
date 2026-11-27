import math
from collections import Counter, defaultdict
from app.processor import process_lab_batch
from app.schemas import (
    LabTurnaroundMetrics,
    PopulationSummary,
    RawAppointmentRecord,
    RawLabRecord,
    UtilizationMetrics,
    WaitTimeMetrics,
)


def _percentile(sorted_values: list[float], pct: float) -> float:
    if not sorted_values:
        return 0.0
    k = max(0, min(math.ceil((pct / 100.0) * len(sorted_values)) - 1, len(sorted_values) - 1))
    return round(sorted_values[k], 2)


def compute_utilization(appointments: list[RawAppointmentRecord]) -> UtilizationMetrics:
    total = len(appointments)
    completed = cancelled = no_show = 0
    dept_counts: Counter[str] = Counter()
    for appt in appointments:
        status = (appt.status or "UNKNOWN").upper()
        if status == "COMPLETED":
            completed += 1
        elif status == "CANCELLED":
            cancelled += 1
        elif status == "NO_SHOW":
            no_show += 1
        dept_counts[appt.department or "UNASSIGNED"] += 1
    rate = round((completed / total) * 100.0, 2) if total > 0 else 0.0
    return UtilizationMetrics(
        total_appointments=total,
        completed_count=completed,
        cancelled_count=cancelled,
        no_show_count=no_show,
        utilization_rate_pct=rate,
        by_department=dict(dept_counts),
    )


def compute_wait_times(appointments: list[RawAppointmentRecord]) -> WaitTimeMetrics:
    waits = []
    for appt in appointments:
        if appt.checked_in_at and appt.seen_at:
            diff = (appt.seen_at - appt.checked_in_at).total_seconds() / 60.0
            if diff >= 0:
                waits.append(round(diff, 2))
    if not waits:
        return WaitTimeMetrics(sample_size=0, average_wait_minutes=None, p95_wait_minutes=None, max_wait_minutes=None)
    waits.sort()
    return WaitTimeMetrics(
        sample_size=len(waits),
        average_wait_minutes=round(sum(waits) / len(waits), 2),
        p95_wait_minutes=_percentile(waits, 95),
        max_wait_minutes=waits[-1],
    )


def compute_lab_turnaround(labs: list[RawLabRecord]) -> LabTurnaroundMetrics:
    report = process_lab_batch(labs)
    all_tat: list[float] = []
    by_code: dict[str, list[float]] = defaultdict(list)
    for rec in report.valid_records:
        if rec.turnaround_minutes is not None:
            all_tat.append(rec.turnaround_minutes)
            by_code[rec.test_code].append(rec.turnaround_minutes)
    if not all_tat:
        return LabTurnaroundMetrics(sample_size=0, average_turnaround_minutes=None, p95_turnaround_minutes=None, by_test_code={})
    all_tat.sort()
    return LabTurnaroundMetrics(
        sample_size=len(all_tat),
        average_turnaround_minutes=round(sum(all_tat) / len(all_tat), 2),
        p95_turnaround_minutes=_percentile(all_tat, 95),
        by_test_code={code: round(sum(v) / len(v), 2) for code, v in by_code.items()},
    )


def compute_population_summary(appointments: list[RawAppointmentRecord]) -> PopulationSummary:
    age_counts: Counter[str] = Counter()
    dept_counts: Counter[str] = Counter()
    for appt in appointments:
        age_counts[appt.patient_age_group or "UNKNOWN"] += 1
        dept_counts[appt.department or "UNASSIGNED"] += 1
    return PopulationSummary(total_records=len(appointments), by_age_group=dict(age_counts), by_department=dict(dept_counts))
