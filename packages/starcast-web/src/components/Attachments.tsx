import { useEffect, useRef, useState } from "react";
import type { Attachment, V2ChatHook } from "../hooks/index.js";
import { blankPagesNote, number, plural } from "./format.js";
import { Icon } from "./StarcastIcon.js";
import { Spinner } from "./ui.js";

function kindOf({ name, kind }: Attachment) {
  if (kind === "pdf") return "PDF";
  return /\.([a-z0-9]{1,5})$/i.exec(name)?.[1]!.toUpperCase() ?? "TEXT";
}

const describe = (file: Attachment) =>
  [file.pages && plural(file.pages, "page"), `${number(file.text.length)} chars`].filter(Boolean).join(" · ");

/** Files as chips: in the message box with a way to take them out, and on a sent message without. */
export function FileChips({ files, remove }: { files: readonly Attachment[]; remove?: (file: Attachment) => void }) {
  return files.map((file, i) => (
    <li key={`${i} ${file.name}`} className="file-chip"
      title={[file.name, describe(file), file.blankPages && blankPagesNote(file.blankPages)].filter(Boolean).join(" · ")}>
      <span className="file-kind mono">{kindOf(file)}</span>
      <span className="file-name">{file.name}</span>
      <span className="file-size">{describe(file)}</span>
      {remove && (
        <button type="button" className="file-remove" aria-label={`Remove ${file.name}`} onClick={() => remove(file)}>
          <Icon name="close" size={11} />
        </button>
      )}
      {file.blankPages && <span className="file-blank"><Icon name="attention" size={13} />{blankPagesNote(file.blankPages)}</span>}
    </li>
  ));
}

export const SEARCH_PAUSED = "Web search paused while files are attached so file contents aren’t sent to search";

/** What waits to be sent, what was refused, and who will read it. */
export function FileTray({ chat }: { chat: V2ChatHook }) {
  const { files, reading, problems } = chat.tray;
  const isPaused = chat.search === "paused";
  return (
    <>
      {files.length + reading.length > 0 && (
        <ul className="file-chips" aria-label="Attached files">
          <FileChips files={files} remove={chat.detach} />
          {reading.map((name, i) => (
            <li key={`${i} ${name}`} className="file-chip" role="status"><Spinner /><span className="file-name">{name}</span>
              <span className="file-size">Reading…</span></li>
          ))}
        </ul>
      )}
      {problems.length > 0 && (
        <div className="file-problems" role="alert">
          <Icon name="attention" size={14} />
          <ul>{problems.map(problem => <li key={problem}>{problem}</li>)}</ul>
          <button type="button" className="file-remove" aria-label="Dismiss" onClick={chat.dismissFileProblems}><Icon name="close" size={11} /></button>
        </div>
      )}
      {isPaused ? <p className="file-note warning" role="status"><Icon name="globe" size={13} />{SEARCH_PAUSED}.</p> : files.length > 0 && (
        <p className="file-note">
          {chat.usesRelay ? "Read in this browser, then sent with your message. The relay can read them." :
            chat.e2eeActive ? "Read in this browser, then encrypted for the seller with your message." :
            "Read in this browser, then sent with your message as plaintext."}
        </p>
      )}
    </>
  );
}

export function AttachButton({ attach }: { attach: (files: readonly File[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input ref={input} type="file" multiple hidden aria-label="Choose files to attach" onChange={event => {
        attach([...event.target.files ?? []]);
        // So that the same file can be chosen again.
        event.target.value = "";
      }} />
      <button type="button" className="tool-toggle" aria-label="Attach files" title="Attach text, code, CSV or PDF files"
        onClick={() => input.current!.click()}><Icon name="attach" size={16} /></button>
    </>
  );
}

const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files") ?? false;

/** The whole window takes files. One that is dropped beside a small target would open in place of the page. */
export function DropZone({ attach }: { attach: (files: readonly File[]) => void }) {
  const [over, setOver] = useState(false);
  const take = useRef(attach);
  take.current = attach;
  useEffect(() => {
    // Every element on the way tells of the pointer coming and going.
    let depth = 0;
    const move = (step: number) => (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth = Math.max(0, depth + step);
      setOver(depth > 0);
    };
    const [enter, hover, leave] = [move(1), move(0), move(-1)];
    const drop = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth = 0;
      setOver(false);
      take.current([...event.dataTransfer!.files]);
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragover", hover);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragover", hover);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
    };
  }, []);
  return over && (
    <div className="drop-zone" aria-hidden="true">
      <div><Icon name="attach" size={26} /><strong>Drop files to attach them</strong><span>Text, code, CSV or PDF. They are read in this browser.</span></div>
    </div>
  );
}
