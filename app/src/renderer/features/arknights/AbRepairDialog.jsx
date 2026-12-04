import React from "react";
import { t } from "../../../shared/i18n/index.mjs";
import { Modal } from "../../components/Modal.jsx";

export function AbRepairDialog({ onClose }) {
  const [busy, setBusy] = React.useState(false);
  const [report, setReport] = React.useState(null);
  const [error, setError] = React.useState("");

  async function repair() {
    setBusy(true);
    setReport(null);
    setError("");
    try {
      const result = await window.api.arknightsRepairAbPaths();
      if (!result.success) throw Error(result.error);
      setReport(result);
    } catch (cause) {
      setError(cause.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={onClose} closeDisabled={busy} labelledBy="ab-repair-title"
      contentClassName="modal-content arknights-dialog">
      <div className="arknights-dialog-heading">
        <div className="arknights-dialog-title">
          <h2 id="ab-repair-title" className="dialog-title">{t("arknights.abRepair.title")}</h2>
          <p className="dialog-desc">{t("arknights.abRepair.hint")}</p>
        </div>
      </div>
      {busy && <p className="arknights-status" role="status">{t("arknights.abRepair.working")}</p>}
      {error && <p className="notice notice-danger" role="alert">{error}</p>}
      {report && (
        <div className="dialog-body">
          <p role="status">{report.repairedMods
            ? t("arknights.abRepair.done", { mods: report.repairedMods, mappings: report.repairedMappings })
            : t("arknights.abRepair.none")}</p>
          {report.issues.length > 0 && (
            <details>
              <summary>{t("arknights.abRepair.skipped", { count: report.issues.length })}</summary>
              <ul>
                {report.issues.map((issue, index) => (
                  <li key={index}>
                    {issue.mod}{issue.target ? ` / ${issue.target}` : ""}{" · "}
                    {issue.detail || t(`arknights.abRepair.reasons.${issue.reason}`)}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {report.syncError && (
            <p className="notice notice-warning" role="alert">
              {t("arknights.syncFailed", { error: report.syncError })}
            </p>
          )}
        </div>
      )}
      <div className="dialog-actions">
        <button type="button" className="btn" disabled={busy} onClick={onClose}>
          {t("common.actions.close")}
        </button>
        <button type="button" className="btn btn-primary" disabled={busy} onClick={repair}>
          {t("arknights.abRepair.run")}
        </button>
      </div>
    </Modal>
  );
}
