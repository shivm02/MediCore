from typing import Tuple
from app.schemas import LabBatchReport, RawLabRecord, ValidatedLabRecord, ValidationIssue

LAB_REFERENCE_METADATA: dict[str, dict[str, object]] = {
    "GLU": {"unit": "mg/dL", "low": 70.0, "high": 99.0},
    "HGB": {"unit": "g/dL", "low": 12.0, "high": 17.5},
    "WBC": {"unit": "10^3/uL", "low": 4.5, "high": 11.0},
    "PLT": {"unit": "10^3/uL", "low": 150.0, "high": 450.0},
    "K": {"unit": "mmol/L", "low": 3.5, "high": 5.1},
    "NA": {"unit": "mmol/L", "low": 135.0, "high": 145.0},
}


def validate_lab_record(index: int, rec: RawLabRecord) -> Tuple[ValidatedLabRecord | None, list[ValidationIssue]]:
    issues: list[ValidationIssue] = []
    rec_id = rec.order_id

    if not rec.order_id:
        issues.append(ValidationIssue(index=index, record_id=rec_id, field="order_id", reason="Missing order_id"))
    if not rec.patient_id:
        issues.append(ValidationIssue(index=index, record_id=rec_id, field="patient_id", reason="Missing patient_id"))

    code = (rec.test_code or "").strip().upper()
    if code not in LAB_REFERENCE_METADATA:
        issues.append(ValidationIssue(index=index, record_id=rec_id, field="test_code", reason=f"Unsupported test_code: '{rec.test_code}'"))
        return None, issues

    ref = LAB_REFERENCE_METADATA[code]
    expected_unit = str(ref["unit"])
    if (rec.unit or "").strip() != expected_unit:
        issues.append(ValidationIssue(index=index, record_id=rec_id, field="unit", reason=f"Expected '{expected_unit}', got '{rec.unit}'"))

    numeric_value: float | None = None
    if rec.value is None or isinstance(rec.value, bool):
        issues.append(ValidationIssue(index=index, record_id=rec_id, field="value", reason="Missing or non-numeric value"))
    else:
        try:
            numeric_value = float(rec.value)
            if numeric_value < 0:
                issues.append(ValidationIssue(index=index, record_id=rec_id, field="value", reason="Negative lab value"))
        except (ValueError, TypeError):
            issues.append(ValidationIssue(index=index, record_id=rec_id, field="value", reason="Malformed numeric value"))

    turnaround_minutes: float | None = None
    if rec.ordered_at and rec.completed_at:
        delta = (rec.completed_at - rec.ordered_at).total_seconds() / 60.0
        if delta < 0:
            issues.append(ValidationIssue(index=index, record_id=rec_id, field="completed_at", reason="completed_at precedes ordered_at"))
        else:
            turnaround_minutes = round(delta, 2)

    if issues or numeric_value is None:
        return None, issues

    low, high = float(ref["low"]), float(ref["high"])
    flag = "LOW" if numeric_value < low else ("HIGH" if numeric_value > high else "NORMAL")
    return (
        ValidatedLabRecord(
            order_id=rec.order_id,  # type: ignore[arg-type]
            patient_id=rec.patient_id,  # type: ignore[arg-type]
            test_code=code,
            value=numeric_value,
            unit=expected_unit,
            reference_low=low,
            reference_high=high,
            flag=flag,
            turnaround_minutes=turnaround_minutes,
        ),
        [],
    )


def process_lab_batch(records: list[RawLabRecord]) -> LabBatchReport:
    valid_records: list[ValidatedLabRecord] = []
    all_issues: list[ValidationIssue] = []
    flags = {"LOW": 0, "NORMAL": 0, "HIGH": 0}
    turnarounds: list[float] = []

    for idx, rec in enumerate(records):
        validated, issues = validate_lab_record(idx, rec)
        if validated:
            valid_records.append(validated)
            flags[validated.flag] += 1
            if validated.turnaround_minutes is not None:
                turnarounds.append(validated.turnaround_minutes)
        else:
            all_issues.extend(issues)

    avg_tat = round(sum(turnarounds) / len(turnarounds), 2) if turnarounds else None
    return LabBatchReport(
        total_received=len(records),
        valid_count=len(valid_records),
        rejected_count=len(records) - len(valid_records),
        flag_distribution=flags,
        average_turnaround_minutes=avg_tat,
        valid_records=valid_records,
        issues=all_issues,
    )
