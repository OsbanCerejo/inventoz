// Files fetched with the employee's sign-in are handed to the browser from memory (a plain link would not carry
// the sign-in). PDFs and images open in a new tab; other files download.

const VIEWABLE = /^(application\/pdf|image\/(png|jpeg|webp))$/;

export const saveBlob = (blob: Blob, fileName: string): void => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60000);
};

/** Opens viewable files in a new tab (falls back to a download when pop-ups are blocked); downloads the rest. */
export const openBlob = (blob: Blob, fileName: string, mimeType?: string | null): void => {
  const type = mimeType || blob.type;
  if (VIEWABLE.test(type)) {
    const typed = blob.type === type ? blob : new Blob([blob], { type });
    const url = URL.createObjectURL(typed);
    // Not "noopener": with it window.open always returns null, so a blocked pop-up couldn't be detected.
    const win = window.open(url, "_blank");
    window.setTimeout(() => URL.revokeObjectURL(url), 60000);
    if (win) {
      win.opener = null;
      return;
    }
  }
  saveBlob(blob, fileName);
};
