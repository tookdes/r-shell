import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { FileEditorView } from "./components/file-editor-view";
import { applyLanguageFromPreference } from "./lib/i18n";
import { formatFileViewerTitle, useDocumentTitle } from "./lib/document-metadata";

/**
 * Standalone file viewer rendered in a dedicated Tauri window.
 * Reads connection info from the window's URL search params:
 *   ?mode=file-viewer&connectionId=...&filePath=...&fileName=...
 */
export function FileViewerWindow() {
  const { t } = useTranslation();
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const connectionId = params.get("connectionId") ?? "";
  // URLSearchParams decodes exactly once. A second pass changes literal %xx
  // sequences and can make the editor read or save a different remote file.
  const filePath = params.get("filePath") ?? "";
  const fileName = params.get("fileName") || t("app.untitledFile");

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
