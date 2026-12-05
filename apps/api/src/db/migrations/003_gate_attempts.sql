-- Число попыток закрыть проверку (settleGateChecks): после лимита сбой считается окончательным.
ALTER TABLE gate_checks ADD COLUMN attempts int NOT NULL DEFAULT 0;
