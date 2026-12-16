import { useApp, closeImageViewer, fileUrl, localImage, photoUrl } from "../store.ts";
import { ImageViewer } from "./ImageViewer.tsx";

export function ImageViewerHost() {
  const viewer = useApp().viewer;
  if (!viewer) return null;
  // svg 没有缩略图；要 inline 才不会被当附件拦下（<img> 里的 svg 不执行脚本）
  const svg = viewer.path.toLowerCase().endsWith(".svg");
  const local = localImage(viewer.path);
  return <ImageViewer key={viewer.path} src={local ?? fileUrl(viewer.path, svg ? { inline: true } : undefined)} thumb={svg ? undefined : photoUrl(viewer.path)} download={local ? undefined : fileUrl(viewer.path)} name={viewer.name} onClose={closeImageViewer} />;
}
