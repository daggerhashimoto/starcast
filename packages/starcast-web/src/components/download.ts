/** Save a deliberately prepared export. Never serialize the app or its storage directly. */
export function downloadJson(filename: string, json: string) {
  downloadFile(filename, json, "application/json");
}

export function downloadCsv(filename: string, csv: string) {
  downloadFile(filename, csv, "text/csv;charset=utf-8");
}

function downloadFile(filename: string, contents: string, type: string) {
  const url = URL.createObjectURL(new Blob([contents], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
