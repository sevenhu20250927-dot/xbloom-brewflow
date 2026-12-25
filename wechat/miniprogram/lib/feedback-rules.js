module.exports = {
  "schema_version": 1,
  "rules": {
    "tail_muddy": {
      "id": "feedback.tail_muddy.lower_temperature",
      "trigger": {
        "defect": "muddy",
        "detail": "stale"
      },
      "adjustment": {
        "axis": "tail_temperature",
        "delta": -1,
        "tail_temperature_tolerance": 1
      },
      "message": "尾段降温，仅调整最后两段温度，核对余韵是否更清晰。"
    }
  }
}
