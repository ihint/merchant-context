CREATE TABLE merchant_feedback (
  id TEXT PRIMARY KEY NOT NULL,
  received_at TEXT NOT NULL,
  report_json TEXT NOT NULL CHECK (json_valid(report_json)),
  internal INTEGER NOT NULL CHECK (internal IN (0, 1))
);

CREATE INDEX merchant_feedback_received_at_idx ON merchant_feedback (received_at);
