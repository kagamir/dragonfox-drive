import type { Entry } from "@/util/fileOrder";
import type { FileMeta } from "@/api/types";
import type { DropdownItem } from "@/components/ui/DfDropdown.vue";
import { i18n } from "@/locales";
import { isMounted } from "@/util/mountId";
import {
  Download, Share2, Pencil, FolderInput, Trash2, FolderOpen,
} from "lucide-vue-next";

export type { Entry } from "@/util/fileOrder";

export interface MenuHandlers {
  openFolder: (id: string) => void;
  openFile: (f: FileMeta) => void;
  download: (f: FileMeta) => void;
  share: (f: FileMeta) => void;
  renameFolder: (id: string, name: string) => void;
  renameFile: (f: FileMeta) => void;
  moveFolder: (id: string) => void;
  moveFile: (id: string) => void;
  deleteFolder: (id: string, name: string) => void;
  deleteFile: (f: FileMeta) => void;
}

export function keyOf(e: Entry): string {
  return e.kind + (e.kind === "folder" ? e.folder.id : e.file.id);
}

export function parseKey(k: string): { kind: "folder" | "file"; id: string } {
  if (k.startsWith("folder")) return { kind: "folder", id: k.slice("folder".length) };
  return { kind: "file", id: k.slice("file".length) };
}

export function menuFor(e: Entry, h: MenuHandlers): DropdownItem[] {
  const t = (k: string) => i18n.global.t(k);
  if (e.kind === "folder") {
    return [
      { label: t("drive.rename"), icon: Pencil, onClick: () => h.renameFolder(e.folder.id, e.folder.name) },
      { label: t("drive.move"), icon: FolderInput, onClick: () => h.moveFolder(e.folder.id) },
      ...(!e.folder.provider ? [{ label: t("common.delete"), icon: Trash2, danger: true, onClick: () => h.deleteFolder(e.folder.id, e.folder.name) }] : []),
    ];
  }
  const f = e.file;
  if (isMounted(f.id) && f.status === "deleted") {
    return [{ label: t("external.finishDelete"), icon: Trash2, danger: true, onClick: () => h.deleteFile(f) }];
  }
  return [
    { label: t("drive.open"), icon: FolderOpen, onClick: () => h.openFile(f), disabled: f.status !== "ready" },
    { label: t("drive.rename"), icon: Pencil, onClick: () => h.renameFile(f), disabled: f.status !== "ready" },
    { label: t("share.download"), icon: Download, onClick: () => h.download(f), disabled: f.status !== "ready" },
    ...(!isMounted(f.id) ? [{ label: t("share.share"), icon: Share2, onClick: () => h.share(f), disabled: f.status !== "ready" }] : []),
    { label: t("drive.move"), icon: FolderInput, onClick: () => h.moveFile(f.id) },
    { label: t("common.delete"), icon: Trash2, danger: true, onClick: () => h.deleteFile(f) },
  ];
}
