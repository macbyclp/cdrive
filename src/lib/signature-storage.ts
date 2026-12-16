import { promises as fs } from "fs";
import { randomUUID } from "crypto";
import { requireUser, getImpersonator, AuthError } from "@/lib/auth";
import { storagePathFor, readFile as readStoredFile, deleteFile as deleteStoredFile } from "@/lib/storage";

const SIGNATURES_SUBDIR = ".signatures";

export const IMPERSONATION_SIGNATURE_ERROR =
  "Taklit oturumunda kişisel imza görüntülenemez, değiştirilemez veya kullanılamaz.";

/**
 * İmza işlemleri için oturum sahibini doğrular.
 * Taklit (impersonation) oturumunda ADMIN dahil hiç kimse başka bir kullanıcının
 * imzasını görüntüleyemez, değiştiremez, silemez veya PDF imzalamada kullanamaz.
 */
export async function requireSignatureOwner() {
  const user = await requireUser();
  const impersonator = await getImpersonator();
  if (impersonator) {
    throw new AuthError(IMPERSONATION_SIGNATURE_ERROR, 403);
  }
  return user;
}

/** Depolama anahtarının yalnızca STORAGE_ROOT/.signatures/<uuid>.png biçiminde olduğunu doğrular. */
export function assertSignatureStorageKey(storageKey: string): void {
  const normalized = storageKey.replace(/\\/g, "/");
  if (!/^\.signatures\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/i.test(normalized)) {
    throw new Error("Geçersiz imza depolama anahtarı");
  }
}

/** İşlenmiş saydam imza PNG'sini STORAGE_ROOT/.signatures altına yazar ve storageKey döner. */
export async function writeSignatureFile(buffer: Buffer): Promise<string> {
  const dir = storagePathFor(SIGNATURES_SUBDIR);
  await fs.mkdir(dir, { recursive: true });
  const key = `${SIGNATURES_SUBDIR}/${randomUUID()}.png`;
  await fs.writeFile(storagePathFor(key), buffer);
  return key;
}

/** Kayıtlı imza PNG baytlarını STORAGE_ROOT altından okur. */
export async function readSignatureFile(storageKey: string): Promise<Buffer> {
  assertSignatureStorageKey(storageKey);
  return readStoredFile(storageKey);
}

/** Kayıtlı imza PNG dosyasını STORAGE_ROOT altından siler. */
export async function deleteSignatureFile(storageKey: string): Promise<void> {
  assertSignatureStorageKey(storageKey);
  await deleteStoredFile(storageKey);
}
