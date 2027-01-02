import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { FileEditorView } from "./components/file-editor-view";
import { applyLanguageFromPreference } from "./lib/i18n";
import { formatFileViewerTitle, useDocumentTitle } from "./lib/document-metadata";

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Standalone file viewer rendered in a dedicated Tauri window.
 * Reads connection info from the window's URL search params:
 *   ?mode=file-viewer&connectionId=...&filePath=...&fileName=...
 */
export function FileViewerWindow() {
  const { t } = useTranslation();
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const connectionId = params.get("connectionId") ?? "";
  const filePath = safeDecodeURIComponent(params.get("filePath") ?? "");
  const rawFileName = params.get("fileName");
  const fileName =
    (rawFileName ? safeDecodeURIComponent(rawFileName).trim() : "") ||
    t("app.untitledFile");

  useEffect(() => {
    void applyLanguageFromPreference();
  }, []);

  useDocumentTitle(formatFileViewerTitle(t, fileName));

  return (
    <main className="h-screen flex flex-col bg-background text-foreground overflow-hidden">
      <FileEditorView
        connectionId={connectionId}
        filePath={filePath}
        fileName={fileName}
        isConnected={true}
      />
    </main>
  );
}
