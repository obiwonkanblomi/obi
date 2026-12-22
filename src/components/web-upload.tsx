// Web-only file-picking helpers for the create screen.
//
// Why this exists: expo-image-picker on web reads the whole picked file
// into a data-URI before resolving, which on a full-length movie meant a
// ~30s blank box. Grabbing the raw File via a plain <input type=file> and
// previewing it with URL.createObjectURL() is instant — no read step. These
// helpers also add drag-and-drop, validated against the same accept string.
//
// All of this is a no-op on native (Platform.OS !== 'web'); the create
// screen keeps its expo-image-picker / expo-document-picker paths there.

import { useEffect, useRef, useState } from 'react';
import { View, Platform } from 'react-native';

const isWeb = Platform.OS === 'web';

// Match a File against an `accept` string the same way the native file
// dialog would: `video/*`, an exact mime (`audio/mpeg`), `.flac`, or `*/*`.
export function acceptMatches(accept: string, file: File): boolean {
  const types = accept.split(',').map(s => s.trim()).filter(Boolean);
  if (!types.length) return true;
  return types.some(t => {
    if (t === '*/*' || t === '*') return true;
    if (t.endsWith('/*')) return (file.type || '').startsWith(t.slice(0, -1));
    if (t.startsWith('.')) return file.name.toLowerCase().endsWith(t.toLowerCase());
    return file.type === t;
  });
}

// Open the OS file dialog and resolve with the chosen File(s). Resolves
// with [] if the user cancels (detected via the window regaining focus
// without a `change` event). Instant — no file read.
export function openWebFilePicker(accept: string, multiple = false): Promise<File[]> {
  if (!isWeb || typeof document === 'undefined') return Promise.resolve([]);
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.style.position = 'fixed';
    input.style.left = '-9999px';

    let settled = false;
    const finish = (files: File[]) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('focus', onFocus);
      try { document.body.removeChild(input); } catch {}
      resolve(files);
    };
    // A real pick fires `change`; cancel doesn't, but the window regains
    // focus. Give `change` a beat to land first, then treat it as cancel.
    const onFocus = () => setTimeout(() => finish([]), 500);

    input.addEventListener('change', () => {
      finish(input.files ? Array.from(input.files) : []);
    });
    window.addEventListener('focus', onFocus);
    document.body.appendChild(input);
    input.click();
  });
}

// Wrap a box so files dropped onto it are validated and handed to onFiles.
// Renders `activeStyle` while a valid drag is hovering. Children keep their
// own onPress (click-to-browse) — this only adds the drop behavior.
export function WebDropZone({
  accept, multiple = false, onFiles, disabled, children, style, activeStyle,
}: {
  accept: string;
  multiple?: boolean;
  onFiles: (files: File[]) => void;
  disabled?: boolean;
  children: React.ReactNode;
  style?: any;
  activeStyle?: any;
}) {
  const ref = useRef<any>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (!isWeb) return;
    const node: HTMLElement | null = ref.current as any;
    if (!node) return;

    // dragenter/leave fire per child element; count depth so the highlight
    // doesn't flicker as the cursor moves over inner nodes.
    let depth = 0;
    const prevent = (e: DragEvent) => { e.preventDefault(); e.stopPropagation(); };
    const onEnter = (e: DragEvent) => { prevent(e); depth++; if (!disabled) setDragging(true); };
    const onOver  = (e: DragEvent) => {
      prevent(e);
      if (e.dataTransfer) e.dataTransfer.dropEffect = disabled ? 'none' : 'copy';
    };
    const onLeave = (e: DragEvent) => { prevent(e); depth = Math.max(0, depth - 1); if (depth === 0) setDragging(false); };
    const onDrop  = (e: DragEvent) => {
      prevent(e); depth = 0; setDragging(false);
      if (disabled) return;
      const dropped = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
      const valid = dropped.filter(f => acceptMatches(accept, f));
      if (valid.length) onFiles(multiple ? valid : [valid[0]]);
    };

    node.addEventListener('dragenter', onEnter);
    node.addEventListener('dragover', onOver);
    node.addEventListener('dragleave', onLeave);
    node.addEventListener('drop', onDrop);
    return () => {
      node.removeEventListener('dragenter', onEnter);
      node.removeEventListener('dragover', onOver);
      node.removeEventListener('dragleave', onLeave);
      node.removeEventListener('drop', onDrop);
    };
  }, [accept, multiple, disabled, onFiles]);

  return <View ref={ref} style={[style, dragging && activeStyle]}>{children}</View>;
}
