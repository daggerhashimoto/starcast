import { useEffect, useRef, useState, type DragEvent } from "react";
import {
  AttachmentError,
  MAX_ATTACHMENTS,
  readAttachedFile,
  totalAttachmentChars,
  type AttachedFile,
} from "../../lib/attachments";
import type { ChatController } from "../../lib/useChats";

function hasFiles(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  if (!types) return false;
  return Array.from(types).includes("Files");
}

export function useFileAttachments(chat: ChatController, disabled = false) {
  const [dragging, setDragging] = useState(false);
  const [reading, setReading] = useState("");
  const [error, setError] = useState("");
  const dragDepth = useRef(0);
  const chatId = chat.current.id;

  useEffect(() => {
    setError("");
    setDragging(false);
    dragDepth.current = 0;
  }, [chatId]);

  useEffect(() => {
    if (disabled) {
      setDragging(false);
      dragDepth.current = 0;
    }
  }, [disabled]);

  async function addFiles(list: FileList | readonly File[] | null | undefined) {
    if (disabled || chat.busy || !list || list.length === 0) return;
    const incoming = Array.from(list);
    setError("");

    const accepted: AttachedFile[] = [];
    const errors: string[] = [];
    let runningCount = chat.attachments.length;
    let runningChars = totalAttachmentChars(chat.attachments);

    for (const file of incoming) {
      if (runningCount >= MAX_ATTACHMENTS) {
        errors.push(`You can attach up to ${MAX_ATTACHMENTS} files per message.`);
        break;
      }
      setReading(file.name);
      try {
        const parsed = await readAttachedFile(file, runningChars);
        accepted.push(parsed);
        runningCount += 1;
        runningChars += parsed.charCount;
      } catch (err) {
        if (err instanceof AttachmentError) {
          errors.push(err.message);
        } else {
          errors.push(
            err instanceof Error ? err.message : `Couldn’t read “${file.name}”.`,
          );
        }
      }
    }

    setReading("");
    if (accepted.length) chat.attachFiles(accepted);
    if (errors.length) setError(errors.join(" "));
  }

  const dragProps = {
    onDragEnter(event: DragEvent) {
      if (disabled || chat.busy || !hasFiles(event)) return;
      event.preventDefault();
      dragDepth.current += 1;
      setDragging(true);
    },
    onDragOver(event: DragEvent) {
      if (disabled || chat.busy || !hasFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      if (!dragging) setDragging(true);
    },
    onDragLeave(event: DragEvent) {
      if (!hasFiles(event)) return;
      event.preventDefault();
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragging(false);
    },
    onDrop(event: DragEvent) {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      dragDepth.current = 0;
      setDragging(false);
      if (disabled || chat.busy) return;
      void addFiles(event.dataTransfer?.files);
    },
  };

  return {
    dragging,
    reading,
    error,
    clearError: () => setError(""),
    addFiles,
    dragProps,
  };
}

export type FileAttachmentActions = ReturnType<typeof useFileAttachments>;
