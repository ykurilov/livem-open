/** Фото крупнее — уменьшаем перед отправкой: на слабой связи снимок телефона в 5–10 МБ грузится минутами. */
const SHRINK_FROM_BYTES = 1024 * 1024;
/** Длинная сторона после уменьшения: консультанту и эксперту хватает, чтобы разглядеть экран или документ. */
const MAX_SIDE_PX = 2048;
const JPEG_QUALITY = 0.85;

/**
 * Уменьшенная копия фото в JPEG. Маленькое, GIF (анимация пропала бы) и всё, что браузер не смог перерисовать, — как
 * есть: уменьшение лишь ускоряет отправку.
 */
export async function shrinkPhoto(file: File): Promise<File> {
  if (file.size <= SHRINK_FROM_BYTES || file.type === "image/gif" || typeof createImageBitmap !== "function") return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_SIDE_PX / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], `${file.name.replace(/\.[^.]+$/, "") || "photo"}.jpg`, { type: "image/jpeg" });
  } catch {
    return file;
  }
}
