import { useRef } from "react";
import { LakeEditor } from "../../../features/editor/LakeEditor";
import "./editor.css";

interface MobileDocumentEditorProps {
  noteId: string;
  content: string;
  onChange: (content: string) => void;
}

/** Mobile host for the shared Lakex editor. Loaded lazily by MobileApp, so the kernel CSS and
 *  editor runtime do not enter the mobile first-screen chunk. */
export function MobileDocumentEditor({ noteId, content, onChange }: MobileDocumentEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  return (
    <div className="mlln-editor-shell" data-mb-edit-host data-mb-kernel="doc" ref={hostRef}>
      <LakeEditor
        noteId={noteId}
        content={content}
        mode="editor"
        interaction="editor"
        tocEnabled={false}
        onChange={onChange}
        scrollNode={() => hostRef.current}
        hostClassName="mlln-editor-host"
        journalRecovery
      />
    </div>
  );
}
