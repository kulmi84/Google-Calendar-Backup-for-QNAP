'use strict';

// Native QTS background-task contract, matching the verified iCloud Photos Backup
// integration. Never forward the application's broader status object: it includes
// calendar identifiers, paths and error details that do not belong in QTS.
function desktopTasks(running, completed, total) {
  if (!running) return { datas: { tasks: [] } };
  const task = {
    task_id: 1,
    task_name: 'Kalendersicherung',
    type_name: 'Google Calendar Backup',
    status: 3,
    status_msg: 'Sicherung läuft'
  };
  if (Number.isInteger(total) && total > 0 && Number.isInteger(completed) && completed >= 0 && completed <= total) {
    task.progress = Math.round(100 * completed / total);
    task.status_msg = `Sicherung läuft: ${completed} von ${total} Kalendern verarbeitet`;
  }
  return { datas: { tasks: [task] } };
}

module.exports = { desktopTasks };
