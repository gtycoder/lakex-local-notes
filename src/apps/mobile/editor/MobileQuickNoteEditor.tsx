import { useCallback, useRef } from "react";
import { QuickNoteEditor, type QuickNoteEditorApi } from "../../../features/quickNotes/QuickNoteEditor";
import { uploadLakeResource } from "../../../features/editor/resourceUpload";
import { native } from "../../../lib/native";
import { getNativeErrorMessage } from "../../../lib/nativeErrors";
import type { ResourceUploadInput, ResourceUploadOutput } from "../../../lib/types";
import "./quick-note-editor.css";

interface MobileQuickNoteEditorProps {
  ownerId: string;
  initialBody: string;
  onReady: (api: QuickNoteEditorApi | null) => void;
  onTextChange: (text: string) => void;
  onStagedImagesChange: (ids: string[]) => void;
}

/** Mobile quick-note composer. Images/attachments are staged in the quick-notes namespace and
 *  promoted by the Rust save command via stagedImageIds; they never enter note-assets by mistake. */
export function MobileQuickNoteEditor({ ownerId, initialBody, onReady, onTextChange, onStagedImagesChange }: MobileQuickNoteEditorProps) {
  const stagedIds = useRef<string[]>([]);

  const uploadResource = useCallback(async (request: unknown): Promise<ResourceUploadOutput> => {
    return uploadLakeResource(request, ownerId, {
      allowRemoteDownload: false,
      saveResource: async (input: ResourceUploadInput) => {
        const payload = { bytes: input.bytes, filename: input.filename };
        const isImage = /\.(png|jpe?g|gif|webp|avif|bmp|svg|tiff?)$/i.test(input.filename);
        const image = isImage
          ? await native.stageQuickNoteImage(ownerId, payload)
          : await native.stageQuickNoteFile(ownerId, payload);
        if (!image.url) throw new Error("小记资源暂存地址缺失");
        stagedIds.current = [...stagedIds.current, image.id];
        onStagedImagesChange(stagedIds.current);
        return { url: image.url, resourceRef: image.url, filename: image.filename, mimeType: image.mimeType, size: image.size };
      },
    }).catch((reason) => {
      throw new Error(`添加文件失败：${getNativeErrorMessage(reason)}`);
    });
  }, [ownerId, onStagedImagesChange]);

  return (
    <div className="mlln-qn-editor" data-mb-edit-host data-mb-kernel="quick">
      <QuickNoteEditor
        ownerId={ownerId}
        initialBody={initialBody}
        ui="full"
        showToolbar
        imageThumbWidth={1024}
        uploadResource={uploadResource}
        onTextChange={onTextChange}
        onReady={onReady}
      />
    </div>
  );
}
